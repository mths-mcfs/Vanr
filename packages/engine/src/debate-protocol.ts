// Debate protocol: the part that does not depend on the database. A blind, parallel round 0; claims
// anonymized and shuffled in the following rounds; a structured claim per round; simple majority as the
// baseline (confidence is stored and shown, it does not weigh the vote); stop when no claim changes;
// divergence synthesis; and the benchmark statistic (paired accuracy).
//
// No Bun or database dependency: the server, the benchmark and the web app import from here.
import type {
  DebateCalibration,
  DebateClaim,
  DebateDestinationDraft,
  DebateEndReason,
  DebateEvidenceCheck,
  DebateMajority,
  DebateMajorityGroup,
  DebateRole,
  DebateSynthesis,
} from "@vanr/contract";

// ---- reproducible draw ----

/** Deterministic generator from a text (mulberry32 over an FNV-1a hash). */
export function seededRng(seed: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates: a shuffled copy. */
export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * One pseudonym per participant (A, B, C...), drawn at random: the letter tells neither the speaking order nor
 * the creation order. More than 26 participants get a number (A2, B2...).
 */
export function assignPseudonyms(ids: readonly string[], rng: () => number): Record<string, string> {
  const unique = [...new Set(ids)];
  const labels = unique.map((_, i) => {
    const letter = LETTERS[i % LETTERS.length] as string;
    return i < LETTERS.length ? letter : `${letter}${Math.floor(i / LETTERS.length) + 1}`;
  });
  const order = shuffled(labels, rng);
  return Object.fromEntries(unique.map((id, i) => [id, order[i] as string]));
}

// ---- claim (`DebateClaim`: what each participant states in each round) ----

export const ANSWER_MAX = 200;
export const REASON_MAX = 500;
const EVIDENCE_MAX = 5;

/** The format the prompt asks of the agent at the end of its message. */
export const POSITION_FORMAT =
  'End your message with one line of JSON: {"answer": string (your position in at most 15 words), ' +
  '"confidence": number from 0 to 1, "reason": string (why you changed your answer since your last ' +
  'round; empty if you did not), "evidence": string[] (sources, tool outputs or facts you rely on)}';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Removes accents, case and punctuation; a number becomes its canonical form ("42.0" = "42"). */
export function normalizeAnswer(answer: string): string {
  const plain = answer
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.,\- ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,]+$/, "");
  // Commas in groups of three are thousands ("1,000"); otherwise it is the decimal comma ("1,5", "3,14").
  const num = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(plain)
    ? plain.replace(/,/g, "")
    : /^-?\d+,\d+$/.test(plain)
      ? plain.replace(",", ".")
      : plain;
  if (/^-?\d+(\.\d+)?$/.test(num)) return String(Number(num));
  return plain;
}

/**
 * Answer key. With options, the answer becomes the equal option (ignoring case and accents), the only option
 * quoted inside it, or the option letter ("B", "b)"); otherwise, `other:<answer>`.
 */
export function answerKey(answer: string, options: readonly string[] = []): string {
  const norm = normalizeAnswer(answer);
  // No answer means no vote (empty key), with or without options.
  if (!options.length || !norm) return norm;
  const opts = options.map(normalizeAnswer);
  const exact = opts.indexOf(norm);
  if (exact >= 0) return `option:${exact}`;
  const letter = /^\(?([a-z])\)?\.?$/.exec(norm.split(" ")[0] ?? "")?.[1];
  if (letter && norm.length <= 3) {
    const i = letter.charCodeAt(0) - 97;
    if (i >= 0 && i < opts.length) return `option:${i}`;
  }
  const inside = opts.flatMap((o, i) =>
    o && new RegExp(`(?:^| )${o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$| |[.,](?: |$))`).test(norm)
      ? [i]
      : [],
  );
  if (inside.length === 1) return `option:${inside[0]}`;
  return `other:${norm}`;
}

/** Display label of a key (the option as written, or the answer). */
function keyLabel(key: string, options: readonly string[], fallback: string): string {
  const m = /^option:(\d+)$/.exec(key);
  if (m) return options[Number(m[1])] ?? fallback;
  return fallback;
}

/**
 * Reads the agent's message: the argument as text and the claim in the trailing JSON. Without JSON, the first
 * sentence becomes the answer and confidence stays null. The body shown is the text without the JSON.
 */
export function parsePosition(
  text: string,
  options: readonly string[] = [],
): { argument: string; position: Omit<DebateClaim, "changed"> } {
  const trimmed = text.trim();
  let argument = trimmed;
  let raw: Record<string, unknown> | null = null;
  // Start at each object: quotes in the free-text argument are not JSON string delimiters.
  for (const { index: start } of [...trimmed.matchAll(/\{/g)].reverse()) {
    let depth = 0;
    for (const m of trimmed.slice(start).matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]/g)) {
      if (m[0] === "{") depth++;
      if (m[0] !== "}" || --depth !== 0) continue;
      const end = start + m.index + 1;
      try {
        const v: unknown = JSON.parse(trimmed.slice(start, end));
        if (isRecord(v) && typeof v.answer === "string") {
          raw = v;
          argument = (trimmed.slice(0, start) + trimmed.slice(end)).replace(/```(json)?\s*```/g, "").trim();
        }
      } catch {
        // not JSON
      }
      break;
    }
    if (raw) break;
  }
  if (!raw) {
    const first = trimmed.split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? "";
    const answer = clip(first, ANSWER_MAX);
    return {
      argument,
      position: { answer, key: answerKey(answer, options), confidence: null, reason: "", evidence: [] },
    };
  }
  const answer = clip(String(raw.answer).trim(), ANSWER_MAX);
  const c = typeof raw.confidence === "number" ? raw.confidence : Number(raw.confidence);
  const confidence = Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : null;
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence
        .filter((e): e is string => typeof e === "string" && !!e.trim())
        .slice(0, EVIDENCE_MAX)
        .map((e) => clip(e.trim(), REASON_MAX))
    : [];
  return {
    argument,
    position: {
      answer,
      key: answerKey(answer, options),
      confidence,
      reason: typeof raw.reason === "string" ? clip(raw.reason.trim(), REASON_MAX) : "",
      evidence,
    },
  };
}

// ---- simple majority ----

/** Simple majority (plurality): one vote per participant, no confidence weight. */
export function majority(
  votes: readonly { member: string; key: string; answer: string; confidence: number | null }[],
  options: readonly string[] = [],
): DebateMajority {
  const byKey = new Map<string, DebateMajorityGroup & { confs: number[] }>();
  for (const v of votes) {
    if (!v.key) continue;
    const g = byKey.get(v.key) ?? {
      key: v.key,
      answer: keyLabel(v.key, options, v.answer),
      count: 0,
      members: [],
      meanConfidence: null,
      confs: [],
    };
    g.count++;
    g.members.push(v.member);
    if (v.confidence !== null) g.confs.push(v.confidence);
    byKey.set(v.key, g);
  }
  const groups = [...byKey.values()]
    .map(({ confs, ...g }) => ({
      ...g,
      members: [...g.members].sort(),
      meanConfidence: confs.length
        ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 100) / 100
        : null,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const total = groups.reduce((n, g) => n + g.count, 0);
  const [first, second] = groups;
  const tie = !!first && !!second && first.count === second.count;
  return {
    total,
    groups,
    winner: first && !tie ? first.answer : null,
    winnerKey: first && !tie ? first.key : null,
    tie,
    unanimous: groups.length === 1 && total > 0,
  };
}

// ---- stopping ----

/**
 * After a round closes: go on to another one or to the synthesis. An extra round only with divergence; in a
 * challenge round, if nobody changed their claim, stop (more rounds do not pay off).
 */
export function afterRound(input: {
  round: number;
  /** Challenge rounds requested after round 0. */
  roundLimit: number;
  /** Claims (keys) of this round, by participant. */
  current: ReadonlyMap<string, string>;
  /** Those of the previous round; null in round 0. */
  previous: ReadonlyMap<string, string> | null;
  /** Some turn of this round ran out of the debate's budget. */
  budgetHit: boolean;
  /** The answers of this round's speakers who don't vote (the devil's advocate). */
  dissent?: readonly string[];
}): { next: true } | { next: false; reason: DebateEndReason } {
  if (input.budgetHit) return { next: false, reason: "budget" };
  const keys = new Set(input.current.values());
  // Unanimity stops, except in round 0 with the devil's advocate against it: its challenge is heard once.
  const contested =
    input.round === 0 && input.roundLimit > 0 && (input.dissent ?? []).some((k) => k && !keys.has(k));
  if (keys.size <= 1 && !contested) return { next: false, reason: "unanimous" };
  if (input.previous) {
    let changed = false;
    for (const [who, key] of input.current) {
      const before = input.previous.get(who);
      if (before !== undefined && before !== key) changed = true;
    }
    if (!changed) return { next: false, reason: "no_change" };
  }
  if (input.round >= input.roundLimit) return { next: false, reason: "max_rounds" };
  return { next: true };
}

// ---- divergence synthesis ----

/** The structured part of a debate synthesis (`DebateSynthesis.structured`). */
export type DivergenceSynthesis = DebateSynthesis["structured"];

export const DESTINATIONS_MAX = 5;
export const DESTINATION_TITLE_MAX = 200;
export const DESTINATION_BODY_MAX = 20_000;

const DESTINATIONS_SHAPE =
  ', "destinations": [{"kind": "wiki" | "issue", "title": string, "body": string}] (optional: what ' +
  "should become a wiki page or an issue; a person approves each one before it is created)";

export const SYNTHESIS_SHAPE = {
  decision:
    '{"summary": string, "decision": string, "agreements": string[], "disagreements": [{"point": string, ' +
    `"sides": [{"position": string, "mustProve": string}]}]${DESTINATIONS_SHAPE}}`,
  plan:
    '{"summary": string, "items": [{"title": string, "owner"?: string, "step"?: string}], "agreements": ' +
    `string[], "disagreements": [{"point": string, "sides": [{"position": string, "mustProve": string}]}]${DESTINATIONS_SHAPE}}`,
} as const;

/** The synthesis' valid destinations: a known kind, a title and a body, cut to their limits. */
export function parseDestinations(v: unknown): DebateDestinationDraft[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .flatMap((d): DebateDestinationDraft[] => {
      if (!isRecord(d)) return [];
      if (
        (d.kind !== "wiki" && d.kind !== "issue") ||
        typeof d.title !== "string" ||
        typeof d.body !== "string"
      )
        return [];
      const title = d.title.trim().slice(0, DESTINATION_TITLE_MAX);
      const body = d.body.trim().slice(0, DESTINATION_BODY_MAX);
      return title && body ? [{ kind: d.kind, title, body }] : [];
    })
    .slice(0, DESTINATIONS_MAX);
}

const strings = (v: unknown, max = 30): string[] | undefined =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === "string" && !!x.trim())
        .slice(0, max)
        .map((x) => x.trim())
    : undefined;

/** Reads the JSON synthesis; if the model answered in text (or the JSON was cut off), the text becomes the summary. */
export function parseDivergenceSynthesis(text: string): DivergenceSynthesis {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (json) {
    try {
      const v: unknown = JSON.parse(json);
      if (isRecord(v) && typeof v.summary === "string") {
        const items = Array.isArray(v.items)
          ? v.items
              .filter(
                (i): i is Record<string, unknown> =>
                  typeof i === "object" && i !== null && typeof i.title === "string",
              )
              .map((i) => ({
                title: String(i.title),
                ...(typeof i.owner === "string" ? { owner: i.owner } : {}),
                ...(typeof i.step === "string" ? { step: i.step } : {}),
              }))
          : undefined;
        const disagreements = Array.isArray(v.disagreements)
          ? v.disagreements
              .filter(
                (d): d is Record<string, unknown> =>
                  typeof d === "object" && d !== null && typeof d.point === "string",
              )
              .slice(0, 20)
              .map((d) => ({
                point: String(d.point),
                sides: (Array.isArray(d.sides) ? d.sides : [])
                  .filter(
                    (s): s is Record<string, unknown> =>
                      typeof s === "object" && s !== null && typeof s.position === "string",
                  )
                  .slice(0, 10)
                  .map((s) => ({
                    position: String(s.position),
                    mustProve: typeof s.mustProve === "string" ? s.mustProve : "",
                  })),
              }))
          : undefined;
        const agreements = strings(v.agreements);
        const dissent = strings(v.dissent);
        const destinations = parseDestinations(v.destinations);
        return {
          summary: v.summary,
          ...(typeof v.decision === "string" ? { decision: v.decision } : {}),
          ...(items ? { items } : {}),
          ...(agreements ? { agreements } : {}),
          ...(disagreements ? { disagreements } : {}),
          ...(dissent ? { dissent } : {}),
          ...(destinations?.length ? { destinations } : {}),
        };
      }
    } catch {
      // free text
    }
  }
  return { summary: text.trim() };
}

/**
 * Synthesis without a model (the cap ran out before it): the decision is the last round's majority and each
 * group that lost becomes one side of the disagreement.
 */
export function voteSynthesis(final: DebateMajority): DivergenceSynthesis {
  const [top, ...rest] = final.groups;
  return {
    summary: "",
    ...(final.winner ? { decision: final.winner } : {}),
    agreements: final.unanimous && top ? [top.answer] : [],
    disagreements:
      rest.length && top
        ? [
            {
              point: "",
              sides: final.groups.map((g) => ({ position: g.answer, mustProve: "" })),
            },
          ]
        : [],
  };
}

// ---- benchmark: paired accuracy ----

export interface PairedComparison {
  n: number;
  /** Accuracy of each method (0 to 1). */
  accA: number;
  accB: number;
  /** accA − accB. */
  diff: number;
  /** 95% interval of the difference (normal over the paired differences). */
  ci95: [number, number];
  /** Items where the two methods disagree on correctness. */
  discordant: number;
}

/** Compares two methods on the same items (right or wrong), with the interval of the paired difference. */
export function pairedComparison(a: readonly boolean[], b: readonly boolean[]): PairedComparison {
  if (a.length !== b.length) throw new Error("paired samples must have the same length");
  const n = a.length;
  if (n === 0) return { n, accA: 0, accB: 0, diff: 0, ci95: [0, 0], discordant: 0 };
  const d = a.map((x, i) => Number(x) - Number(b[i]));
  const mean = d.reduce((s, x) => s + x, 0) / n;
  const variance = n > 1 ? d.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  const half = 1.96 * Math.sqrt(variance / n);
  const round = (x: number) => Math.round(x * 10_000) / 10_000;
  return {
    n,
    accA: round(a.filter(Boolean).length / n),
    accB: round(b.filter(Boolean).length / n),
    diff: round(mean),
    ci95: [round(mean - half), round(mean + half)],
    discordant: d.filter((x) => x !== 0).length,
  };
}

/** Minimum items for the normal interval to mean anything (with 2 equal items it gives [1, 1]). */
export const BENCHMARK_MIN_ITEMS = 30;

/**
 * Owner's rule: a debate with rounds only stays the default if it beats the simple majority with the whole
 * interval above zero, on at least `BENCHMARK_MIN_ITEMS` items; otherwise the default becomes a vote
 * (round 0 + synthesis).
 */
export function benchmarkDefault(debateVsVote: PairedComparison): "debate" | "vote" {
  return debateVsVote.n >= BENCHMARK_MIN_ITEMS && debateVsVote.ci95[0] > 0 ? "debate" : "vote";
}

// ---- the calibrated style: diverse first answers and calibrated confidence ----

/**
 * Round 0 lenses of the calibrated style: each agent starts down a different path, so the first answers don't
 * come out the same (a debate without initial diversity loses to the plain majority). The lens changes the path,
 * not the conclusion.
 */
export const LENSES = [
  "Start from first principles: define the terms and derive the answer step by step.",
  "Start from the strongest counterexample or failure case you can think of, then decide.",
  "Start from base rates and comparable past cases, then adjust for what is specific here.",
  "Work backwards from the goal: what would have to be true for each answer to be right?",
  "Start from costs, risks and what is hard to undo, then weigh the benefits.",
  "Check the question itself first: hidden assumptions, ambiguous words, missing data.",
  "Estimate the answer quickly, then try to prove that estimate wrong before committing.",
  "Take the perspective of the people affected by the decision and what they would need.",
] as const;

/** One lens per agent, all different while lenses last, drawn per debate. */
export function lensesFor(debateId: string, agentIds: readonly string[]): Record<string, string> {
  const order = shuffled(LENSES, seededRng(`${debateId}:lens`));
  return Object.fromEntries(agentIds.map((id, i) => [id, order[i % order.length] as string]));
}

export const CALIBRATION_BINS = 5;
/** Weight of the stated confidence when its band has little history (pseudo-observations). */
export const CALIBRATION_PRIOR = 4;

const binOf = (confidence: number) =>
  Math.min(CALIBRATION_BINS - 1, Math.floor(confidence * CALIBRATION_BINS));

/** A participant's calibration table from its history (stated confidence, whether it was right). */
export function calibrationTable(
  history: readonly { confidence: number | null; correct: boolean }[],
): DebateCalibration {
  const table: DebateCalibration = Array.from({ length: CALIBRATION_BINS }, () => ({ n: 0, hits: 0 }));
  for (const h of history) {
    if (h.confidence === null || !Number.isFinite(h.confidence)) continue;
    const bin = table[binOf(Math.min(1, Math.max(0, h.confidence)))];
    if (!bin) continue;
    bin.n++;
    if (h.correct) bin.hits++;
  }
  return table;
}

/**
 * Calibrated confidence: the hit rate seen in the stated confidence's band, pulled towards the stated one when the
 * band has little history. Without a table, the stated one; without a stated one, null.
 */
export function calibrated(confidence: number | null, table: DebateCalibration | undefined): number | null {
  if (confidence === null || !Number.isFinite(confidence)) return null;
  const c = Math.min(1, Math.max(0, confidence));
  const bin = table?.[binOf(c)];
  if (!bin || bin.n === 0) return Math.round(c * 100) / 100;
  return Math.round(((bin.hits + c * CALIBRATION_PRIOR) / (bin.n + CALIBRATION_PRIOR)) * 100) / 100;
}

/** How many final positions the table holds (to show how much history it came from). */
export const calibrationSize = (table: DebateCalibration | undefined) =>
  (table ?? []).reduce((n, b) => n + b.n, 0);

// ---- roles ----

/** Only a debater counts in the majority and in the stop rule. */
export const votesInMajority = (role: DebateRole | undefined) => role === undefined || role === "debater";

export const CHECK_VERDICTS = ["supported", "refuted", "unverified"] as const;
export const CHECKS_MAX = 20;

/** What the checker answers with. */
export const CHECKS_FORMAT =
  'Reply with JSON only: {"summary": string, "checks": [{"participant": string (the label, like "A"), ' +
  '"claim": string, "verdict": "supported" | "refuted" | "unverified", "source": string (where you ' +
  "checked it; empty if you could not)}]}";

/** Reads the checker's answer; what doesn't fit the format stays out. */
export function parseChecks(text: string): { summary: string; checks: DebateEvidenceCheck[] } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  let raw: unknown = null;
  if (start >= 0 && end > start) {
    try {
      raw = JSON.parse(text.slice(start, end + 1));
    } catch {
      raw = null;
    }
  }
  if (!isRecord(raw)) return { summary: clip(text.trim(), 2000), checks: [] };
  const checks = (Array.isArray(raw.checks) ? raw.checks : [])
    .flatMap((c): DebateEvidenceCheck[] => {
      if (!isRecord(c)) return [];
      const verdict = CHECK_VERDICTS.find((v) => v === c.verdict);
      if (typeof c.participant !== "string" || typeof c.claim !== "string" || !verdict) return [];
      return [
        {
          participant: clip(c.participant.trim(), 40),
          claim: clip(c.claim.trim(), 500),
          verdict,
          source: typeof c.source === "string" ? clip(c.source.trim(), 500) : "",
        },
      ];
    })
    .slice(0, CHECKS_MAX);
  return { summary: typeof raw.summary === "string" ? clip(raw.summary.trim(), 2000) : "", checks };
}
