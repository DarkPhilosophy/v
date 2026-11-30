#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
python3 - "$ROOT/patches/update.patch" <<'PY'
from pathlib import Path
import subprocess
import sys

patch = Path(sys.argv[1]).read_text(encoding="utf-8")
index_diff = patch.split(
    "diff --git a/src/main/updater/index.ts b/src/main/updater/index.ts\n", 1
)[1].split("\ndiff --git ", 1)[0]

# Execute the actual patched dispatch expression and upstream IPC registrations;
# stand-ins identify which backend received each operation without using the network.
lines = index_diff.splitlines()
registration = [line[1:] for line in lines if line.startswith(" ipcMain.handle(")]
old_selector = next(line[1:] for line in lines if line.startswith("-const updater "))
new_selector = next(line[1:] for line in lines if line.startswith("+const updater "))
program = """
const assert = require('node:assert/strict');
const [selector, checks, ...registrations] = process.argv.slice(1);
const dispatch = new Function('IS_UPDATER_DISABLED', 'IS_STANDALONE', 'require', 'NoopUpdater', 'ipcMain', 'IpcEvents', 'serializeErrors',
    `${selector.replace(' as Updater', '')}\n${registrations.join('\\n')}\nreturn updater;`);
const noop = { getRepo: () => '', listUpdates: () => [] };
const custom = { getRepo: () => 'custom', listUpdates: () => ['available'] };
const stock = { getRepo: () => 'stock', listUpdates: () => [] };
for (const [disabled, standalone, expected] of JSON.parse(checks)) {
    const handlers = {};
    const ipcMain = { handle: (event, value) => handlers[event] = value };
    const IpcEvents = { UPDATER_GET_REPO: 'repo', UPDATER_LIST_UPDATES: 'updates' };
    const backend = dispatch(disabled, standalone, id => ({ default: id === './custom' ? custom : stock }), noop, ipcMain, IpcEvents, fn => fn);
    assert.equal(backend.getRepo(), expected);
    assert.equal(handlers.repo(), expected);
    assert.deepEqual(handlers.updates(), expected === 'custom' ? ['available'] : []);
}
"""
subprocess.run(["node", "-e", program, new_selector, '[[false,true,"custom"],[false,false,"custom"],[true,true,""]]', *registration], check=True)
subprocess.run(["node", "-e", program, old_selector, '[[false,true,"stock"],[false,false,"stock"]]', *registration], check=True)
print("custom updater check routing passed")
PY
