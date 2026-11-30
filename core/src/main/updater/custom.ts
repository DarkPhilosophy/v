/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    embeddedUserPluginFiles,
    materializeUserPluginsTree,
    restoreManagedEmbeddedUserPlugins
} from "@main/userPluginManager/buildSources";
import { registerUserPluginManagerIpcHandlers } from "@main/userPluginManager/ipc";
import { DATA_DIR } from "@main/utils/constants";
import { readManagerState, type UserPluginManagerBuildStage } from "@shared/userPluginManager";
import { execFile as cpExecFile } from "child_process";
import { cp, mkdir, mkdtemp, rm } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
import { promisify } from "util";

import gitHash from "~git-hash";

import type { Updater } from ".";
import {
    type ForgeSelection,
    generateEmbeddedSeeds,
    packageRuntimeAsar,
    readForgeSelection,
    readSeries,
    removeExcludedPlugins,
    userpluginInventory,
    verifyUserpluginBundle
} from "./customBuild";

const CUSTOM_REPO = "https://github.com/DarkPhilosophy/v";
const UPSTREAM_REPO = process.env.VENCORD_UPSTREAM || "https://github.com/Vendicated/Vencord.git";
// Replace the runtime we are running from, including when Forge installed it beside Discord's data.
const RUNTIME_ASAR = __dirname.includes(".asar")
    ? __dirname.slice(0, __dirname.lastIndexOf(".asar") + ".asar".length)
    : join(homedir(), ".config", "Vencord", "app.asar");
const RUNTIME_DIR = dirname(RUNTIME_ASAR);

const execFile = promisify(cpExecFile);
const isFlatpak = process.platform === "linux" && !!process.env.FLATPAK_ID;

if (process.platform === "darwin") process.env.PATH = `/usr/local/bin:${process.env.PATH}`;

async function run(command: string, args: string[], cwd?: string, env?: Record<string, string>) {
    const opts = {
        ...(cwd ? { cwd } : {}),
        ...(env ? { env: { ...process.env, ...env } } : {})
    };
    if (isFlatpak) {
        const envArgs = Object.entries(env ?? {}).map(([name, value]) => `--env=${name}=${value}`);
        return execFile("flatpak-spawn", ["--host", ...envArgs, command, ...args], cwd ? { cwd } : {});
    }
    // Windows package managers are .cmd shims, which Node only spawns through a shell
    // (CVE-2024-27980). Arguments here are fixed words and paths without quotes.
    if (process.platform === "win32" && (command === "pnpm" || command === "npm"))
        return execFile(`${command}.cmd`, args.map(arg => /[\s"]/.test(arg) ? `"${arg}"` : arg), { ...opts, shell: true });
    return execFile(command, args, opts);
}

async function getRepo() {
    return CUSTOM_REPO;
}

async function resolveRemoteHash(repo: string, ref: string) {
    const { stdout } = await run("git", ["ls-remote", repo, ref]);
    const hash = stdout.trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/i.test(hash))
        throw new Error(`Could not resolve ${ref} from ${repo}`);
    return hash;
}

async function resolveBuildInputs() {
    const [upstreamHash, overlayHash] = await Promise.all([
        resolveRemoteHash(UPSTREAM_REPO, "HEAD"),
        resolveRemoteHash(CUSTOM_REPO, "refs/heads/main")
    ]);
    return {
        upstreamHash,
        overlayHash,
        buildHash: `${upstreamHash.slice(0, 12)}.${overlayHash.slice(0, 12)}`
    };
}

async function calculateGitChanges() {
    const { buildHash, overlayHash } = await resolveBuildInputs();
    if (gitHash === buildHash) return [];
    return [{
        hash: overlayHash.slice(0, 7),
        author: "Vencord",
        message: "Custom build update available"
    }];
}

async function fetchUpdate() {
    // The tray calls this without first listing updates. Do not rebuild an up-to-date runtime.
    const { buildHash } = await resolveBuildInputs();
    return gitHash !== buildHash;
}

async function fetchOverlay(overlayHash: string, destination: string) {
    // git instead of curl + tar: both are absent on stock Windows, git is required anyway.
    await run("git", ["init", "-q", destination]);
    await run("git", ["fetch", "-q", "--depth", "1", CUSTOM_REPO, overlayHash], destination);
    await run("git", ["checkout", "-q", "--detach", "FETCH_HEAD"], destination);
}

async function copyOverlay(overlay: string, source: string, selection: ForgeSelection, userpluginsRoot?: string) {
    await cp(join(overlay, "core", "src"), join(source, "src"), { recursive: true });
    // Forge exclusions still apply; plugins from the manager are materialized afterwards.
    await removeExcludedPlugins(join(source, "src", "userplugins"), selection);
    if (userpluginsRoot) await materializeUserPluginsTree(source, userpluginsRoot);
    await cp(join(overlay, "patches"), join(source, "custom-patches"), { recursive: true });
}

async function restoreInstalledUserPlugins(source: string) {
    const state = await readManagerState(join(DATA_DIR, "userPluginManager", "state.json"));
    const managedDestinations = state.sources.flatMap(managedSource =>
        managedSource.entries.map(entry => entry.destination)
    );
    if (managedDestinations.length === 0) return;

    await restoreManagedEmbeddedUserPlugins(
        join(source, "src", "userplugins"),
        managedDestinations,
        embeddedUserPluginFiles
    );
}

async function applyOverlay(source: string, selection: ForgeSelection) {
    for (const patch of await readSeries(join(source, "custom-patches"), selection))
        await run("git", ["apply", join(source, "custom-patches", patch)], source);
}

async function build(userpluginsRoot?: string, report?: (stage: UserPluginManagerBuildStage) => void) {
    await mkdir(RUNTIME_DIR, { recursive: true });
    const work = await mkdtemp(join(RUNTIME_DIR, ".update-"));
    const overlay = join(work, "overlay");
    const source = join(work, "vencord");
    try {
        const { upstreamHash, overlayHash, buildHash } = await resolveBuildInputs();
        await fetchOverlay(overlayHash, overlay);
        const selection = await readForgeSelection(RUNTIME_DIR, overlay);
        await run("git", ["init", source]);
        await run("git", ["remote", "add", "origin", UPSTREAM_REPO], source);
        await run("git", ["fetch", "--depth", "1", "origin", upstreamHash], source);
        await run("git", ["checkout", "--detach", "FETCH_HEAD"], source);
        await copyOverlay(overlay, source, selection, userpluginsRoot);
        if (!userpluginsRoot) await restoreInstalledUserPlugins(source);
        const inventory = await userpluginInventory(join(source, "src", "userplugins"));
        await applyOverlay(source, selection);
        await run("pnpm", ["install", "--frozen-lockfile"], source);
        await generateEmbeddedSeeds(
            join(source, "src", "userplugins"),
            join(source, "src", "main", "userPluginManager", "embeddedSeeds.generated.ts")
        );
        await run("pnpm", ["exec", "tsc", "--noEmit"], source);
        const args = ["scripts/build/build.mjs"];
        if (IS_DEV) args.push("--dev");
        report?.("building");
        await run("node", args, source, { VENCORD_HASH: buildHash });
        await verifyUserpluginBundle(inventory, join(source, "dist", "renderer.js"), join(source, "dist", "renderer.js.map"));
        report?.("installing");
        await packageRuntimeAsar(join(source, "dist"), RUNTIME_ASAR);
        return true;
    } finally {
        await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(error =>
            console.warn("[Vencord] Failed to clean User Plugin Manager update workspace", error)
        );
    }
}

registerUserPluginManagerIpcHandlers(build);

export default {
    getRepo,
    listUpdates: calculateGitChanges,
    fetchUpdate,
    applyUpdate: () => build()
} satisfies Updater;
