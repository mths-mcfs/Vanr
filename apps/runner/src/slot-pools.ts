import {
  ACP_HARNESS_FEATURE,
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_GUARD_FEATURE,
  BROWSER_HEADED_FEATURE,
  CODE_EVAL_FEATURE,
  CODE_MODE_FEATURE,
  INFERENCE_DURABLE_FEATURE,
  INTERACTIVE_TERMINAL_FEATURE,
  JOB_DENY_FEATURE,
  MAX_INFLIGHT,
  type RunnerFrame,
  type RunnerOp,
  SECTOR_BROWSER_FEATURE,
  SECTOR_HARNESS_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
  STAGING_OVERLAY_FEATURE,
  VALIDATE_RUN_FEATURE,
} from "@vanr/core/runner-protocol";
import type { BrowserDriver } from "./browser";
import { type DisplayDetectDeps, detectDisplay } from "./browser-display";
import { ptyAvailable } from "./ops";

export const heldFrameKey = (frame: RunnerFrame): string | null =>
  frame.type === "job.done"
    ? `job:${frame.job.jobId}`
    : frame.type === "inference.done"
      ? `inf:${frame.requestId}`
      : frame.type === "cli.changed"
        ? "cli"
        : null;

export const browserFeaturesOf = (hasBrowser: boolean, headedDisplay?: boolean): string[] =>
  hasBrowser
    ? [
        BROWSER_GUARD_FEATURE,
        BROWSER_FILL_EXPECT_FEATURE,
        SECTOR_BROWSER_FEATURE,
        ...((headedDisplay ?? detectDisplay().available) ? [BROWSER_HEADED_FEATURE] : []),
      ]
    : [];

export const hasHeadedDisplay = (
  browser: BrowserDriver | null | undefined,
  deps?: DisplayDetectDeps,
): boolean => browser != null && (browser.capabilities?.().headed ?? detectDisplay(deps).available);

export const featuresOf = (hasBrowser: boolean, codeMode = true, headedDisplay?: boolean): string[] => [
  ...browserFeaturesOf(hasBrowser, headedDisplay),
  ...RUNNER_BASE_FEATURES,
  ...(codeMode ? [CODE_MODE_FEATURE] : []),
  ...(ptyAvailable() ? [INTERACTIVE_TERMINAL_FEATURE] : []),
];

export const RUNNER_BASE_FEATURES = [
  JOB_DENY_FEATURE,
  CODE_EVAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_HARNESS_FEATURE,
  INFERENCE_DURABLE_FEATURE,
  VALIDATE_RUN_FEATURE,
  STAGING_OVERLAY_FEATURE,
  ACP_HARNESS_FEATURE,
] as const;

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

export const RUNNER_SECTOR_OPS: ReadonlySet<string> = new Set<RunnerOp>([
  "exec",
  "code.eval",
  "code.mode",
  "read",
  "write",
  "list",
  "job.start",
  "job.status",
  "job.cancel",
  "job.output",
  "harness.turn",
  "inference.start",
  "inference.status",
  "inference.cancel",
  "secret.prepare",
  "secret.store",
  "secret.list",
  "secret.remove",
  "browser.open",
  "browser.act",
  "browser.inspect",
  "browser.close",
  "browser.policy",
  "live_view.start",
  "live_view.stop",
  "live_view.input",
  "validate.run",
  "staging.create",
  "staging.write",
  "staging.diff",
  "staging.promote",
  "staging.discard",
]);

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
