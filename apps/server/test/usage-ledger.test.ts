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
    await d.execute(
      sql`truncate usage_lines, usage_reservation_scopes, usage_reservations, budget_counters, usage_counter_deltas, usage_run_recheck`,
    );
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
      sql`truncate runs, usage_lines, usage_reservation_scopes, usage_reservations, budget_counters, usage_counter_deltas, usage_run_recheck, sectors, agents cascade`,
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
        .select({ ledgered: schema.runs.ledgered })
        .from(schema.runs)
        .where(eq(schema.runs.id, "run_cross_rec"));
      expect(recRun?.ledgered).toBe(true);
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
      expect(await ledger.spent(wsScope, sep)).toBe(0);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(1.0, 6);

      // Deleting the direct usage_line restores legacy run accounting and decrements October counter.
      await d.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_cross_sql"));
      expect(await ledger.spent(wsScope, sep)).toBeCloseTo(0.4, 6);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.6, 6);
    });

    test("S3: inserting usage_lines before runs suppresses legacy runs.cost_usd across months", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.usageLines).values({
        id: "ul_pre_run",
        workspaceId: "o1",
        agentId: "ag1",
        userId: "u1",
        runId: "run_inserted_later",
        source: "chat",
        model: "m",
        costMicros: 600_000,
        at: oct,
      });
      await d.insert(schema.runs).values({
        id: "run_inserted_later",
        workspaceId: "o1",
        agentId: "ag1",
        status: "done",
        model: "m",
        costUsd: 0.6,
        createdAt: sep,
      });
      expect(await ledger.spent(wsScope, sep)).toBe(0);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.6, 6);
    });

    test("S3 CTE: inserting usage_lines and runs in one writable CTE suppresses legacy cost and restores on delete", async () => {
      const { db: d, ledger } = await reset();
      await d.execute(sql`
        WITH l AS (
          INSERT INTO usage_lines (id, workspace_id, agent_id, user_id, run_id, source, model, cost_micros, at)
          VALUES ('ul_cte_oct', 'o1', 'ag1', 'u1', 'run_cte_sep', 'chat', 'm', 600000, '2026-10-15T12:00:00Z')
          RETURNING run_id
        )
        INSERT INTO runs (id, workspace_id, agent_id, status, model, cost_usd, created_at)
        SELECT run_id, 'o1', 'ag1', 'done', 'm', 0.6, '2026-09-30T23:55:00Z'
        FROM l
      `);
      expect(await ledger.spent(wsScope, sep)).toBe(0);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.6, 6);

      // Deleting that single October line restores September's $0.60 legacy cost.
      await d.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_cte_oct"));
      const sepCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
      const blocked = await ledger.reserve({
        workspaceId: "o1",
        scopes: [sepCap],
        estimateUsd: 0.5,
        at: sep,
      });
      expect(blocked).toMatchObject({ ok: false, spentUsd: 0.6, limitUsd: 1 });
    });

    test("S4: duplicate scope keys preserve the tighter cap and settle increments each counter once", async () => {
      const { ledger } = await reset();
      const looseWs: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
      const tightWs: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
      const blockedWs = await ledger.reserve({
        workspaceId: "o1",
        scopes: [looseWs, tightWs],
        estimateUsd: 2,
        at: oct,
      });
      expect(blockedWs).toMatchObject({ ok: false, limitUsd: 1, scope: tightWs });

      const looseAg: BudgetScope = { kind: "agent", id: "ag1", limitUsd: 10, period: "month" };
      const tightAg: BudgetScope = { kind: "agent", id: "ag1", limitUsd: 1, period: "month" };
      const blockedAg = await ledger.reserve({
        workspaceId: "o1",
        scopes: [looseAg, tightAg],
        estimateUsd: 1.5,
        at: oct,
      });
      expect(blockedAg).toMatchObject({ ok: false, limitUsd: 1, scope: tightAg });

      const okAg = await ledger.reserve({
        workspaceId: "o1",
        scopes: [looseAg, tightAg],
        estimateUsd: 0.5,
        at: oct,
      });
      expect(okAg.ok).toBe(true);
      if (okAg.ok) await ledger.settle(okAg.reservation, makeCall(0.5));
      expect(await ledger.spent(tightAg, oct)).toBeCloseTo(0.5, 6);
      expect(await ledger.spent(tightWs, oct)).toBeCloseTo(0.5, 6);
    });

    test("S5: zero-sum and negative usage_lines adjustments stay exact on delete and preserve negative net spend", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.sectors).values({
        id: "sec_s5",
        workspaceId: "o1",
        name: "Adj",
        slug: "adj",
        budgetPerMonthUsd: 5,
      });
      const secScope: BudgetScope = { kind: "sector", id: "sec_s5", limitUsd: 5, period: "month" };

      await d.insert(schema.usageLines).values([
        {
          id: "ul_s5_pos",
          workspaceId: "o1",
          agentId: "ag1",
          userId: "u1",
          sectorId: "sec_s5",
          source: "chat",
          model: "m",
          costMicros: 500_000,
          at: oct,
        },
        {
          id: "ul_s5_neg",
          workspaceId: "o1",
          agentId: "ag1",
          userId: "u1",
          sectorId: "sec_s5",
          source: "chat",
          model: "m",
          costMicros: -500_000,
          at: oct,
        },
      ]);
      // Even if no counter row existed beforehand, deleting the negative row must insert +500_000.
      await d.delete(schema.budgetCounters).where(eq(schema.budgetCounters.workspaceId, "o1"));
      await d.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_s5_neg"));
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.5, 6);
      expect(await ledger.spent(secScope, oct)).toBeCloseTo(0.5, 6);

      // Deleting the remaining positive row leaves 0; a standalone negative adjustment stays negative (matching main).
      await d.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_s5_pos"));
      expect(await ledger.spent(wsScope, oct)).toBe(0);
      await d.insert(schema.usageLines).values({
        id: "ul_s5_credit",
        workspaceId: "o1",
        agentId: "ag1",
        userId: "u1",
        sectorId: "sec_s5",
        source: "chat",
        model: "m",
        costMicros: -250_000,
        at: oct,
      });
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(-0.25, 6);
      expect(await ledger.spent(secScope, oct)).toBeCloseTo(-0.25, 6);
    });

    test("S7: negative legacy runs.cost_usd reduces unledgered workspace spend identically to main", async () => {
      const { db: d, ledger } = await reset();
      const capScope: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
      await d.insert(schema.runs).values([
        {
          id: "run_leg_pos",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 1.0,
          createdAt: oct,
        },
        {
          id: "run_leg_neg",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: -0.25,
          createdAt: oct,
        },
      ]);
      expect(await workspaceSpent(d, capScope, oct)).toBe(750_000);
      expect(await ledger.spent(capScope, oct)).toBeCloseTo(0.75, 6);
      expect(
        await ledger.reserve({ workspaceId: "o1", scopes: [capScope], estimateUsd: 0.3, at: oct }),
      ).toMatchObject({ ok: false, spentUsd: 0.75, limitUsd: 1 });
      expect(
        (await ledger.reserve({ workspaceId: "o1", scopes: [capScope], estimateUsd: 0.25, at: oct })).ok,
      ).toBe(true);
    });

    test("S2: multi-row insert and sector update maintain exact sector and workspace counters", async () => {
      const { db: d, ledger } = await reset();
      await d.insert(schema.sectors).values([
        { id: "sec_a", workspaceId: "o1", name: "A", slug: "a", budgetPerMonthUsd: 10 },
        { id: "sec_b", workspaceId: "o1", name: "B", slug: "b", budgetPerMonthUsd: 10 },
      ]);
      await d.insert(schema.usageLines).values([
        {
          id: "ul_m1",
          workspaceId: "o1",
          userId: "u1",
          sectorId: null,
          source: "chat",
          model: "m",
          costMicros: 300_000,
          at: oct,
        },
        {
          id: "ul_m2",
          workspaceId: "o1",
          userId: "u1",
          sectorId: "sec_a",
          source: "chat",
          model: "m",
          costMicros: 400_000,
          at: oct,
        },
      ]);
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.7, 6);
      expect(await sectorMonth(d, "sec_a", oct)).toEqual({ spent: 400_000, reserved: 0 });
      expect(await sectorMonth(d, "sec_b", oct)).toEqual({ spent: 0, reserved: 0 });

      await d.update(schema.usageLines).set({ sectorId: "sec_b" }).where(eq(schema.usageLines.id, "ul_m2"));
      expect(await ledger.spent(wsScope, oct)).toBeCloseTo(0.7, 6);
      expect(await sectorMonth(d, "sec_a", oct)).toEqual({ spent: 0, reserved: 0 });
      expect(await sectorMonth(d, "sec_b", oct)).toEqual({ spent: 400_000, reserved: 0 });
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
      // Steady-state writes via record()/settle() bypass usage_counter_deltas completely.
      const deltas = await d.select({ id: schema.usageCounterDeltas.id }).from(schema.usageCounterDeltas);
      expect(deltas).toHaveLength(0);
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

  describe("real Postgres concurrency invariants (S1, S2, S3)", () => {
    const sep = new Date("2026-09-30T23:55:00Z");
    const oct = new Date("2026-10-15T12:00:00Z");

    const openPg = async (prefix: string) => {
      const url = await testDatabaseUrl(prefix);
      const opened = await openDb({ kind: "postgres", url });
      await opened.db.insert(schema.workspaces).values({ id: "o1", name: "Workspace" });
      await opened.db.insert(schema.agents).values({
        id: "ag1",
        workspaceId: "o1",
        name: "Principal",
        handle: "principal",
        model: "m",
        ownerUserId: "u1",
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
        isPrimary: true,
      });
      return opened;
    };

    test("S1: concurrent deletion of a run's last two lines restores legacy run spend via usage_run_recheck", async () => {
      const opened = await openPg("ul_s1");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.runs).values({
          id: "r_s1",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.6,
          ledgered: true,
          createdAt: sep,
        });
        await db.insert(schema.usageLines).values([
          {
            id: "ul_s1_sep",
            workspaceId: "o1",
            userId: "u1",
            runId: "r_s1",
            source: "chat",
            model: "m",
            costMicros: 300_000,
            at: sep,
          },
          {
            id: "ul_s1_oct",
            workspaceId: "o1",
            userId: "u1",
            runId: "r_s1",
            source: "chat",
            model: "m",
            costMicros: 300_000,
            at: oct,
          },
        ]);

        let markT1Ready!: () => void;
        let releaseT1!: () => void;
        const t1Ready = new Promise<void>((r) => {
          markT1Ready = r;
        });
        const gate = new Promise<void>((r) => {
          releaseT1 = r;
        });
        const t1 = db.transaction(async (tx) => {
          await tx.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_s1_sep"));
          markT1Ready();
          await gate;
        });
        await t1Ready;
        const t2 = db.transaction(async (tx) => {
          await tx.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_s1_oct"));
        });
        await Bun.sleep(50);
        releaseT1();
        await Promise.all([t1, t2]);

        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
        expect(await ledger.spent(wsCap, sep)).toBeCloseTo(0.6, 6);
        expect(await ledger.spent(wsCap, oct)).toBe(0);
        const res = await ledger.reserve({ workspaceId: "o1", scopes: [wsCap], estimateUsd: 0.5, at: sep });
        expect(res).toMatchObject({ ok: false, spentUsd: 0.6, limitUsd: 1 });
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2: concurrent multi-row direct insert vs reserve/settle and opposite-sector updates never deadlock", async () => {
      const opened = await openPg("ul_s2");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.sectors).values([
          { id: "sec_a", workspaceId: "o1", name: "A", slug: "a", budgetPerMonthUsd: 100 },
          { id: "sec_b", workspaceId: "o1", name: "B", slug: "b", budgetPerMonthUsd: 100 },
        ]);
        const secA: BudgetScope = { kind: "sector", id: "sec_a", limitUsd: 100, period: "month" };
        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 100, period: "month" };

        // Interleave reserve+settle (locks sector:sec_a then workspace:o1) with multi-row direct insert (null sector first, sec_a second).
        await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            i % 2 === 0
              ? (async () => {
                  const r = await ledger.reserve({
                    workspaceId: "o1",
                    scopes: [wsCap, secA],
                    estimateUsd: 1,
                    at: oct,
                  });
                  if (!r.ok) throw new Error("unexpected reject");
                  await ledger.settle(r.reservation, {
                    workspaceId: "o1",
                    agentId: "ag1",
                    userId: "u1",
                    runId: null,
                    sectorId: "sec_a",
                    source: "chat",
                    model: "m",
                    usage: { inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                    at: oct,
                  });
                })()
              : db.insert(schema.usageLines).values([
                  {
                    id: `ul_s2_ws_${i}`,
                    workspaceId: "o1",
                    userId: "u1",
                    sectorId: null,
                    source: "chat",
                    model: "m",
                    costMicros: 100_000,
                    at: oct,
                  },
                  {
                    id: `ul_s2_sec_${i}`,
                    workspaceId: "o1",
                    userId: "u1",
                    sectorId: "sec_a",
                    source: "chat",
                    model: "m",
                    costMicros: 100_000,
                    at: oct,
                  },
                ]),
          ),
        );

        // Opposite-sector updates running concurrently must lock sector:sec_a before sector:sec_b and never deadlock.
        await db.insert(schema.usageLines).values([
          {
            id: "ul_swap_a",
            workspaceId: "o1",
            userId: "u1",
            sectorId: "sec_a",
            source: "chat",
            model: "m",
            costMicros: 200_000,
            at: oct,
          },
          {
            id: "ul_swap_b",
            workspaceId: "o1",
            userId: "u1",
            sectorId: "sec_b",
            source: "chat",
            model: "m",
            costMicros: 300_000,
            at: oct,
          },
        ]);
        await Promise.all([
          db
            .update(schema.usageLines)
            .set({ sectorId: "sec_b" })
            .where(eq(schema.usageLines.id, "ul_swap_a")),
          db
            .update(schema.usageLines)
            .set({ sectorId: "sec_a" })
            .where(eq(schema.usageLines.id, "ul_swap_b")),
        ]);
        // 6 settles ($0.60) + 6 direct sec_a ($0.60) + swapped ul_swap_b ($0.30) = $1.50 in sec_a; ul_swap_a ($0.20) in sec_b.
        expect(await sectorMonth(db, "sec_a", oct)).toEqual({ spent: 1_500_000, reserved: 0 });
        expect(await sectorMonth(db, "sec_b", oct)).toEqual({ spent: 200_000, reserved: 0 });
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S3: concurrent September delete and October insert on same run_id keeps legacy run suppressed", async () => {
      const opened = await openPg("ul_s3");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.runs).values({
          id: "r_s3",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.6,
          ledgered: true,
          createdAt: sep,
        });
        await db.insert(schema.usageLines).values({
          id: "ul_s3_sep",
          workspaceId: "o1",
          userId: "u1",
          runId: "r_s3",
          source: "chat",
          model: "m",
          costMicros: 600_000,
          at: sep,
        });

        let markT1Ready!: () => void;
        let releaseT1!: () => void;
        const t1Ready = new Promise<void>((r) => {
          markT1Ready = r;
        });
        const gate = new Promise<void>((r) => {
          releaseT1 = r;
        });
        const t1 = db.transaction(async (tx) => {
          await tx.delete(schema.usageLines).where(eq(schema.usageLines.id, "ul_s3_sep"));
          markT1Ready();
          await gate;
        });
        await t1Ready;
        const t2 = db.transaction(async (tx) => {
          await tx.insert(schema.usageLines).values({
            id: "ul_s3_oct",
            workspaceId: "o1",
            userId: "u1",
            runId: "r_s3",
            source: "chat",
            model: "m",
            costMicros: 600_000,
            at: oct,
          });
        });
        await Bun.sleep(50);
        releaseT1();
        await Promise.all([t1, t2]);

        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
        expect(await ledger.spent(wsCap, sep)).toBe(0);
        expect(await ledger.spent(wsCap, oct)).toBeCloseTo(0.6, 6);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 case 1: INSERT ... ON CONFLICT DO UPDATE (ws-only update + sector insert) vs reserve/settle never deadlocks", async () => {
      const opened = await openPg("ul_s2_c1");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.sectors).values({
          id: "sec_u1",
          workspaceId: "o1",
          name: "Upsert",
          slug: "upsert",
          budgetPerMonthUsd: 100,
        });
        await db.insert(schema.usageLines).values({
          id: "ul_upsert_ws",
          workspaceId: "o1",
          userId: "u1",
          sectorId: null,
          source: "chat",
          model: "m",
          costMicros: 100_000,
          at: oct,
        });
        const secScope: BudgetScope = { kind: "sector", id: "sec_u1", limitUsd: 100, period: "month" };
        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 100, period: "month" };

        await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            i % 2 === 0
              ? (async () => {
                  const r = await ledger.reserve({
                    workspaceId: "o1",
                    scopes: [wsCap, secScope],
                    estimateUsd: 1,
                    at: oct,
                  });
                  if (!r.ok) throw new Error("unexpected reject");
                  await ledger.settle(r.reservation, {
                    workspaceId: "o1",
                    agentId: "ag1",
                    userId: "u1",
                    runId: null,
                    sectorId: "sec_u1",
                    source: "chat",
                    model: "m",
                    usage: { inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                    at: oct,
                  });
                })()
              : db.execute(sql`
                  INSERT INTO usage_lines (id, workspace_id, user_id, sector_id, source, model, cost_micros, at)
                  VALUES
                    ('ul_upsert_ws', 'o1', 'u1', NULL, 'chat', 'm', ${100_000 + i * 10_000}, '2026-10-15T12:00:00Z'),
                    (${`ul_upsert_sec_${i}`}, 'o1', 'u1', 'sec_u1', 'chat', 'm', 200000, '2026-10-15T12:00:00Z')
                  ON CONFLICT (id) DO UPDATE SET cost_micros = EXCLUDED.cost_micros
                `),
          ),
        );

        // 5 settles ($0.50) + 5 upserted sector inserts ($1.00) = $1.50 in sec_u1.
        expect(await sectorMonth(db, "sec_u1", oct)).toEqual({ spent: 1_500_000, reserved: 0 });
        const [wsRow] = await db
          .select({ sum: sql<string>`sum(${schema.usageLines.costMicros})` })
          .from(schema.usageLines)
          .where(eq(schema.usageLines.workspaceId, "o1"));
        expect(await workspaceSpent(db, wsCap, oct)).toBe(Number(wsRow?.sum ?? 0));
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 case 2: T1 inserts run R, T2 calls record for R, T1 inserts another paid line in same month without deadlock", async () => {
      const opened = await openPg("ul_s2_c2");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        let markRunInserted!: () => void;
        let releaseT1!: () => void;
        const runInserted = new Promise<void>((r) => {
          markRunInserted = r;
        });
        const gate = new Promise<void>((r) => {
          releaseT1 = r;
        });

        const t1 = db.transaction(async (tx) => {
          await tx.insert(schema.runs).values({
            id: "r_s2_c2",
            workspaceId: "o1",
            agentId: "ag1",
            status: "done",
            model: "m",
            costUsd: 0.5,
            createdAt: oct,
          });
          markRunInserted();
          await gate;
          await tx.insert(schema.usageLines).values({
            id: "ul_s2_c2_other",
            workspaceId: "o1",
            userId: "u1",
            runId: null,
            source: "chat",
            model: "m",
            costMicros: 300_000,
            at: oct,
          });
        });

        await runInserted;
        const t2 = ledger.record(
          {
            workspaceId: "o1",
            agentId: "ag1",
            userId: "u1",
            runId: "r_s2_c2",
            source: "chat",
            model: "m",
            usage: { inputTokens: 500_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
            at: oct,
          },
          [],
        );
        await Bun.sleep(50);
        releaseT1();
        await Promise.all([t1, t2]);

        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
        expect(await ledger.spent(wsCap, oct)).toBeCloseTo(0.8, 6);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 case 3: DELETE FROM workspaces with pre-existing usage_line for R concurrent with INSERT INTO runs R never deadlocks", async () => {
      const opened = await openPg("ul_s2_c3");
      try {
        const { db } = opened;
        for (let i = 0; i < 6; i++) {
          const wsId = `ws_del_${i}`;
          const agId = `ag_del_${i}`;
          const runId = `r_del_${i}`;
          await db.insert(schema.workspaces).values({ id: wsId, name: wsId });
          await db.insert(schema.agents).values({
            id: agId,
            workspaceId: wsId,
            name: "Principal",
            handle: "principal",
            model: "m",
            ownerUserId: "u1",
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
            isPrimary: true,
          });
          await db.insert(schema.usageLines).values({
            id: `ul_del_${i}`,
            workspaceId: wsId,
            userId: "u1",
            runId,
            source: "chat",
            model: "m",
            costMicros: 250_000,
            at: oct,
          });

          const del = db.delete(schema.workspaces).where(eq(schema.workspaces.id, wsId));
          const ins = db
            .insert(schema.runs)
            .values({
              id: runId,
              workspaceId: wsId,
              agentId: agId,
              status: "done",
              model: "m",
              costUsd: 0.25,
              createdAt: oct,
            })
            .catch((err: unknown) => {
              const code =
                (err as { code?: string; cause?: { code?: string } })?.code ??
                (err as { cause?: { code?: string } })?.cause?.code;
              // Either committed before workspace deletion or rejected by FK 23503 (never 40P01 deadlock!).
              expect(code).toBe("23503");
            });
          await Promise.all([del, ins]);
          const remaining = await db
            .select({ id: schema.workspaces.id })
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, wsId));
          expect(remaining).toEqual([]);
        }
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R3 deadlock 1: cross-workspace INSERT ... ON CONFLICT DO UPDATE (A/Sept+B/Oct vs B/Sept+A/Oct) has 0/12 deadlocks", async () => {
      const opened = await openPg("ul_s2_r3_1");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.workspaces).values([
          { id: "ws_a", name: "Workspace A" },
          { id: "ws_b", name: "Workspace B" },
        ]);
        const pairs = 12;
        await db.insert(schema.usageLines).values([
          ...Array.from({ length: pairs }, (_, i) => ({
            id: `ul_a_sep_${i}`,
            workspaceId: "ws_a",
            userId: "u1",
            source: "chat",
            model: "m",
            costMicros: 100_000,
            at: sep,
          })),
          ...Array.from({ length: pairs }, (_, i) => ({
            id: `ul_b_sep_${i}`,
            workspaceId: "ws_b",
            userId: "u1",
            source: "chat",
            model: "m",
            costMicros: 100_000,
            at: sep,
          })),
        ]);

        // Each pair runs T1 (updates A/Sept + inserts B/Oct) and T2 (updates B/Sept + inserts A/Oct) concurrently.
        await Promise.all(
          Array.from({ length: pairs }, (_, i) =>
            Promise.all([
              db.execute(sql`
                INSERT INTO usage_lines (id, workspace_id, user_id, source, model, cost_micros, at)
                VALUES
                  (${`ul_a_sep_${i}`}, 'ws_a', 'u1', 'chat', 'm', 250000, '2026-09-30T23:55:00Z'),
                  (${`ul_b_oct_${i}`}, 'ws_b', 'u1', 'chat', 'm', 400000, '2026-10-15T12:00:00Z')
                ON CONFLICT (id) DO UPDATE SET cost_micros = EXCLUDED.cost_micros
              `),
              db.execute(sql`
                INSERT INTO usage_lines (id, workspace_id, user_id, source, model, cost_micros, at)
                VALUES
                  (${`ul_b_sep_${i}`}, 'ws_b', 'u1', 'chat', 'm', 350000, '2026-09-30T23:55:00Z'),
                  (${`ul_a_oct_${i}`}, 'ws_a', 'u1', 'chat', 'm', 500000, '2026-10-15T12:00:00Z')
                ON CONFLICT (id) DO UPDATE SET cost_micros = EXCLUDED.cost_micros
              `),
            ]),
          ),
        );

        const wsA: BudgetScope = { kind: "workspace", id: "ws_a", limitUsd: 100, period: "month" };
        const wsB: BudgetScope = { kind: "workspace", id: "ws_b", limitUsd: 100, period: "month" };
        // A/Sept: 12 * $0.25 = $3.00; A/Oct: 12 * $0.50 = $6.00; B/Sept: 12 * $0.35 = $4.20; B/Oct: 12 * $0.40 = $4.80.
        expect(await ledger.spent(wsA, sep)).toBeCloseTo(3.0, 6);
        expect(await ledger.spent(wsA, oct)).toBeCloseTo(6.0, 6);
        expect(await ledger.spent(wsB, sep)).toBeCloseTo(4.2, 6);
        expect(await ledger.spent(wsB, oct)).toBeCloseTo(4.8, 6);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R3 deadlock 2: T1 inserts run R, T2 updates cost on unlinked line L, T1 links L to R without deadlock", async () => {
      const opened = await openPg("ul_s2_r3_2");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.usageLines).values({
          id: "ul_r3_link",
          workspaceId: "o1",
          userId: "u1",
          runId: null,
          source: "chat",
          model: "m",
          costMicros: 200_000,
          at: oct,
        });

        let markT1Ready!: () => void;
        let markT2Updated!: () => void;
        let releaseT2!: () => void;
        const t1Ready = new Promise<void>((r) => {
          markT1Ready = r;
        });
        const t2Updated = new Promise<void>((r) => {
          markT2Updated = r;
        });
        const releaseT2Gate = new Promise<void>((r) => {
          releaseT2 = r;
        });

        const t1 = db.transaction(async (tx) => {
          await tx.insert(schema.runs).values({
            id: "r_r3_link",
            workspaceId: "o1",
            agentId: "ag1",
            status: "done",
            model: "m",
            costUsd: 0.7,
            createdAt: sep,
          });
          markT1Ready();
          await t2Updated;
          await tx
            .update(schema.usageLines)
            .set({ runId: "r_r3_link" })
            .where(eq(schema.usageLines.id, "ul_r3_link"));
        });

        await t1Ready;
        const t2 = db.transaction(async (tx) => {
          await tx
            .update(schema.usageLines)
            .set({ costMicros: 700_000 })
            .where(eq(schema.usageLines.id, "ul_r3_link"));
          markT2Updated();
          await releaseT2Gate;
        });
        await t2Updated;
        await Bun.sleep(50);
        releaseT2();
        await Promise.all([t1, t2]);

        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
        // R in September ($0.70 legacy) is suppressed by the linked October usage_line ($0.70).
        expect(await ledger.spent(wsCap, sep)).toBe(0);
        expect(await ledger.spent(wsCap, oct)).toBeCloseTo(0.7, 6);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R4: record(..., []) with existing monthly counter vs DELETE FROM workspaces returns 23503 (never 40P01)", async () => {
      const opened = await openPg("ul_s2_r4_wsdel");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        // Seed an existing monthly workspace counter row so record(..., []) would otherwise lock it before workspaces FK check.
        await ledger.record(
          {
            workspaceId: "o1",
            agentId: "ag1",
            userId: "u1",
            runId: null,
            source: "chat",
            model: "m",
            usage: { inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
            at: oct,
          },
          [],
        );

        let markWsLocked!: () => void;
        let releaseDelete!: () => void;
        const wsLocked = new Promise<void>((r) => {
          markWsLocked = r;
        });
        const deleteGate = new Promise<void>((r) => {
          releaseDelete = r;
        });

        const t1 = db.transaction(async (tx) => {
          await tx
            .select({ id: schema.workspaces.id })
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, "o1"))
            .for("update");
          markWsLocked();
          await deleteGate;
          await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, "o1"));
        });

        await wsLocked;
        let t2Code: string | undefined;
        const t2 = ledger
          .record(
            {
              workspaceId: "o1",
              agentId: "ag1",
              userId: "u1",
              runId: null,
              source: "chat",
              model: "m",
              usage: { inputTokens: 200_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
              at: oct,
            },
            [],
          )
          .catch((err: unknown) => {
            t2Code =
              (err as { code?: string; cause?: { code?: string } })?.code ??
              (err as { cause?: { code?: string } })?.cause?.code;
          });

        await Bun.sleep(60);
        releaseDelete();
        await Promise.all([t1, t2]);

        expect(t2Code).toBe("23503");
        expect(
          await db
            .select({ id: schema.workspaces.id })
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, "o1")),
        ).toEqual([]);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S8 R4: reserve() single-snapshot read rejects 60/60 under $1 cap during alternating line insert/delete", async () => {
      const opened = await openPg("ul_s8_r4");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
        await db.insert(schema.runs).values({
          id: "r_s8",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.6,
          ledgered: false,
          createdAt: oct,
        });

        let running = true;
        const toggler = (async () => {
          let i = 0;
          while (running) {
            const id = `ul_s8_${i++}`;
            await db.insert(schema.usageLines).values({
              id,
              workspaceId: "o1",
              agentId: "ag1",
              userId: "u1",
              runId: "r_s8",
              source: "chat",
              model: "m",
              costMicros: 600_000,
              at: oct,
            });
            await db.delete(schema.usageLines).where(eq(schema.usageLines.id, id));
          }
        })();

        const results: Awaited<ReturnType<typeof ledger.reserve>>[] = [];
        try {
          for (let i = 0; i < 60; i++) {
            results.push(
              await ledger.reserve({
                workspaceId: "o1",
                scopes: [wsCap],
                estimateUsd: 0.5,
                at: oct,
              }),
            );
          }
        } finally {
          running = false;
          await toggler;
        }

        expect(results).toHaveLength(60);
        for (const res of results) {
          expect(res.ok).toBe(false);
          if (!res.ok) expect(res.spentUsd).toBeCloseTo(0.6, 6);
        }
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S9 R4: pipelined raw SQL INSERT inside postgresLedger(tx) counts both record ($0.60) and raw insert ($0.30)", async () => {
      const opened = await openPg("ul_s9_r4");
      try {
        const { db } = opened;
        const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
        await db.transaction(async (tx) => {
          const txLedger = postgresLedger(tx as unknown as Db, CONTRACT_PRICES);
          await Promise.all([
            txLedger.record(
              {
                workspaceId: "o1",
                agentId: "ag1",
                userId: "u1",
                runId: null,
                source: "chat",
                model: "m",
                usage: { inputTokens: 600_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                at: oct,
              },
              [],
            ),
            tx.insert(schema.usageLines).values({
              id: "ul_s9_pipelined",
              workspaceId: "o1",
              userId: "u1",
              source: "chat",
              model: "m",
              costMicros: 300_000,
              at: oct,
            }),
          ]);
        });

        const ledger = postgresLedger(db, CONTRACT_PRICES);
        expect(await ledger.spent(wsCap, oct)).toBeCloseTo(0.9, 6);
        expect(await workspaceSpent(db, wsCap, oct)).toBe(900_000);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S10 R4: moving usage_lines workspace A -> B then deleting and recreating B restores A ($0.60) and zeroes B ($0.00)", async () => {
      const opened = await openPg("ul_s10_r4");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);
        await db.insert(schema.workspaces).values({ id: "ws_b", name: "Workspace B" });
        await db.insert(schema.runs).values({
          id: "r_s10",
          workspaceId: "o1",
          agentId: "ag1",
          status: "done",
          model: "m",
          costUsd: 0.6,
          createdAt: oct,
        });
        await ledger.record(
          {
            workspaceId: "o1",
            agentId: "ag1",
            userId: "u1",
            runId: "r_s10",
            source: "chat",
            model: "m",
            usage: { inputTokens: 600_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
            at: oct,
          },
          [],
        );

        const wsA: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 10, period: "month" };
        const wsB: BudgetScope = { kind: "workspace", id: "ws_b", limitUsd: 10, period: "month" };
        expect(await ledger.spent(wsA, oct)).toBeCloseTo(0.6, 6);

        // Move the run's sole usage_line to workspace B, then delete and recreate workspace B.
        await db
          .update(schema.usageLines)
          .set({ workspaceId: "ws_b" })
          .where(eq(schema.usageLines.runId, "r_s10"));
        expect(await ledger.spent(wsA, oct)).toBe(0);
        expect(await ledger.spent(wsB, oct)).toBeCloseTo(0.6, 6);

        await db.delete(schema.workspaces).where(eq(schema.workspaces.id, "ws_b"));
        await db.insert(schema.workspaces).values({ id: "ws_b", name: "Workspace B Recreated" });

        expect(await ledger.spent(wsA, oct)).toBeCloseTo(0.6, 6);
        expect(await ledger.spent(wsB, oct)).toBe(0);
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R6: concurrent workspace delete+recreate in one tx serializes reserve() at cap and never double-counts record() channel counter", async () => {
      const opened = await openPg("ul_s2_r6_recreate");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);

        // Part 1: 2 concurrent $0.60 reserves under a $1.00 cap waiting on delete+recreate of workspace o1.
        {
          let markLocked!: () => void;
          let releaseTx!: () => void;
          const locked = new Promise<void>((r) => {
            markLocked = r;
          });
          const gate = new Promise<void>((r) => {
            releaseTx = r;
          });

          const t1 = db.transaction(async (tx) => {
            await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, "o1"));
            await tx.insert(schema.workspaces).values({ id: "o1", name: "Workspace Recreated 1" });
            markLocked();
            await gate;
          });

          await locked;
          const wsCap: BudgetScope = { kind: "workspace", id: "o1", limitUsd: 1, period: "month" };
          const r1 = ledger.reserve({ workspaceId: "o1", scopes: [wsCap], estimateUsd: 0.6, at: oct });
          const r2 = ledger.reserve({ workspaceId: "o1", scopes: [wsCap], estimateUsd: 0.6, at: oct });
          await Bun.sleep(60);
          releaseTx();
          const [, res1, res2] = await Promise.all([t1, r1, r2]);

          const accepted = [res1, res2].filter((r) => r.ok);
          expect(accepted).toHaveLength(1);
          const openRows = await db
            .select({ est: schema.usageReservations.estimateMicros })
            .from(schema.usageReservations)
            .where(
              and(
                eq(schema.usageReservations.workspaceId, "o1"),
                eq(schema.usageReservations.status, "open"),
              ),
            );
          expect(openRows.reduce((s, r) => s + r.est, 0)).toBe(600_000);
        }

        // Part 2: record() with a channel scope waiting on delete+recreate of workspace o1 initializes channel counter before writeLines (400000, never 800000).
        {
          let markLocked!: () => void;
          let releaseTx!: () => void;
          const locked = new Promise<void>((r) => {
            markLocked = r;
          });
          const gate = new Promise<void>((r) => {
            releaseTx = r;
          });

          const t1 = db.transaction(async (tx) => {
            await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, "o1"));
            await tx.insert(schema.workspaces).values({ id: "o1", name: "Workspace Recreated 2" });
            markLocked();
            await gate;
          });

          await locked;
          const chCap: BudgetScope = { kind: "channel", id: "ch_r6", limitUsd: 1, period: "month" };
          const rec = ledger.record(
            {
              workspaceId: "o1",
              agentId: null,
              userId: "u1",
              channelId: "ch_r6",
              runId: null,
              source: "chat",
              model: "m",
              usage: { inputTokens: 400_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
              at: oct,
            },
            [chCap],
          );
          await Bun.sleep(60);
          releaseTx();
          await Promise.all([t1, rec]);

          const [chCounter] = await db
            .select({ spent: schema.budgetCounters.spentMicros })
            .from(schema.budgetCounters)
            .where(
              and(
                eq(schema.budgetCounters.scope, "channel:ch_r6"),
                eq(schema.budgetCounters.period, "2026-10"),
              ),
            );
          expect(chCounter?.spent).toBe(400_000);
          const nextRes = await ledger.reserve({
            workspaceId: "o1",
            scopes: [chCap],
            estimateUsd: 0.5,
            at: oct,
          });
          expect(nextRes.ok).toBe(true);
        }
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R6: DELETE FROM workspaces vs reserve() returns 23503 and vs settle() is a clean no-op (never 40P01)", async () => {
      const opened = await openPg("ul_s2_r6_del_ops");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);

        // reserve() waiting on DELETE FROM workspaces returns 23503 cleanly.
        {
          await db.insert(schema.workspaces).values({ id: "ws_del_res", name: "Del Res" });
          const wsCap: BudgetScope = { kind: "workspace", id: "ws_del_res", limitUsd: 10, period: "month" };
          await ledger.record(
            {
              workspaceId: "ws_del_res",
              agentId: null,
              userId: "u1",
              runId: null,
              source: "chat",
              model: "m",
              usage: { inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
              at: oct,
            },
            [],
          );

          let markWsLocked!: () => void;
          let releaseDelete!: () => void;
          const wsLocked = new Promise<void>((r) => {
            markWsLocked = r;
          });
          const deleteGate = new Promise<void>((r) => {
            releaseDelete = r;
          });

          const t1 = db.transaction(async (tx) => {
            await tx
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, "ws_del_res"))
              .for("update");
            markWsLocked();
            await deleteGate;
            await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, "ws_del_res"));
          });

          await wsLocked;
          let resCode: string | undefined;
          const t2 = ledger
            .reserve({ workspaceId: "ws_del_res", scopes: [wsCap], estimateUsd: 0.5, at: oct })
            .catch((err: unknown) => {
              resCode =
                (err as { code?: string; cause?: { code?: string } })?.code ??
                (err as { cause?: { code?: string } })?.cause?.code;
            });
          await Bun.sleep(60);
          releaseDelete();
          await Promise.all([t1, t2]);
          expect(resCode).toBe("23503");
        }

        // settle() waiting on DELETE FROM workspaces is a clean no-op (reservation cascaded away, never 40P01).
        {
          await db.insert(schema.workspaces).values({ id: "ws_del_set", name: "Del Settle" });
          const wsCap: BudgetScope = { kind: "workspace", id: "ws_del_set", limitUsd: 10, period: "month" };
          const reserved = await ledger.reserve({
            workspaceId: "ws_del_set",
            scopes: [wsCap],
            estimateUsd: 1,
            at: oct,
          });
          if (!reserved.ok) throw new Error("expected reservation");

          let markWsLocked!: () => void;
          let releaseDelete!: () => void;
          const wsLocked = new Promise<void>((r) => {
            markWsLocked = r;
          });
          const deleteGate = new Promise<void>((r) => {
            releaseDelete = r;
          });

          const t1 = db.transaction(async (tx) => {
            await tx
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, "ws_del_set"))
              .for("update");
            markWsLocked();
            await deleteGate;
            await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, "ws_del_set"));
          });

          await wsLocked;
          const t2 = ledger.settle(reserved.reservation, {
            workspaceId: "ws_del_set",
            agentId: null,
            userId: "u1",
            runId: null,
            source: "chat",
            model: "m",
            usage: { inputTokens: 200_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
            at: oct,
          });
          await Bun.sleep(60);
          releaseDelete();
          const [, settled] = await Promise.all([t1, t2]);
          expect(settled.costUsd).toBeCloseTo(0.2, 6);
        }
      } finally {
        await opened.close();
      }
    }, 30_000);

    test("S2 R7: capped sector reserve() over cap vs workspaces FOR UPDATE -> DELETE refuses cleanly (0/10 40P01)", async () => {
      const opened = await openPg("ul_s2_r7_sec_del");
      try {
        const { db } = opened;
        const ledger = postgresLedger(db, CONTRACT_PRICES);

        for (let i = 0; i < 10; i++) {
          const wsId = `ws_r7_${i}`;
          const secId = `sec_r7_${i}`;
          await db.insert(schema.workspaces).values({ id: wsId, name: wsId });
          await db.insert(schema.sectors).values({
            id: secId,
            workspaceId: wsId,
            name: "Capped",
            slug: "capped",
            budgetPerMonthUsd: 1,
          });
          const secCap: BudgetScope = { kind: "sector", id: secId, limitUsd: 1, period: "month" };
          const first = await ledger.reserve({
            workspaceId: wsId,
            scopes: [secCap],
            estimateUsd: 0.6,
            at: oct,
          });
          expect(first.ok).toBe(true);

          let markWsLocked!: () => void;
          const wsLocked = new Promise<void>((r) => {
            markWsLocked = r;
          });

          const t1 = db.transaction(async (tx) => {
            await tx
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, wsId))
              .for("update");
            markWsLocked();
            await Bun.sleep(150);
            await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, wsId));
          });

          await wsLocked;
          const t2 = ledger.reserve({
            workspaceId: wsId,
            scopes: [secCap],
            estimateUsd: 0.6,
            at: oct,
          });
          const [, res] = await Promise.all([t1, t2]);
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.reservedUsd).toBeCloseTo(0.6, 6);
            expect(res.limitUsd).toBe(1);
          }
          expect(
            await db
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, wsId)),
          ).toEqual([]);
        }
      } finally {
        await opened.close();
      }
    }, 30_000);
  });
} else test.skip(`real Postgres (${NO_POSTGRES})`, () => {});
