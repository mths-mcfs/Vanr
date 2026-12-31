import type { BrowserPolicy } from "@vanr/core/browser-policy";

interface OrderState {
  policySeq: number;
  startSeq: number;
  unconditionalStopSeq: number;
  viewStops: Map<number, number>;
}

export class BrowserOrderGuard {
  private readonly states = new Map<string, OrderState>();

  private stateOf(key: string): OrderState {
    let state = this.states.get(key);
    if (!state) {
      state = { policySeq: 0, startSeq: 0, unconditionalStopSeq: 0, viewStops: new Map() };
      this.states.set(key, state);
    }
    return state;
  }

  recordStart(key: string, seq: number) {
    const state = this.stateOf(key);
    if (seq > state.startSeq) state.startSeq = seq;
  }

  isStopSuperseded(key: string, seq: number): boolean {
    const state = this.states.get(key);
    return state !== undefined && seq < state.startSeq;
  }

  recordStop(key: string, seq: number, view?: number) {
    const state = this.stateOf(key);
    if (view === undefined) {
      if (seq > state.unconditionalStopSeq) state.unconditionalStopSeq = seq;
      return;
    }
    for (const [v, s] of state.viewStops) {
      if (v >= view && s >= seq) return;
      if (v <= view && s <= seq) state.viewStops.delete(v);
    }
    state.viewStops.set(view, seq);
  }

  isStopped(key: string, seq: number, view?: number): boolean {
    const state = this.states.get(key);
    if (!state) return false;
    if (seq < state.unconditionalStopSeq) return true;
    for (const [stopView, stopSeq] of state.viewStops) {
      if (seq < stopSeq && (view === undefined || stopView >= view)) return true;
    }
    return false;
  }

  recordPolicy(key: string, seq: number) {
    const state = this.stateOf(key);
    if (seq > state.policySeq) state.policySeq = seq;
  }

  claimPolicy(key: string, seq: number): boolean {
    if (this.isPolicySuperseded(key, seq)) return false;
    this.recordPolicy(key, seq);
    return true;
  }

  shouldStop(key: string, seq: number, view: number | undefined, sessionView: number): boolean {
    return view === undefined ? !this.isStopSuperseded(key, seq) : view >= sessionView;
  }

  isPolicySuperseded(key: string, seq: number): boolean {
    const state = this.states.get(key);
    return state !== undefined && seq < state.policySeq;
  }

  applyAgentPolicy(
    key: string,
    seq: number,
    current: BrowserPolicy,
    incoming: BrowserPolicy,
    apply: (policy: BrowserPolicy) => void,
  ): BrowserPolicy {
    const superseded = this.isPolicySuperseded(key, seq);
    if (!superseded) apply(incoming);
    return resolveOrderedPolicy(current, incoming, superseded);
  }

  clear() {
    this.states.clear();
  }
}

export function resolveOrderedPolicy(
  current: BrowserPolicy,
  incoming: BrowserPolicy,
  superseded: boolean,
): BrowserPolicy {
  return superseded ? { ...current, driver: "agent" } : incoming;
}

export function withLock<T>(s: { lock: Promise<unknown> }, fn: () => Promise<T>): Promise<T> {
  const run = s.lock.then(fn);
  s.lock = run.catch(() => {});
  return run;
}

let nextRefSeq = 0;

export function nextReadSeq(): number {
  nextRefSeq += 1;
  return nextRefSeq;
}

export function attachRefCommit<T extends object, R>(
  out: T,
  refs: R | undefined,
  onSent: symbol,
  commitTarget: { refs: R; refsSeq: number },
  isCurrent: () => boolean,
  signal?: AbortSignal,
): T {
  if (!refs) return out;
  const refSeq = nextReadSeq();
  return Object.assign(out, {
    [onSent]: () => {
      if (signal?.aborted || !isCurrent() || refSeq < commitTarget.refsSeq) return;
      commitTarget.refs = refs;
      commitTarget.refsSeq = refSeq;
    },
  });
}

const guards = new WeakMap<object, BrowserOrderGuard>();

export function orderGuardFor(owner: object): BrowserOrderGuard {
  let guard = guards.get(owner);
  if (!guard) {
    guard = new BrowserOrderGuard();
    guards.set(owner, guard);
  }
  return guard;
}
