// A process run without effects: the dry run (`mode: "dry_run"`) and the pieces of the interpreter the live motor
// shares with it.
//
// - The walk: which step runs next, given what each step already did. A step runs once every step before it has
//   settled and at least one of its incoming edges was taken; an edge is taken when its source succeeded and either
//   carries the outcome the source produced (a verdict, a choice, `timeout`) or has no label and the source went the
//   main way. Out of a check or a person's decision (`business_ci`, `debate_check`, `wait_decision`) the main way is
//   only a yes (`approved`, `approve`); a `timeout` never takes an unlabeled edge. A step none of whose incoming
//   edges were taken is skipped, and so are the steps that only it leads to. After a check's no, whatever its yes
//   edges lead to is skipped too, even when another edge reaches it, unless the edge the no took leads there.
// - The step's context: the run's input plus the outputs of the steps it declares it reads (a `business_ci` step
//   that declares none reads every step before it).
// - The default `deterministic_code` evaluator: the source is a JSON template, parsed and never run. A string
//   `"$.input.amount"` reads the context, and an object with one `$`-operator (`{"$gt": [a, b]}`) computes a value.
//   Every evaluation counts against a fixed budget, and every value it reads or builds against a byte budget, so a
//   template can't loop or grow without bound.
// - Effects as the gate sees them: the server classifies a connector call (the stricter of its class and the spec's
//   wins), the sector's allowlist decides its destination, and the approval card shows tool, destination and input.
//   A staged write on a runner folder (`runner:<runnerId>`) always goes to a person, as in a live run.
// - A `business_ci` step's runner checks don't run in a dry run: its output lists them as simulated, and only its
//   policies decide its outcome. A live run runs them; a failed one blocks and one that can't run is a gap.
//
// `simulateProcess` is pure: it takes the spec, the input and the policies' rules as data and returns what each step
// would do and the writes the run would make (`wouldDo`), each with the effect gate's decision. It holds no
// database, no port and no clock, so a dry run writes nothing, calls nothing outside and sends nothing.
import type { EffectClass, RiskReason } from "@vanr/contract";
import {
  type BusinessCIFinding,
  type BusinessCIOutcome,
  type BusinessCIPolicy,
  evaluateDeterministicPolicies,
  worstOutcome,
} from "@vanr/engine/business-ci";
import {
  EFFECT_CLASSES,
  type GateCall,
  type GateDecision,
  gate,
  RiskTracker,
  type RunRisk,
} from "@vanr/engine/effects";
import { type ProcessSpec, type ProcessStep, runnerOfService } from "@vanr/engine/process-spec";
import { SENSITIVE_TOOL } from "../integrations/catalog";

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

/** A yes: the only outcome that takes the unlabeled edges out of a check or a decision. */
const AFFIRMATIVE: ReadonlySet<string> = new Set(["approved", "approve"]);
export const isAffirmative = (outcome: string | null) => outcome !== null && AFFIRMATIVE.has(outcome);

/** Steps whose outcome is a yes or a no: a no goes only where an edge labeled for it leads. */
const CHECKS: ReadonlySet<ProcessStep["kind"]> = new Set(["business_ci", "debate_check", "wait_decision"]);
export const isCheck = (step: Pick<ProcessStep, "kind">) => CHECKS.has(step.kind);

/** Whether an unlabeled edge out of a step of `kind` that produced `outcome` is taken. */
export function followsUnlabeled(kind: ProcessStep["kind"] | undefined, outcome: string | null): boolean {
  if (outcome === "timeout") return false;
  return kind !== undefined && CHECKS.has(kind) ? isAffirmative(outcome) : true;
}

/**
 * Whether a check's `outcome` lets the run go on: a yes, or an outcome some edge is labeled for. Anything else (a
 * blocked verdict, a refusal, a dismissed or canceled decision) fails the step.
 */
export const checkRouted = (spec: ProcessSpec, step: ProcessStep, outcome: string | null) =>
  !isCheck(step) || isAffirmative(outcome) || (outcome !== null && hasEdgeFor(spec, step.id, outcome));

/** `from` and every step after it. */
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

/**
 * Checks whose settled outcome wasn't affirmative: any step reachable from an untaken edge out of one of these
 * checks can only run if a taken edge reaches it from that check's own executed branch, never through an
 * unrelated second path (`prep → send` beside `ask → send`, custom-labeled yes edges, or a reject branch whose
 * escalation never fired).
 */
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

/** Picks the next step of a valid spec. Settled steps keep their state; the caller records the skips. */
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
    // Refusals hold back side effects and leaf worker steps, never checks or steps feeding a check; if a refused
    // effect prevents a downstream check from running, that skipped check also holds everything behind it.
    const acts =
      isEffect(step) ||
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

/** Whether some edge out of `stepId` is labeled with `outcome`. */
export const hasEdgeFor = (spec: ProcessSpec, stepId: string, outcome: string) =>
  spec.edges.some((e) => e.from === stepId && e.when === outcome);

/** The steps that lead to `stepId`, nearest last (walk order), so a nearer step's number wins in `factsOf`. */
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

/**
 * The data a step reads: the run's input and the outputs of the steps its context names. A `business_ci` step that
 * names none reads every step before it, so its rules see the numbers the run computed, not only its input.
 */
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

// ---- The template evaluator ----

export class TemplateError extends Error {}

/** How many values one evaluation may compute. */
const EVAL_BUDGET = 10_000;
/** The most a step's output may weigh as JSON; a bigger one fails the step (`process.output_too_large`). */
export const MAX_STEP_OUTPUT_BYTES = 64 * 1024;
/** The most a launch's or a simulation's input may weigh as JSON. */
export const MAX_INPUT_BYTES = 64 * 1024;

/** The JSON size of `v` in bytes, counted only up to `limit` (it stops early past it). */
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

/** Whether a step's output passes `MAX_STEP_OUTPUT_BYTES`. */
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
  let bytes = MAX_STEP_OUTPUT_BYTES;
  const spend = () => {
    if (--budget < 0) throw new TemplateError("The template computes too much");
  };
  // Every value read or built counts its size, so repeating a big input can't grow the output past the cap.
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

const rank = (e: EffectClass) => EFFECT_CLASSES.indexOf(e);
/** The stricter of two effect classes. */
export const stricter = (a: EffectClass, b: EffectClass): EffectClass => (rank(a) >= rank(b) ? a : b);

/**
 * The server's class of a connector action, as the agent runtime classifies connector tools: a name that moves money,
 * deletes, publishes or sends is K3; any other outside action is at least K2. The spec's `effect` only adds to it.
 */
export function classifyConnectorAction(service: string, action: string): EffectClass {
  return SENSITIVE_TOOL.test(`${service}.${action}`) ? "K3" : "K2";
}

/** What the server knows about an effect besides the spec. */
export interface EffectContext {
  /** The server's class for a connector action; absent, `classifyConnectorAction`'s. */
  serverEffect?: EffectClass | null;
  /** The sector may reach the connector's destination. Absent: it may not, and the gate asks or denies. */
  destinationAllowed?: boolean;
  /** A workspace rule (or a policy gap) that wants a person on this call. */
  policy?: "ask" | null;
}

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|auth|credential|cookie|session|private[_-]?key)/i;
const PREVIEW_CHARS = 2_000;
/** What a cut list or object says about the part the card leaves out. */
const more = (n: number) => `+${n} more`;

/** The input as an approver reads it: secrets hidden, long text cut, the whole bounded. */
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

/** The recipients an input names (`to`, `cc`, `recipients`, `email`, `channel`), for the approval card. */
function recipientsOf(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ["to", "cc", "bcc", "recipients", "recipient", "email", "channel"]) {
    const v = input[k];
    for (const r of Array.isArray(v) ? v : [v]) if (typeof r === "string" && r) out.push(r.slice(0, 200));
  }
  return out.length > 20 ? [...out.slice(0, 20), more(out.length - 20)] : out;
}

type EffectStep = Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>;
const isEffect = (s: ProcessStep): s is EffectStep =>
  s.kind === "connector_action" || s.kind === "mutate_workspace";

/** A connector call or a workspace write as the effect gate sees it, with what the approver is shown. */
export function effectCall(
  step: Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>,
  ec: EffectContext = {},
): GateCall {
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
    const input = step.config.input ?? {};
    const tool = `${service}.${action}`;
    // The server's class may call a read K0, but never goes under the spec's class or a sensitive name's K3.
    const server = ec.serverEffect ?? classifyConnectorAction(service, action);
    const effect = stricter(stricter(declared, server), SENSITIVE_TOOL.test(tool) ? "K3" : "K0");
    // A read from outside brings untrusted content in (flag A); anything else acts outside.
    if (effect === "K0")
      return {
        tool,
        effect,
        destination: { kind: "none" },
        raises: [{ flag: "A", source: tool }],
        input,
        preview: preview(tool, service, input),
        ...policy,
      };
    return {
      tool,
      effect,
      destination: { kind: "external", allowed: ec.destinationAllowed ?? false, target: service },
      input,
      preview: preview(tool, service, input),
      ...policy,
    };
  }
  const { target, operation } = step.config;
  const input = step.config.input ?? {};
  const tool = `workspace.${target}.${operation}`;
  // Deleting is the irreversible write: it stays with a person.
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

// ---- Risk ----

/** Where a run came from: outside content (a desk customer, a webhook, an email, an untrusted event) or not. */
export interface Provenance {
  untrusted: boolean;
  source: string | null;
}

/**
 * A run's risk flags, cumulative: A when outside content started it, B once a step read the workspace's data (a
 * Base, an agent's work), C once it acted outside. A run holding all three asks a person (the rule of two).
 */
export function riskOf(
  run: { trigger: string } & Partial<Provenance>,
  done: readonly ProcessStep[] = [],
  /** What the server knew about each effect that ran (its class), as the gate saw it then. */
  contextFor: (step: EffectStep) => EffectContext = () => ({}),
): RiskTracker {
  const risk = new RiskTracker();
  if (run.untrusted || run.trigger === "desk")
    risk.raise({ flag: "A", source: run.source ?? run.trigger } satisfies RiskReason);
  for (const step of done)
    raiseAfter(risk, step, isEffect(step) ? effectCall(step, contextFor(step)) : undefined);
  return risk;
}

/** Raises what a step that ran adds to the run's risk. */
export function raiseAfter(risk: RiskTracker, step: ProcessStep, call?: GateCall) {
  if (step.kind === "query_base" || step.kind === "agent_task" || step.kind === "fan_out")
    risk.raise({ flag: "B", source: `${step.kind} ${step.id}` });
  else if (step.kind === "connector_action" || step.kind === "mutate_workspace")
    risk.record(call ?? effectCall(step));
}

// ---- Business CI ----

/** A policy page with its rules, as a run may use it. */
export interface ScopedPolicy extends BusinessCIPolicy {
  /** The page has an access list: its id, rules and messages stay out of what the run shows. */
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

/**
 * The numbers a Business CI rule can read about the action: the input's top-level numbers, then the read steps'
 * (a step's output always wins over the input), then the effect's own input (`extra`).
 */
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

/** The effect steps a `business_ci` step gates: what its yes leads to (unlabeled or approved edges) and after. */
export function gatedEffects(spec: ProcessSpec, stepId: string): EffectStep[] {
  const byId = new Map(spec.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const queue = spec.edges
    .filter((e) => e.from === stepId && (e.when === undefined || isAffirmative(e.when)))
    .map((e) => e.to);
  const out: EffectStep[] = [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id) || id === stepId) continue;
    seen.add(id);
    const step = byId.get(id);
    if (step && isEffect(step)) out.push(step);
    for (const e of spec.edges) if (e.from === id) queue.push(e.to);
  }
  return out;
}

const redact = (f: BusinessCIFinding, restricted: ReadonlySet<string>): CiFinding =>
  f.policyId && restricted.has(f.policyId)
    ? { outcome: f.outcome, message: RESTRICTED_FINDING, policyId: null, ruleId: null }
    : { outcome: f.outcome, message: f.message, policyId: f.policyId, ruleId: f.ruleId };

type FactScope = Parameters<typeof factsOf>[0];

/**
 * The deterministic stage of `policies` on each call, each read with its own input's numbers over the context's
 * (`factsOf(ctx, [call.input])`); the worst outcome wins, restricted pages' findings hidden.
 */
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

/** The action a `business_ci` step checks when it gates no effect: its facts, with nothing going out. */
const noEffect = (step: Extract<ProcessStep, { kind: "business_ci" }>): GateCall => ({
  tool: "process.business_ci",
  effect: "K0",
  destination: { kind: "none" },
  input: { action: step.config.action },
  preview: { title: step.config.action },
});

/**
 * The deterministic Business CI of a `business_ci` step, on the effects it gates (`calls`, as the gate sees them).
 * A named page that isn't an official policy of the sector or the workspace is a `gap_criterion`, and so is a
 * text-only policy with no semantic reviewer. `dry`: a restricted page isn't evaluated at all (a dry run could probe
 * its thresholds), only reported as unchecked.
 */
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
  /** The official policy pages a `business_ci` step may name, with their machine-readable rules. */
  policies?: readonly ScopedPolicy[];
  /** Official policies scoped to tools (`appliesTo`): checked at every effect on those tools. */
  toolPolicies?: readonly ScopedPolicy[];
  /** The connector services the sector may reach; any other destination is not allowed. */
  allowedServices?: readonly string[];
  /** The answer each `wait_decision` step gets, by step id; otherwise `approve`. */
  answers?: Readonly<Record<string, string>>;
  trigger?: string;
  /** The run came from outside content (flag A). */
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

/** Walks the pinned spec once, as the live motor would, recording each write instead of making it. */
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
    if (status === "succeeded" && !isEffect(step)) raiseAfter(risk, step);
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
  const contextFor = (s: EffectStep): EffectContext => ({
    destinationAllowed: s.kind === "connector_action" ? allowed.has(s.config.service) : true,
  });
  switch (step.kind) {
    case "deterministic_code":
      return evaluateTemplate(step.config.source, ctx);
    case "query_base":
      return { simulated: true, baseId: step.config.baseId, rows: [] };
    case "agent_task":
      return { simulated: true, instructions: step.config.instructions };
    case "fan_out": {
      const maxItems = step.config.maxItems ?? 50;
      if (step.config.mode === "map") {
        const rawPath = (step.config.itemsPath ?? "").trim();
        const normalized = rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath;
        const resolved = normalized ? read(ctx, normalized) : null;
        const totalFound = Array.isArray(resolved) ? resolved.length : null;
        return {
          simulated: true,
          mode: "map",
          itemsPath: rawPath,
          ...(totalFound !== null ? { itemCount: Math.min(totalFound, maxItems), totalFound } : {}),
          maxItems,
          instructions: step.config.instructions,
          ...(step.config.reduceInstructions ? { reduceInstructions: step.config.reduceInstructions } : {}),
          items: [],
        };
      }
      return {
        simulated: true,
        mode: "orchestrate",
        maxItems,
        instructions: step.config.instructions,
        ...(step.config.reduceInstructions ? { reduceInstructions: step.config.reduceInstructions } : {}),
        items: [],
      };
    }
    case "business_ci": {
      const calls = gatedEffects(sim.spec, step.id).map((s) => effectCall(s, contextFor(s)));
      const verdict = businessCiVerdict(step, ctx, sim.policies ?? [], risk, calls, { dry: true });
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
    case "connector_action":
    case "mutate_workspace": {
      let call = effectCall(step, contextFor(step));
      const scoped = (sim.toolPolicies ?? []).filter((p) => appliesToTool(p, call.tool));
      // A restricted tool policy isn't evaluated in a dry run: the call goes to a person instead. So does a staged
      // write on a runner: a person reads its diff first.
      let ask =
        scoped.some((p) => p.restricted) ||
        (step.kind === "connector_action" && runnerOfService(step.config.service) !== null);
      const visible = scoped.filter((p) => !p.restricted);
      if (visible.length > 0) {
        const v = policyVerdict({
          calls: [call],
          ctx,
          policies: visible,
          risk,
        });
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
      return { simulated: true, decision: decision.kind, outcome: "done" };
    }
  }
}

/** Whether a policy's rules name this tool (`appliesTo`). */
export function appliesToTool(policy: BusinessCIPolicy, tool: string): boolean {
  const spec = policy.spec as { appliesTo?: { tools?: unknown } } | null;
  const tools = spec?.appliesTo?.tools;
  return Array.isArray(tools) && tools.includes(tool);
}
