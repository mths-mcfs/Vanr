// Business CI: checks an action against the workspace's official policies before it runs. A verdict has four
// outcomes: approved, blocked, gap_evidence (a fact the policy needs is missing) and gap_criterion (no usable
// policy covers the action).
//
// This module holds the parts with no model and no database: the deterministic stage over a policy's
// machine-readable rules (`policy_spec_json`) and Base numbers, the cache key for the semantic reviewer and the
// fail-closed reader of that reviewer's answer.
//
// The effect gate always wins. A verdict carries the gate's decision for the same call, and "approved" never
// turns an "ask" into "allow": K3 stays with a person and the rule of two still asks. Business CI can only
// add a reason to stop.
import type { EffectClass } from "@vanr/contract";
import { z } from "zod";
import { filterSchema } from "./bases/view";
import {
  canonicalJson,
  EFFECT_CLASSES,
  type GateCall,
  type GateDecision,
  gate,
  type RunRisk,
  reviewable,
} from "./effects";

export const BUSINESS_CI_OUTCOMES = ["approved", "blocked", "gap_evidence", "gap_criterion"] as const;
export type BusinessCIOutcome = (typeof BUSINESS_CI_OUTCOMES)[number];

/** Worst first: combining verdicts keeps the earliest of these. */
const SEVERITY: readonly BusinessCIOutcome[] = ["blocked", "gap_criterion", "gap_evidence", "approved"];

export function worstOutcome(outcomes: readonly BusinessCIOutcome[]): BusinessCIOutcome {
  return SEVERITY.find((o) => outcomes.includes(o)) ?? "approved";
}

const COMPARATORS = ["<", "<=", ">", ">=", "==", "!="] as const;
type Comparator = (typeof COMPARATORS)[number];

const factName = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/);

/** A number in a rule: a constant, a fact about the action, or a figure read from a Base. */
const operand = z.union([
  z.strictObject({ value: z.number() }),
  z.strictObject({ fact: factName }),
  z.strictObject({ base: factName }),
]);
type Operand = z.infer<typeof operand>;

const ruleId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

const policyRule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("compare"),
    id: ruleId,
    left: operand,
    op: z.enum(COMPARATORS),
    right: operand,
    message: z.string().min(1).max(500),
  }),
  /** The highest effect class this policy lets through. */
  z.strictObject({
    kind: z.literal("max_effect"),
    id: ruleId,
    max: z.enum(EFFECT_CLASSES),
    message: z.string().min(1).max(500),
  }),
]);
export type PolicyRule = z.infer<typeof policyRule>;

/** A Base figure a rule reads as `{ "base": name }`: one aggregate over one table, read live at each check. */
export const policyBaseQuery = z.strictObject({
  name: factName,
  databaseId: z.string().min(1).max(100),
  tableId: z.string().min(1).max(100),
  agg: z.enum(["avg", "count", "max", "min", "sum"]),
  y: z.string().min(1).max(200).nullable().optional(),
  filter: filterSchema.nullable().optional(),
});

/** The machine-readable part of a policy page (`policy_spec_json`). */
export const policySpecSchema = z.strictObject({
  version: z.literal(1),
  /** Tools the policy covers. Absent: every action. */
  appliesTo: z.strictObject({ tools: z.array(z.string().min(1).max(100)).min(1).max(100) }).optional(),
  rules: z.array(policyRule).min(1).max(100),
  baseQueries: z.array(policyBaseQuery).max(10).optional(),
});
export type PolicySpec = z.infer<typeof policySpecSchema>;

export interface BusinessCIPolicy {
  /** Wiki page id. */
  id: string;
  /** The page's `policy_spec_json`. Null on a text-only policy, which only the semantic stage reads. */
  spec: unknown;
  /** Figures resolved from this policy's own `baseQueries`; present keys take precedence over shared `baseFacts`. */
  baseFacts?: Readonly<Record<string, number | undefined>>;
}

export interface BusinessCIAction extends GateCall {
  /** Numbers about the action itself (discount_pct, amount_cents, margin_pct). */
  facts?: Readonly<Record<string, number>>;
}

export interface BusinessCIFinding {
  outcome: Exclude<BusinessCIOutcome, "approved">;
  policyId: string | null;
  ruleId: string | null;
  message: string;
}

/**
 * Who may let the action run, from the effect gate alone: `auto` (the gate allows), `reviewer` (the gate asks
 * and the model reviewer may decide), `human` (the gate asks and only a person decides) or `denied`.
 */
export type Authorization = "auto" | "reviewer" | "human" | "denied";

export interface BusinessCIVerdict {
  outcome: BusinessCIOutcome;
  findings: BusinessCIFinding[];
  gate: GateDecision;
  authorization: Authorization;
  /** A text-only policy covers the action and the semantic review has not been combined in yet. */
  semanticPending: boolean;
}

function authorizationOf(decision: GateDecision): Authorization {
  if (decision.kind === "allow") return "auto";
  if (decision.kind === "deny") return "denied";
  return reviewable(decision) ? "reviewer" : "human";
}

const rank = (effect: EffectClass) => EFFECT_CLASSES.indexOf(effect);

function compare(left: number, op: Comparator, right: number): boolean {
  switch (op) {
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    case "==":
      return left === right;
    case "!=":
      return left !== right;
  }
}

/**
 * Stage one of Business CI, with no model: runs the effect gate on the call and every applicable policy rule.
 * A missing or non-finite fact is a `gap_evidence`; a policy whose spec does not parse, or no policy that
 * covers the action's tool, is a `gap_criterion`; a failed rule, a class above a policy's `max_effect` or a
 * gate deny is `blocked`. A text-only policy leaves `semanticPending` set until `combineVerdicts`.
 */
export function evaluateDeterministicPolicies(input: {
  run: RunRisk;
  action: BusinessCIAction;
  policies: readonly BusinessCIPolicy[];
  /** Figures read from Bases for this action, by name. */
  baseFacts?: Readonly<Record<string, number>>;
}): BusinessCIVerdict {
  const { action, policies } = input;
  const decision = gate(input.run, action);
  const findings: BusinessCIFinding[] = [];
  const find = (
    outcome: BusinessCIFinding["outcome"],
    policyId: string | null,
    ruleId: string | null,
    message: string,
  ) => findings.push({ outcome, policyId, ruleId, message });

  if (decision.kind === "deny")
    find("blocked", null, null, `Effect gate denied the call: ${decision.reason}`);

  const read = (o: Operand, ownBase?: Readonly<Record<string, number | undefined>>): number | undefined => {
    const v =
      "value" in o
        ? o.value
        : "fact" in o
          ? action.facts?.[o.fact]
          : ownBase && Object.hasOwn(ownBase, o.base)
            ? ownBase[o.base]
            : input.baseFacts?.[o.base];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const label = (o: Operand) =>
    "value" in o ? String(o.value) : "fact" in o ? `fact ${o.fact}` : `base ${o.base}`;

  let covered = 0;
  let semanticPending = false;
  for (const policy of policies) {
    if (policy.spec == null) {
      covered++;
      semanticPending = true;
      continue;
    }
    const parsed = policySpecSchema.safeParse(policy.spec);
    if (!parsed.success) {
      find("gap_criterion", policy.id, null, "The policy's rules do not parse");
      covered++;
      continue;
    }
    const spec = parsed.data;
    if (spec.appliesTo && !spec.appliesTo.tools.includes(action.tool)) continue;
    covered++;
    for (const rule of spec.rules) {
      if (rule.kind === "max_effect") {
        if (rank(action.effect) > rank(rule.max)) find("blocked", policy.id, rule.id, rule.message);
        continue;
      }
      const left = read(rule.left, policy.baseFacts);
      const right = read(rule.right, policy.baseFacts);
      if (left === undefined || right === undefined) {
        const missing = [
          left === undefined ? label(rule.left) : "",
          right === undefined ? label(rule.right) : "",
        ];
        find("gap_evidence", policy.id, rule.id, `Missing ${missing.filter(Boolean).join(" and ")}`);
        continue;
      }
      if (!compare(left, rule.op, right)) find("blocked", policy.id, rule.id, rule.message);
    }
  }
  if (covered === 0) find("gap_criterion", null, null, "No policy covers this action");
  return {
    outcome: worstOutcome(findings.map((f) => f.outcome)),
    findings,
    gate: decision,
    authorization: authorizationOf(decision),
    semanticPending,
  };
}

/**
 * Adds the semantic reviewer's verdict to the deterministic one. The worse outcome wins, and the gate's
 * decision and authorization stay as they were: the reviewer cannot authorize anything.
 */
export function combineVerdicts(
  deterministic: BusinessCIVerdict,
  semantic: SemanticVerdict,
): BusinessCIVerdict {
  const findings =
    semantic.outcome === "approved"
      ? deterministic.findings
      : [
          ...deterministic.findings,
          { outcome: semantic.outcome, policyId: null, ruleId: null, message: semantic.reason },
        ];
  return {
    ...deterministic,
    outcome: worstOutcome(findings.map((f) => f.outcome)),
    findings,
    semanticPending: false,
  };
}

/** True only when the policies approve, no semantic review is pending and the effect gate allows on its own. */
export function runsWithoutPerson(verdict: BusinessCIVerdict): boolean {
  return verdict.outcome === "approved" && !verdict.semanticPending && verdict.authorization === "auto";
}

/**
 * Cache key of a semantic review: SHA-256 (hex) over the policies (text and rules, in any order) and the action
 * (tool, class, destination, input and facts), as the JSON the reviewer receives: a `Date` counts by its ISO
 * text. A changed policy or action misses the cache; a non-finite number or a bigint throws.
 */
export function businessCICacheKey(
  policies: readonly { id: string; text: string; spec: unknown }[],
  action: BusinessCIAction,
): string {
  const json = JSON.stringify(
    {
      policies: [...policies]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((p) => ({ id: p.id, text: p.text, spec: p.spec ?? null })),
      action: {
        tool: action.tool,
        effect: action.effect,
        destination: action.destination,
        input: action.input,
        facts: action.facts ?? {},
      },
    },
    (_key, v: unknown) => {
      if (typeof v === "number" && !Number.isFinite(v))
        throw new Error("businessCICacheKey: non-finite number");
      return v;
    },
  );
  const body = canonicalJson(JSON.parse(json));
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`business-ci/v1\n${body}`);
  return hasher.digest("hex");
}

export interface SemanticVerdict {
  outcome: BusinessCIOutcome;
  reason: string;
  /** Policy ids the reviewer cited. */
  citations: string[];
  /** The answer was off format and was read as `blocked`. */
  malformed: boolean;
}

const semanticAnswer = z.strictObject({
  outcome: z.enum(BUSINESS_CI_OUTCOMES),
  reason: z.string().trim().min(1).max(2000),
  citations: z.array(z.string().min(1).max(64)).max(50).optional(),
});

const FENCE = /^```(?:json)?\n([\s\S]*)\n```$/;
const JSON_TOKEN =
  /[ \t\n\r]*(?:([{}[\]:,])|("(?:[^"\\]|\\.)*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null))/y;

/**
 * JSON.parse that also refuses an object with the same member name twice, compared after unescaping. Strings and
 * numbers are decoded by JSON.parse itself, so escapes and control characters follow the standard.
 */
function parseStrictJson(text: string): unknown {
  const tokens: string[] = [];
  const end = text.trimEnd().length;
  JSON_TOKEN.lastIndex = 0;
  while (JSON_TOKEN.lastIndex < end) {
    const m = JSON_TOKEN.exec(text);
    if (!m) throw new Error(`unexpected character at ${JSON_TOKEN.lastIndex}`);
    tokens.push((m[1] ?? m[2] ?? m[3] ?? m[4]) as string);
  }
  let i = 0;
  const take = (): string => {
    const t = tokens[i++];
    if (t === undefined) throw new Error("unexpected end");
    return t;
  };
  const value = (): unknown => {
    const t = take();
    if (t === "{") {
      const out: Record<string, unknown> = Object.create(null);
      if (tokens[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        const key = take();
        if (!key.startsWith('"')) throw new Error("expected a key");
        const name = JSON.parse(key) as string;
        if (Object.hasOwn(out, name)) throw new Error(`repeated key "${name}"`);
        if (take() !== ":") throw new Error("expected :");
        out[name] = value();
        const sep = take();
        if (sep === "}") return out;
        if (sep !== ",") throw new Error("expected , or }");
      }
    }
    if (t === "[") {
      const out: unknown[] = [];
      if (tokens[i] === "]") {
        i++;
        return out;
      }
      for (;;) {
        out.push(value());
        const sep = take();
        if (sep === "]") return out;
        if (sep !== ",") throw new Error("expected , or ]");
      }
    }
    if ("}]:,".includes(t)) throw new Error(`unexpected ${t}`);
    return JSON.parse(t);
  };
  const out = value();
  if (i !== tokens.length) throw new Error("trailing content");
  return out;
}

/**
 * Reads the blind reviewer's answer: exactly one JSON object `{outcome, reason, citations?}`, alone or in one
 * ```json fence. Anything else is `blocked` with `malformed: true`: prose around the object, an unknown or
 * repeated key, an outcome outside the four, a citation of a policy the reviewer was not shown, or an approval
 * that cites none of the policies it was shown (with no policy shown, an approval needs no citation).
 */
export function parseSemanticVerdict(text: string, shownPolicyIds: readonly string[]): SemanticVerdict {
  const refuse = (why: string): SemanticVerdict => ({
    outcome: "blocked",
    reason: `Reviewer answer refused: ${why}`,
    citations: [],
    malformed: true,
  });
  const trimmed = text.trim();
  const body = (FENCE.exec(trimmed)?.[1] ?? trimmed).trim();
  let value: unknown;
  try {
    value = parseStrictJson(body);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : "invalid JSON");
  }
  const parsed = semanticAnswer.safeParse(value);
  if (!parsed.success) return refuse("unexpected shape");
  const citations = parsed.data.citations ?? [];
  const shown = new Set(shownPolicyIds);
  const unknown = citations.filter((c) => !shown.has(c));
  if (unknown.length > 0) return refuse(`cites unknown policy ${unknown.join(", ")}`);
  if (parsed.data.outcome === "approved" && shown.size > 0 && citations.length === 0)
    return refuse("approves without citing a policy");
  return { outcome: parsed.data.outcome, reason: parsed.data.reason, citations, malformed: false };
}
