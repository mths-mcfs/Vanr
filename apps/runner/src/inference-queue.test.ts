import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import type { HarnessEvent, HarnessTurnResult, RunnerFrame, SectorScope } from "@vanr/core/runner-protocol";
import { Access, agentDir, type Principal, RunnerError, sectorPrincipal } from "./access";
import { CliWatch } from "./cli";
import { RunnerClient } from "./client";
import { Harnesses, type HarnessTurnArgs } from "./harness";
import { InferenceQueue, type InferenceStartArgs } from "./inference-queue";
import { McpBridge, type ToolOutcome } from "./mcp";
import { OpLedger } from "./op-ledger";
import type { Masks } from "./outbound";
import { defaultPolicyContext, sandboxOff } from "./sandbox";
import { fakeCliBin, fakeCliLog, testMcpCommand } from "./testing/fake-cli";

const rootDir = mkdtempSync(join(tmpdir(), "vanr-inference-queue-"));
const fresh = (name: string) => mkdtempSync(join(rootDir, `${name}-`));

const agent: Principal = { id: "agt_0000000012345678", handle: "lia" };
const scopeOf = (sectorId: string, workspaceId = "workspace_1"): SectorScope => ({
  workspaceId,
  sectorId,
  secretAllowlist: [],
  folders: [],
});
const sectorOf = (sectorId: string, workspaceId = "workspace_1"): Principal =>
  sectorPrincipal(scopeOf(sectorId, workspaceId));

const sampleResult = (text = "completed text"): HarnessTurnResult => ({
  text,
  usage: { inputTokens: 12, outputTokens: 8, cachedTokens: 3 },
  model: "claude-sonnet-4",
});

const startArgs = (overrides: Partial<InferenceStartArgs> = {}): InferenceStartArgs => ({
  requestId: "inf_req_00000001",
  attemptId: "inf_att_00000001",
  executor: "claude_code",
  model: "claude-sonnet-4",
  system: "CONFIDENTIAL_SYSTEM_PROMPT_MARKER",
  prompt: "CONFIDENTIAL_USER_PROMPT_MARKER",
  tools: [],
  hasTools: false,
  ...overrides,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(2);
  }
}

function readJournal(home: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(join(home, "inference", "journal.json"), "utf8")) as Record<
    string,
    unknown
  >[];
}

function createHarness() {
  const home = fresh("home");
  const sent: RunnerFrame[] = [];
  let connected = true;
  let clock = 1_700_000_000_000;
  let knownMasks: Masks = [];
  const createQueue = (
    runTurn: InferenceQueue["start"] extends never
      ? never
      : ConstructorParameters<typeof InferenceQueue>[0]["runTurn"],
    extra: Partial<ConstructorParameters<typeof InferenceQueue>[0]> = {},
  ) =>
    new InferenceQueue({
      home,
      send: (frame) => {
        if (!connected) return false;
        sent.push(frame);
        return true;
      },
      isConnected: () => connected,
      knownMasks: () => knownMasks,
      now: () => clock,
      runTurn,
      ...extra,
    });
  return {
    home,
    sent,
    setConnected: (v: boolean) => {
      connected = v;
    },
    setClock: (v: number) => {
      clock = v;
    },
    setKnownMasks: (masks: Masks) => {
      knownMasks = masks;
    },
    journalDir: join(home, "inference"),
    journalPath: join(home, "inference", "journal.json"),
    createQueue,
  };
}

let bridge: McpBridge;
let cliCounter = 0;

beforeAll(() => {
  bridge = new McpBridge(join(rootDir, "mcp-home"));
});

afterAll(() => {
  bridge.close();
  rmSync(rootDir, { recursive: true, force: true });
});

describe("InferenceQueue durability and redelivery", () => {
  test("no-tool turn survives disconnect, persists masked private journal without prompt/system, redelivers until ack, and expires by TTL", async () => {
    const h = createHarness();
    const secret = "sk-super-secret-value-987654";
    h.setKnownMasks([[secret, "[secret:API_KEY]"]]);
    const turnGate = deferred<HarnessTurnResult>();
    let capturedSignal: AbortSignal | undefined;
    const queue = h.createQueue(
      async (_principal, _args, io) => {
        capturedSignal = io.signal;
        return await turnGate.promise;
      },
      { ttlMs: 1000 },
    );

    const started = queue.start(agent, startArgs({ reconnectWindowMs: 50 }));
    expect(started.status).toBe("running");
    expect(started.deduplicated).toBe(false);
    await waitFor(() => capturedSignal !== undefined);

    const runningRaw = readFileSync(h.journalPath, "utf8");
    expect(runningRaw).not.toContain("CONFIDENTIAL_USER_PROMPT_MARKER");
    expect(runningRaw).not.toContain("CONFIDENTIAL_SYSTEM_PROMPT_MARKER");

    h.setConnected(false);
    queue.onDisconnect();
    expect(capturedSignal?.aborted).toBe(false);
    await Bun.sleep(75);
    expect(capturedSignal?.aborted).toBe(false);

    turnGate.resolve(sampleResult(`answer with ${secret}`));
    await waitFor(() => readJournal(h.home)[0]?.status === "completed");

    expect(statSync(h.journalDir).mode & 0o777).toBe(0o700);
    expect(statSync(h.journalPath).mode & 0o777).toBe(0o600);
    const offlineRaw = readFileSync(h.journalPath, "utf8");
    expect(offlineRaw).not.toContain("CONFIDENTIAL_USER_PROMPT_MARKER");
    expect(offlineRaw).not.toContain("CONFIDENTIAL_SYSTEM_PROMPT_MARKER");
    expect(offlineRaw).not.toContain(secret);
    expect(offlineRaw).toContain("[secret:API_KEY]");
    expect(h.sent).toEqual([]);

    h.setConnected(true);
    queue.onReconnect();
    const doneFrames = () => h.sent.filter((f) => f.type === "inference.done");
    expect(doneFrames()).toHaveLength(1);
    expect(doneFrames()[0]).toMatchObject({
      type: "inference.done",
      requestId: "inf_req_00000001",
      attemptId: "inf_att_00000001",
      status: "completed",
      result: { text: "answer with [secret:API_KEY]" },
    });

    queue.onReconnect();
    expect(doneFrames()).toHaveLength(2);

    expect(queue.ack("inf_req_00000001")).toBe(true);
    const ackedJournal = readJournal(h.home);
    expect(ackedJournal).toHaveLength(1);
    expect(ackedJournal[0]).toMatchObject({
      requestId: "inf_req_00000001",
      delivered: true,
      result: null,
      error: null,
    });
    expect(readFileSync(h.journalPath, "utf8")).not.toContain("[secret:API_KEY]");

    queue.onReconnect();
    expect(doneFrames()).toHaveLength(2);

    h.setClock(1_700_000_002_000);
    queue.redeliver();
    expect(readJournal(h.home)).toEqual([]);
    expect(() => queue.status(agent, "inf_req_00000001")).toThrow(RunnerError);
  });

  test("tool-bearing turn survives reconnect within grace window and replays unsettled call with same callId", async () => {
    const h = createHarness();
    const turnDone = deferred<HarnessTurnResult>();
    let capturedSignal: AbortSignal | undefined;
    let resolvedTool: ToolOutcome | undefined;

    const queue = h.createQueue(async (_principal, _args, io) => {
      capturedSignal = io.signal;
      resolvedTool = await io.callTool("lookup_doc", { id: "doc_1" }, "call_stable_1");
      turnDone.resolve(sampleResult(`tool said: ${resolvedTool.content}`));
      return await turnDone.promise;
    });

    queue.start(
      agent,
      startArgs({
        requestId: "inf_tool_recover",
        hasTools: true,
        tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 120,
      }),
    );

    await waitFor(() => h.sent.some((f) => f.type === "harness.tool"));
    expect(h.sent[0]).toEqual({
      type: "harness.tool",
      id: "inf_tool_recover",
      callId: "call_stable_1",
      name: "lookup_doc",
      input: { id: "doc_1" },
    });

    h.setConnected(false);
    queue.onDisconnect();
    await Bun.sleep(25);
    expect(capturedSignal?.aborted).toBe(false);

    h.setConnected(true);
    queue.onReconnect();
    const toolFrames = h.sent.filter((f) => f.type === "harness.tool");
    expect(toolFrames).toHaveLength(2);
    expect(toolFrames[1]).toEqual(toolFrames[0]);

    expect(
      queue.onToolResult("inf_tool_recover", "call_stable_1", { content: "found-42", isError: false }),
    ).toBe(true);
    await waitFor(() => h.sent.some((f) => f.type === "inference.done"));
    expect(capturedSignal?.aborted).toBe(false);
    expect(resolvedTool).toEqual({ content: "found-42", isError: false });
    expect(h.sent.find((f) => f.type === "inference.done")).toMatchObject({
      type: "inference.done",
      requestId: "inf_tool_recover",
      status: "completed",
      result: { text: "tool said: found-42" },
    });
  });

  test("tool-bearing turn aborts and interrupts fail-closed when reconnect window expires", async () => {
    const h = createHarness();
    const aborted = deferred<void>();
    let runs = 0;
    let toolOutcome: ToolOutcome | undefined;

    const queue = h.createQueue(async (_principal, _args, io) => {
      runs += 1;
      io.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      toolOutcome = await io.callTool("lookup_doc", { id: "doc_2" }, "call_expire_1");
      return sampleResult("should not win");
    });

    queue.start(
      agent,
      startArgs({
        requestId: "inf_tool_expire1",
        hasTools: true,
        tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 60,
      }),
    );

    await waitFor(() => h.sent.some((f) => f.type === "harness.tool"));
    h.setConnected(false);
    queue.onDisconnect();

    await aborted.promise;
    await waitFor(() => toolOutcome !== undefined);
    expect(toolOutcome?.isError).toBe(true);

    const persisted = readJournal(h.home);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      requestId: "inf_tool_expire1",
      status: "interrupted",
      delivered: false,
      result: null,
      error: { failureClass: "unknown" },
    });

    h.setConnected(true);
    queue.onReconnect();
    const done = h.sent.find((f) => f.type === "inference.done");
    expect(done).toMatchObject({
      type: "inference.done",
      requestId: "inf_tool_expire1",
      status: "interrupted",
      result: null,
      error: { failureClass: "unknown" },
    });
    expect(runs).toBe(1);
  });

  test("enforces idempotency, principal isolation, and tool callId deduplication", async () => {
    const h = createHarness();
    const turnGate = deferred<HarnessTurnResult>();
    let runs = 0;
    const queue = h.createQueue(
      async () => {
        runs += 1;
        return await turnGate.promise;
      },
      { maxConcurrent: () => 1 },
    );

    const req = startArgs({
      requestId: "inf_dedupe_00001",
      hasTools: true,
      tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
    });

    const first = queue.start(agent, req);
    expect(first.deduplicated).toBe(false);
    expect(first.status).toBe("running");

    const dupRunning = queue.start(agent, req);
    expect(dupRunning.deduplicated).toBe(true);
    expect(dupRunning.status).toBe("running");
    expect(runs).toBe(1);

    const otherSector = sectorOf("sec_b");
    let startErr: unknown;
    try {
      queue.start(otherSector, req);
    } catch (err) {
      startErr = err;
    }
    expect(startErr).toBeInstanceOf(RunnerError);
    expect((startErr as RunnerError).code).toBe("not_allowed");

    let statusErr: unknown;
    try {
      queue.status(otherSector, req.requestId);
    } catch (err) {
      statusErr = err;
    }
    expect(statusErr).toBeInstanceOf(RunnerError);
    expect((statusErr as RunnerError).code).toBe("not_found");

    let cancelErr: unknown;
    try {
      queue.cancel(otherSector, req.requestId);
    } catch (err) {
      cancelErr = err;
    }
    expect(cancelErr).toBeInstanceOf(RunnerError);
    expect((cancelErr as RunnerError).code).toBe("not_found");

    const p1 = queue.invokeTool(req.requestId, "call_dup_1", "ping", { n: 1 });
    const p2 = queue.invokeTool(req.requestId, "call_dup_1", "ping", { n: 1 });
    expect(p1).toBe(p2);
    expect(h.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);

    const emptyIdOutcome = await queue.invokeTool(req.requestId, "", "ping", { n: 2 });
    expect(emptyIdOutcome.isError).toBe(true);
    expect(h.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);

    expect(queue.onToolResult("inf_other_request", "call_dup_1", { content: "wrong", isError: false })).toBe(
      false,
    );
    let settled = false;
    void p1.then(() => {
      settled = true;
    });
    await Bun.sleep(5);
    expect(settled).toBe(false);

    expect(queue.onToolResult(req.requestId, "call_dup_1", { content: "first", isError: false })).toBe(true);
    expect(queue.onToolResult(req.requestId, "call_dup_1", { content: "second", isError: true })).toBe(true);
    expect(await p1).toEqual({ content: "first", isError: false });

    const cached = await queue.invokeTool(req.requestId, "call_dup_1", "ping", { n: 1 });
    expect(cached).toEqual({ content: "first", isError: false });
    expect(h.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);

    turnGate.resolve(sampleResult("done-once"));
    await waitFor(() => queue.status(agent, req.requestId).status === "completed");

    const dupCompleted = queue.start(agent, req);
    expect(dupCompleted.deduplicated).toBe(true);
    expect(dupCompleted.status).toBe("completed");
    expect(runs).toBe(1);
  });

  test("startup recovery converts persisted running entries to interrupted unknown and redelivers on reconnect", () => {
    const h = createHarness();
    mkdirSync(h.journalDir, { recursive: true, mode: 0o700 });
    const seed = [
      {
        requestId: "inf_recover_0001",
        attemptId: "inf_att_recover1",
        scopeKey: "",
        agentId: agent.id,
        executor: "claude_code",
        model: "claude-sonnet-4",
        hasTools: false,
        status: "running",
        result: null,
        error: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        delivered: false,
        expiresAt: 1_700_000_060_000,
      },
    ];
    writeFileSync(h.journalPath, JSON.stringify(seed));

    let runs = 0;
    const queue = h.createQueue(async () => {
      runs += 1;
      return sampleResult("never");
    });

    const recovered = queue.status(agent, "inf_recover_0001");
    expect(recovered.status).toBe("interrupted");
    expect(recovered.delivered).toBe(false);
    expect(recovered.error?.failureClass).toBe("unknown");

    queue.onReconnect();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      type: "inference.done",
      requestId: "inf_recover_0001",
      attemptId: "inf_att_recover1",
      status: "interrupted",
      result: null,
      error: { failureClass: "unknown" },
    });
    expect(runs).toBe(0);
  });
});

describe("Sector principal harness isolation and client dispatch", () => {
  test("Harnesses.turn runs sector principal in isolated workdir with compute-only mode and rejects missing scope", async () => {
    const home = fresh("harness-home");
    const workDir = fresh("harness-ws");
    const log = join(rootDir, `sector-claude-${++cliCounter}.jsonl`);
    const bin = fakeCliBin(rootDir, `sector-claude-${cliCounter}`, { kind: "claude", log });
    const bins = { claude: bin, codex: "/bin/false" };
    const tools = { claude: true, codex: true, commands: false, browser: false };
    const access = new Access(() => ({
      access: { folders: [], tools } as unknown as RunnerAccess,
      workDir,
      paused: false,
    }));
    const cli = new CliWatch({ bins, installed: ["claude_code"] });
    const harnesses = new Harnesses({
      home,
      access,
      bins,
      cli,
      bridge,
      mcpCommand: testMcpCommand(),
      sandbox: sandboxOff(),
      policy: defaultPolicyContext(home),
    });

    const events: HarnessEvent[] = [];
    const io = {
      signal: new AbortController().signal,
      emit: (e: HarnessEvent) => events.push(e),
      callTool: async (): Promise<ToolOutcome> => ({ content: "unused", isError: true }),
    };

    const scope = scopeOf("sec_alpha");
    const turnArgs: HarnessTurnArgs = {
      runId: "run_sector_0001",
      executor: "claude_code",
      system: "Sector system",
      prompt: "Summarize cleanly",
      tools: [],
    };

    const res = await harnesses.turn(sectorPrincipal(scope), turnArgs, io);
    expect(res.text).toBe("Hi from Claude Code.");

    const harnessWork = join(home, "harness", "work");
    const sectorWorkdir = join(harnessWork, ".sectors", scope.workspaceId, scope.sectorId, "sector");
    expect(existsSync(sectorWorkdir)).toBe(true);
    expect(existsSync(join(harnessWork, agentDir(agent)))).toBe(false);
    expect(readdirSync(harnessWork)).toEqual([".sectors"]);

    const [seen] = fakeCliLog(log);
    const argv = (seen?.args ?? []) as string[];
    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(argv).not.toContain("--allowedTools");
    expect(seen?.tools).toEqual([]);

    let missingScopeErr: unknown;
    try {
      await harnesses.turn({ id: "sector:sec_alpha", handle: "sector", sector: true }, turnArgs, io);
    } catch (err) {
      missingScopeErr = err;
    }
    expect(missingScopeErr).toBeInstanceOf(RunnerError);
    expect((missingScopeErr as RunnerError).code).toBe("bad_request");
  });

  test("RunnerClient.onRequest accepts sector principal inference ops in runner workspace and rejects cross-workspace scope", async () => {
    const home = fresh("client-home");
    const sent: RunnerFrame[] = [];
    const seenPrincipals: Principal[] = [];
    const turnGate = deferred<HarnessTurnResult>();
    const inference = new InferenceQueue({
      home,
      send: (frame) => {
        sent.push(frame);
        return true;
      },
      isConnected: () => true,
      runTurn: async (principal) => {
        seenPrincipals.push(principal);
        return await turnGate.promise;
      },
    });
    const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
    Object.assign(c, {
      ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(JSON.parse(s)) },
      inflight: new Map<string, AbortController>(),
      terminals: new Map(),
      maskState: { kind: "empty" },
      heldFrames: [],
      reading: null,
      readFailures: 0,
      secrets: { masks: async () => [] },
      opts: { log: () => {}, home },
      config: { workspaceId: "workspace_1" },
      ledger: new OpLedger(fresh("client-ledger")),
      inference,
      harnesses: {
        turn: async (principal: Principal) => {
          seenPrincipals.push(principal);
          return sampleResult("sector-turn");
        },
      },
    });

    const request = (id: string, op: string, args: Record<string, unknown>, scope = scopeOf("sec_a")) =>
      (Reflect.get(c, "onRequest") as (f: unknown) => Promise<void>).call(c, {
        type: "request",
        id,
        op,
        agent: null,
        stream: false,
        scope,
        args,
      });

    const resultOf = (id: string) =>
      sent.find((f) => f.type === "result" && f.id === id) as Extract<RunnerFrame, { type: "result" }>;

    await request("req_ht", "harness.turn", {
      runId: "run_sector_client",
      executor: "claude_code",
      system: "s",
      prompt: "p",
      tools: [],
    });
    expect(resultOf("req_ht")).toMatchObject({ ok: true, data: { text: "sector-turn" } });

    await request("req_is", "inference.start", {
      requestId: "inf_client_00001",
      executor: "claude_code",
      system: "s",
      prompt: "p",
      tools: [],
      hasTools: false,
    });
    expect(resultOf("req_is")).toMatchObject({
      ok: true,
      data: { requestId: "inf_client_00001", status: "running", deduplicated: false },
    });

    await request("req_ist", "inference.status", { requestId: "inf_client_00001" });
    expect(resultOf("req_ist")).toMatchObject({
      ok: true,
      data: { requestId: "inf_client_00001", status: "running" },
    });

    await request("req_ic", "inference.cancel", { requestId: "inf_client_00001" });
    expect(resultOf("req_ic")).toMatchObject({
      ok: true,
      data: { requestId: "inf_client_00001", status: "canceled", canceled: true },
    });
    turnGate.resolve(sampleResult("late"));

    expect(seenPrincipals).toEqual([sectorOf("sec_a"), sectorOf("sec_a")]);

    for (const [id, op, args] of [
      [
        "req_ht_x",
        "harness.turn",
        { runId: "run_sector_cross", executor: "claude_code", system: "s", prompt: "p", tools: [] },
      ],
      [
        "req_is_x",
        "inference.start",
        {
          requestId: "inf_client_cross",
          executor: "claude_code",
          system: "s",
          prompt: "p",
          tools: [],
          hasTools: false,
        },
      ],
      ["req_ist_x", "inference.status", { requestId: "inf_client_00001" }],
      ["req_ic_x", "inference.cancel", { requestId: "inf_client_00001" }],
    ] as const) {
      await request(id, op, args, scopeOf("sec_a", "workspace_2"));
      expect(resultOf(id)).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    }
  });
});
