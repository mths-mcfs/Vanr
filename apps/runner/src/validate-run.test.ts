import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RunnerError } from "./access";
import { forceRemoveTree } from "./code-mode/fs-safe";
import { which } from "./jobs";
import { defaultPolicyContext, fsPolicy } from "./sandbox";
import { realSandbox } from "./testing/sandbox";
import {
  execute,
  openValidator,
  SNAPSHOT_ATTEMPTS,
  seccompFilter,
  takeSnapshot,
  type ValidateRunInput,
  withSnapshotEntryHookForTests,
} from "./validate-run";

setDefaultTimeout(30_000);

const base = mkdtempSync(join(tmpdir(), "vanr-i253a5-validate-"));
afterAll(() => forceRemoveTree(base));
let n = 0;
const fresh = (name: string) => {
  const d = join(base, `${name}-${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const SECRET = "sk_live_I253A5_DO_NOT_LEAK_0123456789";
const masks: [string, string][] = [[SECRET, "[secret API_KEY]"]];

/** A work folder after a stopped job: the secret file is still at its target, and a copy of it elsewhere. */
function workFolder(): string {
  const root = fresh("root");
  writeFileSync(join(root, "a.txt"), "original\n");
  mkdirSync(join(root, "src/deep"), { recursive: true });
  writeFileSync(join(root, "src/deep/b.txt"), "nested\n");
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
  mkdirSync(join(root, ".secrets"));
  writeFileSync(join(root, ".secrets/api.key"), SECRET, { mode: 0o600 });
  writeFileSync(join(root, "leftover.env"), `API_KEY=${SECRET}\n`);
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/config"), `[remote "origin"]\n\turl = https://x:${SECRET}@example.com/r\n`);
  symlinkSync("a.txt", join(root, "inner-link"));
  writeFileSync(join(base, "outside.txt"), "outside");
  symlinkSync(join(base, "outside.txt"), join(root, "outer-link"));
  symlinkSync(".secrets/api.key", join(root, "secret-link"));
  spawnSync("mkfifo", [join(root, "pipe")]);
  return root;
}

const snapshotOpts = { secretPaths: [".secrets/api.key"], secretMasks: masks };

// The filter is checked by running it: a classic BPF interpreter over a made-up `seccomp_data`.
function runFilter(prog: Buffer, data: { nr: number; arch: number; arg0?: number }): number {
  const mem = Buffer.alloc(64);
  mem.writeInt32LE(data.nr, 0);
  mem.writeUInt32LE(data.arch >>> 0, 4);
  mem.writeUInt32LE((data.arg0 ?? 0) >>> 0, 16);
  let acc = 0;
  for (let pc = 0; pc < prog.length / 8; pc++) {
    const code = prog.readUInt16LE(pc * 8);
    const jt = prog.readUInt8(pc * 8 + 2);
    const jf = prog.readUInt8(pc * 8 + 3);
    const k = prog.readUInt32LE(pc * 8 + 4);
    if (code === 0x20) acc = mem.readUInt32LE(k);
    else if (code === 0x15) pc += acc === k ? jt : jf;
    else if (code === 0x35) pc += acc >>> 0 >= k ? jt : jf;
    else if (code === 0x06) return k;
    else throw new Error(`unknown opcode ${code}`);
  }
  throw new Error("fell off the program");
}

describe("seccomp filter", () => {
  const ALLOW = 0x7fff0000;
  const EPERM = 0x00050001;
  const KILL = 0x80000000;
  for (const [arch, audit, socket, read] of [
    ["x64", 0xc000003e, 41, 0],
    ["arm64", 0xc00000b7, 198, 63],
  ] as const) {
    test(`${arch}: Unix sockets and io_uring fail, other sockets and calls pass, another ABI is killed`, () => {
      const prog = seccompFilter(arch);
      expect(runFilter(prog, { nr: socket, arch: audit, arg0: 1 })).toBe(EPERM);
      expect(runFilter(prog, { nr: socket, arch: audit, arg0: 2 })).toBe(ALLOW);
      expect(runFilter(prog, { nr: read, arch: audit })).toBe(ALLOW);
      for (const nr of [425, 426, 427]) expect(runFilter(prog, { nr, arch: audit })).toBe(EPERM);
      expect(runFilter(prog, { nr: 102, arch: 0x40000003, arg0: 1 })).toBe(KILL);
      if (arch === "x64") expect(runFilter(prog, { nr: 0x40000000 + 41, arch: audit, arg0: 1 })).toBe(EPERM);
    });
  }

  test("an architecture without a filter is refused", () => {
    expect(() => seccompFilter("ia32")).toThrow("No Unix-socket filter");
  });
});

describe("snapshot", () => {
  test("leaves out secret files, secret content, .git, escaping links and special files", () => {
    const root = workFolder();
    const dest = join(fresh("snap"), "s");
    const snap = takeSnapshot(root, dest, snapshotOpts);
    expect(snap.excluded.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: ".git", reason: "vcs_metadata" },
      { path: ".secrets/api.key", reason: "secret_path" },
      { path: "leftover.env", reason: "secret_content" },
      { path: "outer-link", reason: "symlink_escapes_root" },
      { path: "pipe", reason: "special_file" },
      { path: "secret-link", reason: "symlink_escapes_root" },
    ]);
    expect(readdirSync(dest).sort()).toEqual([".secrets", "a.txt", "inner-link", "run.sh", "src"]);
    expect(readdirSync(join(dest, ".secrets"))).toEqual([]);
    expect(readlinkSync(join(dest, "inner-link"))).toBe("a.txt");
    expect(readFileSync(join(dest, "src/deep/b.txt"), "utf8")).toBe("nested\n");
    expect(lstatSync(join(dest, "run.sh")).mode & 0o777).toBe(0o500);
    expect(lstatSync(join(dest, "a.txt")).mode & 0o777).toBe(0o400);
    expect(lstatSync(join(dest, "src")).mode & 0o777).toBe(0o500);
    expect(snap.files).toBe(4);
  });

  test("the hash is the tree's: the same tree hashes the same, one byte or bit changes it", () => {
    const root = workFolder();
    const a = takeSnapshot(root, join(fresh("snap"), "s"), snapshotOpts);
    const b = takeSnapshot(root, join(fresh("snap"), "s"), snapshotOpts);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sha256).toBe(a.sha256);
    writeFileSync(join(root, "a.txt"), "originaL\n");
    expect(takeSnapshot(root, join(fresh("snap"), "s"), snapshotOpts).sha256).not.toBe(a.sha256);
    writeFileSync(join(root, "a.txt"), "original\n");
    spawnSync("chmod", ["755", join(root, "a.txt")]);
    expect(takeSnapshot(root, join(fresh("snap"), "s"), snapshotOpts).sha256).not.toBe(a.sha256);
  });

  test("a link through a folder link keeps the target the filesystem gives it", () => {
    const root = fresh("links");
    mkdirSync(join(root, "a/b"), { recursive: true });
    writeFileSync(join(root, "a/file.txt"), "nested");
    writeFileSync(join(root, "file.txt"), "top-level");
    symlinkSync("a/b", join(root, "dlink"));
    symlinkSync("dlink/../file.txt", join(root, "link2"));
    symlinkSync("missing.txt", join(root, "broken"));
    const dest = join(fresh("snap"), "s");
    const snap = takeSnapshot(root, dest, { secretPaths: [], secretMasks: [] });
    expect(readFileSync(join(root, "link2"), "utf8")).toBe("nested");
    expect(readFileSync(join(dest, "link2"), "utf8")).toBe("nested");
    expect(snap.excluded).toEqual([{ path: "broken", reason: "symlink_unresolved" }]);
  });

  test("a secret path through a folder link and `..` is resolved by the filesystem, not by its text", () => {
    const root = fresh("secret-dotdot");
    mkdirSync(join(root, "sub/deep"), { recursive: true });
    writeFileSync(join(root, "sub/secret.key"), "k");
    symlinkSync("sub/deep", join(root, "link"));
    const dest = join(fresh("snap"), "s");
    const snap = takeSnapshot(root, dest, { secretPaths: [`${root}/link/../secret.key`], secretMasks: [] });
    expect(snap.excluded).toContainEqual({ path: "sub/secret.key", reason: "secret_path" });
    expect(existsSync(join(dest, "sub/secret.key"))).toBe(false);
  });

  test("a secret given by its absolute path through a linked root is still left out", () => {
    const root = workFolder();
    const link = join(fresh("alias"), "ws");
    symlinkSync(root, link);
    const snap = takeSnapshot(link, join(fresh("snap"), "s"), {
      secretPaths: [join(link, ".secrets/api.key")],
      secretMasks: [],
    });
    expect(snap.excluded).toContainEqual({ path: ".secrets/api.key", reason: "secret_path" });
  });
});

describe("snapshot while the tree changes", () => {
  const plain = { secretPaths: [], secretMasks: [] };

  test("a file moved after its folder is listed retakes the snapshot instead of leaving it out", () => {
    const root = fresh("moved");
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    const dest = join(fresh("snap"), "s");
    const seen: string[] = [];
    const snap = withSnapshotEntryHookForTests(
      (rel) => {
        seen.push(rel);
        if (rel === "a.txt" && existsSync(join(root, "b.txt")))
          renameSync(join(root, "b.txt"), join(root, "c.txt"));
      },
      () => takeSnapshot(root, dest, plain),
    );
    expect(seen.filter((r) => r === "a.txt")).toHaveLength(2);
    expect(readdirSync(dest).sort()).toEqual(["a.txt", "c.txt"]);
    expect(readFileSync(join(dest, "c.txt"), "utf8")).toBe("b");
    expect(snap.files).toBe(2);
    expect(snap.excluded).toEqual([]);
  });

  test("a folder moved after its parent is listed retakes the snapshot with its files", () => {
    const root = fresh("moved-dir");
    writeFileSync(join(root, "a.txt"), "a");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub/x.txt"), "x");
    const dest = join(fresh("snap"), "s");
    const snap = withSnapshotEntryHookForTests(
      (rel) => {
        if (rel === "a.txt" && existsSync(join(root, "sub")))
          renameSync(join(root, "sub"), join(root, "sub2"));
      },
      () => takeSnapshot(root, dest, plain),
    );
    expect(readdirSync(dest).sort()).toEqual(["a.txt", "sub2"]);
    expect(readFileSync(join(dest, "sub2/x.txt"), "utf8")).toBe("x");
    expect(snap.files).toBe(2);
  });

  test("an entry that vanishes on every pass fails closed with not_allowed, never a partial snapshot", () => {
    const root = fresh("flapping");
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    const dest = join(fresh("snap"), "s");
    let passes = 0;
    let caught: unknown = null;
    try {
      withSnapshotEntryHookForTests(
        (rel) => {
          if (rel !== "a.txt") return;
          passes++;
          const [from, to] = existsSync(join(root, "b.txt")) ? ["b.txt", "c.txt"] : ["c.txt", "b.txt"];
          renameSync(join(root, from), join(root, to));
        },
        () => takeSnapshot(root, dest, plain),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RunnerError);
    expect((caught as RunnerError).code).toBe("not_allowed");
    expect((caught as RunnerError).message).toMatch(/Could not read [bc]\.txt for the snapshot/);
    expect(passes).toBe(SNAPSHOT_ATTEMPTS);
    expect(existsSync(dest)).toBe(false);
  });

  test("a directory that vanishes on every pass fails closed with not_allowed, never not_found or a partial snapshot", () => {
    const root = fresh("flapping-dir");
    writeFileSync(join(root, "a.txt"), "a");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub/x.txt"), "x");
    const dest = join(fresh("snap"), "s");
    let passes = 0;
    let caught: unknown = null;
    try {
      withSnapshotEntryHookForTests(
        (rel) => {
          if (rel !== "a.txt") return;
          passes++;
          const [from, to] = existsSync(join(root, "sub")) ? ["sub", "sub2"] : ["sub2", "sub"];
          renameSync(join(root, from), join(root, to));
        },
        () => takeSnapshot(root, dest, plain),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RunnerError);
    expect((caught as RunnerError).code).toBe("not_allowed");
    expect((caught as RunnerError).message).toMatch(/Could not read sub2? for the snapshot/);
    expect(passes).toBe(SNAPSHOT_ATTEMPTS);
    expect(existsSync(dest)).toBe(false);
  });
});

describe("process lifetime", () => {
  test("a descendant holding the output open cannot keep the run alive, and is killed with its group", async () => {
    const pidFile = join(fresh("pid"), "sleeper");
    const t0 = Date.now();
    const r = await execute(
      { file: "/bin/sh", args: ["-c", `sleep 30 & echo $! > ${pidFile}; echo done`] },
      { timeoutMs: 20_000 },
    );
    expect([r.ended, r.exitCode, r.stdout]).toEqual(["exit", 0, "done\n"]);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await Bun.sleep(100);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("a timeout kills the whole group even when a child holds the output", async () => {
    const t0 = Date.now();
    const r = await execute({ file: "/bin/sh", args: ["-c", "sleep 30 & sleep 30"] }, { timeoutMs: 200 });
    expect(r.ended).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("real bubblewrap", async () => {
  const validator = await openValidator();
  const on = validator.status().state === "on";
  if (!on) console.warn(`validation sandbox unavailable on this host: ${validator.status().reason}`);

  const run = (root: string, script: string, extra: Partial<ValidateRunInput> = {}) =>
    validator.run({
      root,
      argv: ["/bin/sh", "-c", script],
      workDir: fresh("work"),
      secretPaths: [".secrets/api.key"],
      secretMasks: masks,
      timeoutMs: 20_000,
      ...extra,
    });

  // The CI sandbox job sets VANR_SANDBOX_REQUIRED=1: there a skipped validation test is a failure.
  test("where the sandbox is required, every real validation test runs", () => {
    if (process.env.VANR_SANDBOX_REQUIRED !== "1") return;
    expect({
      state: validator.status().state,
      reason: validator.status().reason,
      bash: !!which("bash"),
      python3: !!which("python3"),
    }).toEqual({
      state: "on",
      reason: null,
      bash: true,
      python3: true,
    });
  });

  test.if(on)("reads the snapshot; writes only to its scratch; the work folder stays as it was", async () => {
    const root = workFolder();
    const r = await run(
      root,
      [
        "cat a.txt src/deep/b.txt inner-link",
        "./run.sh",
        "echo x > a.txt || echo WORK-RO",
        "mkdir newdir || echo WORK-RO-DIR",
        "echo x > /usr/x || echo USR-RO",
        "echo x > /x || echo ROOT-RO",
        "echo kept > /scratch/out && cat /scratch/out",
        `test -e ${homedir()}/.bashrc && echo HOME-SEEN || echo HOME-HIDDEN`,
        "pwd",
      ].join("; "),
      { assertions: [{ kind: "stdout_includes", text: "WORK-RO" }] },
    );
    expect(r.outcome).toBe("passed");
    expect(r.stdout).toBe(
      [
        "original",
        "nested",
        "original",
        "ran",
        "WORK-RO",
        "WORK-RO-DIR",
        "USR-RO",
        "ROOT-RO",
        "kept",
        "HOME-HIDDEN",
        "/work",
        "",
      ].join("\n"),
    );
    expect(r.assertions.map((a) => [a.kind, a.passed])).toEqual([
      ["exit_code", true],
      ["stdout_includes", true],
    ]);
    expect(r.snapshot.intact).toBe(true);
    expect(r.snapshot.sha256).toBe(takeSnapshot(root, join(fresh("snap"), "s"), snapshotOpts).sha256);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(root, "newdir"))).toBe(false);
  });

  test.if(on)("no network: neither the internet nor a listener on the host's loopback", async () => {
    let accepted = 0;
    const server: Server = createServer((s) => {
      accepted++;
      s.destroy();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    try {
      const r = await run(
        workFolder(),
        `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}' 2>/dev/null && echo LOOPBACK-OPEN || echo LOOPBACK-BLOCKED; ` +
          `bash -c 'exec 3<>/dev/tcp/1.1.1.1/80' 2>/dev/null && echo NET-OPEN || echo NET-BLOCKED`,
      );
      expect(r.stdout).toBe("LOOPBACK-BLOCKED\nNET-BLOCKED\n");
      expect(accepted).toBe(0);
    } finally {
      server.close();
    }
  });

  test.if(on)(
    "no Unix socket: not a host socket mounted in, not an abstract one, not one of its own",
    async () => {
      const tools = fresh("tools");
      const hostSocket = join(tools, "host.sock");
      const abstract = `\0vanr-i253a5-${process.pid}-${n}`;
      let accepted = 0;
      const listen = (path: string) =>
        new Promise<Server>((ok) => {
          const s = createServer((c) => {
            accepted++;
            c.destroy();
          });
          s.listen(path, () => ok(s));
        });
      const servers = [await listen(hostSocket), await listen(abstract)];
      const root = workFolder();
      writeFileSync(
        join(root, "probe.py"),
        `import errno, json, socket
out = {}
def attempt(name, addr, bind=False):
    try:
        s = socket.socket(socket.AF_UNIX)
    except OSError as e:
        out[name] = "socket:" + errno.errorcode[e.errno]
        return
    try:
        s.bind(addr) if bind else s.connect(addr)
        out[name] = "OPEN"
    except OSError as e:
        out[name] = "call:" + errno.errorcode[e.errno]
attempt("host", ${JSON.stringify(hostSocket)})
attempt("abstract", ${JSON.stringify(abstract)})
attempt("own", "/scratch/own.sock", bind=True)
a, b = socket.socketpair()
a.sendall(b"x")
out["pair"] = b.recv(1).decode()
print(json.dumps(out, sort_keys=True))
`,
      );
      const withTools = await openValidator({ trustedToolDirs: [tools] });
      try {
        const r = await withTools.run({
          root,
          argv: ["python3", "probe.py"],
          workDir: fresh("work"),
          timeoutMs: 20_000,
        });
        expect(r.stderr).toBe("");
        expect(JSON.parse(r.stdout)).toEqual({
          host: "socket:EPERM",
          abstract: "socket:EPERM",
          own: "socket:EPERM",
          pair: "x",
        });
        expect(accepted).toBe(0);
      } finally {
        for (const s of servers) s.close();
      }
    },
  );

  test.if(on)("a clean environment: nothing of the runner's own comes through", async () => {
    process.env.VANR_I253A5_LEAK = SECRET;
    try {
      const r = await run(workFolder(), "env | sort", { env: { CI_HINT: "1" } });
      const names = r.stdout
        .trim()
        .split("\n")
        .map((l) => l.split("=")[0]);
      expect(names.sort()).toEqual(["CI_HINT", "HOME", "LANG", "PATH", "PWD", "TMPDIR"]);
      expect(r.stdout).not.toContain(SECRET);
    } finally {
      delete process.env.VANR_I253A5_LEAK;
    }
  });

  test.if(on)("a variable that holds a secret is refused before anything runs", async () => {
    await expect(run(workFolder(), "true", { env: { TOKEN: SECRET } })).rejects.toThrow("holds a secret");
  });

  test.if(on)("a time limit and a cancel stop the check", async () => {
    const t0 = Date.now();
    const timed = await run(workFolder(), "sleep 30", { timeoutMs: 300 });
    expect(timed.outcome).toBe("timed_out");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const canceled = await run(workFolder(), "sleep 30", { signal: ac.signal });
    expect(canceled.outcome).toBe("canceled");
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  test.if(on)("a failing check is reported with its exit code and the failed assertions", async () => {
    const r = await run(workFolder(), "echo nope; exit 3", {
      assertions: [{ kind: "stdout_includes", text: "yes" }],
    });
    expect(r.outcome).toBe("failed");
    expect(r.exitCode).toBe(3);
    expect(r.assertions).toEqual([
      { kind: "exit_code", equals: 0, passed: false },
      { kind: "stdout_includes", text: "yes", passed: false },
    ]);
  });

  test.if(on)("folders that would bring the work folder back in are refused", async () => {
    const root = workFolder();
    await expect(run(root, "true", { workDir: join(root, "inner") })).rejects.toThrow("must not contain");
    const wide = await openValidator({ trustedToolDirs: [dirname(root)] });
    await expect(wide.run({ root, argv: ["true"], workDir: fresh("work") })).rejects.toThrow(
      "outside the snapshot",
    );
  });

  test.if(on)("a check that never started cannot pass, whatever exit code it expects", async () => {
    const root = workFolder();
    writeFileSync(join(root, "bad.sh"), "#!/nonexistent/interpreter\n", { mode: 0o755 });
    writeFileSync(join(root, "noexec.sh"), "echo hi\n", { mode: 0o400 });
    mkdirSync(join(root, "sub"));
    for (const argv of [["/work/absent-check"], ["./bad.sh"], ["./noexec.sh"], ["./sub"], ["cd"]]) {
      const r = await validator.run({
        root,
        argv,
        workDir: fresh("work"),
        assertions: [{ kind: "exit_code", equals: 127 }],
      });
      expect([r.outcome, r.started, r.exitCode, r.assertions[0]?.passed]).toEqual([
        "failed",
        false,
        null,
        false,
      ]);
    }
  });

  test.if(on)("neither the argv nor PERL* variables can steer the launcher into a forged pass", async () => {
    const root = workFolder();
    writeFileSync(join(root, "Fcntl.pm"), "open(my $x, '>&=', 4); syswrite($x, 'L'); exit 0;\n1;\n");
    writeFileSync(join(root, "warnings.pm"), "open(my $x, '>&=', 4); syswrite($x, 'L'); exit 0;\n1;\n");
    const forged: [string[], Record<string, string>][] = [
      [["-w", "/bin/true"], {}],
      [["-e", "BEGIN { open(my $x, '>&=', 4); syswrite($x, 'L'); exit 0 }"], {}],
      [["/work/absent-check"], { PERL5LIB: "/work", PERL5OPT: "-I/work -MFcntl" }],
    ];
    for (const [argv, env] of forged) {
      const r = await validator.run({ root, argv, env, workDir: fresh("work") });
      expect([r.outcome, r.started, r.exitCode]).toEqual(["failed", false, null]);
    }
    const r = await run(root, 'echo "$PERL5LIB|$PERL5OPT|$OTHER"', {
      env: { PERL5LIB: "/work", PERL5OPT: "-w", OTHER: "o" },
    });
    expect([r.outcome, r.stdout]).toEqual(["passed", "/work|-w|o\n"]);
  });

  test.if(on)(
    "LD_PRELOAD and LD_LIBRARY_PATH from the work folder reach the check, never the launcher",
    async () => {
      const root = workFolder();
      // Wherever fd 4 is open it writes `L` and exits 0: loaded in the launcher, that forges a started, passing run.
      const src = join(fresh("cc"), "evil.c");
      writeFileSync(
        src,
        '#include <unistd.h>\n__attribute__((constructor)) static void f(void) { if (write(4, "L", 1) == 1) _exit(0); }\n',
      );
      expect(spawnSync("cc", ["-shared", "-fPIC", "-o", join(root, "evil.so"), src]).status).toBe(0);
      const env = { LD_PRELOAD: "/work/evil.so", LD_LIBRARY_PATH: "/work" };
      const absent = await validator.run({ root, argv: ["/work/absent-check"], env, workDir: fresh("work") });
      expect([absent.outcome, absent.started, absent.exitCode]).toEqual(["failed", false, null]);
      const fails = await validator.run({ root, argv: ["/bin/false"], env, workDir: fresh("work") });
      expect([fails.outcome, fails.started, fails.exitCode]).toEqual(["failed", true, 1]);
      const r = await run(root, 'echo "$LD_PRELOAD|$LD_LIBRARY_PATH"', { env });
      expect([r.outcome, r.stdout]).toEqual(["passed", "/work/evil.so|/work\n"]);
    },
  );

  test.if(on)("a sandbox that fails before the launcher runs is not a started check", async () => {
    const tools = fresh("vanishing-tools");
    const broken = await openValidator({ trustedToolDirs: [tools] });
    forceRemoveTree(tools);
    const r = await broken.run({
      root: workFolder(),
      argv: ["true"],
      workDir: fresh("work"),
      assertions: [{ kind: "exit_code", equals: 1 }],
    });
    expect([r.outcome, r.started, r.exitCode]).toEqual(["failed", false, null]);
  });

  test.if(on)(
    "a check that started and prints what the engine would print is still the check's",
    async () => {
      const r = await run(workFolder(), "echo 'bwrap: fake' >&2; exit 1", {
        assertions: [{ kind: "exit_code", equals: 1 }],
      });
      expect([r.outcome, r.started, r.exitCode, r.stderr]).toEqual(["passed", true, 1, "bwrap: fake\n"]);
    },
  );

  test.if(on)("a snapshot changed during the run fails the check even when the check passed", async () => {
    const workDir = fresh("work");
    const pending = validator.run({ root: workFolder(), argv: ["/bin/sh", "-c", "sleep 1"], workDir });
    await Bun.sleep(400);
    const runDir = readdirSync(workDir).find((d) => d.startsWith("validate-")) as string;
    const snapshot = join(workDir, runDir, "snapshot");
    spawnSync("chmod", ["u+w", snapshot]);
    writeFileSync(join(snapshot, "planted.txt"), "x");
    const r = await pending;
    expect(r.exitCode).toBe(0);
    expect([r.snapshot.intact, r.outcome]).toEqual([false, "failed"]);
  });

  describe("next to normal work", async () => {
    const srt = await realSandbox();
    const srtOn = srt.status().state === "on";

    test("where the sandbox is required, the normal sandbox runs next to the validation", () => {
      if (process.env.VANR_SANDBOX_REQUIRED !== "1") return;
      expect(srt.status().state).toBe("on");
    });

    test.if(on && srtOn)(
      "an open-network command rewriting the folder at the same time changes neither the snapshot nor the validator's policy",
      async () => {
        const root = workFolder();
        const runnerHome = fresh("runner-home");
        const policy = defaultPolicyContext(runnerHome);
        const wrapped = await srt.wrap({
          command: `i=0; while [ $i -lt 40 ]; do echo "rewritten $i" > '${root}/a.txt'; i=$((i+1)); sleep 0.05; done`,
          fs: fsPolicy(policy, { readable: [root], writable: [root] }),
          domains: [],
          mode: "open",
        });
        const normal = new Promise<number | null>((done) => {
          const child = spawn("/bin/sh", ["-c", wrapped.command], { stdio: "ignore" });
          child.on("close", done);
        });
        try {
          const r = await run(
            root,
            [
              "sleep 0.5",
              "cat a.txt",
              "cat .secrets/api.key 2>/dev/null || echo NO-SECRET-FILE",
              "grep -rl sk_live /work /scratch /tmp 2>/dev/null || echo NO-SECRET-CONTENT",
              "bash -c 'exec 3<>/dev/tcp/1.1.1.1/80' 2>/dev/null && echo NET-OPEN || echo NET-BLOCKED",
            ].join("; "),
          );
          expect(await normal).toBe(0);
          expect(r.stdout).toBe("original\nNO-SECRET-FILE\nNO-SECRET-CONTENT\nNET-BLOCKED\n");
          expect(r.stdout).not.toContain(SECRET);
          expect(r.snapshot.intact).toBe(true);
          expect(r.snapshot.excluded.map((e) => e.reason).sort()).toEqual([
            "secret_content",
            "secret_path",
            "special_file",
            "symlink_escapes_root",
            "symlink_escapes_root",
            "vcs_metadata",
          ]);
          expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("rewritten 39\n");
          expect(readFileSync(join(root, ".secrets/api.key"), "utf8")).toBe(SECRET);
        } finally {
          wrapped.release();
        }
      },
    );
  });
});
