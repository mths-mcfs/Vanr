import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerFrame, TerminalState } from "@vanr/engine/runner-protocol";
import { Access } from "./access";
import { RunnerClient } from "./client";
import { execOp, type InteractiveTerminalHandle, listOp, type OpContext, ptyAvailable, readOp } from "./ops";
import { serialize } from "./outbound";
import { defaultPolicyContext, sandboxOff } from "./sandbox";
import { maskBytes, type SecretStore } from "./secrets";
import { seeded } from "./testing/random";

// The mask of a command's output is the last barrier before the model: a secret cut between two pieces of
// the stream, or by the cap of the captured output, never shows up, not even in part.
const dir = mkdtempSync(join(tmpdir(), "runner-ops-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SECRET = "abcdEFGH";
const emit = join(dir, "emit.ts");
writeFileSync(
  emit,
  `if (process.argv[2] === "pieces") {
  process.stdout.write("abcd");
  setTimeout(() => process.stdout.write("EFGH"), 250);
} else {
  process.stdout.write("x".repeat(999_996) + "abcdEFGH" + "y".repeat(2_000_000));
}
`,
);

function ctx(streamed: string[]): OpContext {
  const tools = { claude: false, codex: false, commands: true, browser: false };
  const store = {
    materialize: async () => ({
      env: {},
      masks: [[SECRET, "[secret:S]"]] as [string, string][],
      release: () => {},
    }),
    masks: async () => [[SECRET, "[secret:S]"]],
    secretFiles: () => [],
  } as unknown as SecretStore;
  return {
    access: new Access(() => ({ access: { folders: [], tools }, workDir: join(dir, "ws"), paused: false })),
    secrets: store,
    sandbox: sandboxOff(),
    policy: defaultPolicyContext(join(dir, "home")),
    agent: { id: "agt_0000000012345678", handle: "lia" },
    signal: new AbortController().signal,
    onOutput: (_stream, chunk) => streamed.push(chunk),
  };
}

test("a secret split between two pieces of the stream does not go out in either", async () => {
  const streamed: string[] = [];
  const r = await execOp(ctx(streamed), { command: `'${process.execPath}' '${emit}' pieces` });
  expect(streamed.length).toBeGreaterThan(0);
  expect(streamed.join("")).toBe("[secret:S]");
  for (const piece of streamed) expect(piece).not.toContain("abcd");
  expect(r.stdout).toBe("[secret:S]");
});

test("an agent that holds a secret runs piped even when a terminal is asked, and the secret comes out masked", async () => {
  const streamed: string[] = [];
  const r = await execOp(ctx(streamed), {
    command: `if [ -t 1 ]; then echo tty; else echo pipe; fi; printf '%s' '${SECRET}'`,
    pty: { cols: 80, rows: 24 },
  });
  expect(r.stdout).toBe("pipe\n[secret:S]");
  expect(streamed.join("")).not.toContain(SECRET);
});

test("a secret across the cap of the captured output is masked before the cut, not half shown", async () => {
  const r = await execOp(ctx([]), { command: `'${process.execPath}' '${emit}' cut` });
  expect(r.truncated).toBe(true);
  expect(r.stdout).not.toContain("abcd");
  expect(r.stdout).not.toContain("EFGH");
  expect(r.stdout.startsWith("x".repeat(1000))).toBe(true);
  expect(r.stdout.endsWith("y".repeat(1000))).toBe(true);
}, 30_000);

test("a file the agent reads, holding a secret's value, comes back masked, also when the read cuts it", async () => {
  const c = ctx([]);
  const root = c.access.agentRoot(c.agent);
  writeFileSync(join(root, "notes.txt"), `token=${SECRET}\n`);
  const whole = await readOp(c, { path: "notes.txt" });
  expect(whole.content).toBe("token=[secret:S]\n");
  // The cut falls inside the secret: no part of it shows.
  const cut = await readOp(c, { path: "notes.txt", maxBytes: 9 });
  expect(cut.content).not.toContain("abc");
  expect(cut.truncated).toBe(true);
});

test("a file name that carries a secret's value is masked in the listing", async () => {
  const c = ctx([]);
  const root = c.access.agentRoot(c.agent);
  writeFileSync(join(root, `${SECRET}.txt`), "x");
  const names = (await listOp(c, { path: "." })).entries.map((e) => e.name);
  expect(names).toContain("[secret:S].txt");
  expect(names.join(" ")).not.toContain(SECRET);
});

test("a read that would come back as base64 (a NUL byte, a cut inside a character) is masked in its bytes", async () => {
  const c = ctx([]);
  const root = c.access.agentRoot(c.agent);
  writeFileSync(join(root, "nul.bin"), `\0${SECRET}`);
  const nul = await readOp(c, { path: "nul.bin" });
  expect(nul.encoding).toBe("base64");
  expect(Buffer.from(nul.content, "base64").toString("utf8")).toBe("\0[secret:S]");
  writeFileSync(join(root, "cut.txt"), `${SECRET}é`);
  const cut = await readOp(c, { path: "cut.txt", maxBytes: 9 });
  const bytes = cut.encoding === "base64" ? Buffer.from(cut.content, "base64") : Buffer.from(cut.content);
  expect(bytes.toString("latin1")).not.toContain("abcd");
});

test("property: a read returns the start of the masked whole file, in UTF-8, UTF-16LE, UTF-16BE and Latin-1", async () => {
  const c = ctx([]);
  const secrets: [string, string][] = [
    [SECRET, "[secret:S]"],
    ["café-key", "[secret:C]"],
    ["two\nlines", "[secret:L]"],
  ];
  const store = c.secrets as unknown as { masks: () => Promise<[string, string][]> };
  store.masks = async () => secrets;
  const root = c.access.agentRoot(c.agent);
  const r = seeded(777);
  const encode = (text: string, how: number) =>
    how === 0
      ? Buffer.from(text, "utf8")
      : how === 1
        ? Buffer.from(text, "utf16le")
        : how === 2
          ? Buffer.from(text, "utf16le").swap16()
          : Buffer.from(text, "latin1");
  const words = [SECRET, "café-key", "two\nlines", "two\r\nlines", "x", "é", "\0", "abcd", "café"];
  let cases = 0;
  for (let round = 0; round < 800; round++) {
    const parts: Buffer[] = [];
    for (let i = 0, n = 1 + r.int(8); i < n; i++)
      parts.push(encode(r.pick(words, "word"), r.int(4, "encoding")));
    const file = Buffer.concat(parts);
    writeFileSync(join(root, "p.dat"), file);
    const maxBytes = 1 + r.int(file.byteLength + 8, "cut");
    const got = await readOp(c, { path: "p.dat", maxBytes });
    const bytes =
      got.encoding === "base64" ? Buffer.from(got.content, "base64") : Buffer.from(got.content, "utf8");
    const whole = maskBytes(file, secrets);
    const expected = whole.subarray(0, maxBytes);
    if (got.encoding === "base64") expect(bytes.equals(expected)).toBe(true);
    else expect(got.content).toBe(expected.toString("utf8"));
    expect(got.truncated).toBe(whole.byteLength > maxBytes);
    // No secret, whole, in any of the four encodings.
    for (const [v] of secrets)
      for (let how = 0; how < 4; how++) {
        const form = encode(v, how);
        if (how === 3 && Buffer.from(form.toString("latin1"), "latin1").toString("latin1") !== v) continue;
        expect([v, how, bytes.includes(form)]).toEqual([v, how, false]);
      }
    cases++;
  }
  console.log(
    `[read] ${cases} files; encodings ${JSON.stringify(r.spread("encoding"))}; words ${JSON.stringify(r.spread("word"))}`,
  );
  expect(Math.min(...r.spread("encoding"))).toBeGreaterThan(500);
});

test("a cut right after a masked secret never shows the start of the next one (16 characters, twice, every cut)", async () => {
  const c = ctx([]);
  const secret = "abcdefghijklmnop";
  (c.secrets as unknown as { masks: () => Promise<[string, string][]> }).masks = async () => [
    [secret, "[secret:S]"],
  ];
  const root = c.access.agentRoot(c.agent);
  writeFileSync(join(root, "twice"), secret.repeat(2));
  for (let maxBytes = 1; maxBytes < 64; maxBytes++) {
    const r = await readOp(c, { path: "twice", maxBytes });
    expect([maxBytes, r.content]).toEqual([maxBytes, "[secret:S][secret:S]".slice(0, maxBytes)]);
  }
});

test("serialized JSON masks escaped secrets in every file encoding", async () => {
  const c = ctx([]);
  const secret = 'line\n"quoted"\\path';
  Reflect.set(c.secrets, "masks", async () => [[secret, "[secret:S]"]]);
  for (const encoding of ["utf8", "utf16le", "utf16be", "latin1"] as const) {
    const encode = (s: string) =>
      encoding === "utf16be" ? Buffer.from(s, "utf16le").swap16() : Buffer.from(s, encoding);
    writeFileSync(join(c.access.agentRoot(c.agent), "escaped.json"), encode(JSON.stringify({ key: secret })));
    const data = await readOp(c, { path: "escaped.json" });
    const frame = JSON.parse(
      serialize({ type: "result", id: "read", ok: true, data }, [[secret, "[secret:S]"]]) ?? "null",
    );
    const bytes = Buffer.from(frame.data.content, frame.data.encoding);
    const text = encoding === "utf16be" ? bytes.swap16().toString("utf16le") : bytes.toString(encoding);
    expect(JSON.parse(text)).toEqual({ key: "[secret:S]" });
  }
});

function noSecretCtx(
  streamed: string[],
  onTerminal?: (handle: InteractiveTerminalHandle | null, state: TerminalState) => void,
): OpContext {
  const tools = { claude: false, codex: false, commands: true, browser: false };
  const store = {
    materialize: async () => ({ env: {}, masks: [] as [string, string][], release: () => {} }),
    masks: async () => [],
    secretFiles: () => [],
  } as unknown as SecretStore;
  return {
    access: new Access(() => ({
      access: { folders: [], tools },
      workDir: join(dir, "ws-pty"),
      paused: false,
    })),
    secrets: store,
    sandbox: sandboxOff(),
    policy: defaultPolicyContext(join(dir, "home-pty")),
    agent: { id: "agt_0000000012345678", handle: "lia" },
    signal: new AbortController().signal,
    onOutput: (_stream, chunk) => streamed.push(chunk),
    onTerminal,
  };
}

test("interactive POSIX PTY accepts live stdin and resize, then closes cleanly on exit", async () => {
  if (!ptyAvailable()) return;
  const streamed: string[] = [];
  const states: TerminalState[] = [];
  let outputBeforeClosed = "";
  let handle: InteractiveTerminalHandle | null = null;
  let readyResolve = () => {};
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const c = noSecretCtx(streamed, (h, state) => {
    states.push(state);
    if (h && state.state === "ready" && state.interactive) {
      handle = h;
      readyResolve();
    }
    if (state.state === "closed") {
      outputBeforeClosed = streamed.join("");
    }
  });
  const run = execOp(c, {
    command: 'read -r answer && stty size && echo "GOT:$answer"',
    pty: { cols: 80, rows: 24 },
    interactive: true,
    timeoutSeconds: 10,
  });
  await ready;
  expect(handle).not.toBeNull();
  const activeHandle = handle as InteractiveTerminalHandle | null;
  expect(activeHandle?.resize(132, 40)).toBe(true);
  expect(activeHandle?.write("hello-pty\n")).toBe(true);
  const res = await run;
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("40 132");
  expect(res.stdout).toContain("GOT:hello-pty");
  expect(outputBeforeClosed).toContain("GOT:hello-pty");
  expect(states).toEqual([
    { state: "ready", interactive: true, reason: "pty" },
    { state: "closed", interactive: false, reason: "exited" },
  ]);
  // Handle refuses input and resize after command exit.
  expect(activeHandle?.write("late\n")).toBe(false);
  expect(activeHandle?.resize(90, 30)).toBe(false);
});

test("non-interactive PTY keeps /dev/null stdin redirect and gets immediate EOF", async () => {
  if (!ptyAvailable()) return;
  const c = noSecretCtx([]);
  const res = await execOp(c, {
    command: 'read -r answer; echo "RC:$?"',
    pty: { cols: 80, rows: 24 },
    timeoutSeconds: 10,
  });
  expect(res.stdout).toContain("RC:1");
});

test("interactive POSIX PTY disables line-discipline echo before advertising ready", async () => {
  if (!ptyAvailable()) return;
  const streamed: string[] = [];
  const typedProbe = "no-echo-probe-value-424242";
  const base = noSecretCtx(streamed);
  const res = await execOp(
    {
      ...base,
      onTerminal: (h, state) => {
        if (state.state === "ready" && h) {
          // Write immediately upon ready to prove `stty -echo` ran before the ready barrier.
          expect(h.write(`${typedProbe}\n`)).toBe(true);
        }
      },
    },
    {
      command: 'read -r answer && echo "DONE"',
      pty: { cols: 80, rows: 24 },
      interactive: true,
      timeoutSeconds: 10,
    },
  );
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("DONE");
  expect(res.stdout).not.toContain(typedProbe);
  expect(res.stdout).not.toContain("vanr:pty-ready");
  expect(streamed.join("")).not.toContain(typedProbe);
  expect(streamed.join("")).not.toContain("vanr:pty-ready");
});

test("interactive request with materialized secrets refuses PTY and emits secrets fallback", async () => {
  const streamed: string[] = [];
  const states: TerminalState[] = [];
  let gotHandle: InteractiveTerminalHandle | null = null;
  const base = ctx(streamed);
  const res = await execOp(
    {
      ...base,
      onTerminal: (h, state) => {
        if (h) gotHandle = h;
        states.push(state);
      },
    },
    {
      command: `if [ -t 1 ]; then echo tty; else echo pipe; fi; printf '%s' '${SECRET}'`,
      pty: { cols: 80, rows: 24 },
      interactive: true,
    },
  );
  expect(gotHandle).toBeNull();
  expect(states).toEqual([{ state: "closed", interactive: false, reason: "secrets" }]);
  expect(res.stdout).toBe("pipe\n[secret:S]");
  expect(streamed.join("")).not.toContain(SECRET);
});

test("RunnerClient flushes outbound StreamMasker tail strictly before sending terminal closed frame", async () => {
  const otherSecret = "CROSS-AGENT-SUPER-SECRET-TOKEN";
  const otherMasks: [string, string][] = [[otherSecret, "[secret:OTHER]"]];
  const sent: RunnerFrame[] = [];
  const fake = Object.create(RunnerClient.prototype) as Record<string, unknown>;
  Object.assign(fake, {
    ws: { readyState: WebSocket.OPEN, send: (raw: string) => sent.push(JSON.parse(raw) as RunnerFrame) },
    inflight: new Map(),
    terminals: new Map(),
    maskState: { kind: "known", byAgent: new Map([["agt_other", otherMasks]]), all: otherMasks },
    heldFrames: [],
    reading: null,
    readFailures: 0,
    secrets: { masks: async () => [] },
    opts: { log: () => {} },
  });
  Reflect.set(fake, "run", async (_op: string, _args: unknown, opCtx: OpContext) => {
    const handle: InteractiveTerminalHandle = { write: () => true, resize: () => true };
    opCtx.onTerminal?.(handle, { state: "ready", interactive: true, reason: "pty" });
    // Emit a short tail (< otherSecret.length) so the cross-agent StreamMasker holds it until flush.
    opCtx.onOutput?.("stdout", "FINAL-TAIL");
    opCtx.onTerminal?.(null, { state: "closed", interactive: false, reason: "exited" });
    return {
      exitCode: 0,
      stdout: "FINAL-TAIL",
      stderr: "",
      truncated: false,
      timedOut: false,
      durationMs: 1,
      blocked: [],
    };
  });

  const onRequest = Reflect.get(fake, "onRequest") as (frame: unknown) => Promise<void>;
  await onRequest.call(fake, {
    type: "request",
    id: "req_tail_1",
    op: "exec",
    agent: { id: "agt_0000000012345678", handle: "lia" },
    stream: true,
    args: { command: "echo FINAL-TAIL", pty: { cols: 80, rows: 24 }, interactive: true },
  });

  const summary = sent.map((f) => {
    if (f.type === "output" && f.terminal) return `terminal:${f.terminal.state}`;
    if (f.type === "output") return `output:${f.stream}:${f.chunk}`;
    return f.type;
  });
  expect(summary).toEqual(["terminal:ready", "output:stdout:FINAL-TAIL", "terminal:closed", "result"]);
});

test("interactive POSIX PTY timeout immediately rejects stdin/resize and emits closed reason timeout (not exited)", async () => {
  if (!ptyAvailable()) return;
  const streamed: string[] = [];
  const states: TerminalState[] = [];
  let handle: InteractiveTerminalHandle | null = null;
  const onTimeout: { write: boolean | null; resize: boolean | null } = { write: null, resize: null };
  let readyResolve = () => {};
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const c = noSecretCtx(streamed, (h, state) => {
    states.push(state);
    if (h && state.state === "ready" && state.interactive) {
      handle = h;
      readyResolve();
    }
    if (state.state === "closed" && state.reason === "timeout") {
      onTimeout.write = handle?.write("after-timeout\n") ?? null;
      onTimeout.resize = handle?.resize(100, 30) ?? null;
    }
  });
  const run = execOp(c, {
    command: "sleep 10",
    pty: { cols: 80, rows: 24 },
    interactive: true,
    timeoutSeconds: 0.25,
  });
  await ready;
  const res = await run;
  expect(res.timedOut).toBe(true);
  expect(res.exitCode).toBe(124);
  expect(states).toEqual([
    { state: "ready", interactive: true, reason: "pty" },
    { state: "closed", interactive: false, reason: "timeout" },
  ]);
  expect(onTimeout.write).toBe(false);
  expect(onTimeout.resize).toBe(false);
  const activeHandle = handle as InteractiveTerminalHandle | null;
  expect(activeHandle?.write("late\n")).toBe(false);
  expect(activeHandle?.resize(90, 24)).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "cancel escalation still SIGKILLs a descendant that ignores SIGTERM after the direct child closes",
  async () => {
    const pidFile = join(dir, "stubborn-descendant.pid");
    const ctrl = new AbortController();
    const run = execOp(
      { ...ctx([]), signal: ctrl.signal },
      {
        command: `( trap '' TERM; while :; do sleep 0.05; done ) </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}'; wait`,
        killGraceMs: 150,
        timeoutSeconds: 10,
      },
    );
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    let descendant = 0;
    try {
      const untilPid = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < untilPid) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(existsSync(pidFile)).toBe(true);
      descendant = Number(readFileSync(pidFile, "utf8").trim());
      expect(descendant).toBeGreaterThan(0);
      expect(alive(descendant)).toBe(true);
      ctrl.abort();
      const result = await run;
      expect(result.exitCode).toBe(130);
      const untilDead = Date.now() + 3000;
      while (alive(descendant) && Date.now() < untilDead) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(alive(descendant)).toBe(false);
    } finally {
      if (descendant > 0) {
        try {
          process.kill(descendant, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  },
  15_000,
);
