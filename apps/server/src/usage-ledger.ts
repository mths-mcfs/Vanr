// Usage ledger in Postgres. It passes the same `ledgerContract` as the in-memory reference,
// on PGlite and on a real Postgres.
//
// The cap's atomicity comes from the counter row: `reserve` locks (`FOR UPDATE`) the counter of each
// scope, in key order to avoid deadlocks, adds spent + open reservations and only then records the
// reservation. Parallel reservations of the same scope go through one at a time.
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  type BudgetScope,
  type ModelCall,
  type PriceBook,
  periodKey,
  periodStart,
  platformEmbedding,
  RESERVATION_TTL_MS,
  type Reservation,
  type UsageLedger,
  usageLines,
} from "@vanr/engine/usage";
import { and, eq, gt, gte, lt, sql } from "drizzle-orm";

const {
  usageLines: lines,
  usageReservations,
  usageReservationScopes,
  budgetCounters,
  runs,
  sectors,
  workspaces,
} = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const toMicros = (amountUsd: number) => Math.round(amountUsd * 1_000_000);

/**
 * An estimate in micros, rounded up: a fraction of a micro costs a whole one, but a decimal amount the float only
 * misses by its last bits (4.03 * 1e6 = 4030000.0000000005) stays the micro it means.
 */
export function estimateMicros(usd: number): number {
  const micros = usd * 1_000_000;
  const near = Math.round(micros);
  return Math.abs(micros - near) <= Math.abs(micros) * Number.EPSILON * 4 ? near : Math.ceil(micros);
}

/**
 * Bounds of what enters the ledger. One reservation or call above $10,000, or above 100 million tokens in
 * one field, is a bug or an attack, not usage; a negative or non-finite value would lower the spending (a
 * negative reservation frees room under the cap). Both are rejected before touching the database. A cap only
 * has to be a finite number of at least 0.
 */
export const LEDGER_LIMITS = { maxUsd: 10_000, maxTokens: 100_000_000 } as const;

const TOKEN_FIELDS = [
  "inputTokens",
  "cachedTokens",
  "cacheWrite5mTokens",
  "cacheWrite1hTokens",
  "outputTokens",
] as const;

function assertUsd(name: string, value: number) {
  if (!Number.isFinite(value) || value < 0 || value > LEDGER_LIMITS.maxUsd)
    throw new RangeError(`${name} must be a number between 0 and ${LEDGER_LIMITS.maxUsd} (got ${value})`);
}

/** The call's lines, rejected when a count or a cost is negative, non-finite, fractional or absurd. */
function checkedLines(book: PriceBook, call: ModelCall, ceilingUsd?: number) {
  const out = usageLines(book, call, ceilingUsd);
  for (const line of out) {
    for (const field of TOKEN_FIELDS) {
      const n = line[field];
      if (!Number.isSafeInteger(n) || n < 0 || n > LEDGER_LIMITS.maxTokens)
        throw new RangeError(
          `${field} must be a whole number between 0 and ${LEDGER_LIMITS.maxTokens} (got ${n})`,
        );
    }
    assertUsd("costUsd", line.costUsd);
  }
  return out;
}
const scopeKey = (s: Pick<BudgetScope, "kind" | "id">) => `${s.kind}:${s.id}`;

/**
 * Spending of a scope before the period's counter existed. Only read when the counter is born, before
 * any new row goes into it (`settle` locks the counters before recording the rows).
 *   Agent in the month: `runs.cost_usd` (the ledger was born in the middle of the month).
 *   Channel in the month: the channel's ledger rows in the month (spending from before the cap, or from before this code).
 */
async function legacySpent(tx: Tx, scope: BudgetScope, at: Date): Promise<number> {
  if (scope.period !== "month" || (scope.kind !== "agent" && scope.kind !== "channel")) return 0;
  const from = periodStart(scope, at) as Date;
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  if (scope.kind === "channel") {
    const [row] = await tx
      .select({ cost: sql<number | string | null>`sum(${lines.costMicros})` })
      .from(lines)
      .where(and(eq(lines.channelId, scope.id), gte(lines.at, from), lt(lines.at, to)));
    return Number(row?.cost ?? 0) / 1_000_000;
  }
  const [row] = await tx
    .select({ cost: sql<number | string | null>`sum(${runs.costUsd})` })
    .from(runs)
    .where(and(eq(runs.agentId, scope.id), gte(runs.createdAt, from), lt(runs.createdAt, to)));
  return Number(row?.cost ?? 0);
}

/**
 * Unledgered legacy runs' cost in the scope's period, in micros. Literal predicates match
 * `runs_unledgered_cost_idx` (`WHERE cost_usd <> 0 AND usage_line_count = 0`) so Postgres plans an index-only scan
 * while preserving negative legacy adjustments.
 */
async function unledgeredRunsMicros(tx: Tx | Db, scope: BudgetScope, at: Date): Promise<number> {
  const from = periodStart(scope, at) ?? new Date(0);
  const to =
    scope.period === "month" ? new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1)) : null;
  const start = from.toISOString();
  const end = (to ?? new Date("9999-12-31T00:00:00Z")).toISOString();
  const [row] = await tx
    .select({
      runs: sql<number | string | null>`sum(${runs.costUsd})`,
    })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, scope.id),
        sql`${runs.createdAt} >= ${start}::timestamptz`,
        sql`${runs.createdAt} < ${end}::timestamptz`,
        sql`${runs.costUsd} <> 0`,
        sql`${runs.usageLineCount} = 0`,
      ),
    );
  return toMicros(Number(row?.runs ?? 0));
}

/**
 * What the workspace scope counts, in micros: the authoritative `workspace:<id>` counter (maintained by the
 * `usage_lines` triggers, excluding platform embeddings) plus any unledgered legacy runs (`cost_usd <> 0 AND
 * usage_line_count = 0`) in the period.
 */
export async function workspaceSpent(tx: Tx | Db, scope: BudgetScope, at: Date): Promise<number> {
  const from = periodStart(scope, at) ?? new Date(0);
  const to =
    scope.period === "month" ? new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1)) : null;
  // One statement, so one snapshot: a run whose rows a settle commits meanwhile counts by its counter (with
  // usage_line_count > 0) or by its legacy cost, never by both or neither. Bound as text: the postgres driver
  // takes no Date in a raw template.
  const start = from.toISOString();
  const end = (to ?? new Date("9999-12-31T00:00:00Z")).toISOString();
  const key = scopeKey(scope);
  const period = periodKey(scope, at);
  const linesQuery =
    scope.period === "month"
      ? sql<number | string | null>`(
          select c.spent_micros from budget_counters c
          where c.scope = ${key} and c.period = ${period})`
      : sql<number | string | null>`(
          select sum(c.spent_micros) from budget_counters c
          where c.scope = ${key} and c.period <> 'total')`;
  const [row] = await tx
    .select({
      lines: linesQuery,
      runs: sql<number | string | null>`(
        select sum(r.cost_usd) from runs r
        where r.workspace_id = ${scope.id} and r.created_at >= ${start}::timestamptz and r.created_at < ${end}::timestamptz
          and r.cost_usd <> 0 and r.usage_line_count = 0)`,
    })
    .from(sql`(select 1) as one`);
  return Number(row?.lines ?? 0) + toMicros(Number(row?.runs ?? 0));
}

/**
 * A sector's spend in the month of `at`, in micros, read in O(1) from the authoritative `sector:<id>` counter
 * (maintained by the `usage_lines` trigger regardless of whether a cap was active when the line was written).
 */
async function sectorSpent(tx: Tx | Db, sectorId: string, at: Date): Promise<number> {
  const [row] = await tx
    .select({ spent: budgetCounters.spentMicros })
    .from(budgetCounters)
    .where(
      and(
        eq(budgetCounters.scope, `sector:${sectorId}`),
        eq(budgetCounters.period, periodKey({ period: "month" }, at)),
      ),
    );
  return row?.spent ?? 0;
}

/**
 * A sector's month in one statement, so one snapshot: spent and still reserved, in micros. A sector's holds count
 * whatever month they were opened in: one opened before midnight on the 31st settles in the new month.
 */
export async function sectorMonth(
  db: Db,
  sectorId: string,
  at: Date,
): Promise<{ spent: number; reserved: number }> {
  const scope = `sector:${sectorId}`;
  const period = periodKey({ period: "month" }, at);
  const [row] = await db
    .select({
      spent: sql<number | string | null>`(
        select c.spent_micros from budget_counters c
        where c.scope = ${scope} and c.period = ${period})`,
      reserved: sql<number | string | null>`(
        select sum(r.estimate_micros) from usage_reservation_scopes s
        join usage_reservations r on r.id = s.reservation_id
        where s.scope = ${scope} and r.status = 'open' and r.expires_at > ${at.toISOString()}::timestamptz)`,
    })
    .from(sql`(select 1) as one`);
  return { spent: Number(row?.spent ?? 0), reserved: Number(row?.reserved ?? 0) };
}

/** What the scope's reservations still open at `at` hold in its period (a sector's: in any), in micros. */
export async function reservedMicros(
  tx: Tx | Db,
  scope: Pick<BudgetScope, "kind" | "id" | "period">,
  at: Date,
): Promise<number> {
  const [open] = await tx
    .select({ sum: sql<number | string | null>`sum(${usageReservations.estimateMicros})` })
    .from(usageReservationScopes)
    .innerJoin(usageReservations, eq(usageReservations.id, usageReservationScopes.reservationId))
    .where(
      and(
        eq(usageReservationScopes.scope, scopeKey(scope)),
        scope.kind === "sector" ? undefined : eq(usageReservationScopes.period, periodKey(scope, at)),
        eq(usageReservations.status, "open"),
        gt(usageReservations.expiresAt, at),
      ),
    );
  return Number(open?.sum ?? 0);
}

/** Counter of the scope in the period, locked until the end of the transaction; born with the legacy spending. */
async function lockCounter(tx: Tx, workspaceId: string, scope: BudgetScope, at: Date): Promise<number> {
  const key = { scope: scopeKey(scope), period: periodKey(scope, at) };
  const where = and(eq(budgetCounters.scope, key.scope), eq(budgetCounters.period, key.period));
  const select = () => tx.select().from(budgetCounters).where(where).for("update");
  let [row] = await select();
  if (!row) {
    const seed = toMicros(await legacySpent(tx, scope, at));
    // Two transactions can get here together: the second waits for the first on the conflict and does not write.
    await tx
      .insert(budgetCounters)
      .values({ ...key, workspaceId, spentMicros: seed })
      .onConflictDoNothing();
    [row] = await select();
  }
  return row?.spentMicros ?? 0;
}

/** Binary UTF-8 comparison matching PostgreSQL `COLLATE "C"` so app and triggers lock keys in identical order. */
const compareUtf8 = (a: string, b: string) =>
  a === b ? 0 : Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

const counterKey = (s: BudgetScope, at?: Date) => `${scopeKey(s)}\0${at ? periodKey(s, at) : s.period}`;

/** All scopes sorted in `COLLATE "C"` order by `(scope, period)`, preserving duplicate keys (e.g. tighter caps). */
const sortByKey = (scopes: readonly BudgetScope[], at?: Date) =>
  [...scopes].sort((a, b) => {
    const k = compareUtf8(scopeKey(a), scopeKey(b));
    if (k !== 0) return k;
    return compareUtf8(at ? periodKey(a, at) : a.period, at ? periodKey(b, at) : b.period);
  });

/** Distinct `(scope, period)` entries in `COLLATE "C"` order, for locking and incrementing each counter once. */
const uniqueByKey = (scopes: readonly BudgetScope[], at?: Date) => {
  const seen = new Set<string>();
  const unique: BudgetScope[] = [];
  for (const s of sortByKey(scopes, at)) {
    const k = counterKey(s, at);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(s);
  }
  return unique;
};

/**
 * The one sector a call is for: the call's own, the reservation's, or the one its sector scope names. Two different
 * ones are a caller's bug: the line would count for one sector and the cap hold for another.
 */
function oneSector(scopes: readonly BudgetScope[], ...given: (string | null | undefined)[]): string | null {
  const named = [...given, ...scopes.filter((s) => s.kind === "sector").map((s) => s.id)];
  const ids = [...new Set(named.filter((id): id is string => !!id))];
  if (ids.length > 1) throw new RangeError(`one call goes to one sector (got ${ids.join(", ")})`);
  return ids[0] ?? null;
}

/**
 * The scopes a reservation holds: the call's, plus its sector even with the cap off, so a delete sees the call in
 * flight and a cap set meanwhile counts it.
 */
function heldScopes(scopes: readonly BudgetScope[], sectorId: string | null): readonly BudgetScope[] {
  if (!sectorId || scopes.some((s) => s.kind === "sector")) return scopes;
  return [...scopes, { kind: "sector", id: sectorId, limitUsd: 0, period: "month" }];
}

/**
 * All counters a settle/record write locks in `byKey` order before `writeLines`: the call's scopes, its sector
 * (capped or not), and `workspace:<id>` whenever any line counts toward workspace spend. Locking them upfront in
 * key order ensures the `usage_lines` trigger updates already-locked rows and never deadlocks with reservations.
 */
function writeLockScopes(
  scopes: readonly BudgetScope[],
  workspaceId: string,
  sectorId: string | null,
  billableToWorkspace: boolean,
): readonly BudgetScope[] {
  const out: BudgetScope[] = [...heldScopes(scopes, sectorId)];
  if (billableToWorkspace) out.push({ kind: "workspace", id: workspaceId, limitUsd: 0, period: "month" });
  return out;
}

/**
 * Acquires Level 1 (`workspaces FOR KEY SHARE`) in `COLLATE "C"` order, matching FK checks on `runs` and
 * `usage_lines` so `DELETE FROM workspaces` never deadlocks with ledger transactions.
 */
async function lockWorkspaces(tx: Tx, workspaceIds: readonly string[]) {
  const ids = [...new Set(workspaceIds)].sort(compareUtf8);
  for (const id of ids) {
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id)).for("key share");
  }
}

/**
 * Acquires Level 2 (`ws-ledger:<workspace_id>` advisory lock) in `COLLATE "C"` order, matching the `runs` and
 * `usage_lines` statement triggers so multi-statement upserts, direct SQL writes, and ledger ops never deadlock.
 */
async function lockWorkspaceAdvisories(tx: Tx, workspaceIds: readonly string[]) {
  const ids = [...new Set(workspaceIds)].sort(compareUtf8);
  for (const id of ids) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ws-ledger:${id}`}, 0))`);
  }
}

/**
 * The sector's row, locked before any counter (`FOR NO KEY UPDATE`): the sector's reservations go one at a time
 * whatever month they count in, a delete (`FOR UPDATE`) waits for one in flight and then sees it open, and a pause
 * or a new cap committed first is what the reservation reads. A settle's line only takes `FOR KEY SHARE` on the row,
 * which this lock lets through. A sector that doesn't exist reserves nothing.
 */
async function lockSector(tx: Tx, workspaceId: string, sectorId: string) {
  const [row] = await tx
    .select({ status: sectors.status, archivedAt: sectors.archivedAt, cap: sectors.budgetPerMonthUsd })
    .from(sectors)
    .where(and(eq(sectors.id, sectorId), eq(sectors.workspaceId, workspaceId)))
    .for("no key update");
  if (!row) throw new RangeError(`no sector ${sectorId} in workspace ${workspaceId}`);
  return { stopped: row.status === "paused" || row.archivedAt !== null, cap: row.cap };
}

/**
 * Locks (and creates, with the seed) the counters before recording the call's rows: the channel's seed
 * reads the ledger, and a counter born after the rows would count the same call twice.
 */
async function lockCounters(tx: Tx, workspaceId: string, scopes: readonly BudgetScope[], at: Date) {
  for (const scope of uniqueByKey(scopes, at)) await lockCounter(tx, workspaceId, scope, at);
}

async function addSpent(
  tx: Tx,
  workspaceId: string,
  scopes: readonly BudgetScope[],
  at: Date,
  micros: number,
) {
  if (micros === 0) return;
  // `workspace:<id>` and `sector:<id>` counters are maintained atomically by the `usage_lines` triggers.
  const manual = uniqueByKey(
    scopes.filter((s) => s.kind !== "workspace" && s.kind !== "sector"),
    at,
  );
  for (const scope of manual) {
    await lockCounter(tx, workspaceId, scope, at);
    await tx
      .update(budgetCounters)
      .set({ spentMicros: sql`${budgetCounters.spentMicros} + ${micros}` })
      .where(and(eq(budgetCounters.scope, scopeKey(scope)), eq(budgetCounters.period, periodKey(scope, at))));
  }
}

async function writeLines(
  tx: Tx,
  out: ReturnType<typeof checkedLines>,
  reservation: Reservation | null,
  sectorId: string | null,
): Promise<number> {
  if (out.length === 0) return 0;
  const inserted = await tx
    .insert(lines)
    .values(
      out.map((l) => ({
        id: newId("use"),
        workspaceId: l.workspaceId,
        agentId: l.agentId,
        userId: l.userId,
        channelId: l.channelId ?? null,
        assignmentId: l.assignmentId ?? null,
        runId: l.runId,
        reservationId: reservation?.id ?? null,
        seq: l.seq,
        source: l.source,
        iteration: l.iteration,
        model: l.model,
        inputTokens: l.inputTokens,
        cachedTokens: l.cachedTokens,
        cacheWrite5mTokens: l.cacheWrite5mTokens,
        cacheWrite1hTokens: l.cacheWrite1hTokens,
        outputTokens: l.outputTokens,
        batch: !!l.batch,
        speed: l.speed,
        inferenceGeo: l.inferenceGeo,
        serviceTier: l.serviceTier,
        keySource: l.keySource ?? "platform",
        costMicros: toMicros(l.costUsd),
        priceVersion: l.priceVersion,
        at: l.at,
        sectorId,
      })),
    )
    .onConflictDoNothing()
    .returning({ cost: lines.costMicros });
  return inserted.reduce((sum, r) => sum + r.cost, 0);
}

export function postgresLedger(db: Db, book: PriceBook): UsageLedger {
  return {
    async reserve({ workspaceId, scopes: asked, estimateUsd, at, sectorId: given }) {
      assertUsd("estimateUsd", estimateUsd);
      for (const { limitUsd } of asked)
        if (!Number.isFinite(limitUsd) || limitUsd < 0)
          throw new RangeError(`limitUsd must be a finite number of at least 0 (got ${limitUsd})`);
      const estimate = estimateMicros(estimateUsd);
      const sectorId = oneSector(asked, given);
      return db.transaction(async (tx) => {
        // Level 1: parent entity rows (workspaces FOR KEY SHARE, then sectors FOR NO KEY UPDATE).
        await lockWorkspaces(tx, [workspaceId]);
        let scopes = asked;
        if (sectorId) {
          // The sector's cap is the one saved now, not the caller's copy: a cap lowered or set meanwhile holds.
          const live = await lockSector(tx, workspaceId, sectorId);
          const cap: BudgetScope = { kind: "sector", id: sectorId, limitUsd: live.cap ?? 0, period: "month" };
          scopes = [...asked.filter((s) => s.kind !== "sector"), ...(live.cap === null ? [] : [cap])];
          if (live.stopped) {
            const [spent, reserved] = [
              await sectorSpent(tx, sectorId, at),
              await reservedMicros(tx, cap, at),
            ];
            return {
              ok: false as const,
              scope: { ...cap, limitUsd: 0 },
              spentUsd: spent / 1e6,
              reservedUsd: reserved / 1e6,
              limitUsd: 0,
            };
          }
        }
        // Level 2: per-workspace ledger advisory lock before touching budget_counters.
        await lockWorkspaceAdvisories(tx, [workspaceId]);
        // Level 3: lock every distinct counter once in COLLATE "C" order, then check every requested scope
        // (preserving tighter limits when a caller passes duplicate `(scope, period)` entries).
        const locked = new Map<string, number>();
        for (const scope of uniqueByKey(scopes, at)) {
          locked.set(counterKey(scope, at), await lockCounter(tx, workspaceId, scope, at));
        }
        const spentByKey = new Map<string, number>();
        const reservedByKey = new Map<string, number>();
        for (const scope of sortByKey(scopes, at)) {
          const k = counterKey(scope, at);
          let spent = spentByKey.get(k);
          if (spent === undefined) {
            const counted = locked.get(k) ?? 0;
            spent =
              scope.kind === "workspace"
                ? scope.period === "month"
                  ? counted + (await unledgeredRunsMicros(tx, scope, at))
                  : await workspaceSpent(tx, scope, at)
                : counted;
            spentByKey.set(k, spent);
          }
          let reserved = reservedByKey.get(k);
          if (reserved === undefined) {
            reserved = await reservedMicros(tx, scope, at);
            reservedByKey.set(k, reserved);
          }
          if (spent + reserved + estimate > toMicros(scope.limitUsd))
            return {
              ok: false as const,
              scope,
              spentUsd: spent / 1_000_000,
              reservedUsd: reserved / 1_000_000,
              limitUsd: scope.limitUsd,
            };
        }
        const reservation: Reservation = {
          id: newId("res"),
          workspaceId,
          scopes,
          estimateUsd,
          at,
          expiresAt: new Date(at.getTime() + RESERVATION_TTL_MS),
          sectorId,
        };
        await tx.insert(usageReservations).values({
          id: reservation.id,
          workspaceId,
          estimateMicros: estimate,
          scopes: scopes.map((s) => ({ ...s })),
          at,
          expiresAt: reservation.expiresAt,
        });
        // The sector's link, capped or not: a delete sees the call in flight, and a cap set meanwhile counts it.
        const held = heldScopes(scopes, sectorId);
        if (held.length)
          await tx
            .insert(usageReservationScopes)
            .values(
              held.map((s) => ({
                reservationId: reservation.id,
                scope: scopeKey(s),
                period: periodKey(s, at),
              })),
            )
            .onConflictDoNothing();
        return { ok: true as const, reservation };
      });
    },

    async settle(reservation, call) {
      const out = checkedLines(book, call, reservation.estimateUsd);
      const sectorId = oneSector(reservation.scopes, call.sectorId, reservation.sectorId);
      const billableToWorkspace = out.some((l) => !platformEmbedding(l) && toMicros(l.costUsd) > 0);
      const scopes = writeLockScopes(reservation.scopes, call.workspaceId, sectorId, billableToWorkspace);
      return db.transaction(async (tx) => {
        const wsIds = [reservation.workspaceId, call.workspaceId];
        await lockWorkspaces(tx, wsIds);
        await lockWorkspaceAdvisories(tx, wsIds);
        const [claimed] = await tx
          .update(usageReservations)
          .set({ status: "settled" })
          .where(and(eq(usageReservations.id, reservation.id), eq(usageReservations.status, "open")))
          .returning({ id: usageReservations.id });
        // What the lines hold (each rounded to the micro), so the run's total matches the ledger's.
        const cost = out.reduce((sum, l) => sum + toMicros(l.costUsd), 0) / 1_000_000;
        // Already recorded (or released): repeating does not record again.
        if (!claimed) return { costUsd: cost };
        await lockCounters(tx, reservation.workspaceId, scopes, call.at);
        const micros = await writeLines(tx, out, reservation, sectorId);
        await addSpent(tx, reservation.workspaceId, scopes, call.at, micros);
        return { costUsd: cost };
      });
    },

    async release(reservation) {
      await db
        .update(usageReservations)
        .set({ status: "released" })
        .where(and(eq(usageReservations.id, reservation.id), eq(usageReservations.status, "open")));
    },

    async record(call, capScopes) {
      const out = checkedLines(book, call);
      const sectorId = oneSector(capScopes, call.sectorId);
      const billableToWorkspace = out.some((l) => !platformEmbedding(l) && toMicros(l.costUsd) > 0);
      const scopes = writeLockScopes(capScopes, call.workspaceId, sectorId, billableToWorkspace);
      return db.transaction(async (tx) => {
        await lockWorkspaces(tx, [call.workspaceId]);
        await lockWorkspaceAdvisories(tx, [call.workspaceId]);
        await lockCounters(tx, call.workspaceId, scopes, call.at);
        const micros = await writeLines(tx, out, null, sectorId);
        await addSpent(tx, call.workspaceId, scopes, call.at, micros);
        return { costUsd: micros / 1_000_000 };
      });
    },

    async spent(scope, at) {
      if (scope.kind === "workspace") return (await workspaceSpent(db, scope, at)) / 1_000_000;
      if (scope.kind === "sector") return (await sectorSpent(db, scope.id, at)) / 1_000_000;
      const [row] = await db
        .select({ spent: budgetCounters.spentMicros })
        .from(budgetCounters)
        .where(
          and(eq(budgetCounters.scope, scopeKey(scope)), eq(budgetCounters.period, periodKey(scope, at))),
        );
      if (row) return row.spent / 1_000_000;
      return db.transaction((tx) => legacySpent(tx, scope, at));
    },
  };
}

/** Reservations recorded or released more than a day ago serve no purpose anymore: drop them. */
export async function purgeReservations(db: Db, now: Date): Promise<void> {
  const before = new Date(now.getTime() - 24 * 60 * 60_000);
  await db.delete(usageReservations).where(lt(usageReservations.expiresAt, before));
}
