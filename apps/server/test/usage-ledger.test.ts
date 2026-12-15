// The usage ledger on Postgres: the same contract as the in-memory reference, on PGlite and on a real
// Postgres (the CI `postgres` job).
import { describe, expect, test } from "bun:test";
import { type Db, openDb, schema } from "@vanr/engine/db";
import type { BudgetScope, ModelCall } from "@vanr/engine/usage";
import { CONTRACT_PRICES, ledgerContract } from "@vanr/engine/usage-contract";
import { and, eq, sql } from "drizzle-orm";
import { postgresLedger, sectorMonth, workspaceSpent } from "../src/usage-ledger";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

/** One database per implementation; every contract test starts with an empty ledger and workspaces `o1`, `o2`. */
function fresh(open: () => Promise<Db>) {
  let db: Promise<Db> | null = null;
  return async () => {
    db ??= open();
    const d = await db;
    await d.execute(sql`truncate usage_lines, usage_reservation_scopes, usage_reservations, budget_counters`);
    await d
      .insert(schema.workspaces)
      .values([
        { id: "o1", name: "Workspace" },
        { id: "o2", name: "Other workspace" },
      ])
      .onConflictDoNothing();
    return postgresLedger(d, CONTRACT_PRICES);
  };
}

function counterInvariants(name: string, open: () => Promise<Db>) {
  let db: Promise<Db> | null = null;
  const reset = async () => {
    db ??= open();
    const d = await db;
    await d.execute(
      sql`truncate runs, usage_lines, usage_reservation_scopes, usage_reservations, budget_counters, sectors, agents cascade`,
    );
    await d
      .insert(schema.workspaces)
      .values([
        { id: "o1", name: "Workspace" },
        { id: "o2", name: "Other workspace" },
      ])
      .onConflictDoNothing();
    await d
      .insert(schema.agents)
      .values({
        id: "ag1",
        workspaceId: "o1",
        name: "Principal",
        handle: "principal",
        model: "m",
        ownerUserId: "u1",
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
        isPrimary: true,
      })
      .onConflictDoNothing();
    return { db: d, ledger: postgresLedger(d, CONTRACT_PRICES) };
  };

  const sep = new Date("2026-09-30T23:55:00Z");
  const oct = new Date("2026-10-15T12:00:00Z");
  const wsScope: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
  const makeCall = (usd: number, overrides: Partial<ModelCall> = {}): ModelCall => ({
    workspaceId: "o1",
    agentId: "ag1",
    userId: "u1",
    runId: null,
    source: "chat",
    model: "m",
    usage: { inputTokens: usd * 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
    at: oct,
    ...overrides,
  });

  describe(`authoritative workspace and sector counters: ${name}`, () => {
    test("record(..., []) counts toward workspace and sector spend even before a sector cap exists", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.sectors).values({
        id: "sec_uncapped",
        workspaceId: "o1",
        name: "Ops",
        slug: "ops",
        budgetPerMonthUsd: null,
      });
      const secScope: BudgetScope = { kind: "sector", id: "sec_uncapped", limitUsd: 1, period: "month" };

      await ledger.record(makeCall(0.75, { sectorId: "sec_uncapped" }), []);

      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.75, 6);
      expect(await ledger.spent(secScope, oct)).toBeCloseTo(0.75, 6);
      expect(await sectorMonth(d, "sec_uncapped", oct)).toEqual({ spent: 750_000, reserved: 0 });

      const counters = await d
        .select({ scope: schema.budgetCounters.scope, spent: schema.budgetCounters.spentMicros })
        .from(schema.budgetCounters)
        .where(eq(schema.budgetCounters.period, "2026-10"));
      expect(counters.sort((a, b) => (a.scope < b.scope ? -1 : 1))).toEqual([
        { scope: "sector:sec_uncapped", spent: 750_000 },
        { scope: "workspace:o1", spent: 750_000 },
      ]);

      // Enabling a cap later immediately sees the earlier uncapped spend.
      await d
        .update(schema.sectors)
        .set({ budgetPerMonthUsd: 1 })
        .where(eq(schema.sectors.id, "sec_uncapped"));
      const blocked = await ledger.reserve({
        workspaceId: "o1",
        scopes: [secScope],
        estimateUsd: 0.3,
        at: oct,
      });
      expect(blocked).toMatchObject({ ok: false, spentUsd: 0.75, reservedUsd: 0, limitUsd: 1 });
      const fits = await ledger.reserve({
        workspaceId: "o1",
        scopes: [secScope],
        estimateUsd: 0.25,
        at: oct,
      });
      expect(fits.ok).toBe(true);
    });

    test("direct SQL inserts into runs and usage_lines count accurately and apply workspace exclusions", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.sectors).values({
        id: "sec_direct",
        workspaceId: "o1",
        name: "Finance",
        slug: "finance",
        budgetPerMonthUsd: 1,
      });
      const secScope: BudgetScope = { kind: "sector", id: "sec_direct", limitUsd: 1, period: "month" };

      // Legacy run with cost_usd and no usage_lines.
      await d.insert(schema.runs).values({
        id: "run_legacy_direct",
        workspaceId: "o1",
        agentId: "ag1",
        status: "done",
        model: "m",
        costUsd: 0.4,
        createdAt: oct,
      });
      expect(await workspaceSpent(d, wsScope, oct)).toBe(400_000);

      // Direct SQL inserts into usage_lines: billable chat, embedding, user-less search, user-attributed search.
      await d.insert(schema.usageLines).values([
        {
          id: "ul_direct_chat",
          workspaceId: "o1",
          agentId: null,
          userId: "u1",
          sectorId: "sec_direct",
          source: "other",
          model: "m",
          costMicros: 300_000,
          at: oct,
        },
        {
          id: "ul_direct_emb",
          workspaceId: "o1",
          agentId: null,
          userId: null,
          sectorId: "sec_direct",
          source: "embedding",
          model: "m",
          costMicros: 500_000,
          at: oct,
        },
        {
          id: "ul_direct_old_search",
          workspaceId: "o1",
          agentId: null,
          userId: null,
          sectorId: null,
          source: "search",
          model: "m",
          costMicros: 900_000,
          at: oct,
        },
        {
          id: "ul_direct_user_search",
          workspaceId: "o1",
          agentId: null,
          userId: "u1",
          sectorId: null,
          source: "search",
          model: "m",
          costMicros: 150_000,
          at: oct,
        },
      ]);

      // Workspace counts legacy run ($0.40) + direct chat ($0.30) + user search ($0.15) = $0.85, excluding embeddings and user-less search.
      expect(await workspaceSpent(d, wsScope, oct)).toBe(850_000);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.85, 6);
      // Sector counts all lines with sector_id ($0.30 + $0.50 = $0.80).
      expect(await ledger.spent(secScope, oct)).toBeCloseTo(0.8, 6);
      expect(await sectorMonth(d, "sec_direct", oct)).toEqual({ spent: 800_000, reserved: 0 });
    });

    test("cross-month usage_line suppresses earlier month's legacy runs.cost_usd via record() and direct insert", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.runs).values([
        {
          id: "run_cross_rec",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.6,
          createdAt: sep,
        },
        {
          id: "run_cross_sql",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.4,
          createdAt: sep,
        },
      ]);
      expect(await ledger.spent(wsScope, sep)).toBeCloseTo(1.0, 6);
      expect(await ledger.spent(wsScope, oct)).toBe(0);

      // 1) Cross-month suppression via record(..., []).
      await ledger.record(makeCall(0.6, { runId: "run_cross_rec", at: oct }), []);
      const [recRun] = await d
        .select({ hasUsageLines: schema.runs.hasUsageLines })
        .from(schema.runs)
        .where(eq(schema.runs.id, "run_cross_rec"));
      expect(recRun?.hasUsageLines).toBe(true);
      expect(await ledger.spent(wsScope, sep)).toBeCloseTo(0.4, 6);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.6, 6);

      // 2) Cross-month suppression via direct SQL insert into usage_lines.
      await d.insert(schema.usageLines).values({
        id: "ul_cross_sql",
        workspaceId: "o1",
        agentId: "ag1",
        userId: "u1",
        runId: "run_cross_sql",
        source: "chat",
        model: "m",
        costMicros: 400_000,
        at: oct,
      });
      const [sqlRun] = await d
        .select({ hasUsageLines: schema.runs.hasUsageLines })
        .from(schema.runs)
        .where(eq(schema.runs.id, "run_cross_sql"));
      expect(sqlRun?.hasUsageLines).toBe(true);
      expect(await ledger.spent(wsScope, sep)).toBe(0);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(1.0, 6);

      // Deleting the direct usage_line restores legacy run accounting and decrements October counter.
      await d.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_cross_sql"));
      expect(await ledger.spent(wsScope, sep)).toBeCloseTo(0.4, 6);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.6, 6);
    });

    test("multi-key counter updates lock in strict byKey order and stay consistent under concurrency", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.sectors).values({
        id: "sec_conc",
        workspaceId: "o1",
        name: "Desk",
        slug: "desk",
        budgetPerMonthUsd: 50,
      });
      const agentScope: BudgetScope = { kind: "agent", id: "ag1", limitUsd: 50, period: "month" };
      const channelScope: BudgetScope = { kind: "channel", id: "ch1", limitUsd: 50, period: "month" };
      const sectorScope: BudgetScope = { kind: "sector", id: "sec_conc", limitUsd: 50, period: "month" };
      const workspaceScope: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 50, period: "month" };

      // Capture exact FOR UPDATE lock acquisition order on budget_counters when scopes arrive in reverse order.
      const lockedScopes: string[] = [];
      const watchBuilder = (obj: object): object =>
        new Proxy(obj, {
          get(t, p) {
            const val = Reflect.get(t, p, t);
            if (p === "for" && typeof val === "function") {
              return (mode: string, ...rest: unknown[]) => {
                const built = (t as { toSQL?: () => { sql: string; params: unknown[] } }).toSQL?.();
                if (mode === "update" && built?.sql.includes('"budget_counters"')) {
                  const scopeParam = built.params[0];
                  if (typeof scopeParam === "string") lockedScopes.push(scopeParam);
                }
                const next = val.call(t, mode, ...rest);
                return next && typeof next === "object" ? watchBuilder(next) : next;
              };
            }
            if (typeof val !== "function") return val;
            if (p === "then") return val.bind(t);
            return (...args: unknown[]) => {
              const next = val.apply(t, args);
              return next && typeof next === "object" ? watchBuilder(next) : next;
            };
          },
        });
      const spyDb = new Proxy(d, {
        get(target, prop) {
          const val = Reflect.get(target, prop, target);
          if (prop !== "transaction") return typeof val === "function" ? val.bind(target) : val;
          return (fn: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) => {
              const wrappedTx = new Proxy(tx, {
                get(t, p) {
                  const v = Reflect.get(t, p, t);
                  if (p !== "select") return typeof v === "function" ? v.bind(t) : v;
                  return (...args: unknown[]) =>
                    watchBuilder((v as (...a: unknown[]) => object).apply(t, args));
                },
              });
              return fn(wrappedTx);
            });
        },
      });
      const spyLedger = postgresLedger(spyDb, CONTRACT_PRICES);
      const res = await spyLedger.reserve({
        workspaceId: "o1",
        scopes: [workspaceScope, sectorScope, channelScope, agentScope],
        estimateUsd: 1,
        at: oct,
      });
      expect(res.ok).toBe(true);
      // Every distinct counter acquired during reserve is locked in strictly ascending alphabetical key order.
      const reserveOrder = lockedScopes.filter((s, i) => lockedScopes.indexOf(s) === i);
      expect(reserveOrder).toEqual(["agent:ag1", "channel:ch1", "sector:sec_conc", "workspace:o1"]);

      lockedScopes.length = 0;
      if (res.ok) await spyLedger.settle(res.reservation, makeCall(1, { sectorId: "sec_conc" }));
      const settleOrder = lockedScopes.filter((s, i) => lockedScopes.indexOf(s) === i);
      expect(settleOrder).toEqual(["agent:ag1", "channel:ch1", "sector:sec_conc", "workspace:o1"]);

      // Concurrent multi-key record and reserve/settle calls in opposite caller orders never deadlock and match.
      const ops = [
        ledger.record(makeCall(0.5, { sectorId: "sec_conc" }), [workspaceScope, sectorScope, agentScope]),
        ledger.record(makeCall(0.5, { sectorId: "sec_conc" }), [agentScope, channelScope]),
        ledger.record(makeCall(0.5, { sectorId: "sec_conc" }), []),
        (async () => {
          const r = await ledger.reserve({
            workspaceId: "o1",
            scopes: [workspaceScope, channelScope, sectorScope, agentScope],
            estimateUsd: 0.5,
            at: oct,
          });
          if (!r.ok) throw new Error("unexpected reject");
          await ledger.settle(r.reservation, makeCall(0.5, { sectorId: "sec_conc" }));
        })(),
      ];
      await Promise.all(ops);

      // Total: initial $1 settle + 4 x $0.5 = $3.00 in workspace and sector; $2.50 in agent; $2.00 in channel.
      expect(await ledger.spent(workspaceScope, oct)).toBeCloseTo(3.0, 6);
      expect(await ledger.spent(sectorScope, oct)).toBeCloseTo(3.0, 6);
      expect(await ledger.spent(agentScope, oct)).toBeCloseTo(2.5, 6);
      expect(await ledger.spent(channelScope, oct)).toBeCloseTo(2.0, 6);
      const [wsCounter] = await d
        .select({ spent: schema.budgetCounters.spentMicros })
        .from(schema.budgetCounters)
        .where(
          and(eq(schema.budgetCounters.scope, "workspace:o1"), eq(schema.budgetCounters.period, "2026-10")),
        );
      expect(wsCounter?.spent).toBe(3_000_000);
    });
  });
}

const memo = (open: () => Promise<Db>) => {
  let db: Promise<Db> | null = null;
  return () => {
    db ??= open();
    return db;
  };
};

const pgliteDb = memo(() => openDb({ kind: "pglite", dataDir: null }).then((o) => o.db));

ledgerContract("Postgres (PGlite)", fresh(pgliteDb));
counterInvariants("Postgres (PGlite)", pgliteDb);

if (TEST_POSTGRES_URL) {
  const realPgDb = memo(async () => (await openDb({ kind: "postgres", url: await testDatabaseUrl() })).db);
  ledgerContract("real Postgres", fresh(realPgDb));
  counterInvariants("real Postgres", realPgDb);
} else test.skip(`real Postgres (${NO_POSTGRES})`, () => {});
