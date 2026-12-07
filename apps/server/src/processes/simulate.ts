// A process run without effects: the dry run (`mode: "dry_run"`) and the pieces of the interpreter the live motor
// shares with it.
//
// - The walk: which step runs next, given what each step already did. A step runs once every step before it has
//   settled and at least one of its incoming edges was taken; an edge is taken when its source succeeded and either
//   has no label or carries the outcome the source produced (a verdict, a choice, `timeout`). A step none of whose
//   incoming edges were taken is skipped, and so are the steps that only it leads to.
// - The step's context: the run's input plus the outputs of the steps it declares it reads.
// - The default `deterministic_code` evaluator: the source is a JSON template, parsed and never run. A string
//   `"$.input.amount"` reads the context, and an object with one `$`-operator (`{"$gt": [a, b]}`) computes a value.
//   Every evaluation counts against a fixed budget, so a template can't loop or grow without bound.
//
// `simulateProcess` is pure: it takes the spec, the input and the policies' rules as data and returns what each step
// would do and the writes the run would make (`wouldDo`), each with the effect gate's decision. It holds no
// database, no port and no clock, so a dry run writes nothing, calls nothing outside and sends nothing.
import type { EffectClass } from "@vanr/contract";
import {
  type BusinessCIOutcome,
  type BusinessCIPolicy,
  evaluateDeterministicPolicies,
} from "@vanr/engine/business-ci";
import { type GateCall, type GateDecision, gate, type RunRisk } from "@vanr/engine/effects";
import type { ProcessSpec, ProcessStep } from "@vanr/engine/process-spec";

// ---- The walk ----

/** Where a step stands, as the walk reads it. Only the latest attempt of each step counts. */
export interface StepState {
  status: "failed" | "pending" | "running" | "skipped" | "succeeded" | "waiting";
  /** What the step produced that a labeled edge can follow. */
  outcome: string | null;
}

const settled = (s: StepState | undefined) =>
  s !== undefined && (s.status === "succeeded" || s.status === "skipped" || s.status === "failed");

/** The steps in an order where every step comes after the steps that lead to it; ties keep the spec's order. */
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
  /** The next step to run, in walk order; null when none can run now. */
  ready: ProcessStep | null;
  /** Steps that became unreachable: none of their incoming edges was taken. */
  skipped: string[];
  /** Every step settled. */
  complete: boolean;
}

/** Picks the next step of a valid spec. Settled steps keep their state; the caller records the skips. */
export function walk(spec: ProcessSpec, states: ReadonlyMap<string, StepState>): WalkResult {
  const known = new Map(states);
  const skipped: string[] = [];
  let ready: ProcessStep | null = null;
  for (const step of topoOrder(spec)) {
    if (known.has(step.id)) continue;
    if (step.id === spec.entry) {
      ready ??= step;
      continue;
    }
    const incoming = spec.edges.filter((e) => e.to === step.id);
    let undecided = false;
    let taken = false;
    for (const e of incoming) {
      const from = known.get(e.from);
      if (!settled(from)) {
        undecided = true;
        continue;
      }
      if (from?.status === "succeeded" && (e.when === undefined || e.when === from.outcome)) taken = true;
    }
    if (undecided) continue;
    if (taken) ready ??= step;
    else {
      skipped.push(step.id);
      known.set(step.id, { status: "skipped", outcome: null });
    }
  }
  const complete = spec.steps.every((s) => settled(known.get(s.id)));
  return { ready, skipped, complete };
}

/** Whether some edge out of `stepId` is labeled with `outcome`. */
export const hasEdgeFor = (spec: ProcessSpec, stepId: string, outcome: string) =>
  spec.edges.some((e) => e.from === stepId && e.when === outcome);

/** The data a step reads: the run's input and the outputs of the steps its context names. */
export function contextOf(
  step: ProcessStep,
  input: Record<string, unknown>,
  outputs: ReadonlyMap<string, Record<string, unknown>>,
): { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> } {
  const steps: Record<string, Record<string, unknown>> = {};
  for (const id of step.context?.steps ?? []) {
    const out = outputs.get(id);
    if (out)
      Object.defineProperty(steps, id, { value: out, enumerable: true, writable: true, configurable: true });
  }
  return { input, steps };
}

// ---- The template evaluator ----

export class TemplateError extends Error {}

/** How many values one evaluation may compute. */
const EVAL_BUDGET = 10_000;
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

const isPlain = (v: unknown): v is Record<string, unknown> =>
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

/**
 * Evaluates a `deterministic_code` source against the step's context. The source must be one JSON object; its
 * result must be one too, and its `outcome` (a string) is what labeled edges follow.
 */
export function evaluateTemplate(source: string, scope: unknown): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new TemplateError("The code is not a JSON template; this server runs no other code");
  }
  if (!isPlain(parsed)) throw new TemplateError("The template must be a JSON object");
  let budget = EVAL_BUDGET;
  const spend = () => {
    if (--budget < 0) throw new TemplateError("The template computes too much");
  };
  const ev = (v: unknown): unknown => {
    spend();
    if (typeof v === "string") {
      const m = PATH.exec(v);
      return m ? read(scope, m[1] as string) : v;
    }
    if (Array.isArray(v)) return v.map(ev);
    if (!isPlain(v)) return v;
    const keys = Object.keys(v);
    const only = keys.length === 1 ? (keys[0] as string) : null;
    if (only && OPERATORS.has(only)) return operate(only, v[only], ev);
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
  // `$if`, `$and`, `$or` and `$coalesce` evaluate lazily, like their operators.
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

/** The `outcome` field of a step's output, when it is a string. */
export const outcomeOf = (output: Record<string, unknown> | null | undefined): string | null =>
  typeof output?.outcome === "string" ? output.outcome : null;

// ---- Effects ----

/** A connector call or a workspace write as the effect gate sees it. */
export function effectCall(
  step: Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>,
): GateCall {
  if (step.kind === "connector_action") {
    const { service, action, effect, input } = step.config;
    return {
      tool: `${service}.${action}`,
      effect,
      destination: effect === "K0" ? { kind: "none" } : { kind: "external", allowed: true, target: service },
      input: input ?? {},
      preview: { title: step.title },
    };
  }
  const { target, operation, input } = step.config;
  // Deleting is the irreversible write: it stays with a person.
  const effect: EffectClass = operation === "delete" ? "K3" : "K1";
  return {
    tool: `workspace.${target}.${operation}`,
    effect,
    destination: { kind: "internal" },
    input: input ?? {},
    preview: { title: step.title },
  };
}

/** A run's risk flags: a desk run carries a customer's words (flag A). */
export function runRisk(trigger: string): RunRisk {
  return trigger === "desk"
    ? { flags: new Set(["A"]), reasons: [{ flag: "A", source: "desk" }] }
    : { flags: new Set(), reasons: [] };
}

/** The numbers a Business CI rule can read about the action: the input's and the read steps' top-level numbers. */
export function factsOf(ctx: {
  input: Record<string, unknown>;
  steps: Record<string, Record<string, unknown>>;
}) {
  const facts: Record<string, number> = {};
  const take = (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o))
      if (typeof v === "number" && Number.isFinite(v) && /^[a-z][a-z0-9_.]{0,63}$/.test(k)) facts[k] = v;
  };
  for (const out of Object.values(ctx.steps)) take(out);
  take(ctx.input);
  return facts;
}

/**
 * The deterministic Business CI of a `business_ci` step. With no semantic reviewer in the dry run, a text-only policy
 * fails closed: the step reads `gap_criterion` instead of passing on rules it never checked.
 */
export function businessCiVerdict(
  step: Extract<ProcessStep, { kind: "business_ci" }>,
  ctx: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  policies: readonly BusinessCIPolicy[],
  risk: RunRisk,
): { outcome: BusinessCIOutcome; findings: { outcome: string; message: string }[] } {
  const wanted = new Set(step.config.policyPageIds);
  const verdict = evaluateDeterministicPolicies({
    run: risk,
    action: {
      tool: "process.business_ci",
      effect: "K0",
      destination: { kind: "none" },
      input: { action: step.config.action },
      preview: { title: step.config.action },
      facts: factsOf(ctx),
    },
    policies: policies.filter((p) => wanted.has(p.id)),
  });
  const findings = verdict.findings.map((f) => ({ outcome: f.outcome, message: f.message }));
  if (verdict.semanticPending && verdict.outcome === "approved")
    return {
      outcome: "gap_criterion",
      findings: [
        ...findings,
        { outcome: "gap_criterion", message: "A text-only policy needs the semantic reviewer" },
      ],
    };
  return { outcome: verdict.outcome, findings };
}

// ---- The dry run ----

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
  /** The policy pages a `business_ci` step may name, with their machine-readable rules. */
  policies?: readonly BusinessCIPolicy[];
  /** The answer each `wait_decision` step gets, by step id; otherwise the first labeled way out. */
  answers?: Readonly<Record<string, string>>;
  trigger?: string;
}

export interface Simulation {
  mode: "dry_run";
  status: "failed" | "succeeded";
  steps: SimulatedStep[];
  wouldDo: WouldDo[];
  output: Record<string, Record<string, unknown>>;
}

/** The first labeled edge out of a step that isn't `timeout`: the answer a dry run assumes. */
const firstChoice = (spec: ProcessSpec, stepId: string) =>
  spec.edges.find((e) => e.from === stepId && e.when !== undefined && e.when !== "timeout")?.when ??
  "approve";

/** Walks the pinned spec once, as the live motor would, recording each write instead of making it. */
export function simulateProcess(sim: SimulationInput): Simulation {
  const { spec, input } = sim;
  const risk = runRisk(sim.trigger ?? "manual");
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
    const ctx = contextOf(step, input, outputs);
    let output: Record<string, unknown> = {};
    let error: string | null = null;
    try {
      output = simulateStep(sim, step, ctx, risk, wouldDo);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const outcome = outcomeOf(output);
    const blocked =
      error === null &&
      (step.kind === "business_ci" || step.kind === "debate_check") &&
      outcome !== "approved" &&
      outcome !== null &&
      !hasEdgeFor(spec, step.id, outcome);
    if (blocked) error = `Blocked: ${outcome}`;
    const status = error === null ? "succeeded" : "failed";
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
  risk: RunRisk,
  wouldDo: WouldDo[],
): Record<string, unknown> {
  switch (step.kind) {
    case "deterministic_code":
      return evaluateTemplate(step.config.source, ctx);
    case "query_base":
      return { simulated: true, baseId: step.config.baseId, rows: [] };
    case "agent_task":
      return { simulated: true, instructions: step.config.instructions };
    case "business_ci": {
      const verdict = businessCiVerdict(step, ctx, sim.policies ?? [], risk);
      return { outcome: verdict.outcome, findings: verdict.findings };
    }
    case "debate_check":
      return { simulated: true, outcome: "approved" };
    case "wait_duration":
      return { simulated: true, outcome: "done" };
    case "wait_event":
      return { simulated: true, outcome: "matched", event: step.config.event };
    case "wait_decision":
      return { simulated: true, outcome: sim.answers?.[step.id] ?? firstChoice(sim.spec, step.id) };
    case "connector_action":
    case "mutate_workspace": {
      const call = effectCall(step);
      const decision: GateDecision = gate(risk, call);
      wouldDo.push({ tool: call.tool, title: step.title, effect: call.effect, decision: decision.kind });
      if (decision.kind === "deny")
        throw new Error(`The effect gate denies ${call.tool}: ${decision.reason}`);
      return { simulated: true, decision: decision.kind, outcome: "done" };
    }
  }
}
