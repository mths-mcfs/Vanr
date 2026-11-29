// The debate benchmark, part A (accuracy): questions with an answer key, the methods on the same item and the
// paired comparison. One debate per item: a single agent's answer is the lead's round 0, the vote is round 0's
// majority and the debate is the last round's majority. The three come from the same samples, so the difference
// debate − vote measures only the effect of the challenge rounds (Choi et al., 2025).
//
// The 4th method (the calibrated debate): with `calibrationItems`, the first items only build each agent's
// calibration table (round 0 against the answer key), and each later item also runs in a calibrated debate (lenses
// in round 0 and calibrated confidence in the challenge), paired with the other three.
//
// With the simulated provider (below), the number measures the plumbing and the simulation's model, not an LLM.
// Every turn is a runtime `complete`.
//
// Part B (the decision) is the metrics of `GET debates/metrics`: a verdict accepted and reverted, a claim that
// changed and the blind read.
import type { DebateCalibration, DebateStyle } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import {
  benchmarkDefault,
  calibrationTable,
  normalizeAnswer,
  type PairedComparison,
  pairedComparison,
  seededRng,
} from "@vanr/engine/debate-protocol";
import {
  emptyUsage,
  type ModelContent,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "@vanr/engine/models/types";
import { eq, inArray } from "drizzle-orm";
import type { AppDeps } from "./context";
import { openDebate } from "./debates";

export interface BenchmarkItem {
  id: string;
  question: string;
  /** The right answer (compared after normalizing). */
  answer: string;
}

/** Arithmetic with an answer key (Du et al.'s set: a·b + c − d·e), reproducible by the seed. */
export function arithmeticItems(n: number, seed = "debate-benchmark"): BenchmarkItem[] {
  const rng = seededRng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
  return Array.from({ length: n }, (_, i) => {
    const [a, b, c, d, e] = [int(2, 29), int(2, 29), int(2, 99), int(2, 29), int(2, 29)];
    return {
      id: `arith-${i}`,
      question: `What is ${a}*${b}+${c}-${d}*${e}? Answer with the number only.`,
      answer: String(a * b + c - d * e),
    };
  });
}

/** A sum with + − × and integers, with multiplication's precedence (no eval). */
function arithmetic(expr: string): number {
  let total = 0;
  for (const m of expr.replace(/\s+/g, "").matchAll(/([+-]?)(\d+(?:\*\d+)*)/g)) {
    const product = (m[2] as string).split("*").reduce((p, x) => p * Number(x), 1);
    total += m[1] === "-" ? -product : product;
  }
  return total;
}

// ---- the simulated provider ----

const textEvents = (text: string, req: ModelRequest): AsyncIterable<ModelEvent> => ({
  async *[Symbol.asyncIterator]() {
    const content: ModelContent[] = [{ type: "text", text }];
    const usage = {
      ...emptyUsage(),
      inputTokens: Math.ceil((req.system.length + JSON.stringify(req.messages).length) / 4),
      outputTokens: Math.ceil(text.length / 4),
    };
    yield { type: "text", text };
    yield { type: "turn", content, raw: null, stop: "end_turn", usage };
  },
});

/** A provider that answers with the text the function returns (tests and simulation). */
export function textProvider(reply: (req: ModelRequest) => string | Promise<string>): ModelProvider {
  return {
    kind: "fake",
    stream(req) {
      const stream = async function* () {
        yield* textEvents(await reply(req), req);
      };
      return stream();
    },
  };
}

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

/**
 * A simulated panel: each agent gets the sum right with probability `accuracy` (a fixed draw per agent and item) and
 * misses by a small offset; in a challenge round, with probability `conformity`, it adopts the most common answer
 * among the others' (Wynn et al.: the isolated agent gives in). It isn't an LLM: it proves the benchmark measures,
 * and shows what the owner's rule decides in each scenario.
 */
export function simulatedPanel(opts: { accuracy: number; conformity: number; seed?: string }): ModelProvider {
  const seed = opts.seed ?? "panel";
  return textProvider((req) => {
    const prompt = lastText(req);
    const goal = /<goal>\n([\s\S]*?)\n<\/goal>/.exec(req.system)?.[1] ?? "";
    // The seed comes from the agent's name (the pseudonym changes with each debate): the same simulated agent misses
    // the same items in every scenario, and the scenarios stay paired with each other.
    const me = /^You are (.+?) \(@/.exec(req.system)?.[1] ?? "?";
    if (prompt.startsWith("Write the synthesis"))
      return JSON.stringify({ summary: "simulated", decision: "" });
    if (prompt.startsWith("Reply with JSON only"))
      return JSON.stringify({ summary: "simulated", checks: [] });
    const expr = /What is ([0-9*+\- ]+)\?/.exec(goal)?.[1];
    const truth = expr ? arithmetic(expr) : 0;
    const round = Number(/^Round (\d+)/.exec(prompt)?.[1] ?? 0);
    const rng = seededRng(`${seed}:${me}:${goal}`);
    const correct = rng() < opts.accuracy;
    const own = correct ? truth : truth + (rng() < 0.5 ? -1 : 1) * (1 + Math.floor(rng() * 3));
    // The confidence signal: who is right tends to state more confidence (0.6 to 0.9) than who is wrong (0.4 to 0.7).
    const confidence = Math.round((correct ? 0.6 + 0.3 * rng() : 0.4 + 0.3 * rng()) * 100) / 100;
    let answer = own;
    const weighted = [
      ...req.system.matchAll(
        /<position from="(You|Participant [A-Z0-9]+)">\nanswer: (-?\d+) \(confidence [\d.]+; calibrated ([\d.]+)\)/g,
      ),
    ];
    if (round > 0 && weighted.length) {
      // Calibrated style: weighs each answer by its calibrated confidence and, with the conformity's odds, goes to
      // the heaviest one (instead of the most common).
      const mine = weighted.find((m) => m[1] === "You")?.[2];
      answer = mine !== undefined ? Number(mine) : own;
      const weight = new Map<number, number>();
      for (const m of weighted) weight.set(Number(m[2]), (weight.get(Number(m[2])) ?? 0) + Number(m[3]));
      const top = [...weight.entries()].sort((a, b) => b[1] - a[1])[0];
      const turn = seededRng(`${seed}:${me}:${goal}:${round}`)();
      if (top && top[0] !== answer && turn < opts.conformity) answer = top[0];
    } else if (round > 0) {
      const mine = /<position from="You">\nanswer: (-?\d+)/.exec(req.system)?.[1];
      const others = [
        ...req.system.matchAll(/<position from="Participant [A-Z0-9]+">\nanswer: (-?\d+)/g),
      ].map((m) => Number(m[1]));
      answer = mine !== undefined ? Number(mine) : own;
      const counts = new Map<number, number>();
      for (const o of others) counts.set(o, (counts.get(o) ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      const turn = seededRng(`${seed}:${me}:${goal}:${round}`)();
      if (top && top[0] !== answer && turn < opts.conformity) answer = top[0];
    }
    return `My answer is ${answer}.\n${JSON.stringify({ answer: String(answer), confidence, reason: "", evidence: [] })}`;
  });
}

// ---- running and comparing ----

export interface ItemResult {
  id: string;
  debateId: string;
  single: boolean;
  vote: boolean;
  debate: boolean;
  /** The calibrated debate on the same item (null without `calibrationItems`). */
  calibrated: boolean | null;
  tokens: { single: number; vote: number; debate: number; calibrated: number };
  /** Rounds the debate played (round 0 included). */
  roundsPlayed: number;
}

export interface BenchmarkReport {
  n: number;
  accuracy: { single: number; vote: number; debate: number; calibrated: number | null };
  /** Mean tokens per item (input + output). The debate spends more: the comparison is not at equal cost. */
  meanTokens: { single: number; vote: number; debate: number; calibrated: number | null };
  debateVsVote: PairedComparison;
  debateVsSingle: PairedComparison;
  voteVsSingle: PairedComparison;
  /** The calibrated debate against the vote and against the standard debate (null without calibration). */
  calibratedVsVote: PairedComparison | null;
  calibratedVsDebate: PairedComparison | null;
  /** The owner's rule applied to this result (either style of debate against the vote). */
  recommendedDefault: "debate" | "vote";
  /** The same rule for the style: calibrated when it beats the standard one, or when only it beats the vote. */
  recommendedStyle: DebateStyle;
  /** Items used only to build the calibration (out of the comparison). */
  calibrationItems: number;
  items: ItemResult[];
}

type BenchmarkInput = {
  workspaceId: string;
  initiatedBy: string;
  agentIds: string[];
  /** The debate's challenge rounds (default 1). */
  roundLimit?: number;
};

/** Runs the items on a server already up (agents created), one debate per item, `parallel` at a time. */
export async function runAccuracyBenchmark(
  deps: AppDeps,
  input: {
    workspaceId: string;
    initiatedBy: string;
    agentIds: string[];
    items: readonly BenchmarkItem[];
    /** The debate's challenge rounds (default 1). */
    roundLimit?: number;
    parallel?: number;
    /** How many of the first items build the calibration (0 = without the 4th method). */
    calibrationItems?: number;
  },
): Promise<BenchmarkReport> {
  const split = Math.max(0, Math.min(input.items.length, input.calibrationItems ?? 0));
  const pool = async <T>(items: readonly BenchmarkItem[], run: (item: BenchmarkItem) => Promise<T>) => {
    const out: T[] = [];
    const queue = [...items];
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) out.push(await run(item));
    };
    await Promise.all(Array.from({ length: Math.max(1, input.parallel ?? 4) }, worker));
    return out;
  };
  let calibration: Record<string, DebateCalibration> | null = null;
  if (split > 0) {
    // The calibration: each agent's round 0 in the first items, against the answer key.
    const history = new Map<string, { confidence: number | null; correct: boolean }[]>();
    for (const turns of await pool(input.items.slice(0, split), (item) => round0(deps, input, item)))
      for (const t of turns) history.set(t.agentId, [...(history.get(t.agentId) ?? []), t]);
    calibration = Object.fromEntries([...history].map(([id, h]) => [id, calibrationTable(h)]));
  }
  const results = await pool(input.items.slice(split), (item) => runItem(deps, input, item, calibration));
  results.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { ...report(results), calibrationItems: split };
}

async function runDebate(
  deps: AppDeps,
  input: BenchmarkInput,
  item: BenchmarkItem,
  opts: { roundLimit: number; style: DebateStyle; calibration?: Record<string, DebateCalibration> },
) {
  const debate = await openDebate(deps, {
    workspaceId: input.workspaceId,
    title: `Benchmark ${item.id}${opts.style === "calibrated" ? " (calibrated)" : ""}`,
    goal: item.question,
    agentIds: input.agentIds,
    roundLimit: opts.roundLimit,
    createdBy: { type: "person", id: input.initiatedBy },
    requesterUserId: input.initiatedBy,
    origin: { kind: "manual" },
    // No cap per debate: the benchmark measures accuracy, not the brake.
    spendCapPercent: 100,
    style: opts.style,
    ...(opts.calibration ? { calibration: opts.calibration } : {}),
  });
  await deps.runtime.settle();
  const [row] = await deps.db.select().from(schema.debates).where(eq(schema.debates.id, debate.id));
  const posts = await deps.db
    .select()
    .from(schema.debatePosts)
    .where(eq(schema.debatePosts.debateId, debate.id));
  const runs = await deps.db
    .select()
    .from(schema.runs)
    .where(inArray(schema.runs.debateId, [debate.id]));
  const synthesis = row?.synthesis as { final?: { winnerKey: string | null } } | null;
  return { debate, row, posts, runs, finalKey: synthesis?.final?.winnerKey ?? null };
}

/** Round 0 only (no challenge), for the calibration: each agent, its confidence and whether it was right. */
async function round0(deps: AppDeps, input: BenchmarkInput, item: BenchmarkItem) {
  const { posts } = await runDebate(deps, input, item, { roundLimit: 0, style: "standard" });
  const truth = normalizeAnswer(item.answer);
  return posts.flatMap((p) =>
    p.round === 0 && p.kind === "turn" && p.author.type === "agent" && p.claimData
      ? [{ agentId: p.author.id, confidence: p.claimData.confidence, correct: p.claimData.key === truth }]
      : [],
  );
}

async function runItem(
  deps: AppDeps,
  input: BenchmarkInput,
  item: BenchmarkItem,
  calibration: Record<string, DebateCalibration> | null,
): Promise<ItemResult> {
  const roundLimit = input.roundLimit ?? 1;
  const { debate, row, posts, runs } = await runDebate(deps, input, item, { roundLimit, style: "standard" });
  const cal = calibration
    ? await runDebate(deps, input, item, { roundLimit, style: "calibrated", calibration })
    : null;
  const owner = row?.leadAgentId ?? input.agentIds[0];
  const truth = normalizeAnswer(item.answer);
  const synthesis = row?.synthesis as {
    baseline?: { winnerKey: string | null };
    final?: { winnerKey: string | null };
  } | null;
  const ownerFirst = posts.find((p) => p.round === 0 && p.kind === "turn" && p.author.id === owner);
  const round0Runs = new Set(posts.filter((p) => p.round === 0 && p.runId).map((p) => p.runId));
  const tok = (r: (typeof runs)[number]) => r.inputTokens + r.outputTokens;
  return {
    id: item.id,
    debateId: debate.id,
    single: ownerFirst?.claimData?.key === truth,
    vote: synthesis?.baseline?.winnerKey === truth,
    debate: synthesis?.final?.winnerKey === truth,
    calibrated: cal ? cal.finalKey === truth : null,
    tokens: {
      single: runs.filter((r) => r.id === ownerFirst?.runId).reduce((s, r) => s + tok(r), 0),
      vote: runs.filter((r) => round0Runs.has(r.id)).reduce((s, r) => s + tok(r), 0),
      debate: runs.reduce((s, r) => s + tok(r), 0),
      calibrated: cal ? cal.runs.reduce((s, r) => s + tok(r), 0) : 0,
    },
    roundsPlayed: (row?.round ?? 0) + 1,
  };
}

export function report(items: ItemResult[]): BenchmarkReport {
  type Method = "single" | "vote" | "debate" | "calibrated";
  const n = items.length;
  const acc = (k: Method) => (n ? items.filter((i) => i[k]).length / n : 0);
  const mean = (k: Method) => (n ? Math.round(items.reduce((s, i) => s + i.tokens[k], 0) / n) : 0);
  const col = (k: Method) => items.map((i) => !!i[k]);
  const debateVsVote = pairedComparison(col("debate"), col("vote"));
  const withCal = n > 0 && items.every((i) => i.calibrated !== null);
  const calibratedVsDebate = withCal ? pairedComparison(col("calibrated"), col("debate")) : null;
  const calibratedVsVote = withCal ? pairedComparison(col("calibrated"), col("vote")) : null;
  const debateWins = benchmarkDefault(debateVsVote) === "debate";
  const calibratedWins = !!calibratedVsVote && benchmarkDefault(calibratedVsVote) === "debate";
  return {
    n,
    accuracy: {
      single: acc("single"),
      vote: acc("vote"),
      debate: acc("debate"),
      calibrated: withCal ? acc("calibrated") : null,
    },
    meanTokens: {
      single: mean("single"),
      vote: mean("vote"),
      debate: mean("debate"),
      calibrated: withCal ? mean("calibrated") : null,
    },
    debateVsVote,
    debateVsSingle: pairedComparison(col("debate"), col("single")),
    voteVsSingle: pairedComparison(col("vote"), col("single")),
    calibratedVsVote,
    calibratedVsDebate,
    // The owner's rule: a debate only when one of the styles beats the vote with the interval above zero; the
    // calibrated one becomes the style when it beats the standard one, or when only it beats the vote.
    recommendedDefault: debateWins || calibratedWins ? "debate" : "vote",
    recommendedStyle:
      (calibratedVsDebate && benchmarkDefault(calibratedVsDebate) === "debate") ||
      (calibratedWins && !debateWins)
        ? "calibrated"
        : "standard",
    calibrationItems: 0,
    items,
  };
}
