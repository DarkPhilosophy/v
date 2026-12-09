/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { addGlobalContextMenuPatch, findGroupChildrenByChildId, GlobalContextMenuPatchCallback, removeGlobalContextMenuPatch } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, StartAt } from "@utils/types";
import { Menu } from "@webpack/common";
import { waitForStore } from "@webpack/common/internal";

const logger = new Logger("PlatformSpoofer");

// ── Types ──

/** Discord's GatewaySocket. IDENTIFY is built from handleIdentify()'s returned object
 * (patched at _doIdentify) or sent through socket.send(); only those objects are changed,
 * never encoded gateway frames. */
interface GatewaySocket {
    send(...args: unknown[]): void;
    handleIdentify?: (...args: unknown[]) => void;
    close(...args: unknown[]): void;
    connect?(): void;
    seq?: number | null;
    sessionId?: string | null;
}

interface GatewayConnectionStoreType {
    getSocket(): GatewaySocket | null;
}

// ── Platform data ──
// Values verified from PlatformSimulator (YofukashiNo) — the reference implementation.

const PLATFORMS = {
    windows: { label: "Windows", os: "Windows", browser: "Discord Client" },
    macos: { label: "macOS", os: "Mac OS X", browser: "Discord Client" },
    linux: { label: "Linux", os: "Linux", browser: "Discord Client" },
    web: { label: "Web", os: "Other", browser: "Discord Web" },
    android: { label: "Android", os: "Android", browser: "Discord Android" },
    ios: { label: "iOS", os: "iOS", browser: "Discord iOS" },
    embedded: { label: "Embedded", os: "Other", browser: "Discord Embedded" },
    playstation: { label: "PlayStation", os: "Playstation", browser: "Discord Embedded" },
    xbox: { label: "Xbox", os: "Xbox", browser: "Discord Embedded" },
} as const;

type PlatformKey = keyof typeof PLATFORMS;

// ── Patch state ──
interface SocketPatch {
    originalHandleIdentify: ((...args: unknown[]) => void) | undefined;
    originalSend: (...args: unknown[]) => void;
}
const patchedSockets = new Map<GatewaySocket, SocketPatch>();
let realStore: GatewayConnectionStoreType | null = null;
let originalGetSocket: (() => GatewaySocket | null) | null = null;
let identifyLogged = false;
let pluginGeneration = 0;

// Applied to IDENTIFY and to X-Super-Properties alike, so the token keeps one identity:
// spoofing only IDENTIFY got the session revoked right after it. Generic "Embedded" keeps
// the real os (verified valid); consoles send their documented os ("Playstation", "Xbox").
// Only objects are changed; encoded gateway frames are never rewritten.
function spoofProperties(properties: Record<string, unknown>): boolean {
    const platform = PLATFORMS[settings.store.platform as PlatformKey];
    if (!platform) return false;
    if (settings.store.platform !== "embedded") properties.os = platform.os;
    properties.browser = platform.browser;
    return true;
}

function patchIdentifyObject(value: unknown): boolean {
    if (value == null || typeof value !== "object") return false;
    const payload = value as Record<string, unknown>;
    if (payload.op !== 2 || payload.d == null || typeof payload.d !== "object") return false;
    const data = payload.d as Record<string, unknown>;
    if (data.properties == null || typeof data.properties !== "object") return false;
    return spoofProperties(data.properties as Record<string, unknown>);
}

function patchIdentifyData(value: unknown): boolean {
    if (value == null || typeof value !== "object") return false;
    const data = value as Record<string, unknown>;
    if (data.properties == null || typeof data.properties !== "object") return false;
    return spoofProperties(data.properties as Record<string, unknown>);
}

// ── Gateway interception ──

/** Patch each gateway socket once; Discord keeps one per connection. */
function patchGatewayStore(store: GatewayConnectionStoreType): void {
    if (realStore) return;
    realStore = store;
    logger.info("GatewayConnectionStore resolved");

    originalGetSocket = store.getSocket.bind(store);

    store.getSocket = function getSocketPatched(): GatewaySocket | null {
        const socket = originalGetSocket!();
        if (!socket) return null;
        const existingPatch = patchedSockets.get(socket);
        if (existingPatch) {
            return socket;
        }
        const originalSend = socket.send.bind(socket) as (...args: unknown[]) => void;
        const originalHandleIdentify = socket.handleIdentify?.bind(socket);

        const patch: SocketPatch = { originalHandleIdentify, originalSend };
        patchedSockets.set(socket, patch);

        // Fallback for GatewaySocket.send signatures used by older/newer clients.
        socket.send = function patchedSend(...args: unknown[]): void {
            const patched = patchIdentifyObject(args[0])
                || (args[0] === 2 && patchIdentifyObject({ op: 2, d: args[1] }));
            if (patched && !identifyLogged) {
                identifyLogged = true;
                logger.info("IDENTIFY patched via socket.send:", settings.store.platform);
            }
            return originalSend(...args);
        };

        // Discord builds the IDENTIFY payload here and sends it right after, so
        // mutating the returned object spoofs the connection without touching frames.
        if (originalHandleIdentify) {
            socket.handleIdentify = function patchedHandleIdentify(...args: unknown[]): unknown {
                const patchedArgs = args.some(arg => patchIdentifyObject(arg) || patchIdentifyData(arg));
                const result = originalHandleIdentify(...args);
                const patchedResult = patchIdentifyData(result);
                if ((patchedArgs || patchedResult) && !identifyLogged) {
                    identifyLogged = true;
                    logger.info("IDENTIFY patched via handleIdentify:", settings.store.platform);
                }
                return result;
            };
        }

        logger.info("Socket wrapped");
        return socket;
    };
}

function reconnectGateway(): void {
    const socket = realStore?.getSocket?.();
    // An explicit platform change can refresh an established session. Before
    // login, the next natural IDENTIFY will use the setting without a reconnect.
    if (!socket?.sessionId) return;
    socket.sessionId = null;
    socket.seq = null;
    const generation = pluginGeneration;
    socket.close(1000, "Platform changed");
    queueMicrotask(() => {
        if (pluginGeneration === generation) socket.connect?.();
    });
}

let submenuObserver: MutationObserver | null = null;
let submenuAlignmentFrame = 0;

function alignPlatformSubmenu(): void {
    const trigger = document.querySelector<HTMLElement>('#vc-platform-spoofer, [id$="-vc-platform-spoofer"]');
    const option = document.querySelector<HTMLElement>('#vc-platform-spoofer-windows, [id$="-vc-platform-spoofer-windows"]');
    const submenu = option?.closest<HTMLElement>("[role=menu]");
    if (!trigger || !submenu) return;

    submenu.style.translate = "";
    const offset = Math.round(trigger.getBoundingClientRect().bottom - submenu.getBoundingClientRect().bottom);
    submenu.style.translate = `0 ${offset}px`;
}

/**
 * Keeps the platform submenu aligned while the status menu is open, and only then.
 *
 * This used to observe the whole document for the lifetime of the plugin. Chat scrolling mutates
 * the DOM every frame, so every frame ran two attribute-suffix document queries (they cannot use
 * the id index): ~0.5 s of main-thread time per 35 s of scrolling. Now the menu render starts the
 * observer and it stops itself as soon as the menu is gone.
 */
function watchPlatformSubmenu(): void {
    if (submenuObserver) return;
    // The menu patch runs before the menu is in the DOM; only stop once it was shown and is gone.
    let menuSeen = false;
    submenuObserver = new MutationObserver(() => {
        if (submenuAlignmentFrame) return;
        submenuAlignmentFrame = requestAnimationFrame(() => {
            submenuAlignmentFrame = 0;
            const open = !!document.querySelector('#vc-platform-spoofer, [id$="-vc-platform-spoofer"]');
            if (!open) {
                if (menuSeen) stopWatchingPlatformSubmenu();
                return;
            }
            menuSeen = true;
            alignPlatformSubmenu();
        });
    });
    submenuObserver.observe(document.body, { childList: true, subtree: true });
    // Safety net: if the menu never showed up (render without mount), do not keep observing.
    const observer = submenuObserver;
    setTimeout(() => {
        if (!menuSeen && submenuObserver === observer) stopWatchingPlatformSubmenu();
    }, 10_000);
}

function stopWatchingPlatformSubmenu(): void {
    submenuObserver?.disconnect();
    submenuObserver = null;
    if (submenuAlignmentFrame) {
        cancelAnimationFrame(submenuAlignmentFrame);
        submenuAlignmentFrame = 0;
    }
}

// ── Settings ──

const settings = definePluginSettings({
    platform: {
        type: OptionType.SELECT,
        description: "The platform to appear as on Discord. Changing it briefly reconnects the gateway.",
        options: Object.entries(PLATFORMS).map(([value, { label }]) => ({
            value,
            label,
            default: value === "windows",
        })),
        onChange() {
            identifyLogged = false;
            reconnectGateway();
        },
    },
});
// ── Status picker integration ──

const statusMenuPatch: GlobalContextMenuPatchCallback = (navId, children) => {
    if (navId !== "set-status-submenu") return;
    const onlineGroup = findGroupChildrenByChildId("online", children);
    if (!onlineGroup) return;
    if (findGroupChildrenByChildId("idle", children) !== onlineGroup
        || findGroupChildrenByChildId("dnd", children) !== onlineGroup
        || findGroupChildrenByChildId("invisible", children) !== onlineGroup
        || onlineGroup.some(item => item?.props?.id === "vc-platform-spoofer")) {
        return;
    }

    // The menu is being rendered: align its submenu until it closes.
    watchPlatformSubmenu();
    const current = settings.store.platform as PlatformKey;
    onlineGroup.push(
        <Menu.MenuItem
            id="vc-platform-spoofer"
            key="vc-platform-spoofer"
            label={`Platform: ${PLATFORMS[current]?.label ?? current}`}
        >
            {(Object.entries(PLATFORMS) as Array<[PlatformKey, { label: string; }]>).map(([key, { label }]) => (
                <Menu.MenuRadioItem
                    checked={key === current}
                    group="vc-platform-spoofer"
                    id={`vc-platform-spoofer-${key}`}
                    key={key}
                    label={label}
                    action={() => {
                        settings.store.platform = key;
                    }}
                />
            ))}
        </Menu.MenuItem>
    );
};
// ── Fast connect ──

// Discord's /assets/fast-connect.js sends the first IDENTIFY on window._ws, packed with
// its own erlpack instance (requireModule returns a fresh object per call), so the page
// can't change that payload. Keeping window._ws null makes fast-connect.js skip its
// identify and GatewaySocket open a normal connection whose _doIdentify is patched below.
function blockFastConnect(): void {
    const pending = (window as unknown as { _ws?: { ws?: { close(code?: number): void; }; } | null; })._ws;
    try { pending?.ws?.close(1000); } catch { /* already closed */ }
    Object.defineProperty(window, "_ws", {
        configurable: true,
        get: () => null,
        set(value: { ws?: { close(code?: number): void; }; } | null) {
            try { value?.ws?.close(1000); } catch { /* already closed */ }
        },
    });
}

function unblockFastConnect(): void {
    const descriptor = Object.getOwnPropertyDescriptor(window, "_ws");
    if (descriptor?.get) delete (window as unknown as { _ws?: unknown; })._ws;
}

// ── Plugin ──

export default definePlugin({
    name: "PlatformSpoofer",
    description: "Spoof your Discord client platform (Desktop, Mobile, Web, Console). Requires Discord restart for guaranteed effect.",
    authors: [{ name: "Alex", id: 0n }],
    settings,

    // Run at Init — before fast-connect.js, and waitForStore fires when webpack loads the store.
    startAt: StartAt.Init,

    patches: [
        {
            // GatewaySocket: both _doIdentify and _doFastConnectIdentify build the payload here.
            find: "_doIdentify(){",
            replacement: {
                match: /let (\i)=this\.handleIdentify\(\);/g,
                replace: "$&$self.spoofIdentify($1);"
            }
        },
        {
            // Super properties: eS() feeds IDENTIFY, eN() is the base64 sent as X-Super-Properties
            // on every REST request. Spoofing only IDENTIFY gave one token two identities.
            find: "getSuperPropertiesBase64:()=>",
            replacement: {
                match: /(function \i\(\i\)\{(\i)=(\i)\((\i)=\{\.\.\.\4,\.\.\.\i\}\)\})function (\i)\(\)\{return \4\}function (\i)\(\)\{return \2\}/,
                replace: "$1function $5(){return $self.spoofSuperProperties($4)}function $6(){return $self.spoofSuperPropertiesBase64($4,$3)}"
            }
        }
    ],

    spoofIdentify(identity: unknown) {
        if (patchIdentifyData(identity) && !identifyLogged) {
            identifyLogged = true;
            logger.info("IDENTIFY patched via _doIdentify:", settings.store.platform);
        }
    },

    spoofSuperProperties(properties: Record<string, unknown>) {
        const copy = { ...properties };
        spoofProperties(copy);
        return copy;
    },

    spoofSuperPropertiesBase64(properties: Record<string, unknown>, encode: (value: Record<string, unknown>) => string) {
        return encode(this.spoofSuperProperties(properties));
    },

    start() {
        if ((settings.store.platform as string) === "horizon") {
            settings.store.platform = "android";
        }
        pluginGeneration++;
        const generation = pluginGeneration;
        blockFastConnect();
        addGlobalContextMenuPatch(statusMenuPatch);
        waitForStore("GatewayConnectionStore", (store: GatewayConnectionStoreType) => {
            if (pluginGeneration !== generation) return;
            patchGatewayStore(store);
            store.getSocket();
        });
    },

    stop() {
        pluginGeneration++;
        unblockFastConnect();
        removeGlobalContextMenuPatch(statusMenuPatch);
        stopWatchingPlatformSubmenu();
        if (realStore && originalGetSocket) {
            realStore.getSocket = originalGetSocket;
        }
        realStore = null;
        originalGetSocket = null;

        for (const [socket, patch] of patchedSockets) {
            if (patch.originalHandleIdentify) {
                socket.handleIdentify = patch.originalHandleIdentify;
            }
            socket.send = patch.originalSend;
        }
        patchedSockets.clear();
        identifyLogged = false;
    },
});
