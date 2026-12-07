import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserPolicy } from "@vanr/engine/browser-policy";
import {
  CODE_MODE_FEATURE,
  INTERACTIVE_TERMINAL_FEATURE,
  type RunnerFrame,
  runnerFrame,
  type ServerFrame,
  serverFrame,
} from "@vanr/engine/runner-protocol";
import type { Access } from "./access";
import { CdpBrowser } from "./cdp";
import { Cdp, CdpTimeout } from "./cdp-connection";
import { CliWatch } from "./cli";
import { RunnerClient } from "./client";
import { writeConfig } from "./config";
import { ptyAvailable } from "./ops";
import { sandboxOff } from "./sandbox";
import type { SecretStore } from "./secrets";
import { fakeCliBin, testMcpCommand } from "./testing/fake-cli";

// Both ends speak the same protocol: a fake server drives a real RunnerClient through every op and every
// frame type the server can send. Each frame the runner sends must pass the engine's `runnerFrame` schema
// (the one the server validates with), and the runner must accept every `serverFrame` the server sends
// (it logs the frames it does not understand).
const dir = mkdtempSync(join(tmpdir(), "runner-protocol-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Fake Chrome (never a real browser): answers every CDP command, attaches its tab on auto-attach and,
// once the screencast starts, sends a frame every 100 ms.
const fakeChrome = join(dir, "fake-chrome.ts");
writeFileSync(
  fakeChrome,
  `const server = Bun.serve({
  port: 0,
  fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
  websocket: {
    message(ws, raw) {
      const m = JSON.parse(String(raw));
      ws.send(JSON.stringify({ id: m.id, result: {} }));
      if (m.method === "Target.setAutoAttach" && !m.sessionId)
        ws.send(JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", url: "about:blank", title: "" }, waitingForDebugger: false } }));
      if (m.method === "Page.startScreencast")
        setInterval(() => ws.send(JSON.stringify({ method: "Page.screencastFrame", sessionId: m.sessionId,
          params: { data: "F", sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800 } } })), 100);
    },
  },
});
console.error("DevTools listening on ws://127.0.0.1:" + server.port + "/devtools/browser/x");
`,
);
const chrome = join(dir, "chrome");
writeFileSync(chrome, `#!/bin/sh\nexec "${process.execPath}" "${fakeChrome}" "$@"\n`);
chmodSync(chrome, 0o755);

const agent = { id: "agt_0000000012345678", handle: "lia" };
const policy: BrowserPolicy = { driver: "agent", level: "free", sites: [], privateRanges: [] };

test("every frame the runner sends passes the engine schema, and the runner accepts every server frame", async () => {
  const sent: RunnerFrame[] = [];
  const invalid: { frame: unknown; issue: string }[] = [];
  const results = new Map<string, (frame: RunnerFrame) => void>();
  const waiters: { match: (f: RunnerFrame) => boolean; done: (f: RunnerFrame) => void }[] = [];
  let socket: { send: (data: string) => void } | null = null;
  // Like the server, a welcome answers every hello. The first hello of a process is neutral (no secret is known
  // yet); once the secrets are read the runner opens a new connection with the real one.
  const hellos: RunnerFrame[] = [];
  let realHello: () => void = () => {};
  const realHelloSeen = new Promise<void>((r) => {
    realHello = r;
  });
  const push = (frame: ServerFrame) => {
    // The server side of the contract: what goes out is a valid `serverFrame`.
    serverFrame.parse(frame);
    socket?.send(JSON.stringify(frame));
  };
  const next = (match: (f: RunnerFrame) => boolean) =>
    new Promise<RunnerFrame>((done) => waiters.push({ match, done }));

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/runners/session")
        return Response.json({ session: `rst_${"s".repeat(24)}`, credential: "rrt_rotated_0001" });
      if (path === "/api/v1/runners/connect" && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(_ws, raw) {
        const data: unknown = JSON.parse(String(raw));
        const parsed = runnerFrame.safeParse(data);
        if (!parsed.success) {
          invalid.push({ frame: data, issue: parsed.error.issues[0]?.message ?? "" });
          return;
        }
        const frame = parsed.data;
        sent.push(frame);
        if (frame.type === "hello") {
          hellos.push(frame);
          push({
            type: "welcome",
            runnerId: config.runnerId,
            name: "laptop",
            heartbeatMs: 25_000,
            storeKey: Buffer.alloc(32, 7).toString("base64"),
            agents: [{ ...agent, name: "Lia" }],
          });
          if (frame.hostname !== "unknown") realHello();
        }
        if (frame.type === "result") results.get(frame.id)?.(frame);
        for (const w of waiters.splice(0)) {
          if (w.match(frame)) w.done(frame);
          else waiters.push(w);
        }
      },
    },
  });

  const home = join(dir, "home");
  const config = {
    server: `http://127.0.0.1:${server.port}`,
    runnerId: "rnr_0000000000000001",
    name: "laptop",
    token: "rrt_initial_0001",
    workspaceId: "workspace_1",
    workspaceName: "Workspace",
    workDir: join(dir, "work"),
    access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: true } },
    paused: false,
    maxConcurrentJobs: 3,
    jobMaxSeconds: 3600,
    sandbox: false,
    autoUpdate: false,
  };
  writeConfig(home, config);
  const claude = fakeCliBin(dir, "claude", { kind: "claude", log: join(dir, "cli-log.jsonl") });
  const logs: string[] = [];
  const client = new RunnerClient({
    home,
    executors: ["claude_code"],
    bins: { claude, codex: "/bin/false" },
    mcpCommand: testMcpCommand(),
    sandbox: sandboxOff(),
    browser: new CdpBrowser({
      chrome,
      home: join(dir, "browser-home"),
      access: {} as Access,
      secrets: { values: async () => [], known: async () => [] } as unknown as SecretStore,
    }),
    log: (l) => logs.push(l),
    backoffBaseMs: 10,
  });
  let seq = 0;
  const ask = (op: string, args: Record<string, unknown>, stream = false) => {
    const id = `req_${++seq}`;
    const answer = new Promise<RunnerFrame>((done) => results.set(id, done));
    push({ type: "request", id, op, agent, stream, args });
    return answer;
  };
  const ok = async (op: string, args: Record<string, unknown>, stream = false) => {
    const r = await ask(op, args, stream);
    expect([op, r.type === "result" && r.ok]).toEqual([op, true]);
    return r;
  };

  try {
    client.start();
    await realHelloSeen;
    await client.ready();
    expect(hellos.map((h) => h.type === "hello" && [h.hostname === "unknown", h.workDir])).toEqual([
      [true, null],
      [false, config.workDir],
    ]);
    push({ type: "agents", agents: [{ ...agent, name: "Lia" }] });
    push({ type: "ping", at: 1 });
    await next((f) => f.type === "pong");

    await ok("exec", { command: "echo hi" }, true);
    if (ptyAvailable()) {
      const latestHello = hellos.at(-1);
      expect(
        latestHello?.type === "hello" && latestHello.features.includes(INTERACTIVE_TERMINAL_FEATURE),
      ).toBe(true);
      const ready = next(
        (f) => f.type === "output" && f.terminal?.state === "ready" && f.terminal.interactive,
      );
      const closedPty = next((f) => f.type === "output" && f.terminal?.state === "closed");
      const interactiveReq = ask(
        "exec",
        {
          command: 'read -r answer && stty size && echo "GOT:$answer"',
          pty: { cols: 80, rows: 24 },
          interactive: true,
          timeoutSeconds: 10,
        },
        true,
      );
      const readyFrame = await ready;
      if (readyFrame.type !== "output") throw new Error("expected output frame");
      push({ type: "terminal.resize", requestId: readyFrame.id, cols: 110, rows: 35 });
      push({ type: "terminal.input", requestId: readyFrame.id, data: "from-ws\n" });
      await closedPty;
      const interactiveRes = await interactiveReq;
      expect(interactiveRes.type === "result" && interactiveRes.ok).toBe(true);
      if (interactiveRes.type === "result" && interactiveRes.ok) {
        const out = interactiveRes.data as { stdout: string; exitCode: number | null };
        expect(out.exitCode).toBe(0);
        expect(out.stdout).toContain("35 110");
        expect(out.stdout).toContain("GOT:from-ws");
      }
      // Stale and unknown terminal frames are ignored cleanly without errors.
      push({ type: "terminal.input", requestId: readyFrame.id, data: "stale\n" });
      push({ type: "terminal.resize", requestId: "req_unknown_stale", cols: 80, rows: 24 });
    }
    await ok("code.eval", { code: "6 * 7" });
    const latestHello = hellos.at(-1);
    expect(latestHello?.type === "hello" && latestHello.codeMode).toBe(true);
    expect(latestHello?.type === "hello" && latestHello.features.includes(CODE_MODE_FEATURE)).toBe(true);
    await ok("code.mode", {
      code: 'await write("cm.txt", "hello"); const r = await read("cm.txt"); const u = await undo(); return { text: r.content, reverted: u.revertedCount };',
      timeoutSeconds: 15,
      policy: { mode: "auto", rules: [], sandboxed: false },
    });
    await ok("write", { path: "a.txt", content: "x" });
    await ok("read", { path: "a.txt" });
    await ok("list", { path: "." });
    const done = next((f) => f.type === "job.done");
    await ok("job.start", { jobId: "job_00000001", executor: "shell", title: "t", prompt: "echo done" });
    await done;
    push({ type: "job.ack", jobId: "job_00000001" });
    await ok("job.status", { jobId: "job_00000001" });
    await ok("job.output", { jobId: "job_00000001" });
    await ok("job.cancel", { jobId: "job_00000001" });
    await ok("secret.prepare", { requestId: "sreq_1" });
    await ok("secret.list", {});
    await ok("secret.remove", { name: "NOPE" });
    await ok("access.reduce", { disableTool: "codex" });

    // A harness turn: the fake CLI calls the agent tool, the server answers it.
    const tool = next((f) => f.type === "harness.tool");
    const turn = ask("harness.turn", {
      runId: "run_00000001",
      executor: "claude_code",
      system: "You are Lia.",
      prompt: '[[call:remember {"note":"hi"}]]',
      tools: [{ name: "remember", description: "Saves a note", inputSchema: { type: "object" } }],
    });
    const call = await tool;
    if (call.type !== "harness.tool") throw new Error("expected harness.tool");
    push({ type: "harness.tool_result", id: call.id, callId: call.callId, content: "saved", isError: false });
    const answered = await turn;
    expect(answered.type === "result" && answered.ok).toBe(true);

    // The live view of the fake Chrome: frames, then the end of the stream.
    const frame = next((f) => f.type === "live_view.frame");
    await ok("live_view.start", { fps: 15, policy });
    await frame;
    const ended = next((f) => f.type === "live_view.stream_ended");
    await ok("browser.close", {});
    await ended;
    // The error codes of the engine, made by the runner itself: a path out of the work folder, and the
    // browser used after it closed.
    const outside = await ask("read", { path: "../../outside.txt" });
    expect(outside.type === "result" && !outside.ok && outside.error.code).toBe("outside_work_dir");
    const closed = await ask("live_view.input", {
      events: [{ type: "navigate", url: "https://example.com" }],
    });
    expect(closed.type === "result" && !closed.ok && closed.error.code).toBe("browser_not_running");

    // The person pauses the runner from its CLI (the config on disk): `runner.state`.
    const paused = next((f) => f.type === "runner.state");
    writeConfig(home, { ...config, paused: true, token: "rrt_rotated_0001" });
    await paused;

    // Errors are protocol frames too.
    const unknown = await ask("nope", {});
    expect(unknown.type === "result" && !unknown.ok && unknown.error.code).toBe("bad_request");
    push({ type: "cancel", id: "req_none" });
    push({ type: "rejected", reason: "revoked", message: "bye" });
    expect(await client.exited).toBe("revoked");
  } finally {
    await client.stop();
    server.stop(true);
  }

  expect(invalid).toEqual([]);
  expect(logs.filter((l) => l.includes("does not understand"))).toEqual([]);
  const types = new Set(sent.map((f) => (f.type === "result" ? `result.${f.ok}` : f.type)));
  expect([...types].sort()).toEqual(
    [
      "access.changed",
      // The first hello of a process goes before any mask is read: the CLI states follow the welcome.
      "cli.changed",
      "harness.event",
      "harness.tool",
      "hello",
      "job.done",
      "job.event",
      "live_view.frame",
      "live_view.stream_ended",
      "output",
      "pong",
      "result.false",
      "result.true",
      "runner.state",
    ].sort(),
  );
}, 60_000);

test("the frames built outside the request loop pass the schema too", () => {
  // `cli.changed` goes out every 10 minutes and `sandbox.changed` when the person flips the sandbox; their
  // payloads come from the same producers the client uses.
  const cli = new CliWatch({
    bins: { claude: "claude", codex: "codex" },
    installed: ["claude_code", "codex"],
    run: (cmd, args) =>
      args[0] === "--version"
        ? { status: 0, stdout: `${cmd} 1.0.0` }
        : cmd === "claude"
          ? { status: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}' }
          : { status: 0, stdout: "", stderr: "Logged in using ChatGPT" },
  });
  const frames: RunnerFrame[] = [
    { type: "cli.changed", cli: cli.states() },
    { type: "sandbox.changed", sandbox: sandboxOff().status() },
  ];
  for (const f of frames) expect(runnerFrame.safeParse(f).success).toBe(true);
});

test("each renamed error code goes out as a valid result frame by the client's real send", () => {
  for (const code of ["outside_work_dir", "browser_not_running", "sandbox_not_ready"] as const) {
    const frame: RunnerFrame = { type: "result", id: "req_1", ok: false, error: { code, message: "m" } };
    expect([code, runnerFrame.safeParse(frame).success]).toEqual([code, true]);
    const sent: string[] = [];
    const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
    Object.assign(c, {
      ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(s) },
      maskState: { kind: "empty" },
      heldFrames: [],
      opts: { log: () => {} },
    });
    (Reflect.get(c, "send") as (f: RunnerFrame, m: [string, string][]) => boolean).call(c, frame, []);
    expect(sent.map((s) => JSON.parse(s))).toEqual([frame]);
  }
});

test("a CDP command Chrome never answers leaves the pending table at its deadline; a late answer is ignored", async () => {
  const late: ((answer: string) => void)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.method === "Runtime.evaluate")
          late.push((v) => ws.send(JSON.stringify({ id: m.id, result: v })));
        else ws.send(JSON.stringify({ id: m.id, result: { ok: m.method } }));
      },
    },
  });
  const cdp = await Cdp.connect(`ws://127.0.0.1:${server.port}/`);
  try {
    expect(await cdp.send("Page.enable")).toEqual({ ok: "Page.enable" });
    const hung = cdp.send("Runtime.evaluate", { expression: "1" }, undefined, 50).catch((e) => e);
    expect(cdp.waiting).toBe(1);
    expect(await hung).toBeInstanceOf(CdpTimeout);
    expect(cdp.waiting).toBe(0);
    // Its answer comes after all: nobody waits for it and the next command gets its own.
    late[0]?.("late");
    expect(await cdp.send("Page.disable")).toEqual({ ok: "Page.disable" });
    expect(cdp.waiting).toBe(0);
  } finally {
    cdp.close();
    server.stop(true);
  }
});

test("a CDP command that cannot be serialized fails at once and leaves nothing pending", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
    websocket: { message: () => {} },
  });
  const cdp = await Cdp.connect(`ws://127.0.0.1:${server.port}/`);
  try {
    const failed = cdp.send("Runtime.evaluate", { expression: 1n }).catch((e: Error) => e);
    expect(cdp.waiting).toBe(0);
    expect(await failed).toBeInstanceOf(TypeError);
    expect(cdp.waiting).toBe(0);
  } finally {
    cdp.close();
    server.stop(true);
  }
});
