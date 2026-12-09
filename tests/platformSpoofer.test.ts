import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

// Exercise the real plugin entry point in a sandbox: no Discord, no network, no credentials.
const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../core/src/userplugins/platformSpoofer/index.tsx", import.meta.url))],
    format: "cjs", target: "node", packages: "external", loader: { ".css": "text" },
});
if (!build.success) throw new AggregateError(build.logs, "Could not load PlatformSpoofer");
const source = await build.outputs[0].text();

interface IdentifyPayload {
    token: string;
    userId: string;
    properties: { os: string; browser: string; device?: string };
    presence: Record<string, never>;
}
interface FakeSocket {
    sessionId: string | null;
    seq: number;
    closed?: number;
    connected?: boolean;
    handleIdentify: () => IdentifyPayload;
    send: (...args: unknown[]) => void;
    close: () => void;
    connect: () => void;
}
interface PluginHandle {
    start(): void;
    stop(): void;
    settings: { def: Record<string, { onChange?: () => void }>; store: Record<string, unknown> };
}
interface SandboxWindow {
    _ws?: { ws: { send(data: unknown): void } };
    [key: string]: unknown;
}

const identify = (): IdentifyPayload => ({
    token: "t", userId: "1", properties: { os: "Linux", browser: "Discord Client" }, presence: {},
});

function load(platform: string, options: { window?: SandboxWindow; erlpack?: Record<string, unknown> } = {}) {
    const store = { getSocket: (): FakeSocket | null => null };
    const timers = new Map<number, () => void>();
    const sandboxWindow: SandboxWindow = options.window ?? {};
    let timerId = 0;

    const modules: Record<string, unknown> = {
        "@api/ContextMenu": { addGlobalContextMenuPatch() {}, removeGlobalContextMenuPatch() {} },
        "@api/Settings": {
            definePluginSettings: (def: Record<string, { default?: unknown; options?: { default?: boolean; value: unknown }[] }>) => {
                const values: Record<string, unknown> = {};
                for (const [key, value] of Object.entries(def)) {
                    values[key] = "default" in value ? value.default : value.options?.find(option => option.default)?.value;
                }
                values.platform = platform;
                return { def, store: values };
            }
        },
        "@utils/Logger": { Logger: class { info() {} } },
        "@utils/types": { __esModule: true, default: (plugin: object) => plugin, OptionType: { SELECT: 0 }, StartAt: { Init: 0 } },
        "@webpack/common": {},
        "@webpack/common/internal": { waitForStore: (_: string, fn: (s: typeof store) => void) => fn(store) },
        "react/jsx-runtime": {},
        "react/jsx-dev-runtime": {},
    };

    const sandboxModule = { exports: {} as Record<string, unknown> };
    runInNewContext(source, {
        module: sandboxModule,
        exports: sandboxModule.exports,
        require: (id: string) => {
            if (!(id in modules)) throw Error(`Unstubbed import: ${id}`);
            return modules[id];
        },
        window: sandboxWindow,
        IS_DISCORD_DESKTOP: true,
        DiscordNative: { nativeModules: { requireModule: () => options.erlpack ?? null } },
        setTimeout: (fn: () => void) => (timers.set(++timerId, fn), timerId),
        setInterval: (fn: () => void) => (timers.set(++timerId, fn), timerId),
        clearInterval: (id: number) => timers.delete(id),
        clearTimeout: (id: number) => timers.delete(id),
        queueMicrotask,
        ArrayBuffer, Uint8Array, TextDecoder, TextEncoder,
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: () => 0,
        cancelAnimationFrame() {},
        document: { querySelector: () => null, body: {} },
    });

    return { plugin: sandboxModule.exports.default as unknown as PluginHandle, store, timers, window: sandboxWindow };
}

const runStartupTimers = (timers: Map<number, () => void>) => {
    for (const fn of [...timers.values()]) fn();
};

test("startup never closes the gateway that a fresh login opened", async () => {
    const { plugin, store, timers } = load("windows");
    let closes = 0;
    const socket: FakeSocket = {
        sessionId: null, seq: 5, handleIdentify: identify,
        send: () => {}, close: () => { closes++; }, connect: () => { closes += 100; },
    };
    store.getSocket = () => socket;
    plugin.start();
    try {
        store.getSocket();                 // Discord opens the socket right after the plugin starts
        runStartupTimers(timers);          // the old startup fallback fires here
        await Promise.resolve();
        assert.equal(closes, 0, "the startup fallback must not close a login handshake");
        assert.equal(socket.seq, 5);
    } finally { plugin.stop(); }
});

test("the identify payload carries the chosen platform's os and browser, token untouched", () => {
    // Discord classifies the session from both fields; "Discord Embedded" with a desktop
    // os registers as an unknown client, so the spoof must set them together.
    const { plugin, store } = load("playstation");
    const socket: FakeSocket = { sessionId: null, seq: 1, handleIdentify: identify, send: () => {}, close() {}, connect() {} };
    store.getSocket = () => socket;
    plugin.start();
    try {
        store.getSocket();
        const result = socket.handleIdentify();
        assert.equal(result.properties.browser, "Discord Embedded");
        assert.equal(result.properties.os, "Playstation");
        assert.equal(result.token, "t", "the token must never be rewritten");

        const payload = { properties: { os: "Linux", browser: "Discord Client" } };
        socket.send(2, payload);
        assert.equal(payload.properties.browser, "Discord Embedded", "the {op, d} send path must be spoofed too");
        assert.equal(payload.properties.os, "Playstation");
    } finally { plugin.stop(); }
});

test("a binary fast-connect frame reaches Discord unchanged, never repacked", () => {
    const sent: unknown[] = [];
    const ws = { send: (data: unknown) => { sent.push(data); } };
    const pool = new Uint8Array(16);
    const offsetView = pool.subarray(4, 7); // like a Node Buffer slice: non-zero byteOffset
    const erlpack = {
        unpack: () => ({ op: 2, d: { properties: { os: "Linux", browser: "Discord Client" } } }),
        pack: () => offsetView,
    };
    const { plugin, timers } = load("windows", { window: { _ws: { ws } }, erlpack });
    plugin.start();
    try {
        runStartupTimers(timers);
        const frame = new Uint8Array([9, 9, 9]).buffer;
        ws.send(frame);
        assert.equal(sent.length, 1, "exactly one frame is sent");
        assert.equal(sent[0], frame, "the original frame object must be forwarded untouched");
    } finally { plugin.stop(); }
});

test("changing the platform reconnects only an established session", async () => {
    const { plugin, store } = load("windows");
    const socket: FakeSocket = {
        sessionId: null, seq: 3, handleIdentify: identify,
        send() {}, close() { this.closed = (this.closed ?? 0) + 1; }, connect() { this.connected = true; },
    };
    store.getSocket = () => socket;
    plugin.start();
    try {
        await Promise.resolve();
        plugin.settings.def.platform.onChange?.();
        await Promise.resolve();
        assert.equal(socket.closed ?? 0, 0, "a handshake in progress must not be interrupted");

        socket.sessionId = "established";
        plugin.settings.def.platform.onChange?.();
        await Promise.resolve();
        assert.equal(socket.closed, 1);
        assert.equal(socket.sessionId, null);
        assert.equal(socket.connected, true);
    } finally { plugin.stop(); }
});

test("the plugin never replaces the fast-connect socket send or erlpack.pack", () => {
    const sent: unknown[] = [];
    const ws = { send: (data: unknown) => { sent.push(data); } };
    const pack = () => new Uint8Array([1]);
    const unpack = () => ({});
    const erlpack = { pack, unpack };
    const wsSend = ws.send;
    const { plugin, timers } = load("windows", { window: { _ws: { ws } }, erlpack });
    plugin.start();
    try {
        runStartupTimers(timers);
        assert.equal(ws.send, wsSend, "window._ws.ws.send must stay Discord's own function");
        assert.equal(erlpack.pack, pack, "discord_erlpack.pack must stay Discord's own function");
        assert.equal(erlpack.unpack, unpack);
    } finally { plugin.stop(); }
});

test("the webpack patch spoofs the payload that _doIdentify actually sends", () => {
    const { plugin } = load("playstation");
    const patch = (plugin as unknown as { patches: { replacement: { match: RegExp; replace: string; }; }[]; }).patches[0];
    // Shape taken from Discord's current GatewaySocket module.
    const original = "async _doIdentify(){this.seq=0,this.sessionId=null;let e=this.handleIdentify();if(null===e)return;this.sent=e}"
        + "_doFastConnectIdentify(){this.seq=0,this.sessionId=null;let e=this.handleIdentify();if(null===e)return;this.fast=e}";
    const canonical = new RegExp(patch.replacement.match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)"), patch.replacement.match.flags);
    const patched = original.replace(canonical, patch.replacement.replace);
    assert.equal(patched.match(/\$self\.spoofIdentify\(e\)/g)?.length, 2, "both identify paths must be patched");

    const Socket = new Function("$self", `return class { handleIdentify() { return { token: "t", properties: { os: "Linux", browser: "Discord Client" } }; } ${patched} };`)(plugin);
    const socket = new Socket();
    socket._doIdentify();
    socket._doFastConnectIdentify();
    for (const sent of [socket.sent, socket.fast]) {
        assert.equal(sent.properties.os, "Playstation");
        assert.equal(sent.properties.browser, "Discord Embedded");
        assert.equal(sent.token, "t");
    }
});

test("fast-connect's early socket is closed and hidden while enabled, restored on stop", () => {
    const sandboxWindow: SandboxWindow = {};
    const { plugin } = load("playstation", { window: sandboxWindow });
    let closed = 0;
    plugin.start();
    try {
        sandboxWindow._ws = { ws: { send() {}, close: () => { closed++; } } } as unknown as SandboxWindow["_ws"];
        assert.equal(closed, 1, "the pre-opened socket must be closed so fast-connect.js cannot identify on it");
        assert.equal(sandboxWindow._ws, null, "fast-connect.js and GatewaySocket must see no early socket");
    } finally { plugin.stop(); }
    sandboxWindow._ws = { ws: { send() {} } };
    assert.notEqual(sandboxWindow._ws, null, "window._ws behaves normally once the plugin stops");
});

test("PlayStation sends its documented os and browser and keeps Discord's own properties", () => {
    const { plugin } = load("playstation");
    const properties: Record<string, unknown> = {
        os: "Linux", browser: "Discord Client", browser_user_agent: "Mozilla/5.0 Electron", client_build_number: 688956,
        launch_signature: "sig", client_app_state: "focused", is_fast_connect: false,
    };
    (plugin as unknown as { spoofIdentify(identity: unknown): void; }).spoofIdentify({ token: "t", properties });
    assert.deepEqual(properties, {
        os: "Playstation", browser: "Discord Embedded", browser_user_agent: "Mozilla/5.0 Electron", client_build_number: 688956,
        launch_signature: "sig", client_app_state: "focused", is_fast_connect: false,
    });
});

test("generic Embedded keeps the real os", () => {
    const { plugin } = load("embedded");
    const properties: Record<string, unknown> = { os: "Linux", browser: "Discord Client" };
    (plugin as unknown as { spoofIdentify(identity: unknown): void; }).spoofIdentify({ token: "t", properties });
    assert.deepEqual(properties, { os: "Linux", browser: "Discord Embedded" });
});

test("desktop platforms keep Discord's own properties apart from os and browser", () => {
    const { plugin } = load("windows");
    const properties: Record<string, unknown> = { os: "Linux", browser: "Discord Client", client_build_number: 688956, window_manager: "GNOME" };
    (plugin as unknown as { spoofIdentify(identity: unknown): void; }).spoofIdentify({ token: "t", properties });
    assert.deepEqual(properties, { os: "Windows", browser: "Discord Client", client_build_number: 688956, window_manager: "GNOME" });
});

test("X-Super-Properties on REST carries the same spoofed platform as IDENTIFY", () => {
    const { plugin } = load("android");
    const patch = (plugin as unknown as { patches: { replacement: { match: RegExp; replace: string; }; }[]; }).patches[1];
    // Shape taken from Discord's current super properties module (613412).
    const original = "function eT(e){s=p(a={...a,...e})}function eS(){return a}function eN(){return s}";
    const canonical = new RegExp(patch.replacement.match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)"), patch.replacement.match.flags);
    const patched = original.replace(canonical, patch.replacement.replace);
    assert.notEqual(patched, original, "the super properties module must be patched");

    const module = new Function("$self", `let a={},s;const p=v=>JSON.stringify(v);${patched};eT({os:"Linux",browser:"Discord Client",client_build_number:688956});return {eS,eN,raw:()=>a};`)(plugin);
    assert.equal(module.eS().os, "Android");
    assert.equal(module.eS().browser, "Discord Android");
    assert.deepEqual(JSON.parse(module.eN()), { os: "Android", browser: "Discord Android", client_build_number: 688956 });
    assert.equal(module.raw().os, "Linux", "Discord's own stored properties stay untouched");
});
