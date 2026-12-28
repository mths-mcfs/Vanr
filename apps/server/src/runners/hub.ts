import type { RunTerminalReason } from "@vanr/contract";
import { newId } from "@vanr/engine/ids";
import {
  type AgentRef,
  BROWSER_FILL_EXPECT_FEATURE,
  CODE_MODE_FEATURE,
  featureFor,
  type HarnessEvent,
  IDEMPOTENCY_KEY_RE,
  IDEMPOTENT_OPS,
  INTERACTIVE_TERMINAL_FEATURE,
  MAX_INFLIGHT,
  type OpArgs,
  type RunnerErrorCode,
  type RunnerOp,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_PRINCIPAL_OPS,
  SECTOR_SCOPE_FEATURE,
  type ServerFrame,
  sectorScope,
  TERMINAL_COLS_MAX,
  TERMINAL_COLS_MIN,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_ROWS_MAX,
  TERMINAL_ROWS_MIN,
  type TerminalState,
  VALIDATE_RUN_DEFAULT_SECONDS,
  VALIDATE_RUN_MAX_SECONDS,
} from "@vanr/engine/runner-protocol";
import type { ServerWebSocket } from "bun";
import { log } from "../logger";
import type { AuthorizedSectorScope } from "./sector-scope";

export interface RunnerSocketData {
  kind: "runner";
  runnerId: string | null;
  workspaceId: string | null;
  lastFrameAt: number;
  helloTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

export const MAX_TRANSITIONS = 8;
export const TERMINAL_LEASE_MS = 2 * 60_000;
export const TERMINAL_INPUT_RATE_PER_SEC = 40;
export const TERMINAL_INPUT_BURST = 60;
export const TERMINAL_LIVE_BUFFER_MAX_BYTES = 64 * 1024;

export interface TerminalLiveChunk {
  offset: number;
  data: string;
}

export type TerminalLiveCloseReason = "ended" | "lease_ended";

interface LiveSubscriber {
  userId: string;
  leaseId: string;
  onChunk: (chunk: TerminalLiveChunk) => void;
  onClose: (reason: TerminalLiveCloseReason) => void;
}

export interface TerminalBinding {
  workspaceId: string;
  runId: string;
  attemptId: string;
  initiatedBy: string | null;
  onInput?: () => void;
}

export interface TerminalTargetExpectation {
  attemptId?: string | null;
  runnerId?: string | null;
}

export interface TerminalSessionStatus {
  active: boolean;
  interactive: boolean;
  attemptId: string | null;
  runnerId: string | null;
  initiatedBy: string | null;
  reason: RunTerminalReason;
  controllerUserId: string | null;
  leaseId: string | null;
  expiresAt: string | null;
}

interface InputBucket {
  tokens: number;
  at: number;
}

interface ActiveTerminal {
  workspaceId: string;
  runId: string;
  attemptId: string;
  initiatedBy: string | null;
  runnerId: string;
  requestId: string;
  socket: RunnerSocket;
  interactive: boolean;
  reason: RunTerminalReason;
  controllerUserId: string | null;
  leaseId: string | null;
  leaseExpiresAt: number | null;
  inputBucket: InputBucket;
  onInput?: () => void;
  liveChunks: { endOffset: number; data: string; bytes: number }[];
  liveBytes: number;
  liveOffset: number;
  liveBufferLeaseId: string | null;
  liveSubscribers: Set<LiveSubscriber>;
}

function takeToken(bucket: InputBucket, now: number): boolean {
  const elapsedSec = Math.max(0, now - bucket.at) / 1000;
  bucket.tokens = Math.min(TERMINAL_INPUT_BURST, bucket.tokens + elapsedSec * TERMINAL_INPUT_RATE_PER_SEC);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

const clampCols = (cols: number) =>
  Math.max(TERMINAL_COLS_MIN, Math.min(TERMINAL_COLS_MAX, Math.trunc(cols)));
const clampRows = (rows: number) =>
  Math.max(TERMINAL_ROWS_MIN, Math.min(TERMINAL_ROWS_MAX, Math.trunc(rows)));

export type RunnerSocket = ServerWebSocket<RunnerSocketData>;

const REFUSED_BEFORE_START: ReadonlySet<RunnerErrorCode> = new Set([
  "no_slot",
  "paused",
  "exec_disabled",
  "outside_work_dir",
  "sandbox_not_ready",
  "person_driving",
  "page_changed",
]);

export class RunnerCallError extends Error {
  reached = false;
  constructor(
    readonly code: RunnerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type HarnessToolHandler = (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>;

interface Pending {
  runnerId: string;
  op: RunnerOp;
  socket: RunnerSocket;
  agentId: string | null;
  resolve: (data: unknown) => void;
  reject: (err: RunnerCallError) => void;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  onHarnessEvent?: (event: HarnessEvent) => void;
  onHarnessTool?: HarnessToolHandler;
  timer: ReturnType<typeof setTimeout>;
}

interface CallOptions {
  agent?: AgentRef | null;
  timeoutMs?: number;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  onHarnessEvent?: (event: HarnessEvent) => void;
  onHarnessTool?: HarnessToolHandler;
  signal?: AbortSignal;
  authorized?: () => boolean;
  terminal?: TerminalBinding;
  sector?: AuthorizedSectorScope;
  idempotencyKey?: string;
}

/** Fails closed if the connected runner lacks required capabilities for the frame or sector op. */
function missingFeature(
  has: (feature: string) => boolean,
  op: RunnerOp,
  args: Record<string, unknown>,
  opts: CallOptions,
): string | null {
  const needed = [
    featureFor(op),
    (op === "browser.inspect" && args.action === "fill") ||
    (op === "browser.act" && args.action === "fill" && args.expect !== undefined)
      ? BROWSER_FILL_EXPECT_FEATURE
      : null,
    opts.sector ? SECTOR_SCOPE_FEATURE : null,
    opts.sector && opts.sector.agentId === null ? SECTOR_PRINCIPAL_FEATURE : null,
  ];
  return needed.find((f): f is string => f !== null && !has(f)) ?? null;
}

function missingFeatureError(feature: string): RunnerCallError {
  return new RunnerCallError(
    "not_allowed",
    feature === BROWSER_FILL_EXPECT_FEATURE
      ? "This runner is too old to guard browser_fill against page changes (missing browser.fill_expect.1). Ask whoever paired it to update it."
      : `This runner's version cannot do this yet (${feature}); it updates itself when it can`,
  );
}

const VALIDATE_RUN_ALLOWANCE_MS = 15_000;

export function defaultDeadlineMs(op: RunnerOp, args: Record<string, unknown>): number {
  if (op !== "validate.run") return 60_000;
  const asked = typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : VALIDATE_RUN_DEFAULT_SECONDS;
  return Math.min(asked, VALIDATE_RUN_MAX_SECONDS) * 1000 + VALIDATE_RUN_ALLOWANCE_MS;
}

const IDEMPOTENT: ReadonlySet<string> = new Set(IDEMPOTENT_OPS);
const SECTOR_SELF: ReadonlySet<string> = new Set(SECTOR_PRINCIPAL_OPS);
const REMOVAL_OPS: ReadonlySet<string> = new Set(["secret.remove", "staging.discard"]);

/** Rejects malformed frames or mismatched agent/runner/principal sector scopes before send. */
function invalidRequest(runnerId: string, op: RunnerOp, opts: CallOptions): string | null {
  const key = opts.idempotencyKey;
  if (key !== undefined && (!IDEMPOTENCY_KEY_RE.test(key) || !IDEMPOTENT.has(op)))
    return `${op} cannot take the idempotency key ${JSON.stringify(key)}`;
  const sector = opts.sector;
  if (!sector) return null;
  if (sector.runnerId !== runnerId) return "This sector scope was authorized for another runner";
  if (sector.removalOnly && !REMOVAL_OPS.has(op)) return `This sector scope only removes, and ${op} does not`;
  if (sector.agentId === null) {
    if (opts.agent) return "This sector scope was authorized for the sector itself, not an agent";
    if (!SECTOR_SELF.has(op)) return `${op} does not run for a sector without an agent`;
  } else if (!opts.agent) return "A sector request needs an agent";
  else if (sector.agentId !== opts.agent.id) return "This sector scope was authorized for another agent";
  if (!sectorScope.safeParse(sector.frame).success) return "This sector scope does not fit a runner request";
  return null;
}

export class RunnerHub {
  private readonly sockets = new Map<string, RunnerSocket>();
  private readonly features = new Map<string, readonly string[]>();
  private readonly codeModes = new Map<string, boolean>();
  private readonly pending = new Map<string, Pending>();
  private readonly terminals = new Map<string, ActiveTerminal>();
  private readonly busy = new Map<string, number>();
  private readonly waiting = new Map<
    string,
    { agentId: string | null; go: () => void; cancel: (err: RunnerCallError) => void }[]
  >();
  private readonly grants = new Map<string, object>();
  private readonly cut = new WeakSet<RunnerSocket>();
  private readonly transitions = new Map<string, { tail: Promise<void>; size: number }>();

  /** Serializes per-runner connect/disconnect transitions (capped at MAX_TRANSITIONS). */
  transition(runnerId: string, step: () => Promise<void>): Promise<boolean> {
    const queue = this.transitions.get(runnerId) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= MAX_TRANSITIONS) return Promise.resolve(false);
    queue.size += 1;
    const run = queue.tail
      .then(step)
      .catch((err: unknown) => log.error("runner.transition_failed", { err, runnerId }));
    queue.tail = run.finally(() => {
      queue.size -= 1;
      if (queue.size === 0 && this.transitions.get(runnerId) === queue) this.transitions.delete(runnerId);
    });
    this.transitions.set(runnerId, queue);
    return queue.tail.then(() => true);
  }

  pendingTransitions(): number {
    return this.transitions.size;
  }

  async settled(): Promise<void> {
    while (this.transitions.size) await Promise.all([...this.transitions.values()].map((q) => q.tail));
  }

  failSocket(ws: RunnerSocket) {
    for (const [id, p] of this.pending) {
      if (p.socket !== ws) continue;
      this.pending.delete(id);
      this.deleteTerminal(id);
      clearTimeout(p.timer);
      p.reject(new RunnerCallError("offline", "The runner went offline"));
    }
    for (const [id, term] of [...this.terminals]) {
      if (term.socket === ws) this.deleteTerminal(id);
    }
  }

  has(runnerId: string, feature: string): boolean {
    return this.features.get(runnerId)?.includes(feature) ?? false;
  }

  hasCodeMode(runnerId: string): boolean {
    return this.codeModes.get(runnerId) === true;
  }

  isOnline(runnerId: string): boolean {
    return this.sockets.has(runnerId);
  }

  online(): string[] {
    return [...this.sockets.keys()];
  }

  register(
    runnerId: string,
    ws: RunnerSocket,
    features: readonly string[] = [],
    opts: { codeMode?: boolean } = {},
  ): RunnerSocket | null {
    const previous = this.sockets.get(runnerId) ?? null;
    this.sockets.set(runnerId, ws);
    this.features.set(runnerId, features);
    this.codeModes.set(
      runnerId,
      opts.codeMode !== undefined ? opts.codeMode : features.includes(CODE_MODE_FEATURE),
    );
    if (previous) this.failAll(runnerId, "offline", "The runner reconnected");
    return previous && previous !== ws ? previous : null;
  }

  unregister(ws: RunnerSocket): boolean {
    const id = ws.data.runnerId;
    if (!id || this.sockets.get(id) !== ws) return false;
    this.sockets.delete(id);
    this.features.delete(id);
    this.codeModes.delete(id);
    this.failAll(id, "offline", "The runner went offline");
    return true;
  }

  send(runnerId: string, frame: ServerFrame): boolean {
    const ws = this.sockets.get(runnerId);
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      log.warn("runner.send_failed", { err, runnerId });
      return false;
    }
  }

  close(runnerId: string, frame: ServerFrame | null, code = 1000) {
    const ws = this.sockets.get(runnerId);
    if (!ws) return;
    if (frame) this.send(runnerId, frame);
    // Cut at once: the pending requests fail now and the socket's frames stop counting, before its close ends.
    this.cut.add(ws);
    this.failAll(runnerId, "offline", "The runner was disconnected");
    ws.close(code, "closed");
  }

  isCurrent(ws: RunnerSocket): boolean {
    return (
      !ws.data.closed && !this.cut.has(ws) && !!ws.data.runnerId && this.sockets.get(ws.data.runnerId) === ws
    );
  }

  authorization(runnerId: string, agentId?: string): () => boolean {
    const keys = [runnerId, `${runnerId}/${agentId ?? ""}`];
    const grants = keys.map((key) => this.grants.get(key));
    const socket = this.sockets.get(runnerId);
    return () =>
      !!socket && this.isCurrent(socket) && keys.every((key, i) => this.grants.get(key) === grants[i]);
  }

  private async slot(runnerId: string, agentId: string | null, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new RunnerCallError("canceled", "Canceled");
    const used = this.busy.get(runnerId) ?? 0;
    if (used >= MAX_INFLIGHT) {
      await new Promise<void>((resolve, reject) => {
        const list = this.waiting.get(runnerId) ?? [];
        const cancel = (err: RunnerCallError) => {
          signal?.removeEventListener("abort", onAbort);
          this.waiting.set(
            runnerId,
            (this.waiting.get(runnerId) ?? []).filter((g) => g !== entry),
          );
          reject(err);
        };
        const onAbort = () => cancel(new RunnerCallError("canceled", "Canceled"));
        const go = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const entry = { agentId, go, cancel };
        list.push(entry);
        this.waiting.set(runnerId, list);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    this.busy.set(runnerId, (this.busy.get(runnerId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.busy.set(runnerId, Math.max(0, (this.busy.get(runnerId) ?? 1) - 1));
      this.waiting.get(runnerId)?.shift()?.go();
    };
  }

  async call<O extends RunnerOp, T = unknown>(
    runnerId: string,
    op: O,
    args: OpArgs<O>,
    opts: CallOptions = {},
  ): Promise<T> {
    const canceled = () => new RunnerCallError("canceled", "Canceled");
    if (opts.signal?.aborted) throw canceled();
    if (!this.isOnline(runnerId)) throw new RunnerCallError("offline", "The runner is offline");
    const missing = missingFeature((f) => this.has(runnerId, f), op, args as Record<string, unknown>, opts);
    if (missing) throw missingFeatureError(missing);
    const invalid = invalidRequest(runnerId, op, opts);
    if (invalid) throw new RunnerCallError("bad_request", invalid);
    const authorized = opts.authorized ?? this.authorization(runnerId, opts.agent?.id);
    const release = await this.slot(runnerId, opts.agent?.id ?? null, opts.signal);
    const id = newId("rq");
    let onAbort = () => {};
    let delivered = false;
    try {
      if (opts.signal?.aborted) throw canceled();
      if (!authorized()) throw new RunnerCallError("canceled", "Canceled: the access it ran under changed");
      return await new Promise<T>((resolve, reject) => {
        // On abort, tell the runner to stop and drop the pending entry immediately.
        onAbort = () => {
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          this.deleteTerminal(id);
          clearTimeout(p.timer);
          this.send(runnerId, { type: "cancel", id });
          reject(canceled());
        };
        const timer = setTimeout(
          () => {
            this.pending.delete(id);
            this.deleteTerminal(id);
            this.send(runnerId, { type: "cancel", id });
            reject(new RunnerCallError("timeout", "The runner did not answer in time"));
          },
          opts.timeoutMs ?? defaultDeadlineMs(op, args as Record<string, unknown>),
        );
        const socket = this.sockets.get(runnerId);
        if (!socket) {
          clearTimeout(timer);
          reject(new RunnerCallError("offline", "The runner is offline"));
          return;
        }
        // The runner may have reconnected as an older version while the call waited for its slot.
        const gone = missingFeature((f) => this.has(runnerId, f), op, args as Record<string, unknown>, opts);
        if (gone) {
          clearTimeout(timer);
          reject(missingFeatureError(gone));
          return;
        }
        this.pending.set(id, {
          runnerId,
          op,
          socket,
          agentId: opts.agent?.id ?? null,
          resolve: (d) => resolve(d as T),
          reject,
          onOutput: opts.onOutput,
          onHarnessEvent: opts.onHarnessEvent,
          onHarnessTool: opts.onHarnessTool,
          timer,
        });
        if (opts.terminal) {
          const supportsInteractive = this.has(runnerId, INTERACTIVE_TERMINAL_FEATURE);
          this.terminals.set(id, {
            workspaceId: opts.terminal.workspaceId,
            runId: opts.terminal.runId,
            attemptId: opts.terminal.attemptId,
            initiatedBy: opts.terminal.initiatedBy,
            runnerId,
            requestId: id,
            socket,
            interactive: false,
            reason: supportsInteractive ? "pending" : "older_runner",
            controllerUserId: null,
            leaseId: null,
            leaseExpiresAt: null,
            inputBucket: { tokens: TERMINAL_INPUT_BURST, at: Date.now() },
            onInput: opts.terminal.onInput,
            liveChunks: [],
            liveBytes: 0,
            liveOffset: 0,
            liveBufferLeaseId: null,
            liveSubscribers: new Set(),
          });
        }
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const sent = this.send(runnerId, {
          type: "request",
          id,
          op,
          agent: opts.agent ?? null,
          stream: !!opts.onOutput,
          args: args as Record<string, unknown>,
          ...(opts.sector ? { scope: opts.sector.frame } : {}),
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        });
        if (!sent) {
          clearTimeout(timer);
          this.pending.delete(id);
          this.deleteTerminal(id);
          reject(new RunnerCallError("offline", "The runner is offline"));
        } else delivered = true;
      });
    } catch (err) {
      // Only `REFUSED_BEFORE_START` guarantees the request did not execute.
      if (delivered && err instanceof RunnerCallError && !REFUSED_BEFORE_START.has(err.code))
        err.reached = true;
      throw err;
    } finally {
      this.deleteTerminal(id);
      opts.signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  onResult(
    from: RunnerSocket,
    frame:
      | { id: string; ok: true; data: unknown }
      | { id: string; ok: false; error: { code: RunnerErrorCode; message: string } },
  ) {
    const p = this.pendingOf(from, frame.id);
    if (!p) {
      if (this.pending.has(frame.id))
        log.warn("runner.foreign_result", { runnerId: from.data.runnerId, id: frame.id });
      return;
    }
    this.pending.delete(frame.id);
    this.deleteTerminal(frame.id, frame.ok ? "ended" : "lease_ended");
    clearTimeout(p.timer);
    if (frame.ok) p.resolve(frame.data);
    else p.reject(new RunnerCallError(frame.error.code, frame.error.message));
  }

  onOutput(
    from: RunnerSocket,
    frame: { id: string; stream: "stdout" | "stderr"; chunk: string; terminal?: TerminalState },
  ) {
    const p = this.pendingOf(from, frame.id);
    if (!p) {
      if (this.pending.has(frame.id))
        log.warn("runner.foreign_output", { runnerId: from.data.runnerId, id: frame.id });
      return;
    }
    const term = frame.terminal ? this.terminals.get(frame.id) : undefined;
    const ownedTerm = term && term.socket === from ? term : undefined;
    if (ownedTerm && frame.terminal?.state === "ready" && frame.terminal.interactive) {
      ownedTerm.interactive = true;
      ownedTerm.reason = frame.terminal.reason ?? "pty";
    }
    // Deliver trailing chunk before closing the terminal so SSE receives it before EOF.
    if (frame.chunk) p.onOutput?.(frame.stream, frame.chunk);
    if (ownedTerm && frame.terminal && !(frame.terminal.state === "ready" && frame.terminal.interactive)) {
      ownedTerm.interactive = false;
      ownedTerm.reason = frame.terminal.reason ?? "exited";
      const closeReason: TerminalLiveCloseReason =
        frame.terminal.state === "closed" &&
        (frame.terminal.reason === undefined || frame.terminal.reason === "exited")
          ? "ended"
          : "lease_ended";
      this.clearTerminalLease(ownedTerm, closeReason);
    }
  }

  private clearLiveBuffer(term: ActiveTerminal) {
    term.liveChunks.length = 0;
    term.liveBytes = 0;
    term.liveOffset = 0;
    term.liveBufferLeaseId = null;
  }

  private closeLiveSubscribers(term: ActiveTerminal, reason: TerminalLiveCloseReason) {
    for (const sub of [...term.liveSubscribers]) {
      term.liveSubscribers.delete(sub);
      sub.onClose(reason);
    }
  }

  private clearTerminalLease(term: ActiveTerminal, reason: TerminalLiveCloseReason = "lease_ended") {
    term.controllerUserId = null;
    term.leaseId = null;
    term.leaseExpiresAt = null;
    this.clearLiveBuffer(term);
    this.closeLiveSubscribers(term, reason);
  }

  private deleteTerminal(requestId: string, reason: TerminalLiveCloseReason = "lease_ended") {
    const term = this.terminals.get(requestId);
    if (!term) return;
    this.terminals.delete(requestId);
    this.clearTerminalLease(term, reason);
  }

  private expireLease(term: ActiveTerminal, now: number) {
    if (term.controllerUserId !== null && term.leaseExpiresAt !== null && now >= term.leaseExpiresAt) {
      this.clearTerminalLease(term);
    }
  }

  private terminalForRun(workspaceId: string, runId: string, now: number): ActiveTerminal | null {
    let fallback: ActiveTerminal | null = null;
    for (const term of this.terminals.values()) {
      if (term.workspaceId !== workspaceId || term.runId !== runId) continue;
      if (!this.pending.has(term.requestId) || !this.isCurrent(term.socket)) continue;
      this.expireLease(term, now);
      if (term.interactive) return term;
      fallback = term;
    }
    return fallback;
  }

  getTerminalStatus(workspaceId: string, runId: string, now = Date.now()): TerminalSessionStatus {
    const term = this.terminalForRun(workspaceId, runId, now);
    if (!term) {
      return {
        active: false,
        interactive: false,
        attemptId: null,
        runnerId: null,
        initiatedBy: null,
        reason: "inactive",
        controllerUserId: null,
        leaseId: null,
        expiresAt: null,
      };
    }
    return {
      active: true,
      interactive: term.interactive,
      attemptId: term.attemptId,
      runnerId: term.runnerId,
      initiatedBy: term.initiatedBy,
      reason: term.reason,
      controllerUserId: term.controllerUserId,
      leaseId: term.leaseId,
      expiresAt: term.leaseExpiresAt === null ? null : new Date(term.leaseExpiresAt).toISOString(),
    };
  }

  private matchesTarget(term: ActiveTerminal | null, expected?: TerminalTargetExpectation): boolean {
    if (!term) return false;
    if (!expected) return true;
    if (expected.attemptId !== undefined && term.attemptId !== expected.attemptId) return false;
    if (expected.runnerId !== undefined && term.runnerId !== expected.runnerId) return false;
    return true;
  }

  releaseTerminalIfHeldBy(
    workspaceId: string,
    runId: string,
    userId: string,
    now = Date.now(),
    expected?: TerminalTargetExpectation & { leaseId?: string | null },
  ): boolean {
    const term = this.terminalForRun(workspaceId, runId, now);
    if (!term || !this.matchesTarget(term, expected) || term.controllerUserId !== userId) return false;
    if (expected?.leaseId !== undefined && term.leaseId !== expected.leaseId) return false;
    this.clearTerminalLease(term);
    return true;
  }

  pushTerminalLiveOutput(
    workspaceId: string,
    runId: string,
    attemptId: string,
    data: string,
    now = Date.now(),
  ): void {
    if (!data) return;
    const term = this.terminalForRun(workspaceId, runId, now);
    if (!term || term.attemptId !== attemptId || !term.interactive) return;
    if (term.controllerUserId === null || term.leaseId === null) return;
    if (term.liveBufferLeaseId !== term.leaseId) {
      this.clearLiveBuffer(term);
      term.liveBufferLeaseId = term.leaseId;
    }
    const bytes = Buffer.byteLength(data, "utf8");
    term.liveOffset += data.length;
    if (bytes > TERMINAL_LIVE_BUFFER_MAX_BYTES) {
      term.liveChunks.length = 0;
      term.liveBytes = 0;
    } else {
      term.liveChunks.push({ endOffset: term.liveOffset, data, bytes });
      term.liveBytes += bytes;
      while (term.liveBytes > TERMINAL_LIVE_BUFFER_MAX_BYTES && term.liveChunks.length > 0) {
        const removed = term.liveChunks.shift();
        if (removed) term.liveBytes -= removed.bytes;
      }
    }
    const chunk: TerminalLiveChunk = { offset: term.liveOffset, data };
    for (const sub of [...term.liveSubscribers]) {
      if (term.controllerUserId !== sub.userId || term.leaseId !== sub.leaseId) {
        term.liveSubscribers.delete(sub);
        sub.onClose("lease_ended");
        continue;
      }
      sub.onChunk(chunk);
    }
  }

  subscribeTerminalLiveOutput(
    workspaceId: string,
    runId: string,
    attemptId: string,
    userId: string,
    leaseId: string,
    afterOffset: number,
    handlers: {
      onChunk: (chunk: TerminalLiveChunk) => void;
      onClose: (reason: TerminalLiveCloseReason) => void;
    },
    now = Date.now(),
    expected?: TerminalTargetExpectation,
  ):
    | {
        ok: true;
        initialChunks: TerminalLiveChunk[];
        expiresAt: string | null;
        unsubscribe: () => void;
      }
    | { ok: false; code: string; message: string } {
    const term = this.terminalForRun(workspaceId, runId, now);
    const target: TerminalTargetExpectation = { ...expected, attemptId };
    if (!term?.interactive || !this.matchesTarget(term, target)) {
      return {
        ok: false,
        code: "terminal.not_interactive",
        message: "No matching interactive terminal is active for this run",
      };
    }
    if (term.controllerUserId !== userId || term.leaseId !== leaseId) {
      return {
        ok: false,
        code: "terminal.not_controller",
        message: "Take over the keyboard before streaming live terminal output",
      };
    }
    const safeAfter = Math.max(0, Math.trunc(afterOffset));
    const initialChunks: TerminalLiveChunk[] = [];
    if (term.liveBufferLeaseId === leaseId) {
      for (const entry of term.liveChunks) {
        if (entry.endOffset <= safeAfter) continue;
        const startOffset = entry.endOffset - entry.data.length;
        const sliceFrom = Math.max(0, safeAfter - startOffset);
        const data = sliceFrom > 0 ? entry.data.slice(sliceFrom) : entry.data;
        if (data) initialChunks.push({ offset: entry.endOffset, data });
      }
    }
    const sub: LiveSubscriber = {
      userId,
      leaseId,
      onChunk: handlers.onChunk,
      onClose: handlers.onClose,
    };
    term.liveSubscribers.add(sub);
    return {
      ok: true,
      initialChunks,
      expiresAt: term.leaseExpiresAt === null ? null : new Date(term.leaseExpiresAt).toISOString(),
      unsubscribe: () => {
        term.liveSubscribers.delete(sub);
      },
    };
  }

  takeoverTerminal(
    workspaceId: string,
    runId: string,
    userId: string,
    action: "acquire" | "release",
    attemptId: string,
    leaseId: string,
    now = Date.now(),
    expected?: TerminalTargetExpectation,
  ): { ok: true; status: TerminalSessionStatus } | { ok: false; code: string; message: string } {
    const term = this.terminalForRun(workspaceId, runId, now);
    const target: TerminalTargetExpectation = { ...expected, attemptId };
    if (action === "release") {
      if (!term || !this.matchesTarget(term, target)) {
        return {
          ok: false,
          code: "terminal.not_interactive",
          message: "No matching interactive terminal is active for this run",
        };
      }
      if (term.controllerUserId === null) {
        return { ok: true, status: this.getTerminalStatus(workspaceId, runId, now) };
      }
      if (term.controllerUserId !== userId || term.leaseId !== leaseId) {
        return {
          ok: false,
          code: "terminal.held",
          message: "Another terminal session currently controls this keyboard",
        };
      }
      this.clearTerminalLease(term);
      return { ok: true, status: this.getTerminalStatus(workspaceId, runId, now) };
    }
    if (!term?.interactive || !this.matchesTarget(term, target)) {
      return {
        ok: false,
        code: "terminal.not_interactive",
        message: "No matching interactive terminal is active for this run",
      };
    }
    if (term.controllerUserId !== null) {
      if (term.controllerUserId === userId && term.leaseId === leaseId) {
        term.leaseExpiresAt = now + TERMINAL_LEASE_MS;
        return { ok: true, status: this.getTerminalStatus(workspaceId, runId, now) };
      }
      return {
        ok: false,
        code: "terminal.held",
        message: "Another terminal session currently controls this keyboard",
      };
    }
    this.clearLiveBuffer(term);
    term.controllerUserId = userId;
    term.leaseId = leaseId;
    term.leaseExpiresAt = now + TERMINAL_LEASE_MS;
    term.liveBufferLeaseId = leaseId;
    return { ok: true, status: this.getTerminalStatus(workspaceId, runId, now) };
  }

  sendTerminalInput(
    workspaceId: string,
    runId: string,
    userId: string,
    attemptId: string,
    leaseId: string,
    data: string,
    now = Date.now(),
    expected?: TerminalTargetExpectation,
  ):
    | { ok: true; attemptId: string; expiresAt: string }
    | { ok: false; status: 400 | 409 | 429; code: string; message: string } {
    if (!data || Buffer.byteLength(data, "utf8") > TERMINAL_INPUT_MAX_BYTES) {
      return {
        ok: false,
        status: 400,
        code: "bad_request",
        message: `Terminal input must be between 1 and ${TERMINAL_INPUT_MAX_BYTES} UTF-8 bytes`,
      };
    }
    const term = this.terminalForRun(workspaceId, runId, now);
    const target: TerminalTargetExpectation = { ...expected, attemptId };
    if (!term?.interactive || !this.matchesTarget(term, target)) {
      return {
        ok: false,
        status: 409,
        code: "terminal.not_interactive",
        message: "No matching interactive terminal is active for this run",
      };
    }
    if (term.controllerUserId !== userId || term.leaseId !== leaseId) {
      return {
        ok: false,
        status: 409,
        code: "terminal.not_controller",
        message: "Take over the keyboard before sending input",
      };
    }
    if (!takeToken(term.inputBucket, now)) {
      return {
        ok: false,
        status: 429,
        code: "terminal.rate_limited",
        message: "Too much terminal input; slow down",
      };
    }
    // Notify the tool call synchronously before dispatching input so post-input output is omitted from run_events.
    term.onInput?.();
    const sent = this.send(term.runnerId, { type: "terminal.input", requestId: term.requestId, data });
    if (!sent) {
      this.deleteTerminal(term.requestId);
      return { ok: false, status: 409, code: "runner.offline", message: "The runner is offline" };
    }
    term.leaseExpiresAt = now + TERMINAL_LEASE_MS;
    return { ok: true, attemptId: term.attemptId, expiresAt: new Date(term.leaseExpiresAt).toISOString() };
  }

  resizeTerminal(
    workspaceId: string,
    runId: string,
    userId: string,
    attemptId: string,
    leaseId: string,
    cols: number,
    rows: number,
    now = Date.now(),
    expected?: TerminalTargetExpectation,
  ):
    | { ok: true; cols: number; rows: number; attemptId: string; expiresAt: string }
    | { ok: false; code: string; message: string } {
    const term = this.terminalForRun(workspaceId, runId, now);
    const target: TerminalTargetExpectation = { ...expected, attemptId };
    if (!term?.interactive || !this.matchesTarget(term, target)) {
      return {
        ok: false,
        code: "terminal.not_interactive",
        message: "No matching interactive terminal is active for this run",
      };
    }
    if (term.controllerUserId !== userId || term.leaseId !== leaseId) {
      return {
        ok: false,
        code: "terminal.not_controller",
        message: "Take over the keyboard before resizing the terminal",
      };
    }
    const clampedCols = clampCols(cols);
    const clampedRows = clampRows(rows);
    const sent = this.send(term.runnerId, {
      type: "terminal.resize",
      requestId: term.requestId,
      cols: clampedCols,
      rows: clampedRows,
    });
    if (!sent) {
      this.deleteTerminal(term.requestId);
      return { ok: false, code: "runner.offline", message: "The runner is offline" };
    }
    term.leaseExpiresAt = now + TERMINAL_LEASE_MS;
    return {
      ok: true,
      cols: clampedCols,
      rows: clampedRows,
      attemptId: term.attemptId,
      expiresAt: new Date(term.leaseExpiresAt).toISOString(),
    };
  }

  private pendingOf(from: RunnerSocket, id: string): Pending | null {
    const p = this.pending.get(id);
    return p && p.socket === from ? p : null;
  }

  onHarnessEvent(from: RunnerSocket, frame: { id: string; event: HarnessEvent }) {
    const p = this.pendingOf(from, frame.id);
    if (!p && this.pending.has(frame.id))
      log.warn("runner.foreign_harness_event", { runnerId: from.data.runnerId, id: frame.id });
    p?.onHarnessEvent?.(frame.event);
  }

  onHarnessTool(from: RunnerSocket, frame: { id: string; callId: string; name: string; input: unknown }) {
    const handler = this.pendingOf(from, frame.id)?.onHarnessTool;
    const runnerId = from.data.runnerId ?? "";
    const reply = (out: { content: string; isError: boolean }) =>
      this.send(runnerId, {
        type: "harness.tool_result",
        id: frame.id,
        callId: frame.callId,
        content: out.content.slice(0, 400_000),
        isError: out.isError,
      });
    if (!handler) {
      reply({ content: "This turn is over", isError: true });
      return;
    }
    handler(frame.name, frame.input).then(reply, (err) =>
      reply({ content: err instanceof Error ? err.message : String(err), isError: true }),
    );
  }

  /** Cancels pending calls on revoked/changed access; `exceptOp` keeps in-flight `access.reduce`. */
  cancelPending(runnerId: string, agentId?: string, exceptOp?: "access.reduce") {
    this.grants.set(agentId === undefined ? runnerId : `${runnerId}/${agentId}`, {});
    for (const w of [...(this.waiting.get(runnerId) ?? [])])
      if (agentId === undefined || w.agentId === agentId)
        w.cancel(new RunnerCallError("canceled", "Canceled: the access it ran under changed"));
    for (const [id, p] of this.pending) {
      if (p.runnerId !== runnerId || (agentId !== undefined && p.agentId !== agentId) || p.op === exceptOp)
        continue;
      this.pending.delete(id);
      this.deleteTerminal(id);
      clearTimeout(p.timer);
      this.send(runnerId, { type: "cancel", id });
      p.reject(new RunnerCallError("canceled", "Canceled: the access it ran under changed"));
    }
  }

  private failAll(runnerId: string, code: RunnerErrorCode, message: string) {
    this.grants.set(runnerId, {});
    for (const w of [...(this.waiting.get(runnerId) ?? [])]) w.cancel(new RunnerCallError(code, message));
    for (const [id, p] of this.pending) {
      if (p.runnerId !== runnerId) continue;
      this.pending.delete(id);
      this.deleteTerminal(id);
      clearTimeout(p.timer);
      p.reject(new RunnerCallError(code, message));
    }
    for (const [id, term] of [...this.terminals]) {
      if (term.runnerId === runnerId) this.deleteTerminal(id);
    }
  }

  closeAll() {
    for (const id of this.sockets.keys()) this.failAll(id, "offline", "The server is stopping");
    for (const ws of this.sockets.values()) ws.close(1001, "server stopping");
    this.sockets.clear();
  }
}
