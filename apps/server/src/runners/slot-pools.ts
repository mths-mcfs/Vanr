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
  "access.reduce": "control",
  "browser.policy": "control",
  "live_view.stop": "control",
  "job.cancel": "control",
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

export function slotPoolFor(op: RunnerOp): SlotPool {
  return OP_SLOT_POOL[op];
}

interface Waiter {
  agentId: string | null;
  go: () => void;
  cancel: (err: Error) => void;
}

interface PoolState {
  used: number;
  waiting: Waiter[];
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
      state = { used: 0, waiting: [] };
      byPool.set(pool, state);
    }
    return state;
  }

  private prune(runnerId: string, pool: SlotPool, state: PoolState) {
    if (state.used > 0 || state.waiting.length > 0) return;
    const byPool = this.pools.get(runnerId);
    if (!byPool) return;
    byPool.delete(pool);
    if (byPool.size === 0) this.pools.delete(runnerId);
  }

  private releaser(runnerId: string, pool: SlotPool, state: PoolState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = state.waiting.shift();
      if (next) {
        next.go();
        return;
      }
      state.used = Math.max(0, state.used - 1);
      this.prune(runnerId, pool, state);
    };
  }

  async acquire(
    runnerId: string,
    op: RunnerOp,
    agentId: string | null,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) throw this.makeError("canceled", "Canceled");
    const pool = slotPoolFor(op);
    const state = this.poolState(runnerId, pool);
    if (state.used < SLOT_POOL_LIMITS[pool]) {
      state.used += 1;
      return this.releaser(runnerId, pool, state);
    }
    await new Promise<void>((resolve, reject) => {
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
        resolve();
      };
      const entry: Waiter = { agentId, go, cancel };
      state.waiting.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return this.releaser(runnerId, pool, state);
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
