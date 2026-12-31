// Pure dry-run walker and template evaluator shared with the live motor; emits no effects.
import type { EffectClass, RiskReason } from "@vanr/contract";
import {
  type BusinessCIFinding,
  type BusinessCIOutcome,
  type BusinessCIPolicy,
  evaluateDeterministicPolicies,
  worstOutcome,
} from "@vanr/core/business-ci";
import {
  EFFECT_CLASSES,
  type GateCall,
  type GateDecision,
  gate,
  RiskTracker,
  type RunRisk,
} from "@vanr/core/effects";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { SENSITIVE_TOOL } from "../integrations/catalog";
import { raiseBrowserTaskRisk, simulateBrowserTask } from "./browser-simulate";
import * as effectInput from "./effect-input";
import type { EffectStep, GatedStep } from "./motor-ports";

export interface StepState {
  status: "failed" | "pending" | "running" | "skipped" | "succeeded" | "waiting";
  outcome: string | null;
}

const settled = (s: StepState | undefined) =>
  s !== undefined && (s.status === "succeeded" || s.status === "skipped" || s.status === "failed");

export function topoOrder(spec: ProcessSpec): ProcessStep[] {
  const index = new Map(spec.steps.map((s, i) => [s.id, i]));
  const indegree = new Map(spec.steps.map((s) => [s.id, 0]));
  for (const e of spec.edges) indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
  const ready = spec.steps.filter((s) => indegree.get(s.id) === 0);
  const out: ProcessStep[] = [];
  const byId = new Map(spec.steps.map((s) => [s.id, s]));
  while (ready.length > 0) {
    ready.sort((a, b) => (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0));
    const step = ready.shift() as ProcessStep;
    out.push(step);
    for (const e of spec.edges) {
      if (e.from !== step.id) continue;
      const left = (indegree.get(e.to) ?? 0) - 1;
      indegree.set(e.to, left);
      const next = byId.get(e.to);
      if (left === 0 && next) ready.push(next);
    }
  }
  return out;
}

export interface WalkResult {
  ready: ProcessStep | null;
  skipped: string[];
  complete: boolean;
}

const AFFIRMATIVE: ReadonlySet<string> = new Set(["approved", "approve"]);
export const isAffirmative = (outcome: string | null) => outcome !== null && AFFIRMATIVE.has(outcome);

const CHECKS: ReadonlySet<ProcessStep["kind"]> = new Set(["business_ci", "debate_check", "wait_decision"]);
export const isCheck = (step: Pick<ProcessStep, "kind">) => CHECKS.has(step.kind);

export function followsUnlabeled(kind: ProcessStep["kind"] | undefined, outcome: string | null): boolean {
  if (outcome === "timeout") return false;
  return kind !== undefined && CHECKS.has(kind) ? isAffirmative(outcome) : true;
}

export const checkRouted = (spec: ProcessSpec, step: ProcessStep, outcome: string | null) =>
  !isCheck(step) || isAffirmative(outcome) || (outcome !== null && hasEdgeFor(spec, step.id, outcome));

function reach(spec: ProcessSpec, from: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...from];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of spec.edges) if (e.from === id) queue.push(e.to);
  }
  return seen;
}

/** Non-affirmative checks block downstream steps unless reached via their own executed branch. */
function activeRefusals(spec: ProcessSpec, known: ReadonlyMap<string, StepState>) {
  return spec.steps.flatMap((step) => {
    const s = known.get(step.id);
    if (!isCheck(step) || s?.status !== "succeeded" || isAffirmative(s.outcome)) return [];
    const untaken = spec.edges
      .filter((e) => e.from === step.id && (e.when === undefined || e.when !== s.outcome))
      .map((e) => e.to);
    return [{ gated: reach(spec, untaken), branch: new Set([step.id]) }];
  });
}

export function walk(spec: ProcessSpec, states: ReadonlyMap<string, StepState>): WalkResult {
  const kindOf = new Map(spec.steps.map((s) => [s.id, s.kind]));
  const known = new Map(states);
  const nos = activeRefusals(spec, known);
  const refusedPath = new Set<string>();
  const skipped: string[] = [];
  let ready: ProcessStep | null = null;
  for (const step of topoOrder(spec)) {
    const incoming = spec.edges.filter((e) => e.to === step.id);
    let undecided = false;
    const takenFrom: string[] = [];
    for (const e of incoming) {
      const from = known.get(e.from);
      if (!settled(from)) {
        undecided = true;
        continue;
      }
      if (from?.status !== "succeeded") continue;
      if (e.when === undefined ? followsUnlabeled(kindOf.get(e.from), from.outcome) : e.when === from.outcome)
        takenFrom.push(e.from);
    }
    const existing = known.get(step.id);
    if (existing) {
      if (existing.status === "succeeded") {
        for (const n of nos) if (takenFrom.some((f) => n.branch.has(f))) n.branch.add(step.id);
      } else if (existing.status === "skipped") {
        if (takenFrom.length > 0) for (const id of reach(spec, [step.id])) refusedPath.add(id);
        if (isCheck(step) && refusedPath.has(step.id))
          nos.push({ gated: reach(spec, [step.id]), branch: new Set() });
      }
      continue;
    }
    if (step.id === spec.entry) {
      ready ??= step;
      continue;
    }
    if (undecided) continue;
    const acts =
      isEffect(step) ||
      step.kind === "browser_task" ||
      ((step.kind === "agent_task" || step.kind === "fan_out") &&
        ![...reach(spec, [step.id])].some((id) => CHECKS.has(kindOf.get(id) as ProcessStep["kind"])));
    const allowed =
      takenFrom.length > 0 &&
      (!acts || nos.every((n) => !n.gated.has(step.id) || takenFrom.some((f) => n.branch.has(f))));
    if (allowed) ready ??= step;
    else {
      skipped.push(step.id);
      known.set(step.id, { status: "skipped", outcome: null });
      if (takenFrom.length > 0) for (const id of reach(spec, [step.id])) refusedPath.add(id);
      if (isCheck(step) && refusedPath.has(step.id))
        nos.push({ gated: reach(spec, [step.id]), branch: new Set() });
    }
  }
  const complete = spec.steps.every((s) => settled(known.get(s.id)));
  return { ready, skipped, complete };
}

export const hasEdgeFor = (spec: ProcessSpec, stepId: string, outcome: string) =>
  spec.edges.some((e) => e.from === stepId && e.when === outcome);

function upstreamOf(spec: ProcessSpec, stepId: string): string[] {
  const seen = new Set<string>();
  const queue = [stepId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const e of spec.edges)
      if (e.to === id && !seen.has(e.from)) {
        seen.add(e.from);
        queue.push(e.from);
      }
  }
  return topoOrder(spec)
    .filter((s) => seen.has(s.id))
    .map((s) => s.id);
}

export function contextOf(
  spec: ProcessSpec,
  step: ProcessStep,
  input: Record<string, unknown>,
  outputs: ReadonlyMap<string, Record<string, unknown>>,
): { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> } {
  const steps: Record<string, Record<string, unknown>> = {};
  const reads = step.context?.steps ?? (step.kind === "business_ci" ? upstreamOf(spec, step.id) : []);
  for (const id of reads) {
    const out = outputs.get(id);
    if (out)
      Object.defineProperty(steps, id, { value: out, enumerable: true, writable: true, configurable: true });
  }
  return { input, steps };
}

export class TemplateError extends Error {}

const EVAL_BUDGET = 10_000;
export const MAX_STEP_OUTPUT_BYTES = 64 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024;

export function sizeWithin(v: unknown, limit: number): number {
  let total = 0;
  const visit = (x: unknown): void => {
    if (total > limit) return;
    if (typeof x === "string") total += Buffer.byteLength(x) + 2;
    else if (typeof x === "number" || typeof x === "boolean") total += String(x).length;
    else if (x === null || x === undefined) total += 4;
    else if (Array.isArray(x)) {
      total += 2;
      for (const i of x) {
        visit(i);
        total += 1;
        if (total > limit) return;
      }
    } else if (typeof x === "object") {
      total += 2;
      for (const [k, i] of Object.entries(x)) {
        total += Buffer.byteLength(k) + 4;
        visit(i);
        if (total > limit) return;
      }
    }
  };
  visit(v);
  return total;
}

export const outputTooLarge = (output: unknown) =>
  sizeWithin(output, MAX_STEP_OUTPUT_BYTES) > MAX_STEP_OUTPUT_BYTES;
const PATH = /^\$\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)$/;
const OPERATORS = new Set([
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$and",
  "$or",
  "$not",
  "$if",
  "$add",
  "$sub",
  "$mul",
  "$div",
  "$concat",
  "$coalesce",
]);

export const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function read(scope: unknown, path: string): unknown {
  let at: unknown = scope;
  for (const key of path.split(".")) {
    if (Array.isArray(at) && /^\d+$/.test(key)) at = at[Number(key)];
    else if (isPlain(at) && Object.hasOwn(at, key)) at = at[key];
    else return null;
  }
  return at === undefined ? null : at;
}

const num = (v: unknown, op: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new TemplateError(`${op} needs numbers`);
  return v;
};

export function evaluateTemplate(source: string, scope: unknown): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new TemplateError("The code is not a JSON template; this server runs no other code");
  }
  if (!isPlain(parsed)) throw new TemplateError("The template must be a JSON object");
  let budget = EVAL_BUDGET;
  let bytes = MAX_STEP_OUTPUT_BYTES;
  const spend = () => {
    if (--budget < 0) throw new TemplateError("The template computes too much");
  };
  // Charge every value read/built so repeating a large input cannot blow past the cap.
  const weigh = (v: unknown) => {
    bytes -= sizeWithin(v, bytes + 1);
    if (bytes < 0) throw new TemplateError(`The template's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`);
    return v;
  };
  const ev = (v: unknown): unknown => {
    spend();
    if (typeof v === "string") {
      const m = PATH.exec(v);
      return weigh(m ? read(scope, m[1] as string) : v);
    }
    if (Array.isArray(v)) return v.map(ev);
    if (!isPlain(v)) return weigh(v);
    const keys = Object.keys(v);
    const only = keys.length === 1 ? (keys[0] as string) : null;
    if (only && OPERATORS.has(only)) {
      const out = operate(only, v[only], ev);
      return typeof out === "string" ? weigh(out) : out;
    }
    const out: Record<string, unknown> = {};
    for (const k of keys)
      Object.defineProperty(out, k, {
        value: ev(v[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return out;
  };
  const result = ev(parsed);
  if (!isPlain(result)) throw new TemplateError("The template must give a JSON object");
  return result;
}

function operate(op: string, raw: unknown, ev: (v: unknown) => unknown): unknown {
  const args = Array.isArray(raw) ? raw : [raw];
  // Lazy evaluation for `$if`, `$and`, `$or`, and `$coalesce`.
  if (op === "$if") {
    if (args.length !== 3) throw new TemplateError("$if takes [condition, then, else]");
    return ev(args[0]) === true ? ev(args[1]) : ev(args[2]);
  }
  if (op === "$and") return args.every((a) => ev(a) === true);
  if (op === "$or") return args.some((a) => ev(a) === true);
  if (op === "$coalesce") {
    for (const a of args) {
      const v = ev(a);
      if (v !== null) return v;
    }
    return null;
  }
  const vals = args.map(ev);
  const [a, b] = vals;
  switch (op) {
    case "$not":
      return a !== true;
    case "$eq":
      return JSON.stringify(a) === JSON.stringify(b);
    case "$ne":
      return JSON.stringify(a) !== JSON.stringify(b);
    case "$gt":
      return num(a, op) > num(b, op);
    case "$gte":
      return num(a, op) >= num(b, op);
    case "$lt":
      return num(a, op) < num(b, op);
    case "$lte":
      return num(a, op) <= num(b, op);
    case "$add":
      return vals.reduce<number>((s, v) => s + num(v, op), 0);
    case "$mul":
      return vals.reduce<number>((s, v) => s * num(v, op), 1);
    case "$sub":
      return num(a, op) - num(b, op);
    case "$div": {
      const d = num(b, op);
      if (d === 0) throw new TemplateError("$div by zero");
      return num(a, op) / d;
    }
    case "$concat":
      return vals
        .map((v) => (v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)))
        .join("");
  }
  throw new TemplateError(`Unknown operator ${op}`);
}

export const outcomeOf = (output: Record<string, unknown> | null | undefined): string | null =>
  typeof output?.outcome === "string" ? output.outcome : null;

const rank = (e: EffectClass) => EFFECT_CLASSES.indexOf(e);
export const stricter = (a: EffectClass, b: EffectClass): EffectClass => (rank(a) >= rank(b) ? a : b);

export function classifyConnectorAction(service: string, action: string): EffectClass {
  return SENSITIVE_TOOL.test(`${service}.${action}`) ? "K3" : "K2";
}

export interface EffectContext {
  serverEffect?: EffectClass | null;
  destinationAllowed?: boolean;
  policy?: "ask" | null;
  pluginManifestHash?: string;
  pluginAccess?: string;
  pluginEffect?: EffectClass;
  resolvedInput?: Record<string, unknown>;
}

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|auth|credential|cookie|session|private[_-]?key)/i;
const PREVIEW_CHARS = 2_000;
const more = (n: number) => `+${n} more`;

export function inputSummary(input: Record<string, unknown>): string {
  let nodes = 300;
  const clean = (v: unknown, depth: number): unknown => {
    if (--nodes < 0) return "…";
    if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}…` : v;
    if (Array.isArray(v)) {
      if (depth > 3) return "[…]";
      const shown = v.slice(0, 20).map((i) => clean(i, depth + 1));
      return v.length > 20 ? [...shown, more(v.length - 20)] : shown;
    }
    if (v && typeof v === "object") {
      if (depth > 3) return "{…}";
      const out: Record<string, unknown> = {};
      const entries = Object.entries(v);
      for (const [k, i] of entries.slice(0, 30))
        Object.defineProperty(out, k, {
          value: SECRET_KEY.test(k) ? "[redacted]" : clean(i, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      if (entries.length > 30)
        Object.defineProperty(out, "…", {
          value: more(entries.length - 30),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      return out;
    }
    return v;
  };
  const text = JSON.stringify(clean(input, 0)) ?? "{}";
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function recipientsOf(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ["to", "cc", "bcc", "recipients", "recipient", "email", "channel"]) {
    const v = input[k];
    for (const r of Array.isArray(v) ? v : [v]) if (typeof r === "string" && r) out.push(r.slice(0, 200));
  }
  return out.length > 20 ? [...out.slice(0, 20), more(out.length - 20)] : out;
}

const isEffect = (s: ProcessStep): s is EffectStep =>
  s.kind === "connector_action" || s.kind === "mutate_workspace";

export function effectCall(step: EffectStep, ec: EffectContext = {}): GateCall {
  const input = ec.resolvedInput ?? step.config.input ?? {};
  const policy = ec.policy === "ask" ? { policy: "ask" as const } : {};
  const preview = (tool: string, destination: string, input: Record<string, unknown>) => {
    const recipients = recipientsOf(input);
    return {
      title: step.title,
      body: `Tool: ${tool}\nDestination: ${destination}\nInput: ${inputSummary(input)}`,
      ...(recipients.length > 0 ? { recipients } : {}),
    };
  };
  if (step.kind === "connector_action") {
    const { service, action, effect: declared } = step.config;
    const tool = `${service}.${action}`;
    // Server class may lower reads to K0, never below spec class or sensitive K3.
    const server = ec.serverEffect ?? classifyConnectorAction(service, action);
    const effect = stricter(stricter(declared, server), SENSITIVE_TOOL.test(tool) ? "K3" : "K0");
    // External read (K0) raises Flag A; all other external actions raise Flag C.
    const hashedInput = ec.pluginManifestHash
      ? {
          ...input,
          _pluginManifestHash: ec.pluginManifestHash,
          ...(ec.pluginAccess ? { _pluginAccess: ec.pluginAccess } : {}),
          ...(ec.pluginEffect ? { _pluginEffect: ec.pluginEffect } : {}),
        }
      : input;
    const raisesExternalRead =
      effect === "K0" || server === "K0" || ec.pluginAccess === "read" || ec.pluginEffect === "K0";
    if (effect === "K0")
      return {
        tool,
        effect,
        destination: { kind: "none" },
        raises: [{ flag: "A", source: tool }],
        input: hashedInput,
        preview: preview(tool, service, input),
        ...policy,
      };
    return {
      tool,
      effect,
      destination: { kind: "external", allowed: ec.destinationAllowed ?? false, target: service },
      ...(raisesExternalRead ? { raises: [{ flag: "A" as const, source: tool }] } : {}),
      input: hashedInput,
      preview: preview(tool, service, input),
      ...policy,
    };
  }
  const { target, operation } = step.config;
  const tool = `workspace.${target}.${operation}`;
  const effect: EffectClass = operation === "delete" ? "K3" : "K1";
  return {
    tool,
    effect,
    destination: { kind: "internal" },
    input,
    preview: preview(tool, `workspace ${target}`, input),
    ...policy,
  };
}

export interface Provenance {
  untrusted: boolean;
  source: string | null;
}

/** Cumulative flags: A untrusted input, B workspace read, C external action (rule of two). */
export function riskOf(
  run: { trigger: string } & Partial<Provenance>,
  done: readonly ProcessStep[] = [],
  contextFor: (step: EffectStep) => EffectContext = () => ({}),
): RiskTracker {
  const risk = new RiskTracker();
  if (run.untrusted || run.trigger === "desk")
    risk.raise({ flag: "A", source: run.source ?? run.trigger } satisfies RiskReason);
  for (const step of done)
    raiseAfter(risk, step, isEffect(step) ? effectCall(step, contextFor(step)) : undefined);
  return risk;
}

export function raiseAfter(risk: RiskTracker, step: ProcessStep, call?: GateCall) {
  if (step.kind === "query_base" || step.kind === "agent_task" || step.kind === "fan_out")
    risk.raise({ flag: "B", source: `${step.kind} ${step.id}` });
  else if (step.kind === "browser_task") raiseBrowserTaskRisk(risk, step, call);
  else if (step.kind === "connector_action" || step.kind === "mutate_workspace")
    risk.record(call ?? effectCall(step));
}

export interface ScopedPolicy extends BusinessCIPolicy {
  restricted?: boolean;
}

export interface CiFinding {
  outcome: Exclude<BusinessCIOutcome, "approved">;
  message: string;
  policyId: string | null;
  ruleId: string | null;
}

const RESTRICTED_FINDING = "A restricted policy does not allow this action";
const RESTRICTED_DRY = "A restricted policy is checked only in a live run";

export function factsOf(
  ctx: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  extra: readonly Record<string, unknown>[] = [],
) {
  const facts: Record<string, number> = {};
  const take = (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o)) {
      if (!/^[a-z][a-z0-9_.]{0,63}$/.test(k)) continue;
      if (typeof v === "number" && Number.isFinite(v)) facts[k] = v;
      else delete facts[k];
    }
  };
  take(ctx.input);
  for (const out of Object.values(ctx.steps)) take(out);
  for (const o of extra) take(o);
  return facts;
}

export function gatedEffects(spec: ProcessSpec, stepId: string): GatedStep[] {
  const byId = new Map(spec.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const queue = spec.edges
    .filter((e) => e.from === stepId && (e.when === undefined || isAffirmative(e.when)))
    .map((e) => e.to);
  const out: GatedStep[] = [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id) || id === stepId) continue;
    seen.add(id);
    const step = byId.get(id);
    if (step && (isEffect(step) || step.kind === "browser_task")) out.push(step);
    for (const e of spec.edges) if (e.from === id) queue.push(e.to);
  }
  return out;
}

const redact = (f: BusinessCIFinding, restricted: ReadonlySet<string>): CiFinding =>
  f.policyId && restricted.has(f.policyId)
    ? { outcome: f.outcome, message: RESTRICTED_FINDING, policyId: null, ruleId: null }
    : { outcome: f.outcome, message: f.message, policyId: f.policyId, ruleId: f.ruleId };

type FactScope = Parameters<typeof factsOf>[0];

export function policyVerdict(input: {
  calls: readonly GateCall[];
  ctx: FactScope;
  policies: readonly ScopedPolicy[];
  risk: RunRisk;
}): { outcome: BusinessCIOutcome; findings: CiFinding[]; semanticPending: boolean } {
  const restricted = new Set(input.policies.filter((p) => p.restricted).map((p) => p.id));
  const outcomes: BusinessCIOutcome[] = [];
  const findings: CiFinding[] = [];
  const seen = new Set<string>();
  let semanticPending = false;
  for (const call of input.calls) {
    const own =
      typeof call.input === "object" && call.input !== null ? [call.input as Record<string, unknown>] : [];
    const v = evaluateDeterministicPolicies({
      run: input.risk,
      action: { ...call, facts: factsOf(input.ctx, own) },
      policies: input.policies,
    });
    outcomes.push(v.outcome);
    semanticPending ||= v.semanticPending;
    for (const f of v.findings) {
      const r = redact(f, restricted);
      const key = JSON.stringify(r);
      if (!seen.has(key)) {
        seen.add(key);
        findings.push(r);
      }
    }
  }
  return { outcome: worstOutcome(outcomes), findings, semanticPending };
}

const noEffect = (step: Extract<ProcessStep, { kind: "business_ci" }>): GateCall => ({
  tool: "process.business_ci",
  effect: "K0",
  destination: { kind: "none" },
  input: { action: step.config.action },
  preview: { title: step.config.action },
});

/** `dry`: skips restricted policies (avoids probing thresholds) and reports unchecked. */
export function businessCiVerdict(
  step: Extract<ProcessStep, { kind: "business_ci" }>,
  ctx: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  policies: readonly ScopedPolicy[],
  risk: RunRisk,
  calls: readonly GateCall[],
  opts: { dry?: boolean } = {},
): { outcome: BusinessCIOutcome; findings: CiFinding[] } {
  const found = policies.filter((p) => step.config.policyPageIds.includes(p.id));
  const findings: CiFinding[] = [];
  for (const id of new Set(step.config.policyPageIds))
    if (!found.some((p) => p.id === id))
      findings.push({
        outcome: "gap_criterion",
        message: `Policy page ${id} is missing, not official or outside this sector`,
        policyId: id,
        ruleId: null,
      });
  let usable = found;
  if (opts.dry && found.some((p) => p.restricted)) {
    findings.push({ outcome: "gap_criterion", message: RESTRICTED_DRY, policyId: null, ruleId: null });
    usable = found.filter((p) => !p.restricted);
  }
  if (usable.length > 0 || findings.length === 0) {
    const verdict = policyVerdict({
      calls: calls.length > 0 ? calls : [noEffect(step)],
      ctx,
      policies: usable,
      risk,
    });
    findings.push(...verdict.findings);
    if (verdict.semanticPending && verdict.outcome === "approved")
      findings.push({
        outcome: "gap_criterion",
        message: "A text-only policy needs the semantic reviewer",
        policyId: null,
        ruleId: null,
      });
  }
  return { outcome: worstOutcome(findings.map((f) => f.outcome)), findings };
}

export interface WouldDo {
  decision: string;
  effect: string;
  title: string;
  tool: string;
}

export interface SimulatedStep {
  stepId: string;
  kind: ProcessStep["kind"];
  status: "failed" | "skipped" | "succeeded";
  outcome: string | null;
  output: Record<string, unknown> | null;
  error: string | null;
}

export interface SimulationInput {
  spec: ProcessSpec;
  input: Record<string, unknown>;
  policies?: readonly ScopedPolicy[];
  toolPolicies?: readonly ScopedPolicy[];
  allowedServices?: readonly string[];
  effectContexts?: Readonly<Record<string, EffectContext>>;
  answers?: Readonly<Record<string, string>>;
  trigger?: string;
  untrusted?: boolean;
  untrustedSource?: string | null;
}

export interface Simulation {
  mode: "dry_run";
  status: "failed" | "succeeded";
  steps: SimulatedStep[];
  wouldDo: WouldDo[];
  output: Record<string, Record<string, unknown>>;
}

export function simulateProcess(sim: SimulationInput): Simulation {
  const { spec, input } = sim;
  const risk = riskOf({
    trigger: sim.trigger ?? "manual",
    untrusted: sim.untrusted ?? false,
    source: sim.untrustedSource ?? null,
  });
  const states = new Map<string, StepState>();
  const outputs = new Map<string, Record<string, unknown>>();
  const steps: SimulatedStep[] = [];
  const wouldDo: WouldDo[] = [];
  let failed = false;
  for (let guard = 0; guard <= spec.steps.length; guard++) {
    const next = walk(spec, states);
    for (const id of next.skipped) {
      states.set(id, { status: "skipped", outcome: null });
      const kind = spec.steps.find((s) => s.id === id)?.kind ?? "agent_task";
      steps.push({ stepId: id, kind, status: "skipped", outcome: null, output: null, error: null });
    }
    if (!next.ready) break;
    const step = next.ready;
    const ctx = contextOf(spec, step, input, outputs);
    let output: Record<string, unknown> = {};
    let error: string | null = null;
    try {
      output = simulateStep(sim, step, ctx, risk, wouldDo);
      if (outputTooLarge(output)) {
        output = {};
        error = `The step's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const outcome = outcomeOf(output);
    if (error === null && !checkRouted(spec, step, outcome))
      error = step.kind === "wait_decision" ? `Not approved: ${outcome}` : `Blocked: ${outcome}`;
    const status = error === null ? "succeeded" : "failed";
    if (status === "succeeded" && !isEffect(step) && step.kind !== "browser_task") raiseAfter(risk, step);
    states.set(step.id, { status, outcome });
    outputs.set(step.id, output);
    steps.push({ stepId: step.id, kind: step.kind, status, outcome, output, error });
    if (status === "failed") {
      failed = true;
      break;
    }
  }
  return {
    mode: "dry_run",
    status: failed ? "failed" : "succeeded",
    steps,
    wouldDo,
    output: Object.fromEntries(outputs),
  };
}

function simulateStep(
  sim: SimulationInput,
  step: ProcessStep,
  ctx: ReturnType<typeof contextOf>,
  risk: RiskTracker,
  wouldDo: WouldDo[],
): Record<string, unknown> {
  const allowed = new Set(sim.allowedServices ?? []);
  const contextFor = (s: EffectStep): EffectContext => {
    const extra =
      sim.effectContexts && Object.hasOwn(sim.effectContexts, s.id) ? sim.effectContexts[s.id] : undefined;
    if (extra) return extra;
    if (s.kind === "connector_action" && s.config.service.startsWith("plugin:")) {
      return {
        destinationAllowed: allowed.has(s.config.service),
        policy: "ask",
        pluginAccess: "read",
      };
    }
    return {
      destinationAllowed: s.kind === "connector_action" ? allowed.has(s.config.service) : true,
    };
  };
  switch (step.kind) {
    case "deterministic_code":
      return evaluateTemplate(step.config.source, ctx);
    case "query_base":
      return { simulated: true, baseId: step.config.baseId, rows: [] };
    case "agent_task":
      return { simulated: true, instructions: step.config.instructions };
    case "fan_out": {
      const maxItems = step.config.maxItems ?? 50;
      const base = {
        simulated: true,
        mode: step.config.mode,
        maxItems,
        instructions: step.config.instructions,
        ...(step.config.reduceInstructions ? { reduceInstructions: step.config.reduceInstructions } : {}),
        items: [],
      };
      if (step.config.mode !== "map") return base;
      const rawPath = (step.config.itemsPath ?? "").trim();
      const normalized = rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath;
      const resolved = normalized ? read(ctx, normalized) : null;
      const totalFound = Array.isArray(resolved) ? resolved.length : null;
      return {
        ...base,
        itemsPath: rawPath,
        ...(totalFound !== null ? { itemCount: Math.min(totalFound, maxItems), totalFound } : {}),
      };
    }
    case "business_ci": {
      const { calls, unresolved } = effectInput.buildGatedCalls(
        sim.spec,
        gatedEffects(sim.spec, step.id),
        ctx,
        (s, resolvedInput) => effectCall(s, effectInput.withPreviewInput(contextFor(s), resolvedInput)),
      );
      const verdict = effectInput.mergeUnresolvedFindings(
        businessCiVerdict(step, ctx, sim.policies ?? [], risk, calls, { dry: true }),
        unresolved,
      );
      const checks = (step.config.checks ?? []).map((c) => ({
        name: c.name,
        runnerId: c.runnerId,
        folder: c.folder,
        simulated: true,
      }));
      return {
        outcome: verdict.outcome,
        findings: verdict.findings,
        ...(checks.length > 0 ? { checks } : {}),
      };
    }
    case "debate_check":
      return { simulated: true, outcome: "approved" };
    case "wait_duration":
      return { simulated: true, outcome: "done" };
    case "wait_event":
      return { simulated: true, outcome: "matched", event: step.config.event };
    case "wait_decision":
      return { simulated: true, outcome: sim.answers?.[step.id] ?? "approve" };
    case "browser_task":
      return simulateBrowserTask(sim.spec, step, ctx, risk, sim.toolPolicies ?? [], wouldDo);
    case "connector_action":
    case "mutate_workspace": {
      const ec = contextFor(step);
      if (
        step.kind === "connector_action" &&
        step.config.service.startsWith("plugin:") &&
        sim.effectContexts !== undefined &&
        (!ec.pluginManifestHash || !ec.pluginAccess)
      ) {
        wouldDo.push({
          tool: `${step.config.service}.${step.config.action}`,
          title: step.title,
          effect: step.config.effect,
          decision: "deny",
        });
        throw new Error(
          `The sector holds no active authorization for ${step.config.service}.${step.config.action}`,
        );
      }
      let call = effectCall(step, {
        ...ec,
        resolvedInput: effectInput.resolveEffectInput(sim.spec, step, ctx),
      });
      const scoped = (sim.toolPolicies ?? []).filter((p) => appliesToTool(p, call.tool));
      // Dry runs always ask on restricted tool policies and staged runner writes.
      let ask = scoped.some((p) => p.restricted) || effectInput.isStagedWrite(step);
      const visible = scoped.filter((p) => !p.restricted);
      if (visible.length > 0) {
        const v = policyVerdict({ calls: [call], ctx, policies: visible, risk });
        if (v.outcome === "blocked")
          throw new Error(`A policy blocks ${call.tool}: ${v.findings.map((f) => f.message).join("; ")}`);
        if (v.outcome !== "approved") ask = true;
      }
      if (ask) call = { ...call, policy: "ask" };
      const decision: GateDecision = gate(risk, call);
      wouldDo.push({ tool: call.tool, title: step.title, effect: call.effect, decision: decision.kind });
      if (decision.kind === "deny")
        throw new Error(`The effect gate denies ${call.tool}: ${decision.reason}`);
      raiseAfter(risk, step, call);
      return { simulated: true, decision: decision.kind, outcome: "done", preview: call.preview };
    }
  }
}

export function appliesToTool(policy: BusinessCIPolicy, tool: string): boolean {
  const spec = policy.spec as { appliesTo?: { tools?: unknown } } | null;
  const tools = spec?.appliesTo?.tools;
  return Array.isArray(tools) && tools.includes(tool);
}
