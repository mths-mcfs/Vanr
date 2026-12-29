// Usage ledger and budget cap contract: reserve atomically across scopes before calling a model,
// then settle (idempotently) at actual cost or release on failure.

export interface Usage {
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Part of `cacheWriteTokens` written to the 1 h cache (costs 2x the input, against 1.25x for 5 min). */
  cacheWrite1hTokens?: number;
  /** `fast`: fast mode (higher price). Any other value but `standard` is charged as `fast`. */
  speed?: string;
  inferenceGeo?: string;
  serviceTier?: string;
  /** Top-level `usage` covers only the executor; ledger writes one line per iteration. */
  iterations?: UsageIteration[];
  /** What the provider says it billed for the whole call (OpenRouter): the ledger charges it, not the list price. */
  reportedCostUsd?: number;
}

export interface UsageIteration extends Omit<Usage, "iterations" | "reportedCostUsd"> {
  type: string;
  model?: string;
}

export type ModelErrorCode =
  | "auth"
  | "rate_limit"
  | "overloaded"
  | "bad_request"
  | "network"
  | "invalid_tool_input"
  | "invalid_response"
  | "fake_failure";

export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly usage?: Usage,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export type UsageSource =
  | "chat"
  | "routine"
  | "assignment"
  | "debate"
  | "search"
  | "memory"
  | "advisor"
  | "issue"
  | "delegation"
  | "wiki"
  | "review"
  | "triage"
  | "recap"
  | "embedding"
  | "other";

export type KeySource = "platform" | "workspace" | "plan";

export interface ModelCall {
  workspaceId: string;
  agentId: string | null;
  userId: string | null;
  runId: string | null;
  channelId?: string | null;
  assignmentId?: string | null;
  /** Recorded on the line only; enforces a cap only if a `sector` scope is passed. */
  sectorId?: string | null;
  source: UsageSource;
  model: string;
  usage: Usage;
  batch?: boolean;
  keySource?: KeySource;
  priceBook?: PriceBook;
  at: Date;
}

export interface UsageLine extends Omit<ModelCall, "usage" | "priceBook"> {
  /** Position in the call (0 without iterations): with the reservation, the key that makes settle idempotent. */
  seq: number;
  iteration: string;
  inputTokens: number;
  cachedTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  speed: string;
  inferenceGeo: string | null;
  serviceTier: string | null;
  costUsd: number;
  priceVersion: string | null;
}

/**
 * Cap scope. `month` counts spend in the UTC calendar month of `at`.
 * The `workspace` scope counts all workspace spend except platform-paid embeddings (`platformEmbedding`).
 */
export interface BudgetScope {
  kind:
    | "agent"
    | "channel"
    | "assignment"
    | "routine_run"
    | "debate"
    | "workspace"
    | "issue_session"
    | "sector";
  id: string;
  limitUsd: number;
  period: "month" | "total";
}

/** A reservation open for longer than this no longer holds the cap (a process died between reserve and write). */
export const RESERVATION_TTL_MS = 30 * 60_000;

export interface Reservation {
  id: string;
  workspaceId: string;
  scopes: readonly BudgetScope[];
  estimateUsd: number;
  at: Date;
  expiresAt: Date;
  sectorId?: string | null;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; scope: BudgetScope; spentUsd: number; reservedUsd: number; limitUsd: number };

export interface UsageLedger {
  /** Atomically reserves `estimateUsd` in every scope or rejects if any would exceed its cap; checks live sector cap/pause. */
  reserve(req: {
    workspaceId: string;
    scopes: readonly BudgetScope[];
    estimateUsd: number;
    at: Date;
    sectorId?: string | null;
  }): Promise<ReserveResult>;
  /** Records actual cost and frees the reservation; idempotent (calling twice writes once). */
  settle(reservation: Reservation, call: ModelCall): Promise<{ costUsd: number }>;
  /** Frees the reservation without recording cost when the call did not happen. */
  release(reservation: Reservation): Promise<void>;
  /** Writes without a reservation and without checking limits (only for un-capped calls like environment plans). */
  record(call: ModelCall, scopes: readonly BudgetScope[]): Promise<{ costUsd: number }>;
  /** Recorded spend in `scope` for the period of `at`, excluding open reservations. */
  spent(scope: BudgetScope, at: Date): Promise<number>;
}

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** Writing to the 5 min cache (1.25x the input) and to the 1 h one (2x). */
  cacheWrite5m: number;
  cacheWrite1h: number;
  longPrompt?: { above: number; price: TokenPrice };
  fast?: number;
  usGeo?: number;
  version?: string;
}

export type TokenPrice = Pick<Price, "input" | "output" | "cacheRead" | "cacheWrite5m" | "cacheWrite1h">;

export interface PriceBook {
  at(model: string, at: Date): Price | null;
}

export interface DatedPrice {
  model: string;
  from: string;
  price: Omit<Price, "version">;
}

export function datedPriceBook(rows: readonly DatedPrice[]): PriceBook {
  const byModel = new Map<string, { from: number; row: DatedPrice }[]>();
  for (const row of rows) {
    const from = Date.parse(`${row.from}T00:00:00Z`);
    if (!Number.isFinite(from)) throw new Error(`datedPriceBook: bad date ${row.from}`);
    const list = byModel.get(row.model) ?? [];
    list.push({ from, row });
    byModel.set(row.model, list);
  }
  for (const list of byModel.values()) list.sort((a, b) => a.from - b.from);
  return {
    at(model, at) {
      const list = byModel.get(model);
      if (!list) return null;
      let hit: DatedPrice | null = null;
      for (const r of list) if (r.from <= at.getTime()) hit = r.row;
      return hit && { ...hit.price, version: `${hit.model}@${hit.from}` };
    },
  };
}

type Tokens = Pick<UsageIteration, "inputTokens" | "cachedTokens" | "cacheWriteTokens" | "outputTokens"> & {
  cacheWrite1hTokens?: number;
};

function tokenCost(price: Price, t: Tokens, mult: number): number {
  const prompt = t.inputTokens + t.cachedTokens + t.cacheWriteTokens;
  const p: TokenPrice = price.longPrompt && prompt > price.longPrompt.above ? price.longPrompt.price : price;
  const write1h = Math.min(t.cacheWrite1hTokens ?? 0, t.cacheWriteTokens);
  const usd =
    t.inputTokens * p.input +
    (t.cacheWriteTokens - write1h) * p.cacheWrite5m +
    write1h * p.cacheWrite1h +
    t.cachedTokens * p.cacheRead +
    t.outputTokens * p.output;
  return (mult * usd) / 1_000_000;
}

function multiplier(price: Price, call: Pick<ModelCall, "usage" | "batch">): number {
  let m = call.batch ? 0.5 : 1;
  // An unknown speed is charged as the dearest known mode (fast), so the budget errs upward, never down.
  const speed = call.usage.speed ?? "standard";
  if (speed !== "standard") m *= price.fast ?? 1;
  if (call.usage.inferenceGeo === "us") m *= price.usGeo ?? 1;
  return m;
}

/** One line per iteration; unpriced lines receive any leftover `ceilingUsd` once. */
export function usageLines(book: PriceBook, call: ModelCall, ceilingUsd?: number): UsageLine[] {
  const { usage, priceBook, ...rest } = call;
  const effectiveBook = priceBook ?? book;
  const parts: (UsageIteration & { model: string })[] = usage.iterations?.length
    ? usage.iterations.map((it) => ({ ...it, model: it.model ?? call.model }))
    : [{ ...usage, type: "message", model: call.model }];
  const free = call.keySource === "plan";
  const reported = usage.iterations?.length ? undefined : usage.reportedCostUsd;
  const lines = parts.map((part, seq): UsageLine => {
    const detail = { ...usage, ...part };
    const price = effectiveBook.at(part.model, call.at);
    if (!price && !free && ceilingUsd === undefined)
      throw new ModelError("bad_request", `No price for the model ${part.model}`);
    return {
      ...rest,
      model: part.model,
      source: part.type === "advisor_message" ? "advisor" : call.source,
      seq,
      iteration: part.type,
      inputTokens: part.inputTokens,
      cachedTokens: part.cachedTokens,
      cacheWrite5mTokens:
        part.cacheWriteTokens - Math.min(part.cacheWrite1hTokens ?? 0, part.cacheWriteTokens),
      cacheWrite1hTokens: Math.min(part.cacheWrite1hTokens ?? 0, part.cacheWriteTokens),
      outputTokens: part.outputTokens,
      speed: detail.speed ?? "standard",
      inferenceGeo: detail.inferenceGeo ?? null,
      serviceTier: detail.serviceTier ?? null,
      costUsd: free
        ? 0
        : (reported ??
          (price ? tokenCost(price, part, multiplier(price, { usage: detail, batch: call.batch })) : 0)),
      priceVersion: reported === undefined ? (price?.version ?? null) : `${part.model}@provider`,
    };
  });
  const unpriced = lines.find((l) => !free && reported === undefined && !effectiveBook.at(l.model, call.at));
  if (unpriced)
    unpriced.costUsd = Math.max(0, (ceilingUsd ?? 0) - lines.reduce((sum, l) => sum + l.costUsd, 0));
  return lines;
}

export function costUsd(
  book: PriceBook,
  call: Pick<ModelCall, "model" | "usage" | "batch" | "at" | "keySource" | "priceBook">,
  ceilingUsd?: number,
): number {
  const lines = usageLines(
    book,
    { ...call, workspaceId: "", agentId: null, userId: null, runId: null, source: "other" },
    ceilingUsd,
  );
  return lines.reduce((sum, l) => sum + l.costUsd, 0);
}

export function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Worst-case cap using UTF-8 bytes as prompt-token upper bound and 5m cache writes. */
export function estimateUsd(
  book: PriceBook,
  req: { model: string; promptBytes: number; maxTokens: number; at: Date; speed?: "fast" },
): number {
  return costUsd(book, {
    model: req.model,
    at: req.at,
    usage: {
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: Math.max(0, Math.ceil(req.promptBytes)),
      outputTokens: req.maxTokens,
      inferenceGeo: "us",
      ...(req.speed ? { speed: req.speed } : {}),
    },
  });
}

export function periodStart(scope: BudgetScope, at: Date): Date | null {
  return scope.period === "month" ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)) : null;
}

export function periodKey(scope: Pick<BudgetScope, "period">, at: Date): string {
  return scope.period === "month"
    ? `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`
    : "total";
}

const scopeKey = (s: BudgetScope) => `${s.kind}:${s.id}`;

/** Matches `embedding` or legacy user-less `search` rows paid by the platform. */
export const platformEmbedding = (line: Pick<UsageLine, "source" | "userId">) =>
  line.source === "embedding" || (line.source === "search" && line.userId === null);

export function memoryLedger(book: PriceBook): UsageLedger & { lines: UsageLine[] } {
  const lines: (UsageLine & { scopes: readonly BudgetScope[] })[] = [];
  const open = new Map<string, Reservation>();
  const settled = new Set<string>();
  let seq = 0;

  const counts = (scope: BudgetScope, l: (typeof lines)[number]) =>
    scope.kind === "workspace"
      ? l.workspaceId === scope.id && !platformEmbedding(l)
      : l.scopes.some((s) => scopeKey(s) === scopeKey(scope));
  const spentIn = (scope: BudgetScope, at: Date) => {
    return lines
      .filter((l) => counts(scope, l) && periodKey(scope, l.at) === periodKey(scope, at))
      .reduce((sum, l) => sum + l.costUsd, 0);
  };
  const reservedIn = (scope: BudgetScope, at: Date) => {
    let sum = 0;
    for (const r of open.values())
      if (
        r.scopes.some((s) => scopeKey(s) === scopeKey(scope)) &&
        periodKey(scope, r.at) === periodKey(scope, at) &&
        r.expiresAt > at
      )
        sum += r.estimateUsd;
    return sum;
  };
  const write = (call: ModelCall, scopes: readonly BudgetScope[], ceilingUsd?: number) => {
    const out = usageLines(book, call, ceilingUsd);
    for (const l of out) lines.push({ ...l, scopes });
    return out.reduce((sum, l) => sum + l.costUsd, 0);
  };

  return {
    lines,
    // No await between reading and reserving: on the event loop that is already atomic.
    async reserve({ workspaceId, scopes, estimateUsd, at, sectorId }) {
      for (const scope of scopes) {
        const spentUsd = spentIn(scope, at);
        const reservedUsd = reservedIn(scope, at);
        if (spentUsd + reservedUsd + estimateUsd > scope.limitUsd)
          return { ok: false, scope, spentUsd, reservedUsd, limitUsd: scope.limitUsd };
      }
      const reservation: Reservation = {
        id: `res_${++seq}`,
        workspaceId,
        scopes,
        estimateUsd,
        at,
        expiresAt: new Date(at.getTime() + RESERVATION_TTL_MS),
        sectorId: sectorId ?? null,
      };
      open.set(reservation.id, reservation);
      return { ok: true, reservation };
    },
    async settle(reservation, call) {
      if (settled.has(reservation.id))
        return { costUsd: costUsd(call.priceBook ?? book, call, reservation.estimateUsd) };
      settled.add(reservation.id);
      open.delete(reservation.id);
      return { costUsd: write(call, reservation.scopes, reservation.estimateUsd) };
    },
    async release(reservation) {
      open.delete(reservation.id);
    },
    async record(call, scopes) {
      return { costUsd: write(call, scopes) };
    },
    async spent(scope, at) {
      return spentIn(scope, at);
    },
  };
}
