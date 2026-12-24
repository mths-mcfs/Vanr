// `validate.run`: runs a check against a read-only copy of a work folder, in a sandbox of its own.
//
// The copy (the snapshot) leaves out the runner's file secrets (by path and by content), any `.git`, links
// that leave the folder and anything that is not a file, folder or link. It is hashed as mounted and again
// after the run. The check sees the snapshot read-only at `/work`, writes only to its own scratch folder and a
// private `/tmp`, starts with a clean environment, has no network and cannot open a Unix socket.
//
// This sandbox does not go through `srt` (sandbox.ts): `srt` is one per process, its network mode is shared
// with the live commands and it lets every Unix socket through for the harness. Here each run is its own
// bubblewrap invocation (`--unshare-all`, no user namespaces inside, a seccomp filter that refuses
// `socket(AF_UNIX)` and io_uring) or its own Seatbelt profile on macOS (deny by default).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PRODUCT } from "@vanr/product";
import { inside, RunnerError, real, realExisting } from "./access";
import { forceRemoveTree, openDirectorySafe, readBoundedFromFd } from "./code-mode/fs-safe";
import { which } from "./jobs";
import { killProcessTree } from "./process-tree";
import { maskBytes, maskSecrets } from "./secrets";
import {
  detectWindowsSandbox,
  type WindowsSandboxDeps,
  windowsValidatorSpawn,
  winToWslPath,
} from "./win-sandbox";

export const SNAPSHOT_MAX_FILES = 20_000;
export const SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
const OUTPUT_MAX = 256 * 1024;
const PIPE_GRACE_MS = 500;
const DEFAULT_TIMEOUT_MS = 120_000;
const BWRAP_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_BWRAP`;

export interface ValidatorStatus {
  state: "on" | "unavailable";
  engine: "bubblewrap" | "seatbelt" | null;
  reason: string | null;
}

export type ValidateAssertion =
  | { kind: "exit_code"; equals: number }
  | { kind: "stdout_includes"; text: string }
  | { kind: "stderr_includes"; text: string };

export interface ValidateRunInput {
  root: string;
  argv: string[];
  /** Where the run's snapshot and scratch live; never inside `root`. */
  workDir: string;
  /** The file targets of the runner's secrets (absolute, or relative to `root`). */
  secretPaths?: string[];
  /** `SecretStore.masks`: a file holding any form of a secret stays out of the snapshot. */
  secretMasks?: [string, string][];
  env?: Record<string, string>;
  assertions?: ValidateAssertion[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ExclusionReason =
  | "secret_path"
  | "secret_content"
  | "symlink_escapes_root"
  | "symlink_unresolved"
  | "special_file"
  | "vcs_metadata";

export interface SnapshotInfo {
  sha256: string;
  files: number;
  bytes: number;
  excluded: { path: string; reason: ExclusionReason }[];
  intact: boolean;
}

export interface ValidateRunResult {
  outcome: "passed" | "failed" | "timed_out" | "canceled";
  /** `false` when the sandbox or the check's executable never started: the exit code is not the check's. */
  started: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  assertions: (ValidateAssertion & { passed: boolean })[];
  snapshot: SnapshotInfo;
  durationMs: number;
}

interface Engine {
  status: ValidatorStatus;
  command(run: RunDirs, argv: string[], env: Record<string, string>, toolDirs: string[]): Spawnable;
}

interface RunDirs {
  snapshot: string;
  scratch: string;
  seccomp: string;
}

export interface Spawnable {
  file: string;
  args: string[];
  /** Opened just before the spawn, as fd 3 of the child. */
  fd3?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const PERL = "/usr/bin/perl";
/**
 * Runs inside the sandbox and starts the check. It writes `L` on fd 4, marks fd 4 close-on-exec (`F_SETFD` 2,
 * `FD_CLOEXEC` 1 on Linux and macOS, so no module loads) and execs the check: a check that started never holds
 * fd 4, so only the launcher can write there; a failed exec adds `F` and the errno. No `L` means the sandbox
 * itself never got that far. Perl starts on an empty environment (no `PERL*`, `LD_*` or `DYLD_*` reaches it):
 * the check's variables come as arguments and are set only for the exec.
 */
const LAUNCHER =
  'open(my $s, ">&=", 4) or exit 125; syswrite($s, "L"); fcntl($s, 2, 1); my $n = shift @ARGV; ' +
  "while ($n-- > 0) { my ($k, $v) = splice(@ARGV, 0, 2); $ENV{$k} = $v; } " +
  'exec { $ARGV[0] } @ARGV; syswrite($s, "F" . ($! + 0)); exit 127;';

/** The launcher's command, with every variable of the check passed as arguments. */
const launch = (vars: Record<string, string>, argv: string[]) => {
  const pairs = Object.entries(vars).flat();
  return [PERL, "-e", LAUNCHER, "--", String(pairs.length / 2), ...pairs, ...argv];
};

/**
 * Opens the validator of this environment: `unavailable` when no sandbox can start here. `trustedToolDirs` are
 * runner-chosen toolchain folders (outside `/usr`) mounted read-only in every run; never a per-request input.
 */
export async function openValidator(
  opts: {
    bwrapPath?: string | null;
    trustedToolDirs?: string[];
    platform?: NodeJS.Platform;
    win?: WindowsSandboxDeps;
  } = {},
): Promise<Validator> {
  const engine = pickEngine(opts);
  const toolDirs = (opts.trustedToolDirs ?? []).map((d) => realExisting(d));
  if (engine.status.state !== "on") return new Validator(engine, toolDirs);
  const validator = new Validator(engine, toolDirs);
  const probeRoot = mkdtempSync(join(tmpdir(), "vanr-validate-probe-"));
  try {
    mkdirSync(join(probeRoot, "src"));
    const r = await validator.run({
      root: join(probeRoot, "src"),
      argv: ["/bin/sh", "-c", "exit 0"],
      workDir: join(probeRoot, "work"),
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${r.exitCode}`);
    return validator;
  } catch (err) {
    return new Validator(
      {
        ...engine,
        status: {
          state: "unavailable",
          engine: null,
          reason: `The validation sandbox did not start: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
      toolDirs,
    );
  } finally {
    forceRemoveTree(probeRoot);
  }
}

export class Validator {
  constructor(
    private readonly engine: Engine,
    private readonly toolDirs: string[],
  ) {}

  status(): ValidatorStatus {
    return this.engine.status;
  }

  async run(input: ValidateRunInput): Promise<ValidateRunResult> {
    if (this.engine.status.state !== "on")
      throw new RunnerError("sandbox_not_ready", this.engine.status.reason ?? "No validation sandbox here");
    if (input.argv.length === 0) throw new RunnerError("bad_request", "Nothing to run");
    const masks = input.secretMasks ?? [];
    const root = realExisting(input.root);
    const workDir = real(input.workDir);
    if (inside(workDir, root) || inside(root, workDir))
      throw new RunnerError(
        "not_allowed",
        "The validation folder and the work folder must not contain each other",
      );
    const toolDirs = this.toolDirs;
    for (const d of toolDirs)
      if (inside(d, root) || inside(root, d) || inside(workDir, d))
        throw new RunnerError("not_allowed", `${d} would expose the work folder outside the snapshot`);
    const env = cleanEnv(input.env ?? {}, masks);
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const runDir = mkdtempSync(join(workDir, "validate-"));
    const dirs: RunDirs = {
      snapshot: join(runDir, "snapshot"),
      scratch: join(runDir, "scratch"),
      seccomp: join(runDir, "seccomp.bpf"),
    };
    const startedAt = Date.now();
    try {
      mkdirSync(dirs.scratch, { mode: 0o700 });
      const copy = takeSnapshot(root, dirs.snapshot, {
        secretPaths: input.secretPaths ?? [],
        secretMasks: masks,
      });
      if (this.engine.status.engine === "bubblewrap")
        writeFileSync(dirs.seccomp, seccompFilter(), { mode: 0o600 });
      const run = await execute(this.engine.command(dirs, input.argv, env, toolDirs), {
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: input.signal,
      });
      const stdout = maskSecrets(run.stdout, masks);
      const stderr = maskSecrets(run.stderr, masks);
      let intact: boolean;
      try {
        intact = hashTree(dirs.snapshot) === copy.sha256;
      } catch {
        intact = false;
      }
      const started = run.launch === "L";
      const exitCode = started ? run.exitCode : null;
      const wanted = input.assertions ?? [];
      const checks = wanted.some((a) => a.kind === "exit_code")
        ? wanted
        : [{ kind: "exit_code", equals: 0 } as const, ...wanted];
      const assertions = checks.map((a) => ({ ...a, passed: holds(a, exitCode, stdout, stderr) }));
      return {
        outcome:
          run.ended === "timeout"
            ? "timed_out"
            : run.ended === "canceled"
              ? "canceled"
              : started && intact && assertions.every((a) => a.passed)
                ? "passed"
                : "failed",
        started,
        exitCode,
        signal: run.signal,
        stdout,
        stderr,
        outputTruncated: run.truncated,
        assertions,
        snapshot: { ...copy, intact },
        durationMs: Date.now() - startedAt,
      };
    } finally {
      forceRemoveTree(runDir);
    }
  }
}

function holds(a: ValidateAssertion, exitCode: number | null, stdout: string, stderr: string): boolean {
  switch (a.kind) {
    case "exit_code":
      return exitCode === a.equals;
    case "stdout_includes":
      return stdout.includes(a.text);
    case "stderr_includes":
      return stderr.includes(a.text);
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function cleanEnv(given: Record<string, string>, masks: [string, string][]): Record<string, string> {
  for (const [k, v] of Object.entries(given)) {
    if (!ENV_NAME.test(k)) throw new RunnerError("bad_request", `Bad variable name: ${k}`);
    if (!maskBytes(Buffer.from(v), masks).equals(Buffer.from(v)))
      throw new RunnerError("not_allowed", `The variable ${k} holds a secret`);
  }
  return { LANG: "C.UTF-8", ...given };
}

function pickEngine(opts: {
  bwrapPath?: string | null;
  platform?: NodeJS.Platform;
  win?: WindowsSandboxDeps;
}): Engine {
  const unavailable = (reason: string): Engine => ({
    status: { state: "unavailable", engine: null, reason },
    command: () => {
      throw new RunnerError("sandbox_not_ready", reason);
    },
  });
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    const win = detectWindowsSandbox(opts.win);
    if (!win.available) return unavailable(win.reason ?? "Windows sandbox unavailable");
    return {
      status: { state: "on", engine: "bubblewrap", reason: null },
      command: (dirs, argv, env, toolDirs) => {
        const wslTools = toolDirs.map(winToWslPath);
        const vars: Record<string, string> = {
          PATH: ["/usr/local/bin", "/usr/bin", "/bin", ...wslTools].join(":"),
          HOME: "/scratch",
          TMPDIR: "/tmp",
          ...env,
        };
        const spawnable = windowsValidatorSpawn({
          env: win,
          snapshot: dirs.snapshot,
          scratch: dirs.scratch,
          seccomp: dirs.seccomp,
          toolDirs,
          innerArgs: launch(vars, argv),
        });
        return {
          file: spawnable.file,
          args: spawnable.args,
          env: {
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          },
        };
      },
    };
  }
  if (!existsSync(PERL)) return unavailable(`${PERL} is missing: it starts the check inside the sandbox`);
  if (platform === "linux") {
    const bwrap = opts.bwrapPath ?? process.env[BWRAP_ENV] ?? which("bwrap");
    if (!bwrap) return unavailable("Install bubblewrap (bwrap) to validate in a sandbox");
    if (!SECCOMP_ARCH[process.arch]) return unavailable(`No Unix-socket filter for ${process.arch}`);
    return {
      status: { state: "on", engine: "bubblewrap", reason: null },
      command: bwrapCommand(bwrap),
    };
  }
  if (platform === "darwin") {
    if (!existsSync(SANDBOX_EXEC)) return unavailable("sandbox-exec is missing");
    return {
      status: { state: "on", engine: "seatbelt", reason: null },
      command: seatbeltCommand,
    };
  }
  return unavailable(`No validation sandbox for ${platform} yet`);
}

const SYSTEM_DIRS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];
const SYSTEM_FILES = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
  "/etc/localtime",
];

const bwrapCommand =
  (bwrap: string) =>
  (dirs: RunDirs, argv: string[], env: Record<string, string>, toolDirs: string[]): Spawnable => {
    const args = [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--ro-bind",
      "/usr",
      "/usr",
    ];
    for (const d of SYSTEM_DIRS) {
      const st = lstatSync(d, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) args.push("--symlink", readlinkSync(d), d);
      else if (st?.isDirectory()) args.push("--ro-bind", d, d);
    }
    for (const f of SYSTEM_FILES) args.push("--ro-bind-try", f, f);
    for (const d of toolDirs) args.push("--ro-bind", d, d);
    args.push(
      "--ro-bind",
      dirs.snapshot,
      "/work",
      "--bind",
      dirs.scratch,
      "/scratch",
      "--tmpfs",
      "/tmp",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--remount-ro",
      "/",
      "--chdir",
      "/work",
      "--seccomp",
      "3",
    );
    const vars: Record<string, string> = {
      PATH: ["/usr/local/bin", "/usr/bin", "/bin", ...toolDirs].join(":"),
      HOME: "/scratch",
      TMPDIR: "/tmp",
      ...env,
    };
    return { file: bwrap, args: [...args, "--", ...launch(vars, argv)], fd3: dirs.seccomp };
  };

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

const sbString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function seatbeltCommand(
  dirs: RunDirs,
  argv: string[],
  env: Record<string, string>,
  toolDirs: string[],
): Spawnable {
  const snapshot = realpathSync(dirs.snapshot);
  const scratch = realpathSync(dirs.scratch);
  const readable = [
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library/Apple",
    "/Library/Perl",
    "/private/var/db/dyld",
    "/dev",
  ];
  const profile = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    `(allow file-read* ${[...readable, ...toolDirs, snapshot, scratch].map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    `(allow file-write* (subpath ${sbString(scratch)}) (literal "/dev/null"))`,
  ].join("\n");
  const vars: Record<string, string> = {
    PATH: ["/usr/local/bin", "/usr/bin", "/bin", ...toolDirs].join(":"),
    HOME: scratch,
    TMPDIR: scratch,
    ...env,
  };
  return {
    file: SANDBOX_EXEC,
    args: ["-p", profile, "/usr/bin/env", "-i", ...launch(vars, argv)],
    cwd: snapshot,
  };
}

export interface Ran {
  /** What the launcher wrote on fd 4. */
  launch: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  ended: "exit" | "timeout" | "canceled";
}

/**
 * Runs `cmd` in a process group of its own. A timeout or a cancel kills the whole group; once the direct child
 * exits, what is left of the group is killed too and the output pipes are closed after a short grace, so a
 * descendant holding them open cannot keep the run alive.
 */
export async function execute(
  cmd: Spawnable,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<Ran> {
  if (opts.signal?.aborted) throw new RunnerError("canceled", "Canceled");
  const fd3 = cmd.fd3 ? openSync(cmd.fd3, constants.O_RDONLY) : null;
  try {
    return await new Promise<Ran>((done, fail) => {
      const child = spawn(cmd.file, cmd.args, {
        stdio: ["ignore", "pipe", "pipe", fd3 ?? "ignore", "pipe"],
        env: cmd.env ?? {},
        ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
        detached: process.platform !== "win32",
      });
      let ended: Ran["ended"] = "exit";
      let truncated = false;
      let settled = false;
      const out = { stdout: "", stderr: "" };
      const collect = (key: "stdout" | "stderr") => (s: string) => {
        const room = OUTPUT_MAX - out[key].length;
        if (s.length > room) truncated = true;
        if (room > 0) out[key] += s.slice(0, room);
      };
      child.stdout?.setEncoding("utf8").on("data", collect("stdout"));
      child.stderr?.setEncoding("utf8").on("data", collect("stderr"));
      let launch = "";
      const status = child.stdio[4] as NodeJS.ReadableStream | null;
      status?.setEncoding("utf8");
      status?.on("data", (s: string) => {
        launch = (launch + s).slice(0, 16);
      });
      const killGroup = () => {
        if (!child.pid || !killProcessTree(child.pid, "SIGKILL")) {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      };
      const stop = (why: Ran["ended"]) => {
        if (ended === "exit") ended = why;
        killGroup();
      };
      const timer = setTimeout(() => stop("timeout"), opts.timeoutMs);
      const onAbort = () => stop("canceled");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        (status as { destroy?: () => void } | null)?.destroy?.();
        done({ launch, exitCode: code, signal, ...out, truncated, ended });
      };
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        fail(new RunnerError("sandbox_not_ready", err.message));
      });
      child.on("exit", (code, signal) => {
        killGroup();
        setTimeout(() => finish(code, signal), PIPE_GRACE_MS);
      });
      child.on("close", (code, signal) => finish(code, signal));
    });
  } finally {
    if (fd3 !== null) closeSync(fd3);
  }
}

// Classic BPF over `struct seccomp_data` (nr at 0, arch at 4, args[0] low half at 16 on little endian).
const AUDIT_ARCH = { x64: 0xc000003e, arm64: 0xc00000b7 } as const;
const SECCOMP_ARCH: Record<string, { arch: number; socket: number; x32: boolean } | undefined> = {
  x64: { arch: AUDIT_ARCH.x64, socket: 41, x32: true },
  arm64: { arch: AUDIT_ARCH.arm64, socket: 198, x32: false },
};
const IO_URING = [425, 426, 427];
const AF_UNIX = 1;
const RET_ALLOW = 0x7fff0000;
const RET_EPERM = 0x00050001;
const RET_KILL = 0x80000000;
const LD_ABS_W = 0x20;
const JEQ = 0x15;
const JGE = 0x35;
const RET = 0x06;

/**
 * The filter bubblewrap installs before the check runs: another architecture's calls kill the process
 * (no i386 `socketcall` around the rule), x32 calls and io_uring fail (io_uring can open a socket without
 * `socket()`), and `socket(AF_UNIX, ...)` fails with EPERM. `socketpair` stays: its two ends reach nothing
 * outside, and the runtimes use it to start their own children.
 */
export function seccompFilter(arch: string = process.arch): Buffer {
  const a = SECCOMP_ARCH[arch];
  if (!a) throw new RunnerError("sandbox_not_ready", `No Unix-socket filter for ${arch}`);
  type Ins = { code: number; k: number; jt?: string; jf?: string; label?: string };
  const prog: Ins[] = [
    { code: LD_ABS_W, k: 4 },
    { code: JEQ, k: a.arch, jf: "kill" },
    { code: LD_ABS_W, k: 0 },
    ...(a.x32 ? [{ code: JGE, k: 0x40000000, jt: "deny" }] : []),
    { code: JEQ, k: a.socket, jt: "socket" },
    ...IO_URING.map((nr) => ({ code: JEQ, k: nr, jt: "deny" })),
    { code: RET, k: RET_ALLOW },
    { code: LD_ABS_W, k: 16, label: "socket" },
    { code: JEQ, k: AF_UNIX, jt: "deny" },
    { code: RET, k: RET_ALLOW },
    { code: RET, k: RET_EPERM, label: "deny" },
    { code: RET, k: RET_KILL, label: "kill" },
  ];
  const at = new Map(prog.flatMap((ins, i) => (ins.label ? [[ins.label, i] as const] : [])));
  const jump = (i: number, label?: string) => (label ? (at.get(label) as number) - i - 1 : 0);
  const out = Buffer.alloc(prog.length * 8);
  prog.forEach((ins, i) => {
    out.writeUInt16LE(ins.code, i * 8);
    out.writeUInt8(jump(i, ins.jt), i * 8 + 2);
    out.writeUInt8(jump(i, ins.jf), i * 8 + 3);
    out.writeUInt32LE(ins.k >>> 0, i * 8 + 4);
  });
  return out;
}

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/** Times a snapshot is retaken from a clean copy when an entry vanishes while it is taken. */
export const SNAPSHOT_ATTEMPTS = 5;

/** An entry listed and then gone before it was read: the snapshot is retaken, or fails with `error`. */
class Vanished extends Error {
  constructor(readonly error: RunnerError) {
    super(error.message);
  }
}

let beforeSnapshotEntryForTests: ((rel: string) => void) | null = null;

/** Test-only: runs `hook` before each entry the snapshot reads, to change the tree mid-copy. */
export function withSnapshotEntryHookForTests<T>(hook: (rel: string) => void, fn: () => T): T {
  const prev = beforeSnapshotEntryForTests;
  beforeSnapshotEntryForTests = hook;
  try {
    return fn();
  } finally {
    beforeSnapshotEntryForTests = prev;
  }
}

/**
 * Copies `root` into `dest` through verified folder descriptors (a folder swapped for a link while it is read
 * fails the copy rather than leaving the root), then makes the copy read-only. An entry that vanishes while the
 * copy is taken (a staging's promote in the same folder moves its temporary files away) restarts the copy from a
 * clean `dest`, so the snapshot is one complete pass over the tree; after `SNAPSHOT_ATTEMPTS` passes the copy
 * fails with `not_allowed`.
 */
export function takeSnapshot(
  source: string,
  dest: string,
  opts: { secretPaths: string[]; secretMasks: [string, string][] },
): Omit<SnapshotInfo, "intact"> {
  const root = realExisting(source);
  const secrets = new Set<string>();
  for (const p of opts.secretPaths) {
    const raw = isAbsolute(p) ? p : `${root}/${p}`;
    secrets.add(resolve(raw));
    try {
      secrets.add(real(raw));
    } catch {
      // A broken link at the target: the walk sees the link itself, which never leaves the root.
    }
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return copyTree(root, dest, secrets, opts.secretMasks);
    } catch (err) {
      if (!(err instanceof Vanished)) throw err;
      forceRemoveTree(dest);
      if (attempt >= SNAPSHOT_ATTEMPTS) throw err.error;
    }
  }
}

function copyTree(
  root: string,
  dest: string,
  secrets: Set<string>,
  masks: [string, string][],
): Omit<SnapshotInfo, "intact"> {
  const excluded: SnapshotInfo["excluded"] = [];
  const dirs: string[] = [];
  let files = 0;
  let bytes = 0;
  const count = (size: number) => {
    files++;
    bytes += size;
    if (files > SNAPSHOT_MAX_FILES || bytes > SNAPSHOT_MAX_BYTES)
      throw new RunnerError("too_large", "The work folder is too large to validate");
  };

  const walk = (srcDir: string, outDir: string) => {
    const relDir = relative(root, srcDir) || ".";
    let opened: ReturnType<typeof openDirectorySafe>;
    try {
      opened = openDirectorySafe(root, srcDir, relDir);
    } catch (err) {
      if (srcDir !== root && err instanceof RunnerError && err.code === "not_found")
        throw new Vanished(new RunnerError("not_allowed", `Could not read ${relDir} for the snapshot`));
      throw err;
    }
    try {
      mkdirSync(outDir, { mode: 0o700 });
      dirs.push(outDir);
      let entries: Dirent[];
      try {
        entries = readdirSync(opened.anchor, { withFileTypes: true });
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT")
          throw new Vanished(new RunnerError("not_allowed", `Could not read ${relDir} for the snapshot`));
        throw err;
      }
      entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
      for (const e of entries) {
        const src = join(opened.openedPath, e.name);
        const rel = relative(root, src);
        const out = join(outDir, e.name);
        beforeSnapshotEntryForTests?.(rel);
        if (secrets.has(src)) {
          excluded.push({ path: rel, reason: "secret_path" });
        } else if (e.isDirectory()) {
          if (e.name === ".git") excluded.push({ path: rel, reason: "vcs_metadata" });
          else walk(src, out);
        } else if (e.isSymbolicLink()) {
          let target: string | null;
          try {
            target = realpathSync(src);
          } catch {
            target = null;
          }
          if (target === null) excluded.push({ path: rel, reason: "symlink_unresolved" });
          else if (!inside(target, root) || secrets.has(target))
            excluded.push({ path: rel, reason: "symlink_escapes_root" });
          else {
            symlinkSync(relative(opened.openedPath, target) || ".", out);
            count(0);
          }
        } else if (e.isFile()) {
          const content = readFileAt(join(opened.anchor, e.name), rel);
          if (content === null) excluded.push({ path: rel, reason: "special_file" });
          else if (!maskBytes(content.bytes, masks).equals(content.bytes))
            excluded.push({ path: rel, reason: "secret_content" });
          else {
            count(content.bytes.byteLength);
            writeFileSync(out, content.bytes, { mode: content.executable ? 0o500 : 0o400 });
          }
        } else {
          excluded.push({ path: rel, reason: "special_file" });
        }
      }
    } finally {
      closeSync(opened.fd);
    }
  };
  walk(root, dest);
  for (const d of dirs.reverse()) chmodSync(d, 0o500);
  return { sha256: hashTree(dest), files, bytes, excluded };
}

/** The file's bytes; `null` for a special file or a link put in its place. A file gone since its listing throws `Vanished`. */
function readFileAt(path: string, rel: string): { bytes: Buffer; executable: boolean } | null {
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP") return null;
    const error = new RunnerError("not_allowed", `Could not read ${rel} for the snapshot`);
    if (code === "ENOENT") throw new Vanished(error);
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const { bytes, truncated } = readBoundedFromFd(fd, SNAPSHOT_MAX_BYTES);
    if (truncated) throw new RunnerError("too_large", `${rel} is too large to validate`);
    return { bytes, executable: (st.mode & 0o111) !== 0 };
  } finally {
    closeSync(fd);
  }
}

/** SHA-256 over the tree as mounted: each entry's kind, path, executable bit and content or link target. */
export function hashTree(dir: string): string {
  const h = createHash("sha256");
  const walk = (abs: string, rel: string) => {
    const names = readdirSync(abs).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    for (const name of names) {
      const p = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(p);
      if (st.isDirectory()) {
        h.update(`D\0${r}\n`);
        walk(p, r);
      } else if (st.isSymbolicLink()) {
        h.update(`L\0${r}\0${readlinkSync(p)}\n`);
      } else if (st.isFile()) {
        const sum = createHash("sha256").update(readFileSync(p)).digest("hex");
        h.update(`F\0${r}\0${st.mode & 0o111 ? "x" : "-"}\0${sum}\n`);
      } else {
        h.update(`S\0${r}\n`);
      }
    }
  };
  walk(dir, "");
  return h.digest("hex");
}
