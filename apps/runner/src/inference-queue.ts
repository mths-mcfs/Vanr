import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_EXECUTORS, type HarnessExecutor } from "@vanr/contract";
import {
  type HarnessEvent,
  type HarnessTurnResult,
  INFERENCE_RECONNECT_WINDOW_DEFAULT_MS,
  INFERENCE_STATUSES,
  type InferenceCancelResult,
  type InferenceDoneFrame,
  type InferenceErrorBody,
  type InferenceFailureClass,
  type InferenceStartResult,
  type InferenceStatus,
  type InferenceStatusResult,
  type InferenceTerminalStatus,
  inferenceDoneFrame,
  MAX_INFLIGHT,
  type opArgs,
  type RunnerErrorCode,
  type RunnerFrame,
} from "@vanr/core/runner-protocol";
import { z } from "zod";
import { type Principal, RunnerError, scopeKey } from "./access";
import { ensureDir, writePrivate } from "./config";
import type { HarnessTurnArgs } from "./harness";
import type { ToolOutcome } from "./mcp";
import { assemble, Flows, type Masks } from "./outbound";

export type InferenceStartArgs = z.output<(typeof opArgs)["inference.start"]>;

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const ACKED_KEEP_MAX = 200;
const TERMINAL_STATUSES: ReadonlySet<InferenceStatus> = new Set([
  "completed",
  "failed",
  "canceled",
  "interrupted",
]);
const NOT_STARTED_CODES: ReadonlySet<RunnerErrorCode> = new Set([
  "no_slot",
  "not_logged_in",
  "plan_limit",
  "sandbox_not_ready",
  "unsupported",
]);
const REFUSED_CODES: ReadonlySet<RunnerErrorCode> = new Set([
  "not_allowed",
  "paused",
  "bad_request",
  "outside_work_dir",
  "exec_disabled",
]);

interface InferenceJournalEntry {
  requestId: string;
  attemptId?: string;
  scopeKey: string;
  agentId: string;
  executor: HarnessExecutor;
  model: string | null;
  hasTools: boolean;
  status: InferenceStatus;
  result: HarnessTurnResult | null;
  error: InferenceErrorBody | null;
  startedAt: string | null;
  endedAt: string | null;
  delivered: boolean;
  expiresAt: number;
}

const journalSchema = z.array(
  z.object({
    requestId: z.string().min(1).max(64),
    attemptId: z.string().min(1).max(64).optional(),
    scopeKey: z.string().max(200),
    agentId: z.string().min(1).max(128),
    executor: z.enum(HARNESS_EXECUTORS),
    model: z.string().max(200).nullable(),
    hasTools: z.boolean(),
    status: z.enum(INFERENCE_STATUSES),
    result: inferenceDoneFrame.shape.result.unwrap(),
    error: inferenceDoneFrame.shape.error.unwrap(),
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    delivered: z.boolean(),
    expiresAt: z.number(),
  }),
) satisfies z.ZodType<InferenceJournalEntry[]>;

interface PendingToolCall {
  callId: string;
  name: string;
  input: unknown;
  masks: Masks;
  promise: Promise<ToolOutcome>;
  resolve: (outcome: ToolOutcome) => void;
  settled: boolean;
  outcome?: ToolOutcome;
}

interface ActiveInference {
  requestId: string;
  hasTools: boolean;
  reconnectWindowMs: number;
  controller: AbortController;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  toolCalls: Map<string, PendingToolCall>;
  masks: Masks;
}

export interface InferenceQueueOptions {
  home: string;
  send: (frame: RunnerFrame, masks?: Masks) => boolean;
  isConnected: () => boolean;
  knownMasks?: (agentId: string) => Masks;
  allMasks?: () => Masks;
  maxConcurrent?: () => number;
  ttlMs?: number;
  now?: () => number;
  runTurn: (
    agent: Principal,
    args: HarnessTurnArgs,
    io: {
      signal: AbortSignal;
      emit: (event: HarnessEvent) => void;
      callTool: (name: string, input: unknown, callId?: string) => Promise<ToolOutcome>;
    },
  ) => Promise<HarnessTurnResult>;
}

const isTerminal = (status: InferenceStatus): status is InferenceTerminalStatus =>
  TERMINAL_STATUSES.has(status);

function failureClassFor(code: RunnerErrorCode): InferenceFailureClass {
  if (NOT_STARTED_CODES.has(code)) return "not_started";
  if (REFUSED_CODES.has(code)) return "refused";
  return "unknown";
}

function toInferenceError(err: unknown): { status: InferenceTerminalStatus; error: InferenceErrorBody } {
  if (err instanceof RunnerError) {
    return err.code === "canceled"
      ? { status: "canceled", error: { code: "canceled", message: err.message, failureClass: "unknown" } }
      : {
          status: "failed",
          error: { code: err.code, message: err.message, failureClass: failureClassFor(err.code) },
        };
  }
  return {
    status: "failed",
    error: {
      code: "internal",
      message: err instanceof Error ? err.message : String(err),
      failureClass: "unknown",
    },
  };
}

export class InferenceQueue {
  private readonly entries = new Map<string, InferenceJournalEntry>();
  private readonly active = new Map<string, ActiveInference>();
  private readonly ttlMs: number;
  private readonly nowMs: () => number;

  constructor(private readonly opts: InferenceQueueOptions) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.nowMs = opts.now ?? Date.now;
    this.load();
  }

  private get dir(): string {
    return join(this.opts.home, "inference");
  }

  private get journalPath(): string {
    return join(this.dir, "journal.json");
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private masksFor(agentId: string, extra: Masks = []): Masks {
    return [...extra, ...(this.opts.knownMasks?.(agentId) ?? []), ...(this.opts.allMasks?.() ?? [])];
  }

  private doneFrame(entry: InferenceJournalEntry, masks: Masks = []): InferenceDoneFrame {
    const raw: InferenceDoneFrame = {
      type: "inference.done",
      requestId: entry.requestId,
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      status: isTerminal(entry.status) ? entry.status : "failed",
      result: entry.result,
      error: entry.error,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
    };
    const assembled = assemble(raw, this.masksFor(entry.agentId, masks));
    if (assembled?.type === "inference.done") return assembled;
    return {
      type: "inference.done",
      requestId: entry.requestId,
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      status: "failed",
      result: null,
      error: { code: "internal", message: "Could not serialize inference outcome", failureClass: "unknown" },
      startedAt: entry.startedAt,
      endedAt: entry.endedAt ?? this.nowIso(),
    };
  }

  private load(): void {
    if (!existsSync(this.journalPath)) return;
    const parsed = journalSchema.safeParse(JSON.parse(readFileSync(this.journalPath, "utf8")));
    if (!parsed.success) {
      throw new Error(
        `${this.journalPath} is not a valid inference journal: ${parsed.error.issues[0]?.message}`,
      );
    }
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    for (const item of parsed.data) {
      if (item.expiresAt <= now) continue;
      this.entries.set(
        item.requestId,
        isTerminal(item.status)
          ? item
          : {
              ...item,
              status: "interrupted",
              result: null,
              error: {
                code: "harness_failed",
                message: "Runner restarted before inference completed",
                failureClass: "unknown",
              },
              endedAt: nowIso,
              delivered: false,
            },
      );
    }
    this.save();
  }

  private pruneExpired(): boolean {
    const now = this.nowMs();
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (!this.active.has(id) && entry.expiresAt <= now) {
        this.entries.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private save(): void {
    ensureDir(this.dir);
    this.pruneExpired();
    const list = [...this.entries.values()];
    const activeOrPending = list.filter((e) => !e.delivered || !isTerminal(e.status));
    const acked = list
      .filter((e) => e.delivered && isTerminal(e.status))
      .slice(-ACKED_KEEP_MAX)
      .map((e) => ({ ...e, result: null, error: null }));
    const kept = [...activeOrPending, ...acked];
    this.entries.clear();
    for (const e of kept) this.entries.set(e.requestId, e);
    writePrivate(this.journalPath, JSON.stringify(kept));
  }

  private requireOwned(principal: Principal, requestId: string): InferenceJournalEntry {
    if (this.pruneExpired()) this.save();
    const entry = this.entries.get(requestId);
    if (!entry || entry.scopeKey !== scopeKey(principal.scope) || entry.agentId !== principal.id) {
      throw new RunnerError("not_found", "Unknown inference request");
    }
    return entry;
  }

  private deliver(entry: InferenceJournalEntry, masks: Masks = []): boolean {
    if (!isTerminal(entry.status) || entry.delivered) return false;
    return this.opts.send(this.doneFrame(entry, masks), this.masksFor(entry.agentId, masks));
  }

  private finish(
    requestId: string,
    outcome: {
      status: InferenceTerminalStatus;
      result: HarnessTurnResult | null;
      error: InferenceErrorBody | null;
    },
    masks: Masks,
  ): void {
    const entry = this.entries.get(requestId);
    if (!entry || isTerminal(entry.status)) return;
    const live = this.active.get(requestId);
    if (live) {
      if (live.reconnectTimer) clearTimeout(live.reconnectTimer);
      this.active.delete(requestId);
    }
    entry.status = outcome.status;
    entry.endedAt = this.nowIso();
    entry.delivered = false;
    entry.expiresAt = this.nowMs() + this.ttlMs;
    const safe = this.doneFrame({ ...entry, result: outcome.result, error: outcome.error }, masks);
    entry.status = safe.status;
    entry.result = safe.result ?? null;
    entry.error = safe.error ?? null;
    this.save();
    this.deliver(entry, masks);
  }

  private abortActive(
    requestId: string,
    status: "interrupted" | "canceled",
    code: RunnerErrorCode,
    message: string,
  ): void {
    const live = this.active.get(requestId);
    const entry = this.entries.get(requestId);
    if (!entry || isTerminal(entry.status)) return;
    if (live) {
      for (const call of live.toolCalls.values()) {
        if (call.settled) continue;
        call.settled = true;
        call.outcome = { content: message, isError: true };
        call.resolve(call.outcome);
      }
    }
    this.finish(
      requestId,
      { status, result: null, error: { code, message, failureClass: "unknown" } },
      live?.masks ?? [],
    );
    live?.controller.abort();
  }

  private armReconnectTimer(active: ActiveInference): void {
    if (!active.hasTools || active.reconnectTimer) return;
    active.reconnectTimer = setTimeout(() => {
      active.reconnectTimer = null;
      this.abortActive(
        active.requestId,
        "interrupted",
        "offline",
        "Connection did not recover within reconnect window",
      );
    }, active.reconnectWindowMs);
    active.reconnectTimer.unref?.();
  }

  runningCount(): number {
    return this.active.size;
  }

  start(principal: Principal, args: InferenceStartArgs, masks: Masks = []): InferenceStartResult {
    if (this.pruneExpired()) this.save();
    const key = scopeKey(principal.scope);
    const existing = this.entries.get(args.requestId);
    if (existing) {
      if (existing.scopeKey !== key || existing.agentId !== principal.id) {
        throw new RunnerError("not_allowed", "Inference request belongs to another principal or scope");
      }
      if (isTerminal(existing.status) && !existing.delivered) this.deliver(existing, masks);
      return {
        requestId: existing.requestId,
        status: existing.status,
        startedAt: existing.startedAt ?? this.nowIso(),
        endedAt: existing.endedAt,
        deduplicated: true,
      };
    }
    if (this.active.size >= (this.opts.maxConcurrent?.() ?? MAX_INFLIGHT)) {
      throw new RunnerError("no_slot", "Inference queue is full");
    }
    const startedAt = this.nowIso();
    const entry: InferenceJournalEntry = {
      requestId: args.requestId,
      ...(args.attemptId ? { attemptId: args.attemptId } : {}),
      scopeKey: key,
      agentId: principal.id,
      executor: args.executor,
      model: args.model ?? null,
      hasTools: args.hasTools,
      status: "running",
      result: null,
      error: null,
      startedAt,
      endedAt: null,
      delivered: false,
      expiresAt: this.nowMs() + this.ttlMs,
    };
    this.entries.set(entry.requestId, entry);
    this.save();

    const controller = new AbortController();
    const live: ActiveInference = {
      requestId: entry.requestId,
      hasTools: args.hasTools,
      reconnectWindowMs: args.reconnectWindowMs ?? INFERENCE_RECONNECT_WINDOW_DEFAULT_MS,
      controller,
      reconnectTimer: null,
      toolCalls: new Map(),
      masks,
    };
    this.active.set(entry.requestId, live);
    if (!this.opts.isConnected() && live.hasTools) this.armReconnectTimer(live);

    const flows = new Flows(() => this.masksFor(principal.id, masks));
    const emitTail = () => {
      const tail = flows.end("text");
      if (tail && this.active.has(args.requestId)) {
        this.opts.send(
          { type: "harness.event", id: args.requestId, event: { kind: "text", text: tail } },
          masks,
        );
      }
    };
    const turnArgs: HarnessTurnArgs = {
      runId: args.requestId,
      executor: args.executor,
      ...(args.model ? { model: args.model } : {}),
      system: args.system,
      prompt: args.prompt,
      tools: args.hasTools ? args.tools : [],
      ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
      ...(args.network ? { network: args.network } : {}),
    };

    void this.opts
      .runTurn(principal, turnArgs, {
        signal: controller.signal,
        emit: (event) => {
          if (!this.active.has(args.requestId)) return;
          const text = flows.push("text", event.text);
          if (text) {
            this.opts.send({ type: "harness.event", id: args.requestId, event: { ...event, text } }, masks);
          }
        },
        callTool: (name, input, callId) =>
          this.invokeTool(args.requestId, callId ?? randomUUID(), name, input, masks),
      })
      .then(
        (result) => {
          emitTail();
          this.finish(args.requestId, { status: "completed", result, error: null }, masks);
        },
        (err) => {
          emitTail();
          const mapped = toInferenceError(err);
          this.finish(args.requestId, { status: mapped.status, result: null, error: mapped.error }, masks);
        },
      );

    return {
      requestId: entry.requestId,
      status: "running",
      startedAt,
      endedAt: null,
      deduplicated: false,
    };
  }

  invokeTool(
    requestId: string,
    callId: string,
    name: string,
    input: unknown,
    masks: Masks = [],
  ): Promise<ToolOutcome> {
    if (!callId || callId.length > 64) {
      return Promise.resolve({ content: "Invalid tool callId", isError: true });
    }
    const live = this.active.get(requestId);
    const entry = this.entries.get(requestId);
    if (!live || !entry || live.controller.signal.aborted || isTerminal(entry.status)) {
      return Promise.resolve({ content: "Inference turn is no longer active", isError: true });
    }
    if (!live.hasTools) {
      return Promise.resolve({ content: "Tools are disabled for this inference request", isError: true });
    }
    const existing = live.toolCalls.get(callId);
    if (existing) {
      return existing.settled && existing.outcome ? Promise.resolve(existing.outcome) : existing.promise;
    }
    let resolve!: (outcome: ToolOutcome) => void;
    const promise = new Promise<ToolOutcome>((r) => {
      resolve = r;
    });
    live.toolCalls.set(callId, { callId, name, input, masks, promise, resolve, settled: false });
    const sent = this.opts.send(
      { type: "harness.tool", id: requestId, callId, name, input },
      this.masksFor(entry.agentId, masks),
    );
    if (!sent) this.armReconnectTimer(live);
    return promise;
  }

  onToolResult(requestId: string, callId: string, outcome: ToolOutcome): boolean {
    const live = this.active.get(requestId);
    if (!live) return false;
    const pending = live.toolCalls.get(callId);
    if (!pending || pending.settled) return true;
    pending.settled = true;
    pending.outcome = outcome;
    pending.resolve(outcome);
    return true;
  }

  status(principal: Principal, requestId: string): InferenceStatusResult {
    const entry = this.requireOwned(principal, requestId);
    return {
      requestId: entry.requestId,
      status: entry.status,
      hasTools: entry.hasTools,
      delivered: entry.delivered,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      result: entry.result,
      error: entry.error,
    };
  }

  cancel(principal: Principal, requestId: string): InferenceCancelResult {
    const entry = this.requireOwned(principal, requestId);
    if (isTerminal(entry.status)) {
      return { requestId: entry.requestId, status: entry.status, canceled: entry.status === "canceled" };
    }
    this.abortActive(requestId, "canceled", "canceled", "Canceled");
    return { requestId: entry.requestId, status: "canceled", canceled: true };
  }

  ack(requestId: string): boolean {
    const entry = this.entries.get(requestId);
    if (!entry || !isTerminal(entry.status)) return false;
    entry.delivered = true;
    entry.result = null;
    entry.error = null;
    this.save();
    return true;
  }

  onDisconnect(): void {
    for (const live of this.active.values()) {
      if (live.hasTools) this.armReconnectTimer(live);
    }
  }

  onReconnect(): void {
    for (const live of this.active.values()) {
      if (live.reconnectTimer) {
        clearTimeout(live.reconnectTimer);
        live.reconnectTimer = null;
      }
      const entry = this.entries.get(live.requestId);
      if (!entry || isTerminal(entry.status)) continue;
      for (const call of live.toolCalls.values()) {
        if (call.settled) continue;
        this.opts.send(
          {
            type: "harness.tool",
            id: live.requestId,
            callId: call.callId,
            name: call.name,
            input: call.input,
          },
          this.masksFor(entry.agentId, call.masks),
        );
      }
    }
    this.redeliver();
  }

  redeliver(): void {
    if (this.pruneExpired()) this.save();
    for (const entry of this.entries.values()) {
      if (isTerminal(entry.status) && !entry.delivered) this.deliver(entry);
    }
  }

  stopAll(): void {
    for (const requestId of [...this.active.keys()]) {
      this.abortActive(requestId, "interrupted", "harness_failed", "Runner stopped");
    }
  }
}
