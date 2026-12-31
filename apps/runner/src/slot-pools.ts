import { MAX_INFLIGHT, type RunnerOp } from "@vanr/core/runner-protocol";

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

const controllerPools = new WeakMap<AbortController, SlotPool>();
const signalOrderSeq = new WeakMap<AbortSignal, number>();
let nextOrderSeq = 0;

export function allocateOrderSeq(): number {
  nextOrderSeq += 1;
  return nextOrderSeq;
}

export function orderSeqOf(signal?: AbortSignal): number {
  return (signal ? signalOrderSeq.get(signal) : undefined) ?? allocateOrderSeq();
}

export function slotPoolFor(op: RunnerOp): SlotPool {
  return OP_SLOT_POOL[op];
}

export function hasSlotFor(inflight: ReadonlyMap<string, AbortController>, op: RunnerOp): boolean {
  const pool = slotPoolFor(op);
  let used = 0;
  for (const controller of inflight.values()) {
    if ((controllerPools.get(controller) ?? "short") === pool) used += 1;
  }
  return used < SLOT_POOL_LIMITS[pool];
}

export function claimSlot(inflight: Map<string, AbortController>, id: string, op: RunnerOp): AbortController {
  const controller = new AbortController();
  controllerPools.set(controller, slotPoolFor(op));
  signalOrderSeq.set(controller.signal, allocateOrderSeq());
  inflight.set(id, controller);
  return controller;
}
