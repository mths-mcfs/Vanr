// Effect gate (K0-K3) and risk flags (A untrusted, B secret, C external); never allows A+B+C without a person.
import type { EffectClass, EffectPreview, GateReason, RiskReason } from "@vanr/contract";

export const EFFECT_CLASSES = ["K0", "K1", "K2", "K3"] as const satisfies readonly EffectClass[];

export type RiskFlag = RiskReason["flag"];
const RISK_FLAGS = ["A", "B", "C"] as const satisfies readonly RiskFlag[];

/** Risk state of a run. It only grows: a raised flag does not go down in the same run. */
export interface RunRisk {
  readonly flags: ReadonlySet<RiskFlag>;
  readonly reasons: readonly RiskReason[];
}

export type Destination =
  | { kind: "none" }
  | { kind: "internal"; public?: boolean }
  | { kind: "external"; allowed: boolean; target: string };

export type Preview = EffectPreview;

export interface GateCall {
  tool: string;
  effect: EffectClass;
  destination: Destination;
  raises?: readonly RiskReason[];
  input: unknown;
  preview: Preview;
  /** `policy: "ask"` only tightens the table; never relaxes deny/ask. */
  policy?: "ask";
}

export type GateDecision =
  | { kind: "allow"; effect: EffectClass; flags: RiskFlag[] }
  | {
      kind: "ask";
      reason: GateReason;
      effect: EffectClass;
      flags: RiskFlag[];
      preview: Preview;
      payloadHash: string;
    }
  | { kind: "deny"; reason: GateReason; effect: EffectClass; flags: RiskFlag[] };

function flagsAfter(run: RunRisk, call: GateCall): Set<RiskFlag> {
  const flags = new Set(run.flags);
  for (const r of call.raises ?? []) flags.add(r.flag);
  if (call.effect === "K2" || call.effect === "K3" || call.destination.kind === "external") flags.add("C");
  return flags;
}

/** K0 auto; K1 undo (ask A+pub/ext); K2 no A+B; K3 human; deny A to unallowed external. */
export function gate(run: RunRisk, call: GateCall): GateDecision {
  const flags = flagsAfter(run, call);
  const list = RISK_FLAGS.filter((f) => flags.has(f));
  const ask = (reason: GateReason): GateDecision => ({
    kind: "ask",
    reason,
    effect: call.effect,
    flags: list,
    preview: call.preview,
    payloadHash: payloadHash(call.tool, call.input),
  });
  const deny = (reason: GateReason): GateDecision => ({
    kind: "deny",
    reason,
    effect: call.effect,
    flags: list,
  });
  const dest = call.destination;
  const untrusted = flags.has("A");

  if (dest.kind === "external" && !dest.allowed)
    return untrusted ? deny("untrusted_to_external") : ask("destination_not_allowed");
  if (call.effect === "K3") return ask("irreversible");
  if (call.policy === "ask") return ask("policy");
  if (flags.has("A") && flags.has("B") && flags.has("C")) return ask("rule_of_two");
  if (untrusted && dest.kind === "internal" && dest.public && call.effect !== "K0")
    return ask("untrusted_public");
  if (untrusted && dest.kind === "external" && call.effect === "K1") return ask("untrusted_public");
  return { kind: "allow", effect: call.effect, flags: list };
}

// Always after the gate, never instead of it: only an "ask" can become "allow", and never in K3.

export const STANDING_RULE_TTL_MS = 30 * 24 * 3600_000;

/** Standing rules only cover K1/K2 policy asks without flag A. */
export function rememberable(d: GateDecision): boolean {
  return d.kind === "ask" && d.reason === "policy" && d.effect !== "K3" && !d.flags.includes("A");
}

/** Reviewer covers only K1/K2 risk middle ground, never K3 or policy asks. */
export function reviewable(d: GateDecision): boolean {
  return (
    d.kind === "ask" &&
    (d.effect === "K1" || d.effect === "K2") &&
    (d.reason === "rule_of_two" || d.reason === "untrusted_public")
  );
}

/** Reviewer breaker: 3 person requests in a row or 10 in the last 50 turn the reviewer off. */
export const REVIEW_BREAKER = { consecutive: 3, window: 50, maxAsks: 10 } as const;

export function breakerOpen(recent: readonly ("allow" | "ask")[]): boolean {
  let streak = 0;
  for (const v of recent) {
    if (v !== "ask") break;
    streak++;
  }
  if (streak >= REVIEW_BREAKER.consecutive) return true;
  const asks = recent.slice(0, REVIEW_BREAKER.window).filter((v) => v === "ask").length;
  return asks >= REVIEW_BREAKER.maxAsks;
}

export class RiskTracker implements RunRisk {
  private readonly set = new Set<RiskFlag>();
  private readonly list: RiskReason[] = [];

  constructor(initial: readonly RiskReason[] = []) {
    for (const r of initial) this.raise(r);
  }

  get flags(): ReadonlySet<RiskFlag> {
    return this.set;
  }

  get reasons(): readonly RiskReason[] {
    return this.list;
  }

  raise(reason: RiskReason): void {
    this.set.add(reason.flag);
    if (!this.list.some((r) => r.flag === reason.flag && r.source === reason.source)) this.list.push(reason);
  }

  record(call: GateCall): void {
    for (const r of call.raises ?? []) this.raise(r);
    if (flagsAfter({ flags: new Set(), reasons: [] }, call).has("C"))
      this.raise({ flag: "C", source: call.tool });
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("canonicalJson: non-finite number");
    if (value === undefined) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** SHA-256 (hex) of tool + canonical payload. */
export function payloadHash(tool: string, input: unknown): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${tool}\n${canonicalJson(input)}`);
  return hasher.digest("hex");
}

export function approvalMatches(approvedHash: string, tool: string, input: unknown): boolean {
  return approvedHash === payloadHash(tool, input);
}
