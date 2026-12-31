import { MAX_INFLIGHT, type RunnerErrorCode, type RunnerOp } from "@vanr/core/runner-protocol";

export type SlotPool = "inference" | "short" | "control";

export const CONTROL_INFLIGHT = 4;

export const SLOT_POOL_LIMITS: Readonly<Record<SlotPool, number>> = {
  inference: MAX_INFLIGHT,
  short: MAX_INFLIGHT,
  control: CONTROL_INFLIGHT,
};

const OP_SLOT_POOL: Readonly<Record<RunnerOp, SlotPool>> = {
  "harness.turn": "inference",
  "inference.start": "inference",
  "access.reduce": "control",
  "browser.policy": "control",
  "live_view.stop": "control",
  "job.cancel": "control",
  "inference.cancel": "control",
  "inference.status": "short",
  exec: "short",
  "code.eval": "short",
  "code.mode": "short",
  read: "short",
  write: "short",
  list: "short",
  "job.start": "short",
  "job.status": "short",
  "job.output": "short",
  "secret.prepare": "short",
  "secret.store": "short",
  "secret.list": "short",
  "secret.remove": "short",
  "browser.open": "short",
  "browser.act": "short",
  "browser.inspect": "short",
  "browser.close": "short",
  "live_view.start": "short",
  "live_view.input": "short",
  "validate.run": "short",
  "staging.create": "short",
  "staging.write": "short",
  "staging.diff": "short",
  "staging.promote": "short",
  "staging.discard": "short",
};

const POLICY_CARRYING_OPS: ReadonlySet<RunnerOp> = new Set([
  "browser.open",
  "browser.act",
  "browser.inspect",
  "live_view.start",
]);

export function slotPoolFor(op: RunnerOp): SlotPool {
  return OP_SLOT_POOL[op];
}

export interface AcquiredSlot {
  claim: () => void;
  release: () => void;
}

interface PendingEntry {
  op: RunnerOp;
  agentId: string | null;
  scopeKey: string;
  view: number | undefined;
  superseded: Error | null;
}

interface Waiter extends PendingEntry {
  go: () => void;
  cancel: (err: Error) => void;
}

interface PoolState {
  used: number;
  waiting: Waiter[];
  handoff: Set<PendingEntry>;
}

function supersedeSpec(
  controlOp: "live_view.stop" | "browser.policy",
  controlAgentId: string | null,
  controlScopeKey: string,
  controlArgs: Record<string, unknown>,
  target: PendingEntry,
): { code: RunnerErrorCode; message: string } | null {
  if (controlAgentId === null || target.agentId !== controlAgentId) return null;
  if (target.scopeKey !== controlScopeKey) return null;
  if (controlOp === "live_view.stop") {
    if (target.op !== "live_view.start") return null;
    const stopView = typeof controlArgs.view === "number" ? controlArgs.view : undefined;
    if (stopView !== undefined && target.view !== undefined && stopView < target.view) return null;
    return { code: "canceled", message: "Canceled: live view was stopped" };
  }
  if (!POLICY_CARRYING_OPS.has(target.op)) return null;
  const driver = (controlArgs.policy as { driver?: unknown } | undefined)?.driver;
  if (driver === "person" && target.op !== "live_view.start") {
    return { code: "person_driving", message: "A person is driving the browser" };
  }
  return { code: "canceled", message: "Canceled: browser policy changed" };
}

export class RunnerSlotPools<E extends Error> {
  private readonly pools = new Map<string, Map<SlotPool, PoolState>>();

  constructor(private readonly makeError: (code: RunnerErrorCode, message: string) => E) {}

  private poolState(runnerId: string, pool: SlotPool): PoolState {
    let byPool = this.pools.get(runnerId);
    if (!byPool) {
      byPool = new Map();
      this.pools.set(runnerId, byPool);
    }
    let state = byPool.get(pool);
    if (!state) {
      state = { used: 0, waiting: [], handoff: new Set() };
      byPool.set(pool, state);
    }
    return state;
  }

  private prune(runnerId: string, pool: SlotPool, state: PoolState) {
    if (state.used > 0 || state.waiting.length > 0 || state.handoff.size > 0) return;
    const byPool = this.pools.get(runnerId);
    if (!byPool) return;
    byPool.delete(pool);
    if (byPool.size === 0) this.pools.delete(runnerId);
  }

  private lease(
    runnerId: string,
    pool: SlotPool,
    state: PoolState,
    pending: PendingEntry | null,
  ): AcquiredSlot {
    let released = false;
    const clearPending = () => {
      if (pending) state.handoff.delete(pending);
    };
    return {
      claim: () => {
        clearPending();
        if (pending?.superseded) throw pending.superseded;
      },
      release: () => {
        if (released) return;
        released = true;
        clearPending();
        const next = state.waiting.shift();
        if (next) {
          next.go();
          return;
        }
        state.used = Math.max(0, state.used - 1);
        this.prune(runnerId, pool, state);
      },
    };
  }

  private supersedeShort(
    runnerId: string,
    controlOp: "live_view.stop" | "browser.policy",
    controlAgentId: string | null,
    controlScopeKey: string,
    controlArgs: Record<string, unknown>,
  ) {
    const state = this.pools.get(runnerId)?.get("short");
    if (!state) return;
    for (const waiter of [...state.waiting]) {
      const spec = supersedeSpec(controlOp, controlAgentId, controlScopeKey, controlArgs, waiter);
      if (spec) waiter.cancel(this.makeError(spec.code, spec.message));
    }
    for (const entry of state.handoff) {
      const spec = supersedeSpec(controlOp, controlAgentId, controlScopeKey, controlArgs, entry);
      if (spec) entry.superseded = this.makeError(spec.code, spec.message);
    }
  }

  acquire(
    runnerId: string,
    op: RunnerOp,
    agentId: string | null,
    signal?: AbortSignal,
    args: Record<string, unknown> = {},
    scopeKey = "",
  ): Promise<AcquiredSlot> {
    if (signal?.aborted) return Promise.reject(this.makeError("canceled", "Canceled"));
    if (op === "live_view.stop" || op === "browser.policy") {
      this.supersedeShort(runnerId, op, agentId, scopeKey, args);
    }
    const pool = slotPoolFor(op);
    const state = this.poolState(runnerId, pool);
    const view = op === "live_view.start" && typeof args.view === "number" ? args.view : undefined;
    const trackHandoff = POLICY_CARRYING_OPS.has(op);
    if (state.used < SLOT_POOL_LIMITS[pool]) {
      state.used += 1;
      const pending: PendingEntry | null = trackHandoff
        ? { op, agentId, scopeKey, view, superseded: null }
        : null;
      if (pending) state.handoff.add(pending);
      return Promise.resolve(this.lease(runnerId, pool, state, pending));
    }
    return new Promise<AcquiredSlot>((resolve, reject) => {
      const cancel = (err: Error) => {
        signal?.removeEventListener("abort", onAbort);
        const idx = state.waiting.indexOf(entry);
        if (idx >= 0) state.waiting.splice(idx, 1);
        this.prune(runnerId, pool, state);
        reject(err);
      };
      const onAbort = () => cancel(this.makeError("canceled", "Canceled"));
      const go = () => {
        signal?.removeEventListener("abort", onAbort);
        if (trackHandoff) state.handoff.add(entry);
        resolve(this.lease(runnerId, pool, state, trackHandoff ? entry : null));
      };
      const entry: Waiter = { op, agentId, scopeKey, view, superseded: null, go, cancel };
      state.waiting.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  cancelWaiting(runnerId: string, code: RunnerErrorCode, message: string, agentId?: string) {
    const byPool = this.pools.get(runnerId);
    if (!byPool) return;
    for (const state of [...byPool.values()]) {
      for (const waiter of [...state.waiting]) {
        if (agentId === undefined || waiter.agentId === agentId) {
          waiter.cancel(this.makeError(code, message));
        }
      }
    }
  }
}
