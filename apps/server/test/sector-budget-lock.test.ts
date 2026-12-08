// A sector's monthly cap under concurrent reservations on a real Postgres. What keeps two reservations from
// spending the same room is the sector counter's row lock (`budget_counters`, `FOR UPDATE`): the second
// reservation waits for the first to commit before it adds up the spend and the open reservations.
//
// The "forced" test doesn't count on the scheduler: the database double (lock-double.ts) holds the first
// transaction right after it read the open reservations, with the counter locked, until the second is seen
// waiting on that lock or past the same read. With VANR_TEST_DROP_LOCKS=1 the double leaves `FOR UPDATE` out,
// both read an empty sector and both pass: the test then fails with LOCK_OUTCOME_MISMATCH(sector-budget), which
// proves it catches a missing lock. The second forced test does the same for deleting a sector while its first
// reservation is in flight: the reservation share-locks the sector's row, the delete waits for it and then sees it
// open (LOCK_OUTCOME_MISMATCH(sector-delete) without the locks). The third holds a December reservation and starts
// a January one, whose counter row is another: only the sector's row lock orders them (LOCK_OUTCOME_MISMATCH(sector-month)). These run only where VANR_TEST_POSTGRES_URL points
// to a throwaway Postgres.
import { describe, expect, test } from "bun:test";
import { type Db, openDb, schema } from "@vanr/engine/db";
import type { BudgetScope, ModelCall } from "@vanr/engine/usage";
import { CONTRACT_PRICES } from "@vanr/engine/usage-contract";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { pgCode } from "../src/db-errors";
import { HttpError } from "../src/http";
import { deleteSector, sectorBudget } from "../src/sectors";
import { postgresLedger, reservedMicros } from "../src/usage-ledger";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

const at = new Date("2026-12-07T12:00:00Z");
const WS = "ws_sector_lock";

/** A database of its own with one workspace and one sector capped at `limitUsd`. */
async function withSector(
  prefix: string,
  limitUsd: number,
  run: (db: Db, scope: BudgetScope, admin: postgres.Sql) => Promise<void>,
) {
  const url = await testDatabaseUrl(prefix);
  const opened = await openDb({ kind: "postgres", url });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const sectorId = `sec_${prefix}`;
    await opened.db.insert(schema.workspaces).values({ id: WS, name: "Workspace" });
    await opened.db
      .insert(schema.sectors)
      .values({ id: sectorId, workspaceId: WS, name: "Sales", slug: "sales", budgetPerMonthUsd: limitUsd });
    await run(opened.db, { kind: "sector", id: sectorId, limitUsd, period: "month" }, admin);
  } finally {
    await admin.end({ timeout: 5 });
    await opened.close();
  }
}

const usd = (n: number, sectorId: string): ModelCall => ({
  workspaceId: WS,
  agentId: null,
  userId: null,
  runId: null,
  sectorId,
  source: "chat",
  model: "m",
  usage: { inputTokens: n * 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
  at,
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("sector budget on Postgres"), () => {
  test("20 reservations of $1 at once under a $10 cap: 10 pass, and the counter matches the ledger", async () => {
    await withSector("sbl_par", 10, async (db, scope) => {
      const ledger = postgresLedger(db, CONTRACT_PRICES);
      // The counter is born inside the race: the first reservations create it together.
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          ledger.reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 1, at }),
        ),
      );
      const passed = results.flatMap((r) => (r.ok ? [r.reservation] : []));
      expect(passed).toHaveLength(10);
      expect(await reservedMicros(db, scope, at)).toBe(10_000_000);
      await Promise.all(passed.map((r) => ledger.settle(r, usd(1, scope.id))));
      const [lines] = await db
        .select({ sum: sql<string>`sum(${schema.usageLines.costMicros})` })
        .from(schema.usageLines)
        .where(eq(schema.usageLines.sectorId, scope.id));
      const [counter] = await db
        .select({ spent: schema.budgetCounters.spentMicros })
        .from(schema.budgetCounters)
        .where(
          and(
            eq(schema.budgetCounters.scope, `sector:${scope.id}`),
            eq(schema.budgetCounters.period, "2026-12"),
          ),
        );
      expect(Number(lines?.sum)).toBe(10_000_000);
      expect(counter?.spent).toBe(10_000_000);
      expect(await reservedMicros(db, scope, at)).toBe(0);
      const more = await ledger.reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 0.01, at });
      expect(more).toMatchObject({ ok: false, spentUsd: 10, reservedUsd: 0 });
    });
  }, 30_000);

  test("forced: a second sector reservation waits on the counter's lock, so $6 + $6 under $10 passes once", async () => {
    await withSector("sbl_forced", 10, async (db, scope, admin) => {
      // The month's counter exists already: the lock to wait on is its row.
      await db.insert(schema.budgetCounters).values({
        scope: `sector:${scope.id}`,
        period: "2026-12",
        workspaceId: WS,
        spentMicros: 0,
      });
      const run = await forcedPair(
        admin,
        "sector-budget",
        "select",
        (_side, hooks) =>
          postgresLedger(instrumented(db, hooks), CONTRACT_PRICES).reserve({
            workspaceId: WS,
            scopes: [scope],
            estimateUsd: 6,
            at,
          }),
        // A holds right after reading the open reservations, with the counter locked and nothing reserved yet.
        { match: "usage_reservation_scopes" },
      );
      outcome("sector-budget", [run.a.ok, run.b.ok], [true, false]);
      outcome("sector-budget", await reservedMicros(db, scope, at), 6_000_000);
      expect(run.aPids).toHaveLength(1);
      expect(run.bPids).toHaveLength(1);
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      expect(run.b).toMatchObject({ ok: false, spentUsd: 0, reservedUsd: 6, limitUsd: 10 });
    });
  }, 30_000);

  test("cap on, off, spend, on again: the month's spend with the cap off still counts", async () => {
    await withSector("sbl_toggle", 10, async (db, scope) => {
      const ledger = postgresLedger(db, CONTRACT_PRICES);
      await ledger.record(usd(4, scope.id), [scope]);
      // With the cap off the caller passes no sector scope; the line still carries the sector.
      await ledger.record(usd(5, scope.id), []);
      const status = await sectorBudget(db).status({ workspaceId: WS, sectorId: scope.id, at });
      expect(status).toMatchObject({ spentUsd: 9, remainingUsd: 1 });
      const late = await ledger.reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 6, at });
      expect(late).toMatchObject({ ok: false, spentUsd: 9, reservedUsd: 0 });
    });
  }, 30_000);

  test("forced: deleting a sector waits on its first reservation in flight, then refuses with sector.in_use", async () => {
    await withSector("sbl_delete", 10, async (db, scope, admin) => {
      const [sector] = await db.select().from(schema.sectors).where(eq(schema.sectors.id, scope.id));
      if (!sector) throw new Error("no sector");
      const access = { sector, admin: true, member: true, manage: true };
      const run = await forcedPair(
        admin,
        "sector-delete",
        "select",
        (side, hooks) => {
          const d = instrumented(db, hooks);
          if (side === "A")
            return postgresLedger(d, CONTRACT_PRICES)
              .reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 6, at })
              .then((r) => (r.ok ? "reserved" : "refused"));
          return deleteSector(d, access).then(
            () => "deleted",
            (err) => (err instanceof HttpError ? err.code : String(pgCode(err) ?? err)),
          );
        },
        // A holds with the sector's row share-locked; B has passed once it reads the open reservations.
        { match: 'from "sectors"', bMatch: "usage_reservation_scopes" },
      );
      outcome("sector-delete", [run.a, run.b], ["reserved", "sector.in_use"]);
      const [still] = await db.select().from(schema.sectors).where(eq(schema.sectors.id, scope.id));
      outcome("sector-delete", still?.id, scope.id);
    });
  }, 30_000);

  test("a pause or a lower cap committed before reserve takes the sector's lock is what it reads", async () => {
    await withSector("sbl_live", 10, async (db, scope) => {
      const ledger = postgresLedger(db, CONTRACT_PRICES);
      const where = eq(schema.sectors.id, scope.id);
      // The caller still holds the old $10 scope.
      await db.update(schema.sectors).set({ budgetPerMonthUsd: 1 }).where(where);
      expect(await ledger.reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 6, at })).toMatchObject({
        ok: false,
        limitUsd: 1,
      });
      await db.update(schema.sectors).set({ budgetPerMonthUsd: null, status: "paused" }).where(where);
      expect(
        (await ledger.reserve({ workspaceId: WS, scopes: [], sectorId: scope.id, estimateUsd: 0, at })).ok,
      ).toBe(false);
    });
  }, 30_000);

  test("across midnight UTC on the 31st, a December hold counts against January's cap", async () => {
    await withSector("sbl_month", 10, async (db, scope) => {
      const ledger = postgresLedger(db, CONTRACT_PRICES);
      const dec = new Date("2026-12-31T23:59:59Z");
      const jan = new Date("2027-01-01T00:00:01Z");
      const reserve = (when: Date) =>
        ledger.reserve({ workspaceId: WS, scopes: [scope], estimateUsd: 10, at: when });
      const first = await reserve(dec);
      if (!first.ok) throw new Error("refused");
      expect((await reserve(jan)).ok).toBe(false);
      await ledger.settle(first.reservation, { ...usd(10, scope.id), at: jan });
      expect((await reserve(jan)).ok).toBe(false);
      expect(await ledger.spent(scope, jan)).toBe(10);
    });
  }, 30_000);

  test("forced: on both sides of midnight, January's reservation waits on the sector's row lock, so $10 + $10 passes once", async () => {
    await withSector("sbl_midnight", 10, async (db, scope, admin) => {
      const run = await forcedPair(
        admin,
        "sector-month",
        "select",
        (side, hooks) =>
          postgresLedger(instrumented(db, hooks), CONTRACT_PRICES).reserve({
            workspaceId: WS,
            scopes: [scope],
            estimateUsd: 10,
            // Different months, so different counter rows: only the sector's row lock orders them.
            at: new Date(side === "A" ? "2026-12-31T23:59:59Z" : "2027-01-01T00:00:01Z"),
          }),
        { match: "usage_reservation_scopes" },
      );
      outcome("sector-month", [run.a.ok, run.b.ok], [true, false]);
    });
  }, 30_000);
});
