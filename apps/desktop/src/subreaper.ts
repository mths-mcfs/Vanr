// Linux child-subreaper launcher for Vanr Desktop's embedded runner supervisor.
// Runs inside a tiny dedicated Bun helper child (leaving the desktop / test process untouched)
// that enables `PR_SET_CHILD_SUBREAPER` before spawning the runner, guaranteeing that detached
// (`setsid`) runner jobs and their grandchildren reparent directly to this helper instead of PID 1
// and are completely terminated + reaped before the helper exits on either graceful stop OR
// unexpected runner exit.

export const SUPERVISOR_TREE_ID_ENV = "VANR_SUPERVISOR_TREE_ID";
export const SUBREAPER_GRACE_MS_ENV = "VANR_SUBREAPER_GRACE_MS";

/**
 * Self-contained Bun script executed via `bun -e <script> -- <execPath> <args...>` on Linux.
 * Kept inline as a string constant so it bundles inside `Resources/app/bun/index.js` without any
 * extra packaged file lookup or external path dependency.
 */
export const LINUX_SUBREAPER_SCRIPT = `
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;
const POLL_MS = 15;
const HARD_KILL_CAP_MS = 2000;

const targetExec = process.argv[1];
const targetArgs = process.argv.slice(2);
if (!targetExec) process.exit(1);

const treeId = process.env.${SUPERVISOR_TREE_ID_ENV} || "";
const rawGrace = Number(process.env.${SUBREAPER_GRACE_MS_ENV} || "3500");
const graceMs = Number.isFinite(rawGrace) ? Math.max(20, Math.floor(rawGrace)) : 3500;
const myUid = typeof process.getuid === "function" ? process.getuid() : -1;

const childEnv = { ...process.env };
delete childEnv.${SUBREAPER_GRACE_MS_ENV};

let waitpidFn = null;
const statusBuf = Buffer.alloc(4);
for (const libName of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]) {
  try {
    const lib = dlopen(libName, {
      prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    lib.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n);
    waitpidFn = lib.symbols.waitpid;
    break;
  } catch {
    // Try next libc name.
  }
}

function readSelfPgid() {
  try {
    const raw = readFileSync("/proc/self/stat", "utf8");
    const idx = raw.lastIndexOf(")");
    if (idx < 0) return process.pid;
    const parts = raw.slice(idx + 2).trim().split(/\\s+/);
    const pg = Number(parts[2]);
    return Number.isInteger(pg) && pg > 1 ? pg : process.pid;
  } catch {
    return process.pid;
  }
}

const selfPgid = readSelfPgid();

function reapZombies() {
  if (!waitpidFn) return;
  try {
    while (waitpidFn(-1, statusBuf, WNOHANG) > 0) {
      // Continue reaping until no zombies remain.
    }
  } catch {
    // Best effort.
  }
}

function hasTreeIdEnv(pid) {
  if (!treeId) return false;
  try {
    if (myUid >= 0) {
      const st = statSync("/proc/" + pid);
      if (st.uid !== myUid) return false;
    }
    const envRaw = readFileSync("/proc/" + pid + "/environ", "utf8");
    const needle = "${SUPERVISOR_TREE_ID_ENV}=" + treeId;
    return envRaw.startsWith(needle + "\\0") || envRaw.includes("\\0" + needle + "\\0") || envRaw.endsWith("\\0" + needle);
  } catch {
    return false;
  }
}

function collectDescendants(runnerPid, runnerPgid) {
  const rows = [];
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return { pids: new Set(), groups: new Set() };
  }

  for (const entry of entries) {
    if (!/^\\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid) continue;
    try {
      const raw = readFileSync("/proc/" + entry + "/stat", "utf8");
      const closeParen = raw.lastIndexOf(")");
      if (closeParen < 0) continue;
      const fields = raw.slice(closeParen + 2).trim().split(/\\s+/);
      const state = fields[0];
      const ppid = Number(fields[1]);
      const pgrp = Number(fields[2]);
      if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) continue;
      rows.push({ pid, ppid, pgrp, zombie: state === "Z" });
    } catch {
      // Exited while scanning.
    }
  }

  const childrenByParent = new Map();
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const pids = new Set();
  const groups = new Set();
  const queue = [process.pid];
  if (runnerPid > 1) queue.push(runnerPid);

  for (const row of rows) {
    if (row.zombie) continue;
    if (runnerPgid > 1 && runnerPgid !== selfPgid && row.pgrp === runnerPgid) {
      pids.add(row.pid);
      groups.add(row.pgrp);
      queue.push(row.pid);
      continue;
    }
    if (hasTreeIdEnv(row.pid)) {
      pids.add(row.pid);
      if (row.pgrp > 1 && row.pgrp !== selfPgid && row.pgrp !== process.pid) {
        groups.add(row.pgrp);
      }
      queue.push(row.pid);
    }
  }

  const visited = new Set();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined || visited.has(cur)) continue;
    visited.add(cur);
    for (const childRow of childrenByParent.get(cur) || []) {
      if (childRow.pid <= 1 || childRow.pid === process.pid) continue;
      if (!childRow.zombie) {
        pids.add(childRow.pid);
        if (childRow.pgrp > 1 && childRow.pgrp !== selfPgid && childRow.pgrp !== process.pid) {
          groups.add(childRow.pgrp);
        }
      }
      queue.push(childRow.pid);
    }
  }

  if (runnerPgid > 1 && runnerPgid !== selfPgid && runnerPgid !== process.pid) {
    try {
      process.kill(-runnerPgid, 0);
      groups.add(runnerPgid);
    } catch {
      // Group already gone.
    }
  }

  return { pids, groups };
}

function signalSet(pids, groups, sig) {
  for (const pgid of groups) {
    if (pgid <= 1 || pgid === selfPgid || pgid === process.pid) continue;
    try { process.kill(-pgid, sig); } catch {}
  }
  for (const pid of pids) {
    if (pid <= 1 || pid === process.pid) continue;
    try { process.kill(pid, sig); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let runner = null;
let runnerPid = 0;
let runnerPgid = 0;
let runnerExited = false;
let runnerExitCode = null;
let runnerExitSignal = null;
let stopSignal = null;
let shuttingDown = false;
let resolveRunnerExit = null;
const runnerExitPromise = new Promise((r) => { resolveRunnerExit = r; });

async function finishAndExit(code, signal, alreadyEscalated = false) {
  reapZombies();
  let tree = collectDescendants(runnerPid, runnerPgid);
  if (tree.pids.size > 0 || tree.groups.size > 0) {
    if (!alreadyEscalated) {
      signalSet(tree.pids, tree.groups, "SIGTERM");
      const graceEnd = Date.now() + graceMs;
      while (Date.now() < graceEnd) {
        reapZombies();
        tree = collectDescendants(runnerPid, runnerPgid);
        if (tree.pids.size === 0 && tree.groups.size === 0) break;
        await sleep(POLL_MS);
      }
    }
    if (tree.pids.size > 0 || tree.groups.size > 0) {
      const killEnd = Date.now() + HARD_KILL_CAP_MS;
      while (Date.now() < killEnd) {
        signalSet(tree.pids, tree.groups, "SIGKILL");
        reapZombies();
        await sleep(POLL_MS);
        reapZombies();
        tree = collectDescendants(runnerPid, runnerPgid);
        if (tree.pids.size === 0 && tree.groups.size === 0) break;
      }
    }
  }
  reapZombies();

  if (code === null && signal) {
    try {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    } catch {
      process.exit(128);
    }
  }
  process.exit(code ?? 0);
}

async function beginParentStop(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!runner) {
    process.exit(0);
  }
  const initialTree = collectDescendants(runnerPid, runnerPgid);
  signalSet(initialTree.pids, initialTree.groups, "SIGTERM");
  if (!runnerExited && runnerPid > 1) {
    try { process.kill(-runnerPgid, "SIGTERM"); } catch {}
    try { runner.kill("SIGTERM"); } catch {}
  }

  const graceEnd = Date.now() + graceMs;
  while (!runnerExited && Date.now() < graceEnd) {
    await Promise.race([runnerExitPromise, sleep(POLL_MS)]);
  }
  let escalated = false;
  if (!runnerExited) {
    escalated = true;
    const stuckTree = collectDescendants(runnerPid, runnerPgid);
    signalSet(stuckTree.pids, stuckTree.groups, "SIGKILL");
    if (runnerPid > 1) {
      try { process.kill(-runnerPgid, "SIGKILL"); } catch {}
      try { runner.kill("SIGKILL"); } catch {}
    }
    await Promise.race([runnerExitPromise, sleep(HARD_KILL_CAP_MS)]);
  }

  await finishAndExit(runnerExitCode, runnerExitSignal ?? sig, escalated);
}

const onSignal = (sig) => {
  stopSignal = sig;
  if (runner) {
    void beginParentStop(sig);
  } else {
    process.exit(0);
  }
};

process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);

runner = spawn(targetExec, targetArgs, {
  env: childEnv,
  stdio: ["ignore", "inherit", "inherit"],
  detached: true,
});
runnerPid = runner.pid ?? 0;
runnerPgid = runnerPid;

runner.once("error", (err) => {
  console.error(err?.message ?? String(err));
  runnerExited = true;
  runnerExitCode = 1;
  runnerExitSignal = null;
  resolveRunnerExit?.();
  if (!shuttingDown) {
    shuttingDown = true;
    void finishAndExit(1, null);
  }
});

runner.once("exit", (code, signal) => {
  runnerExited = true;
  runnerExitCode = code;
  runnerExitSignal = signal;
  resolveRunnerExit?.();
  if (!shuttingDown) {
    shuttingDown = true;
    void finishAndExit(code, signal);
  }
});

if (stopSignal) {
  void beginParentStop(stopSignal);
}
`.trim();
