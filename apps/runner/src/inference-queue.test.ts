import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import type { HarnessEvent, HarnessTurnResult, RunnerFrame, SectorScope } from "@vanr/core/runner-protocol";
import { Access, agentDir, type Principal, RunnerError, sectorPrincipal } from "./access";
import { CliWatch } from "./cli";
import { RunnerClient } from "./client";
import { configPath, type RunnerConfig, writeConfig } from "./config";
import { Harnesses, type HarnessTurnArgs } from "./harness";
import {
  InferenceQueue,
  type InferenceQueueOptions,
  type InferenceStartArgs,
  pairingKeyOf,
} from "./inference-queue";
import { McpBridge, type ToolOutcome } from "./mcp";
import { OpLedger } from "./op-ledger";
import type { Masks } from "./outbound";
import { agentCliStateDir, type CommandSandbox, sandboxOff, type WrapInput } from "./sandbox";
import { fakeCliBin, fakeCliLog, testMcpCommand } from "./testing/fake-cli";
import { signedInPolicy } from "./testing/sandbox";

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

function journalDirFor(home: string, pairingKey = "default"): string {
  const hash = createHash("sha256").update(pairingKey).digest("hex");
  return join(home, "inference", hash);
}

function journalPathFor(home: string, pairingKey = "default"): string {
  return join(journalDirFor(home, pairingKey), "journal.json");
}

function readJournal(home: string, pairingKey = "default"): Record<string, unknown>[] {
  return JSON.parse(readFileSync(journalPathFor(home, pairingKey), "utf8")) as Record<string, unknown>[];
}

function createHarness(pairingKey = "default") {
  const home = fresh("home");
  const sent: RunnerFrame[] = [];
  let connected = true;
  let clock = 1_700_000_000_000;
  let knownMasks: Masks = [];
  let sendFilter: ((frame: RunnerFrame) => boolean) | null = null;
  const createQueue = (
    runTurn: InferenceQueueOptions["runTurn"],
    extra: Partial<InferenceQueueOptions> = {},
  ) =>
    new InferenceQueue({
      home,
      ...(pairingKey !== "default" ? { pairingKey } : {}),
      send: (frame) => {
        if (!connected) return false;
        if (sendFilter && !sendFilter(frame)) return false;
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
    setSendFilter: (fn: ((frame: RunnerFrame) => boolean) | null) => {
      sendFilter = fn;
    },
    journalDir: journalDirFor(home, pairingKey),
    journalPath: journalPathFor(home, pairingKey),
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

  test("retains 201+ acknowledged dedupe tombstones and evicts oldest acked first when over maxAcked", async () => {
    const h = createHarness();
    let runs = 0;
    const queue = h.createQueue(async (_principal, turnArgs) => {
      runs += 1;
      return sampleResult(`ok-${turnArgs.runId}`);
    });

    for (let i = 1; i <= 201; i++) {
      const requestId = `inf_ack_${String(i).padStart(6, "0")}`;
      queue.start(agent, startArgs({ requestId }));
      await waitFor(() => queue.status(agent, requestId).status === "completed");
      expect(queue.ack(requestId)).toBe(true);
    }

    expect(runs).toBe(201);
    const dup201 = queue.start(agent, startArgs({ requestId: "inf_ack_000201" }));
    expect(dup201.deduplicated).toBe(true);
    expect(dup201.status).toBe("completed");
    expect(runs).toBe(201);

    const h2 = createHarness();
    let runs2 = 0;
    const capped = h2.createQueue(
      async (_principal, turnArgs) => {
        runs2 += 1;
        return sampleResult(`cap-${turnArgs.runId}`);
      },
      { maxAcked: 2 },
    );
    for (const [id, at] of [
      ["inf_cap_000001", 1_700_000_000_010],
      ["inf_cap_000002", 1_700_000_000_020],
      ["inf_cap_000003", 1_700_000_000_030],
    ] as const) {
      capped.start(agent, startArgs({ requestId: id }));
      await waitFor(() => capped.status(agent, id).status === "completed");
      h2.setClock(at);
      expect(capped.ack(id)).toBe(true);
    }
    expect(runs2).toBe(3);
    expect(readJournal(h2.home).map((e) => e.requestId)).toEqual(["inf_cap_000002", "inf_cap_000003"]);
    expect(capped.start(agent, startArgs({ requestId: "inf_cap_000003" })).deduplicated).toBe(true);
    expect(runs2).toBe(3);
    expect(() => capped.status(agent, "inf_cap_000001")).toThrow(RunnerError);
  });

  test("rolls back start() on journal write failure and always aborts active turns on abort write failure", async () => {
    const h = createHarness();
    const errors: unknown[] = [];
    let runs = 0;
    const gate = deferred<HarnessTurnResult>();
    const signals: AbortSignal[] = [];
    const queue = h.createQueue(
      async (_principal, _turnArgs, io) => {
        runs += 1;
        signals.push(io.signal);
        return await gate.promise;
      },
      { onError: (err) => errors.push(err) },
    );

    mkdirSync(h.journalPath, { recursive: true });
    expect(() => queue.start(agent, startArgs({ requestId: "inf_fail_start_1" }))).toThrow();
    expect(runs).toBe(0);
    expect(() => queue.status(agent, "inf_fail_start_1")).toThrow(RunnerError);

    rmSync(h.journalPath, { recursive: true, force: true });
    const retried = queue.start(agent, startArgs({ requestId: "inf_fail_start_1" }));
    expect(retried.deduplicated).toBe(false);
    expect(runs).toBe(1);

    rmSync(h.journalPath, { force: true });
    mkdirSync(h.journalPath, { recursive: true });
    const canceled = queue.cancel(agent, "inf_fail_start_1");
    expect(canceled).toEqual({ requestId: "inf_fail_start_1", status: "canceled", canceled: true });
    expect(signals[0]?.aborted).toBe(true);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(
      h.sent.find((f) => f.type === "inference.done" && f.requestId === "inf_fail_start_1"),
    ).toMatchObject({ status: "canceled", result: null });

    const hThrow = createHarness();
    const gateThrow = deferred<HarnessTurnResult>();
    let throwSignal: AbortSignal | undefined;
    const throwingQueue = hThrow.createQueue(
      async (_principal, _turnArgs, io) => {
        throwSignal = io.signal;
        return await gateThrow.promise;
      },
      {
        onError: () => {
          throw new Error("onError boom");
        },
      },
    );
    throwingQueue.start(agent, startArgs({ requestId: "inf_fail_throw_1" }));
    rmSync(hThrow.journalPath, { force: true });
    mkdirSync(hThrow.journalPath, { recursive: true });
    expect(() => throwingQueue.cancel(agent, "inf_fail_throw_1")).toThrow("onError boom");
    expect(throwSignal?.aborted).toBe(true);

    const hExpire = createHarness();
    let expireSignal: AbortSignal | undefined;
    let expireTool: ToolOutcome | undefined;
    const expireErrors: unknown[] = [];
    const expireQueue = hExpire.createQueue(
      async (_principal, _turnArgs, io) => {
        expireSignal = io.signal;
        expireTool = await io.callTool("lookup", {}, "call_fail_exp");
        return sampleResult("never");
      },
      { onError: (err) => expireErrors.push(err) },
    );
    expireQueue.start(
      agent,
      startArgs({
        requestId: "inf_fail_exp_001",
        hasTools: true,
        tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 40,
      }),
    );
    await waitFor(() => hExpire.sent.some((f) => f.type === "harness.tool"));
    rmSync(hExpire.journalPath, { force: true });
    mkdirSync(hExpire.journalPath, { recursive: true });
    hExpire.setConnected(false);
    expireQueue.onDisconnect();
    await waitFor(() => expireSignal?.aborted === true);
    await waitFor(() => expireTool !== undefined);
    expect(expireTool?.isError).toBe(true);
    expect(expireErrors.length).toBeGreaterThanOrEqual(1);

    gate.resolve(sampleResult("late"));
    gateThrow.resolve(sampleResult("late"));
  });

  test("classifies failureClass as unknown after tool or emit progress and keeps strict pre-spawn not_started", async () => {
    const h = createHarness();
    const queue = h.createQueue(async (_principal, turnArgs, io) => {
      if (turnArgs.runId === "inf_prog_planlim") {
        await io.callTool("lookup", {}, "call_prog_1");
        throw new RunnerError("plan_limit", "limit hit");
      }
      if (turnArgs.runId === "inf_prog_noslot1") {
        await io.callTool("lookup", {}, "call_prog_2");
        throw new RunnerError("no_slot", "slot lost");
      }
      if (turnArgs.runId === "inf_prog_emit_01") {
        io.emit({ kind: "text", text: "partial" });
        throw new RunnerError("no_slot", "slot lost after text");
      }
      if (turnArgs.runId === "inf_pre_planlim1") {
        throw new RunnerError("plan_limit", "limit");
      }
      if (turnArgs.runId === "inf_pre_notlog01") {
        throw new RunnerError("not_logged_in", "auth");
      }
      throw new RunnerError("no_slot", "full");
    });

    const toolDef = [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }];
    queue.start(agent, startArgs({ requestId: "inf_prog_planlim", hasTools: true, tools: toolDef }));
    await waitFor(() => h.sent.some((f) => f.type === "harness.tool" && f.id === "inf_prog_planlim"));
    queue.onToolResult("inf_prog_planlim", "call_prog_1", { content: "ok", isError: false });
    await waitFor(() => queue.status(agent, "inf_prog_planlim").status === "failed");
    expect(queue.status(agent, "inf_prog_planlim").error?.failureClass).toBe("unknown");

    queue.start(agent, startArgs({ requestId: "inf_prog_noslot1", hasTools: true, tools: toolDef }));
    await waitFor(() => h.sent.some((f) => f.type === "harness.tool" && f.id === "inf_prog_noslot1"));
    queue.onToolResult("inf_prog_noslot1", "call_prog_2", { content: "ok", isError: false });
    await waitFor(() => queue.status(agent, "inf_prog_noslot1").status === "failed");
    expect(queue.status(agent, "inf_prog_noslot1").error?.failureClass).toBe("unknown");

    queue.start(agent, startArgs({ requestId: "inf_prog_emit_01" }));
    await waitFor(() => queue.status(agent, "inf_prog_emit_01").status === "failed");
    expect(queue.status(agent, "inf_prog_emit_01").error?.failureClass).toBe("unknown");

    queue.start(agent, startArgs({ requestId: "inf_pre_planlim1" }));
    await waitFor(() => queue.status(agent, "inf_pre_planlim1").status === "failed");
    expect(queue.status(agent, "inf_pre_planlim1").error?.failureClass).toBe("unknown");

    queue.start(agent, startArgs({ requestId: "inf_pre_notlog01" }));
    await waitFor(() => queue.status(agent, "inf_pre_notlog01").status === "failed");
    expect(queue.status(agent, "inf_pre_notlog01").error?.failureClass).toBe("unknown");

    queue.start(agent, startArgs({ requestId: "inf_pre_noslot01" }));
    await waitFor(() => queue.status(agent, "inf_pre_noslot01").status === "failed");
    expect(queue.status(agent, "inf_pre_noslot01").error?.failureClass).toBe("not_started");
  });

  test("retains original reconnect deadline when replay send fails and ignores stale welcome after close", async () => {
    const h = createHarness();
    const aborted = deferred<void>();
    let capturedSignal: AbortSignal | undefined;
    const queue = h.createQueue(async (_principal, _turnArgs, io) => {
      capturedSignal = io.signal;
      io.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await io.callTool("lookup", { n: 1 }, "call_replay_fail");
      return sampleResult("never");
    });

    queue.start(
      agent,
      startArgs({
        requestId: "inf_replay_fail1",
        hasTools: true,
        tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 240,
      }),
    );
    await waitFor(() => h.sent.some((f) => f.type === "harness.tool"));

    const disconnectedAt = Date.now();
    h.setConnected(false);
    queue.onDisconnect();
    await Bun.sleep(120);

    h.setConnected(true);
    h.setSendFilter((frame) => frame.type !== "harness.tool");
    queue.onReconnect();
    expect(capturedSignal?.aborted).toBe(false);

    await aborted.promise;
    const elapsedMs = Date.now() - disconnectedAt;
    expect(elapsedMs).toBeLessThan(340);
    expect(queue.status(agent, "inf_replay_fail1")).toMatchObject({
      status: "interrupted",
      result: null,
      error: { code: "offline", failureClass: "unknown" },
    });

    for (const stage of ["unlock", "masks"] as const) {
      const hs = createHarness();
      const staleAborted = deferred<void>();
      let staleSignal: AbortSignal | undefined;
      const staleQueue = hs.createQueue(async (_principal, _turnArgs, io) => {
        staleSignal = io.signal;
        io.signal.addEventListener("abort", () => staleAborted.resolve(), { once: true });
        await io.callTool("lookup", { stage }, `call_stale_${stage}`);
        return sampleResult("never");
      });
      staleQueue.start(
        agent,
        startArgs({
          requestId: `inf_stale_${stage}`,
          hasTools: true,
          tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }],
          reconnectWindowMs: 70,
        }),
      );
      await waitFor(() => hs.sent.some((f) => f.type === "harness.tool"));

      const gate = deferred<void>();
      const socket1 = { readyState: WebSocket.OPEN } as WebSocket;
      const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
      Object.assign(c, {
        ws: socket1,
        hadWelcome: false,
        heartbeatMs: 30_000,
        config: { name: "r" },
        secrets: {
          unlock: async () => {
            if (stage === "unlock") await gate.promise;
          },
          lock: () => {},
        },
        jobs: { redeliver: () => {} },
        inference: staleQueue,
        saveAgents: () => {},
        refreshMasks: async () => {
          if (stage === "masks") await gate.promise;
        },
        saveConfig: () => {},
        log: () => {},
        recheckCli: () => {},
        cliSent: "ok",
        welcomeWaiters: [],
      });

      const onFrame = Reflect.get(c, "onFrame") as (frame: unknown, ws?: WebSocket) => Promise<void>;
      const welcomePromise = onFrame.call(
        c,
        {
          type: "welcome",
          runnerId: "rnr_1",
          name: "r",
          heartbeatMs: 30_000,
          storeKey: "k",
          agents: [],
        },
        socket1,
      );
      await Bun.sleep(5);
      hs.setConnected(false);
      c.ws = null;
      c.hadWelcome = false;
      staleQueue.onDisconnect();
      gate.resolve();
      await welcomePromise;

      expect(hs.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);
      await staleAborted.promise;
      expect(staleSignal?.aborted).toBe(true);
      expect(staleQueue.status(agent, `inf_stale_${stage}`)).toMatchObject({
        status: "interrupted",
        error: { code: "offline", failureClass: "unknown" },
      });
    }
  });

  test("partitions journal by pairingKey and refuses to replay outcomes from another pairing", async () => {
    const home = fresh("repair-home");
    const sentA: RunnerFrame[] = [];
    const sentB: RunnerFrame[] = [];
    const keyA = pairingKeyOf({ server: "https://a.example", workspaceId: "ws_1", runnerId: "rnr_1" });
    const keyB = pairingKeyOf({ server: "https://b.example", workspaceId: "ws_2", runnerId: "rnr_2" });

    const queueA = new InferenceQueue({
      home,
      pairingKey: keyA,
      send: (frame) => {
        if (frame.type === "inference.done") return false;
        sentA.push(frame);
        return true;
      },
      isConnected: () => true,
      runTurn: async () => sampleResult("workspace-a-secret-outcome"),
    });
    queueA.start(agent, startArgs({ requestId: "inf_pair_a_00001" }));
    await waitFor(() => queueA.status(agent, "inf_pair_a_00001").status === "completed");
    expect(existsSync(journalPathFor(home, keyA))).toBe(true);

    const queueB = new InferenceQueue({
      home,
      pairingKey: keyB,
      send: (frame) => {
        sentB.push(frame);
        return true;
      },
      isConnected: () => true,
      runTurn: async () => sampleResult("workspace-b"),
    });
    queueB.onReconnect();
    expect(sentB).toEqual([]);
    expect(() => queueB.status(agent, "inf_pair_a_00001")).toThrow(RunnerError);
    queueA.stopAll();
    queueB.stopAll();
  });

  test("RunnerClient.reloadConfig stops pairing A queue on re-pair and isolates pairing B", async () => {
    const home = fresh("reload-repair-home");
    const tools = { claude: true, codex: false, commands: false, browser: false };
    const cfgA: RunnerConfig = {
      server: "https://a.example",
      runnerId: "rnr_a",
      name: "runner-a",
      token: "tok_a",
      workspaceId: "ws_a",
      workspaceName: "Workspace A",
      workDir: fresh("reload-ws-a"),
      access: { folders: [], tools },
      paused: false,
      maxConcurrentJobs: 2,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    };
    const cfgB: RunnerConfig = {
      ...cfgA,
      server: "https://b.example",
      runnerId: "rnr_b",
      name: "runner-b",
      token: "tok_b",
      workspaceId: "ws_b",
      workspaceName: "Workspace B",
    };
    writeConfig(home, cfgA);
    const client = new RunnerClient({
      home,
      sandbox: sandboxOff(),
      executors: [],
      browser: null,
      mcpCommand: testMcpCommand(),
    });
    try {
      const sentA: RunnerFrame[] = [];
      const closeA: [number | undefined, string | undefined][] = [];
      const wsA = {
        readyState: WebSocket.OPEN,
        send: (data: string) => sentA.push(JSON.parse(data) as RunnerFrame),
        close: (code?: number, reason?: string) => closeA.push([code, reason]),
      };
      const c = client as unknown as Record<string, unknown>;
      c.ws = wsA;
      c.hadWelcome = true;
      c.maskState = { kind: "empty" };
      let liveSignal: AbortSignal | undefined;
      let liveToolOutcome: ToolOutcome | undefined;
      (Reflect.get(client, "harnesses") as { turn: Harnesses["turn"] }).turn = async (
        _principal,
        turnArgs,
        io,
      ) => {
        if (turnArgs.runId === "inf_reload_done1") return sampleResult("pairing-a-completed");
        if (turnArgs.runId === "inf_reload_live1") {
          liveSignal = io.signal;
          liveToolOutcome = await io.callTool("lookup_doc", { id: "a" }, "call_reload_live");
          return sampleResult("should-not-complete");
        }
        return sampleResult("pairing-b-completed");
      };

      const queueA = client.inference;
      queueA.start(agent, startArgs({ requestId: "inf_reload_done1" }));
      await waitFor(() => queueA.status(agent, "inf_reload_done1").status === "completed");
      expect(queueA.status(agent, "inf_reload_done1").delivered).toBe(false);

      queueA.start(
        agent,
        startArgs({
          requestId: "inf_reload_live1",
          hasTools: true,
          tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
        }),
      );
      await waitFor(() => sentA.some((f) => f.type === "harness.tool" && f.id === "inf_reload_live1"));

      writeConfig(home, cfgB);
      const bumped = new Date(Date.now() + 2000);
      utimesSync(configPath(home), bumped, bumped);
      (Reflect.get(client, "reloadConfig") as () => void).call(client);

      expect(closeA).toEqual([[4007, "re-paired"]]);
      expect(liveSignal?.aborted).toBe(true);
      await waitFor(() => liveToolOutcome !== undefined);
      expect(liveToolOutcome?.isError).toBe(true);
      expect(client.inference).not.toBe(queueA);

      const sentB: RunnerFrame[] = [];
      c.ws = {
        readyState: WebSocket.OPEN,
        send: (data: string) => sentB.push(JSON.parse(data) as RunnerFrame),
        close: () => {},
      };
      c.hadWelcome = true;
      client.inference.onReconnect();
      expect(sentB).toEqual([]);
      expect(() => client.inference.status(agent, "inf_reload_done1")).toThrow(RunnerError);
      expect(() => client.inference.status(agent, "inf_reload_live1")).toThrow(RunnerError);

      client.inference.start(agent, startArgs({ requestId: "inf_reload_b0001" }));
      await waitFor(() => client.inference.status(agent, "inf_reload_b0001").status === "completed");
      const journalA = readJournal(home, pairingKeyOf(cfgA));
      const journalB = readJournal(home, pairingKeyOf(cfgB));
      expect(journalA.find((e) => e.requestId === "inf_reload_done1")).toMatchObject({
        status: "completed",
        delivered: false,
      });
      expect(journalA.some((e) => e.requestId === "inf_reload_b0001")).toBe(false);
      expect(journalB.map((e) => e.requestId)).toEqual(["inf_reload_b0001"]);
    } finally {
      await client.stop();
    }
  });

  test("enforces absolute reconnect deadline in onReconnect and invokeTool before JS timer fires", async () => {
    const h1 = createHarness();
    let signal1: AbortSignal | undefined;
    const queue1 = h1.createQueue(async (_principal, _args, io) => {
      signal1 = io.signal;
      await io.callTool("lookup_doc", { id: "doc_1" }, "call_dead_1");
      return sampleResult("never");
    });
    queue1.start(
      agent,
      startArgs({
        requestId: "inf_dead_reconn1",
        hasTools: true,
        tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 50,
      }),
    );
    await waitFor(() => h1.sent.some((f) => f.type === "harness.tool"));
    h1.setConnected(false);
    queue1.onDisconnect();
    h1.setClock(1_700_000_000_100);
    h1.setConnected(true);
    queue1.onReconnect();
    expect(h1.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);
    expect(signal1?.aborted).toBe(true);
    expect(queue1.status(agent, "inf_dead_reconn1")).toMatchObject({
      status: "interrupted",
      result: null,
      error: { code: "offline", failureClass: "unknown" },
    });
    expect(h1.sent.find((f) => f.type === "inference.done")).toMatchObject({
      requestId: "inf_dead_reconn1",
      status: "interrupted",
      result: null,
      error: { code: "offline", failureClass: "unknown" },
    });
    queue1.stopAll();

    const h2 = createHarness();
    let signal2: AbortSignal | undefined;
    const queue2 = h2.createQueue(async (_principal, _args, io) => {
      signal2 = io.signal;
      await io.callTool("lookup_doc", { id: "doc_2" }, "call_dead_2");
      return sampleResult("never");
    });
    queue2.start(
      agent,
      startArgs({
        requestId: "inf_dead_invoke1",
        hasTools: true,
        tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
        reconnectWindowMs: 50,
      }),
    );
    await waitFor(() => h2.sent.some((f) => f.type === "harness.tool"));
    h2.setConnected(false);
    queue2.onDisconnect();
    h2.setClock(1_700_000_000_100);
    const lateOutcome = await queue2.invokeTool("inf_dead_invoke1", "call_dead_3", "lookup_doc", {});
    expect(lateOutcome).toEqual({
      content: "Connection did not recover within reconnect window",
      isError: true,
    });
    expect(h2.sent.filter((f) => f.type === "harness.tool")).toHaveLength(1);
    expect(signal2?.aborted).toBe(true);
    expect(queue2.status(agent, "inf_dead_invoke1")).toMatchObject({
      status: "interrupted",
      result: null,
      error: { code: "offline", failureClass: "unknown" },
    });
    queue2.stopAll();
  });

  test("downgrades oversized completed results to too_large failed without truncating and preserves attemptId", async () => {
    const h = createHarness();
    h.setKnownMasks([["EXPAND_ME", "X".repeat(20)]]);
    const queue = h.createQueue(async (_principal, turnArgs) => {
      if (turnArgs.runId === "inf_big_text0001") return sampleResult("x".repeat(400_001));
      if (turnArgs.runId === "inf_big_model001") return { ...sampleResult("ok"), model: "m".repeat(201) };
      if (turnArgs.runId === "inf_big_utf80001") return sampleResult("😀".repeat(1_100_000));
      return sampleResult(`${"a".repeat(399_995)}EXPAND_ME`);
    });
    for (const [requestId, attemptId] of [
      ["inf_big_text0001", "inf_att_bigtext1"],
      ["inf_big_model001", "inf_att_bigmod01"],
      ["inf_big_utf80001", "inf_att_bigutf81"],
      ["inf_big_mask0001", "inf_att_bigmask1"],
    ] as const) {
      queue.start(agent, startArgs({ requestId, attemptId }));
      await waitFor(() => queue.status(agent, requestId).status === "failed");
      expect(queue.status(agent, requestId)).toMatchObject({
        requestId,
        status: "failed",
        result: null,
        error: { code: "too_large", failureClass: "unknown" },
      });
      expect(h.sent.find((f) => f.type === "inference.done" && f.requestId === requestId)).toMatchObject({
        type: "inference.done",
        requestId,
        attemptId,
        status: "failed",
        result: null,
        error: { code: "too_large", failureClass: "unknown" },
      });
    }
    queue.stopAll();
  });

  test("keeps unacked entry and payload intact when ack write fails and scrubs on retry", async () => {
    const h = createHarness();
    const queue = h.createQueue(async () => sampleResult("keep-until-acked"));
    queue.start(agent, startArgs({ requestId: "inf_ack_fail_001" }));
    await waitFor(() => queue.status(agent, "inf_ack_fail_001").status === "completed");
    expect(h.sent.filter((f) => f.type === "inference.done")).toHaveLength(1);

    rmSync(h.journalPath, { force: true });
    mkdirSync(h.journalPath, { recursive: true });
    expect(() => queue.ack("inf_ack_fail_001")).toThrow();
    expect(queue.status(agent, "inf_ack_fail_001")).toMatchObject({
      requestId: "inf_ack_fail_001",
      status: "completed",
      delivered: false,
      result: sampleResult("keep-until-acked"),
    });
    queue.redeliver();
    expect(h.sent.filter((f) => f.type === "inference.done")).toHaveLength(2);

    rmSync(h.journalPath, { recursive: true, force: true });
    expect(queue.ack("inf_ack_fail_001")).toBe(true);
    expect(queue.status(agent, "inf_ack_fail_001")).toMatchObject({
      requestId: "inf_ack_fail_001",
      status: "completed",
      delivered: true,
      result: null,
      error: null,
    });
    const persisted = readFileSync(h.journalPath, "utf8");
    expect(persisted).not.toContain("keep-until-acked");
    expect(JSON.parse(persisted)[0]).toMatchObject({
      requestId: "inf_ack_fail_001",
      delivered: true,
      result: null,
      error: null,
    });
    queue.onReconnect();
    expect(h.sent.filter((f) => f.type === "inference.done")).toHaveLength(2);
    queue.stopAll();
  });

  test("redelivers unacked outcome on connected socket with backoff until ack, TTL expiry, disconnect, or stopAll", async () => {
    const hAck = createHarness();
    const qAck = hAck.createQueue(async () => sampleResult("retry-me"), { redeliverBaseMs: 25 });
    qAck.start(agent, startArgs({ requestId: "inf_redeliv_ack1" }));
    await waitFor(() => hAck.sent.filter((f) => f.type === "inference.done").length >= 3);
    expect(qAck.ack("inf_redeliv_ack1")).toBe(true);
    const afterAck = hAck.sent.filter((f) => f.type === "inference.done").length;
    await Bun.sleep(160);
    expect(hAck.sent.filter((f) => f.type === "inference.done").length).toBe(afterAck);
    qAck.stopAll();

    const hTtl = createHarness();
    const qTtl = hTtl.createQueue(async () => sampleResult("expire-me"), {
      redeliverBaseMs: 25,
      ttlMs: 100,
    });
    qTtl.start(agent, startArgs({ requestId: "inf_redeliv_ttl1" }));
    await waitFor(() => hTtl.sent.filter((f) => f.type === "inference.done").length >= 1);
    hTtl.setClock(1_700_000_000_200);
    await waitFor(() => readJournal(hTtl.home).length === 0);
    const afterTtl = hTtl.sent.filter((f) => f.type === "inference.done").length;
    await Bun.sleep(120);
    expect(hTtl.sent.filter((f) => f.type === "inference.done").length).toBe(afterTtl);
    qTtl.stopAll();

    const hStop = createHarness();
    const qStop = hStop.createQueue(async () => sampleResult("stop-me"), { redeliverBaseMs: 25 });
    qStop.start(agent, startArgs({ requestId: "inf_redeliv_stp1" }));
    await waitFor(() => hStop.sent.filter((f) => f.type === "inference.done").length >= 2);
    qStop.stopAll();
    const afterStop = hStop.sent.filter((f) => f.type === "inference.done").length;
    await Bun.sleep(160);
    expect(hStop.sent.filter((f) => f.type === "inference.done").length).toBe(afterStop);

    const hOff = createHarness();
    const qOff = hOff.createQueue(async () => sampleResult("offline-me"), { redeliverBaseMs: 25 });
    qOff.start(agent, startArgs({ requestId: "inf_redeliv_off1" }));
    await waitFor(() => hOff.sent.filter((f) => f.type === "inference.done").length >= 1);
    hOff.setConnected(false);
    qOff.onDisconnect();
    const afterOff = hOff.sent.filter((f) => f.type === "inference.done").length;
    await Bun.sleep(120);
    expect(hOff.sent.filter((f) => f.type === "inference.done").length).toBe(afterOff);
    qOff.stopAll();
  });
});

describe("Sector principal harness isolation and client dispatch", () => {
  test("Harnesses.turn rejects sector principal when sandbox is off, isolates two sectors under live sandbox, and rejects missing scope", async () => {
    const home = fresh("harness-home");
    const personHome = fresh("person-home");
    const workDir = fresh("harness-ws");
    const binDir = fresh("harness-bin");
    const log = join(rootDir, `sector-claude-${++cliCounter}.jsonl`);
    const envLog = join(rootDir, `sector-claude-env-${cliCounter}.jsonl`);
    const rawBin = fakeCliBin(binDir, `sector-claude-raw-${cliCounter}`, { kind: "claude", log });
    const bin = join(binDir, `sector-claude-${cliCounter}`);
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "-p" ]; then printf '%s\\n' "$CLAUDE_CONFIG_DIR" >> "${envLog}"; fi\nexec "${rawBin}" "$@"\n`,
    );
    chmodSync(bin, 0o755);
    const bins = { claude: bin, codex: "/bin/false" };
    const tools = { claude: true, codex: true, commands: false, browser: false };
    const access = new Access(() => ({
      access: { folders: [], tools } as unknown as RunnerAccess,
      workDir,
      paused: false,
    }));
    const cli = new CliWatch({ bins, installed: ["claude_code"] });
    const policy = signedInPolicy(home, personHome);
    const io = {
      signal: new AbortController().signal,
      emit: (_e: HarnessEvent) => {},
      callTool: async (): Promise<ToolOutcome> => ({ content: "unused", isError: true }),
    };

    const offHarnesses = new Harnesses({
      home,
      access,
      bins,
      cli,
      bridge,
      mcpCommand: testMcpCommand(),
      sandbox: sandboxOff(),
      policy,
    });
    const scopeAlpha = scopeOf("sec_alpha");
    const scopeBeta = scopeOf("sec_beta");
    const turnArgsAlpha: HarnessTurnArgs = {
      runId: "run_sector_alpha",
      executor: "claude_code",
      system: "Sector alpha",
      prompt: "Summarize alpha",
      tools: [],
    };
    const turnArgsBeta: HarnessTurnArgs = {
      runId: "run_sector_beta",
      executor: "claude_code",
      system: "Sector beta",
      prompt: "Summarize beta",
      tools: [],
    };

    let sandboxOffErr: unknown;
    try {
      await offHarnesses.turn(sectorPrincipal(scopeAlpha), turnArgsAlpha, io);
    } catch (err) {
      sandboxOffErr = err;
    }
    expect(sandboxOffErr).toBeInstanceOf(RunnerError);
    expect((sandboxOffErr as RunnerError).code).toBe("sandbox_not_ready");

    const capturedBoxes: WrapInput[] = [];
    const liveSandbox: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => {
        capturedBoxes.push(input);
        return { command: input.command, blocked: () => [], release: () => {} };
      },
      close: async () => {},
    };
    const harnesses = new Harnesses({
      home,
      access,
      bins,
      cli,
      bridge,
      mcpCommand: testMcpCommand(),
      sandbox: liveSandbox,
      policy,
    });

    const alphaPrincipal = sectorPrincipal(scopeAlpha);
    const betaPrincipal = sectorPrincipal(scopeBeta);
    const resAlpha = await harnesses.turn(alphaPrincipal, turnArgsAlpha, io);
    const resBeta = await harnesses.turn(betaPrincipal, turnArgsBeta, io);
    expect(resAlpha.text).toBe("Hi from Claude Code.");
    expect(resBeta.text).toBe("Hi from Claude Code.");

    const harnessWork = join(home, "harness", "work");
    const alphaWorkdir = join(harnessWork, ".sectors", scopeAlpha.workspaceId, scopeAlpha.sectorId, "sector");
    const betaWorkdir = join(harnessWork, ".sectors", scopeBeta.workspaceId, scopeBeta.sectorId, "sector");
    expect(existsSync(alphaWorkdir)).toBe(true);
    expect(existsSync(betaWorkdir)).toBe(true);
    expect(alphaWorkdir).not.toBe(betaWorkdir);
    expect(existsSync(join(harnessWork, agentDir(agent)))).toBe(false);
    expect(readdirSync(harnessWork)).toEqual([".sectors"]);

    const alphaCliState = agentCliStateDir(policy, alphaPrincipal, "claude_code");
    const betaCliState = agentCliStateDir(policy, betaPrincipal, "claude_code");
    expect(alphaCliState).not.toBe(betaCliState);
    expect(readFileSync(envLog, "utf8").trim().split("\n")).toEqual([alphaCliState, betaCliState]);

    expect(capturedBoxes).toHaveLength(2);
    const [boxAlpha, boxBeta] = capturedBoxes as [WrapInput, WrapInput];
    for (const [ownWork, ownState, otherWork, otherState, box] of [
      [alphaWorkdir, alphaCliState, betaWorkdir, betaCliState, boxAlpha],
      [betaWorkdir, betaCliState, alphaWorkdir, alphaCliState, boxBeta],
    ] as const) {
      expect(box.fs.allowWrite).toContain(ownWork);
      expect(box.fs.allowWrite).toContain(ownState);
      expect(box.fs.allowWrite).not.toContain(otherWork);
      expect(box.fs.allowWrite).not.toContain(otherState);
      expect(box.fs.allowRead).not.toContain(otherWork);
      expect(box.fs.allowRead).not.toContain(otherState);
      for (const personal of [personHome, join(personHome, ".claude"), join(personHome, ".codex")]) {
        expect(box.fs.allowRead).not.toContain(personal);
        expect(box.fs.allowWrite).not.toContain(personal);
        expect(box.fs.denyRead).toContain(personal);
      }
      expect(box.fs.allowRead).not.toContain(home);
      expect(box.fs.allowWrite).not.toContain(home);
      expect(box.fs.denyRead).toContain(home);
    }

    const seenLogs = fakeCliLog(log);
    expect(seenLogs).toHaveLength(2);
    for (const seen of seenLogs) {
      const argv = (seen?.args ?? []) as string[];
      expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
      expect(argv).not.toContain("--allowedTools");
      expect(seen?.tools).toEqual([]);
    }

    let missingScopeErr: unknown;
    try {
      await harnesses.turn({ id: "sector:sec_alpha", handle: "sector", sector: true }, turnArgsAlpha, io);
    } catch (err) {
      missingScopeErr = err;
    }
    expect(missingScopeErr).toBeInstanceOf(RunnerError);
    expect((missingScopeErr as RunnerError).code).toBe("bad_request");
  });

  test("Harnesses.turn keeps captured sandbox across bridge.open and fails closed if it loses isolation", async () => {
    const home = fresh("swap-home");
    const personHome = fresh("swap-person");
    const workDir = fresh("swap-ws");
    const binDir = fresh("swap-bin");
    const log = join(rootDir, `swap-claude-${++cliCounter}.jsonl`);
    const bin = fakeCliBin(binDir, `swap-claude-${cliCounter}`, { kind: "claude", log });
    const bins = { claude: bin, codex: "/bin/false" };
    const tools = { claude: true, codex: true, commands: false, browser: false };
    const access = new Access(() => ({
      access: { folders: [], tools } as unknown as RunnerAccess,
      workDir,
      paused: false,
    }));
    const cli = new CliWatch({ bins, installed: ["claude_code"] });
    const policy = signedInPolicy(home, personHome);
    const io = {
      signal: new AbortController().signal,
      emit: (_e: HarnessEvent) => {},
      callTool: async (): Promise<ToolOutcome> => ({ content: "unused", isError: true }),
    };

    const capturedBoxes: WrapInput[] = [];
    const sandboxA: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => {
        capturedBoxes.push(input);
        return { command: input.command, blocked: () => [], release: () => {} };
      },
      close: async () => {},
    };
    let currentSandbox: CommandSandbox = sandboxA;
    const swapBridge = {
      path: bridge.path,
      open: async (t: Parameters<McpBridge["open"]>[0], cb: Parameters<McpBridge["open"]>[1]) => {
        const opened = bridge.open(t, cb);
        currentSandbox = sandboxOff();
        return await opened;
      },
    } as unknown as McpBridge;
    const swapHarnesses = new Harnesses({
      home,
      access,
      bins,
      cli,
      bridge: swapBridge,
      mcpCommand: testMcpCommand(),
      get sandbox() {
        return currentSandbox;
      },
      policy,
    });
    const principal = sectorOf("sec_swap");
    const res = await swapHarnesses.turn(
      principal,
      {
        runId: "run_sector_swap",
        executor: "claude_code",
        system: "Sector swap",
        prompt: "Test swap",
        tools: [],
      },
      io,
    );
    expect(res.text).toBe("Hi from Claude Code.");
    expect(capturedBoxes).toHaveLength(1);
    expect(capturedBoxes[0]?.fs.allowWrite).toContain(agentCliStateDir(policy, principal, "claude_code"));
    expect(capturedBoxes[0]?.fs.denyRead).toContain(personHome);
    expect(fakeCliLog(log)).toHaveLength(1);

    let isolatedNow = true;
    const degradingBoxes: WrapInput[] = [];
    const degradingSandbox: CommandSandbox = {
      status: () =>
        isolatedNow
          ? { state: "on", engine: "bubblewrap", reason: null }
          : { state: "off", engine: null, reason: "isolation lost" },
      wrap: async (input) => {
        degradingBoxes.push(input);
        return { command: input.command, blocked: () => [], release: () => {} };
      },
      close: async () => {},
    };
    const degradeBridge = {
      path: bridge.path,
      open: async (t: Parameters<McpBridge["open"]>[0], cb: Parameters<McpBridge["open"]>[1]) => {
        const opened = bridge.open(t, cb);
        isolatedNow = false;
        return await opened;
      },
    } as unknown as McpBridge;
    const degradeHarnesses = new Harnesses({
      home,
      access,
      bins,
      cli,
      bridge: degradeBridge,
      mcpCommand: testMcpCommand(),
      sandbox: degradingSandbox,
      policy,
    });
    let degradeErr: unknown;
    try {
      await degradeHarnesses.turn(
        principal,
        {
          runId: "run_sector_degrade",
          executor: "claude_code",
          system: "Sector degrade",
          prompt: "Test degrade",
          tools: [],
        },
        io,
      );
    } catch (err) {
      degradeErr = err;
    }
    expect(degradeErr).toBeInstanceOf(RunnerError);
    expect((degradeErr as RunnerError).code).toBe("sandbox_not_ready");
    expect(degradingBoxes).toHaveLength(0);
    expect(fakeCliLog(log)).toHaveLength(1);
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

  test("reloadConfig aborts in-flight requests suspended at mask read, drops held frames, and rejects stale socket frames on re-pairing", async () => {
    const home = fresh("repair-inflight-home");
    const cfgA = {
      server: "https://a.example.invalid",
      runnerId: "rnr_a",
      name: "A",
      token: "tok_a",
      workspaceId: "ws_a",
      workspaceName: "A",
      workDir: join(home, "ws"),
      access: { folders: [], tools: { claude: true, codex: false, commands: false, browser: false } },
      paused: false,
      maxConcurrentJobs: 2,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    };
    const cfgB = {
      ...cfgA,
      server: "https://b.example.invalid",
      runnerId: "rnr_b",
      workspaceId: "ws_b",
    };
    writeFileSync(join(home, "config.json"), JSON.stringify(cfgA));
    const readingGate = deferred<void>();
    const sent: RunnerFrame[] = [];
    const oldWs = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s)),
      close: () => {},
    };
    const newWs = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s)),
      close: () => {},
    };
    const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
    const queueA = new InferenceQueue({
      home,
      pairingKey: `${cfgA.server}|${cfgA.workspaceId}|${cfgA.runnerId}`,
      send: () => false,
      isConnected: () => false,
      runTurn: async () => sampleResult("from-a"),
    });
    Object.assign(c, {
      ws: oldWs,
      stopped: true,
      mtime: 0,
      config: cfgA,
      inflight: new Map<string, AbortController>(),
      terminals: new Map(),
      toolCalls: new Map(),
      maskState: { kind: "unknown" },
      heldFrames: [
        {
          frame: {
            type: "inference.done",
            requestId: "inf_held_from_a",
            status: "completed",
            result: sampleResult("secret-from-a"),
          },
          masks: [],
        },
      ],
      reading: readingGate.promise,
      readFailures: 0,
      secrets: { masks: async () => [], lock: () => {} },
      opts: { log: () => {}, home },
      ledger: new OpLedger(fresh("repair-ledger")),
      inference: queueA,
      harnesses: { turn: async () => sampleResult("never") },
      retryLater: () => {},
      recheckCli: () => {},
      cliSent: "{}",
    });

    const pendingReq = (Reflect.get(c, "onRequest") as (f: unknown) => Promise<void>).call(c, {
      type: "request",
      id: "req_suspended_a",
      op: "inference.start",
      agent,
      stream: false,
      args: startArgs({ requestId: "inf_suspended_a1" }),
    });
    await waitFor(() => (Reflect.get(c, "inflight") as Map<string, AbortController>).has("req_suspended_a"));

    writeFileSync(join(home, "config.json"), JSON.stringify(cfgB));
    Reflect.set(c, "mtime", 0);
    (Reflect.get(c, "reloadConfig") as () => void).call(c);

    expect(Reflect.get(c, "heldFrames")).toEqual([]);
    const queueB = Reflect.get(c, "inference") as InferenceQueue;
    expect(queueB).not.toBe(queueA);

    Reflect.set(c, "ws", newWs);
    Reflect.set(c, "maskState", { kind: "empty" });
    readingGate.resolve();
    await pendingReq;

    (Reflect.get(c, "firstRead") as () => void).call(c);
    expect(sent.filter((f) => f.type === "inference.done")).toEqual([]);
    expect(() => queueB.status(agent, "inf_suspended_a1")).toThrow(RunnerError);

    await (Reflect.get(c, "onFrame") as (f: unknown, ws: unknown) => Promise<void>).call(
      c,
      {
        type: "request",
        id: "req_stale_socket",
        op: "inference.start",
        agent,
        stream: false,
        args: startArgs({ requestId: "inf_stale_sock01" }),
      },
      oldWs,
    );
    expect(() => queueB.status(agent, "inf_stale_sock01")).toThrow(RunnerError);
  });

  test("late harness settlement past absolute reconnect deadline interrupts fail-closed instead of completing", async () => {
    for (const mode of ["resolve", "reject"] as const) {
      const h = createHarness();
      const turnGate = deferred<HarnessTurnResult>();
      let capturedSignal: AbortSignal | undefined;
      const queue = h.createQueue(async (_principal, _args, io) => {
        capturedSignal = io.signal;
        return await turnGate.promise;
      });
      const requestId = `inf_late_${mode}_1`;
      queue.start(
        agent,
        startArgs({
          requestId,
          hasTools: true,
          tools: [{ name: "lookup_doc", description: "Lookup", inputSchema: { type: "object" } }],
          reconnectWindowMs: 50,
        }),
      );
      await waitFor(() => capturedSignal !== undefined);
      h.setConnected(false);
      queue.onDisconnect();
      h.setClock(1_700_000_000_100);
      if (mode === "resolve") turnGate.resolve(sampleResult("late-win"));
      else turnGate.reject(new RunnerError("no_slot", "late-error"));

      await waitFor(() => queue.status(agent, requestId).status !== "running");
      expect(capturedSignal?.aborted).toBe(true);
      expect(queue.status(agent, requestId)).toMatchObject({
        status: "interrupted",
        result: null,
        error: { code: "offline", failureClass: "unknown" },
      });
    }
  });

  test("reconnect backoff resets on each accepted welcome and grows on consecutive failed connects", async () => {
    const home = fresh("backoff-home");
    const realWs = globalThis.WebSocket;
    const realSetTimeout = globalThis.setTimeout;
    const realRandom = Math.random;
    const delays: number[] = [];
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    Math.random = () => 0.5;
    globalThis.setTimeout = ((_fn: unknown, ms?: number) => {
      if (typeof ms === "number" && ms >= 1000 && ms <= 60_000) delays.push(ms);
      const t = realSetTimeout(() => {}, 0);
      clearTimeout(t);
      return t;
    }) as unknown as typeof setTimeout;
    try {
      const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
      Object.assign(c, {
        ws: null,
        stopped: false,
        attempt: 0,
        hadWelcome: false,
        heartbeatMs: 100_000,
        inflight: new Map(),
        terminals: new Map(),
        toolCalls: new Map(),
        maskState: { kind: "empty" },
        heldFrames: [],
        welcomeWaiters: [],
        agents: [],
        cliSent: "{}",
        cliCheckedAt: Date.now(),
        opts: { home, version: "1.0.0", backoffBaseMs: 1000, log: () => {} },
        config: {
          server: "https://example.invalid",
          runnerId: "rnr_1",
          name: "laptop",
          workDir: join(home, "ws"),
          paused: false,
          access: { folders: [], tools: { claude: false, codex: false, commands: false, browser: false } },
          autoUpdate: false,
        },
        cli: { states: () => ({}) },
        jobs: { pending: () => [], redeliver: () => {} },
        inference: { onDisconnect: () => {}, onReconnect: () => {} },
        executors: [],
        sandbox: sandboxOff(),
        secrets: { unlock: async () => {}, masks: async () => [], lock: () => {} },
        refreshMasks: async () => {},
        saveAgents: () => {},
        connect: () => {},
      });
      const openSocket = Reflect.get(c, "openSocket") as (s: string) => void;
      const onFrame = Reflect.get(c, "onFrame") as (f: unknown, ws: unknown) => Promise<void>;
      for (let i = 0; i < 4; i++) {
        openSocket.call(c, `rst_session_${String(i).padStart(12, "0")}`);
        const ws = Reflect.get(c, "ws") as FakeSocket;
        await onFrame.call(
          c,
          {
            type: "welcome",
            runnerId: "rnr_1",
            name: "laptop",
            heartbeatMs: 100_000,
            storeKey: "k",
            agents: [],
          },
          ws,
        );
        ws.onclose?.();
      }
      expect(delays).toEqual([1000, 1000, 1000, 1000]);

      delays.length = 0;
      for (let i = 0; i < 4; i++) {
        openSocket.call(c, `rst_fail_${String(i).padStart(12, "0")}`);
        (Reflect.get(c, "ws") as FakeSocket).onclose?.();
      }
      expect(delays).toEqual([2000, 4000, 8000, 16000]);
    } finally {
      globalThis.WebSocket = realWs;
      globalThis.setTimeout = realSetTimeout;
      Math.random = realRandom;
    }
  });
});
