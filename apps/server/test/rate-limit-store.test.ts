import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import {
  type AsyncRateLimitStore,
  checkSharedOrLocal,
  createAsyncSlidingWindowLimiter,
  createMemoryRateLimitStore,
  createPostgresRateLimitStore,
  createSlidingWindowLimiter,
  rateLimitLockKey,
  type SqlExecutor,
  type SqlQueryExecutor,
  takeSharedOrLocal,
} from "../src/rate-limit";

type AssertAssignable<T, _U extends T> = true;
type _PgSqlAssignable = AssertAssignable<SqlExecutor, ReturnType<typeof postgres>>;

function makeMockSql(unsafe: SqlQueryExecutor["unsafe"]): SqlExecutor {
  return {
    unsafe,
    begin: async (fn) => fn({ unsafe }),
  };
}

describe("rate-limit stores", () => {
  test("memory store supports explicit maxBuckets and fails closed when saturated", () => {
    const store = createMemoryRateLimitStore(2);
    const limiter = createSlidingWindowLimiter({ max: 1, windowMs: 60_000 }, store);

    expect(limiter.take("k1", 0)).toEqual({ ok: true });
    expect(limiter.take("k2", 10_000)).toEqual({ ok: true });
    expect(limiter.take("k3", 20_000)).toEqual({ ok: false, retryAfterSeconds: 40 });
    expect(limiter.check("k1", 20_000)).toEqual({ ok: false, retryAfterSeconds: 40 });
    expect(limiter.take("k3", 60_000)).toEqual({ ok: true });
    expect(limiter.check("k2", 60_000)).toEqual({ ok: false, retryAfterSeconds: 10 });
  });

  test("postgres store rejects invalid table names to prevent SQL injection", () => {
    const sql = makeMockSql(async <T extends unknown[]>() => [] as unknown as T);
    const invalidNames = [
      "",
      "1starts_with_digit",
      "Upper_Case",
      "schema.table",
      'vanr"rate',
      "vanr; DROP TABLE users;--",
      "vanr-rate-limits",
      "a".repeat(64),
    ];
    for (const tableName of invalidNames) {
      expect(() => createPostgresRateLimitStore(sql, { tableName })).toThrow("Invalid rate limit table name");
    }

    expect(() => createPostgresRateLimitStore(sql, { tableName: "vanr_rate_limits" })).not.toThrow();
    expect(() => createPostgresRateLimitStore(sql, { tableName: "_rl_1" })).not.toThrow();
    expect(() => createPostgresRateLimitStore(sql, { tableName: "a".repeat(63) })).not.toThrow();
  });

  test("postgres store acquires transaction-scoped advisory lock before capacity-checked upsert", async () => {
    const queries: { inTx: boolean; query: string; params?: (string | number | boolean | null)[] }[] = [];
    const sql: SqlExecutor = {
      async unsafe<T extends unknown[]>(query: string, params?: (string | number | boolean | null)[]) {
        queries.push({ inTx: false, query, params });
        return [] as unknown as T;
      },
      async begin(fn) {
        return fn({
          async unsafe<T extends unknown[]>(query: string, params?: (string | number | boolean | null)[]) {
            queries.push({ inTx: true, query, params });
            if (query.startsWith("WITH pruned")) {
              return [{ allowed: true }] as unknown as T;
            }
            return [] as unknown as T;
          },
        });
      },
    };
    const store = createPostgresRateLimitStore(sql, { tableName: "custom_rl" });
    await store.ensureTable();
    expect(queries[0]?.query).toContain('CREATE UNLOGGED TABLE IF NOT EXISTS "custom_rl"');

    const injectedKey = "k'; DROP TABLE users;--";
    const limiter = createAsyncSlidingWindowLimiter({ max: 3, windowMs: 10_000, maxBuckets: 5 }, store);
    expect(await limiter.take(injectedKey, 1_000)).toEqual({ ok: true });
    expect(queries[1]).toEqual({
      inTx: true,
      query: "SELECT pg_advisory_xact_lock($1::bigint)",
      params: [rateLimitLockKey("custom_rl").toString()],
    });
    expect(queries[2]?.inTx).toBe(true);
    expect(queries[2]?.query).not.toContain(injectedKey);
    expect(queries[2]?.query).toContain("AND bucket_key <> $1");
    expect(queries[2]?.params).toEqual([injectedKey, 1_000, 10_000, 3, 5]);
  });

  test("postgres store fails closed on empty rows, invalid verdicts, saturation, zero caps, and malformed hits", async () => {
    let nextRows: unknown[] = [];
    const sql = makeMockSql(async <T extends unknown[]>(query: string) => {
      if (query.startsWith("SELECT pg_advisory_xact_lock")) return [] as unknown as T;
      return nextRows as T;
    });
    const store = createPostgresRateLimitStore(sql);

    const closedWindow = { max: 2, windowMs: 10_000, maxBuckets: 2 };
    nextRows = [];
    expect(await store.take("k1", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 10 });

    nextRows = [{ allowed: "true", current_hits: [] }];
    expect(await store.take("k1", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 10 });

    nextRows = [{ allowed: false, current_hits: ["1000", "2000"] }];
    expect(await store.take("k1", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 6 });

    nextRows = [
      { allowed: false, has_key: false, active_buckets: 2, soonest_expires_at: "12000", current_hits: null },
    ];
    expect(await store.take("k3", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 7 });

    expect(await store.take("k1", 5_000, { max: 0, windowMs: 10_000, maxBuckets: 2 })).toEqual({
      ok: false,
      retryAfterSeconds: 10,
    });
    expect(await store.take("k1", 5_000, { max: 2, windowMs: 10_000, maxBuckets: 0 })).toEqual({
      ok: false,
      retryAfterSeconds: 10,
    });
    expect(await store.check("k1", 5_000, { max: 0, windowMs: 10_000, maxBuckets: 2 })).toEqual({
      ok: false,
      retryAfterSeconds: 10,
    });

    nextRows = [];
    expect(await store.check("k1", 5_000, closedWindow)).toEqual({ ok: true });

    nextRows = [{ hits: "corrupted" }];
    expect(await store.check("k1", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 10 });

    nextRows = [{ hits: ["1000", "3000"] }];
    expect(await store.check("k1", 5_000, closedWindow)).toEqual({ ok: false, retryAfterSeconds: 6 });
  });

  test("takeSharedOrLocal and checkSharedOrLocal namespace keys and fail closed on store errors", async () => {
    const cfg = { max: 1, windowMs: 15_000 };
    const local = createSlidingWindowLimiter(cfg);
    const seenKeys: string[] = [];
    const memory = createMemoryRateLimitStore();
    const shared: AsyncRateLimitStore = {
      check: async (key, now, win) => {
        seenKeys.push(`check:${key}`);
        return memory.check(key, now, win);
      },
      take: async (key, now, win) => {
        seenKeys.push(`take:${key}`);
        return memory.take(key, now, win);
      },
    };

    expect(await takeSharedOrLocal(shared, local, cfg, "nsA", "u1", 1_000)).toEqual({ ok: true });
    expect(await takeSharedOrLocal(shared, local, cfg, "nsB", "u1", 1_000)).toEqual({ ok: true });
    expect(await checkSharedOrLocal(shared, local, cfg, "nsA", "u1", 1_000)).toEqual({
      ok: false,
      retryAfterSeconds: 15,
    });
    expect(seenKeys).toEqual(["take:nsA:u1", "take:nsB:u1", "check:nsA:u1"]);

    const broken: AsyncRateLimitStore = {
      check: async () => {
        throw new Error("db unreachable");
      },
      take: async () => {
        throw new Error("db unreachable");
      },
    };
    expect(await takeSharedOrLocal(broken, local, cfg, "nsA", "u1", 1_000)).toEqual({
      ok: false,
      retryAfterSeconds: 15,
    });
    expect(await checkSharedOrLocal(broken, local, cfg, "nsA", "u1", 1_000)).toEqual({
      ok: false,
      retryAfterSeconds: 15,
    });
  });
});
