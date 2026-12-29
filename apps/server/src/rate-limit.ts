import { createHash } from "node:crypto";
import { log } from "./logger";

export interface RateLimitConfig {
  max: number;
  windowMs: number;
  maxBuckets?: number;
}

export interface RateLimitWindow {
  max: number;
  windowMs: number;
  maxBuckets: number;
}

export type RateLimitVerdict = { ok: true } | { ok: false; retryAfterSeconds: number };
export type RateLimitCountVerdict =
  | { ok: true; count: number }
  | { ok: false; retryAfterSeconds: number; count?: number };

export interface SlidingWindowLimiter {
  check(key: string, now: number): RateLimitVerdict;
  take(key: string, now: number): RateLimitVerdict;
}

export interface AsyncSlidingWindowLimiter {
  check(key: string, now: number): Promise<RateLimitVerdict>;
  take(key: string, now: number): Promise<RateLimitVerdict>;
}

export interface RateLimitStore {
  check(key: string, now: number, window: RateLimitWindow): RateLimitVerdict;
  take(key: string, now: number, window: RateLimitWindow): RateLimitVerdict;
  takeWithCount?(
    key: string,
    now: number,
    window: RateLimitWindow,
    idempotencyKey?: string,
  ): RateLimitCountVerdict;
}

export interface AsyncRateLimitStore {
  check(key: string, now: number, window: RateLimitWindow): Promise<RateLimitVerdict>;
  take(key: string, now: number, window: RateLimitWindow): Promise<RateLimitVerdict>;
  takeWithCount?(
    key: string,
    now: number,
    window: RateLimitWindow,
    idempotencyKey?: string,
  ): Promise<RateLimitCountVerdict>;
}

export interface SqlQueryExecutor {
  unsafe<T extends unknown[] = Record<string, unknown>[]>(
    query: string,
    parameters?: (string | number | boolean | null)[],
  ): Promise<T>;
}

export interface SqlExecutor extends SqlQueryExecutor {
  begin<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T>;
}

const DEFAULT_MAX_BUCKETS = 10_000;
const DEFAULT_TABLE_NAME = "vanr_rate_limits";
const TABLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED_LOCK_MIN = 7_310_010n;
const RESERVED_LOCK_MAX = 7_310_029n;

export function rateLimitLockKey(tableName: string): bigint {
  const digest = createHash("sha256").update(`vanr:rate_limit:${tableName}`, "utf8").digest();
  let key = digest.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
  if (key === 0n || (key >= RESERVED_LOCK_MIN && key <= RESERVED_LOCK_MAX)) {
    key += 1_000_000n;
  }
  return key;
}

function resolveWindow(config: RateLimitConfig): RateLimitWindow {
  return {
    max: config.max,
    windowMs: config.windowMs,
    maxBuckets: config.maxBuckets ?? DEFAULT_MAX_BUCKETS,
  };
}

function pruneWindow(hits: Map<string, number[]>, key: string, now: number, windowMs: number): number[] {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length === 0) hits.delete(key);
  return recent;
}

function insertSorted(timestamps: number[], value: number): void {
  if (timestamps.length === 0 || value >= (timestamps[timestamps.length - 1] as number)) {
    timestamps.push(value);
    return;
  }
  let idx = timestamps.length;
  while (idx > 0 && (timestamps[idx - 1] as number) > value) idx--;
  timestamps.splice(idx, 0, value);
}

function retryAfter(recent: readonly number[], now: number, windowMs: number): number {
  const oldest = recent.reduce((min, t) => (t < min ? t : min), recent[0] ?? now);
  return Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
}

function soonestBucketFreeSeconds(hits: Map<string, number[]>, now: number, windowMs: number): number {
  let minLatest = Number.POSITIVE_INFINITY;
  for (const ts of hits.values()) {
    const latest = ts[ts.length - 1];
    if (latest !== undefined && latest < minLatest) minLatest = latest;
  }
  const base = Number.isFinite(minLatest) ? minLatest : now;
  return Math.max(1, Math.ceil((windowMs - (now - base)) / 1000));
}

function defaultRetryAfter(windowMs: number): number {
  return Math.max(1, Math.ceil(windowMs / 1000));
}

function parseHits(raw: unknown, now: number, windowMs: number): number[] {
  if (!Array.isArray(raw)) return [];
  const recent: number[] = [];
  for (const item of raw) {
    const ts = Number(item);
    if (Number.isFinite(ts) && now - ts < windowMs) recent.push(ts);
  }
  return recent;
}

export function createMemoryRateLimitStore(maxBuckets?: number): RateLimitStore {
  const hits = new Map<string, number[]>();
  const idempotency = new Map<string, { verdict: RateLimitCountVerdict; expiresAt: number }>();

  const pruneIdempotency = (now: number, cap: number) => {
    for (const [k, entry] of idempotency) {
      if (entry.expiresAt <= now) idempotency.delete(k);
    }
    const maxEntries = Math.max(1, cap * 2);
    while (idempotency.size > maxEntries) {
      const oldest = idempotency.keys().next().value;
      if (oldest === undefined) break;
      idempotency.delete(oldest);
    }
  };

  const takeInternal = (key: string, now: number, window: RateLimitWindow): RateLimitCountVerdict => {
    const cap = maxBuckets ?? window.maxBuckets;
    const recent = pruneWindow(hits, key, now, window.windowMs);
    if (!hits.has(key) && hits.size >= cap) {
      for (const [k, ts] of hits) if (!ts.some((t) => now - t < window.windowMs)) hits.delete(k);
      if (hits.size >= cap) {
        return { ok: false, retryAfterSeconds: soonestBucketFreeSeconds(hits, now, window.windowMs) };
      }
    }
    hits.delete(key);
    if (recent.length >= window.max) {
      hits.set(key, recent);
      return {
        ok: false,
        retryAfterSeconds: retryAfter(recent, now, window.windowMs),
        count: recent.length,
      };
    }
    insertSorted(recent, now);
    hits.set(key, recent);
    return { ok: true, count: recent.length };
  };

  return {
    check(key, now, window) {
      const recent = pruneWindow(hits, key, now, window.windowMs);
      if (recent.length >= window.max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, window.windowMs) };
      }
      return { ok: true };
    },
    take(key, now, window) {
      const res = takeInternal(key, now, window);
      return res.ok ? { ok: true } : { ok: false, retryAfterSeconds: res.retryAfterSeconds };
    },
    takeWithCount(key, now, window, idempotencyKey) {
      if (!idempotencyKey) return takeInternal(key, now, window);
      const cap = maxBuckets ?? window.maxBuckets;
      const existing = idempotency.get(idempotencyKey);
      if (existing) {
        if (existing.expiresAt > now) return existing.verdict;
        idempotency.delete(idempotencyKey);
      }
      const verdict = takeInternal(key, now, window);
      idempotency.set(idempotencyKey, { verdict, expiresAt: now + window.windowMs });
      if (idempotency.size > cap * 2) pruneIdempotency(now, cap);
      return verdict;
    },
  };
}

export function createSlidingWindowLimiter(
  config: RateLimitConfig,
  store: RateLimitStore = createMemoryRateLimitStore(config.maxBuckets),
): SlidingWindowLimiter {
  const window = resolveWindow(config);
  return {
    check: (key, now) => store.check(key, now, window),
    take: (key, now) => store.take(key, now, window),
  };
}

export function createAsyncSlidingWindowLimiter(
  config: RateLimitConfig,
  store: AsyncRateLimitStore,
): AsyncSlidingWindowLimiter {
  const window = resolveWindow(config);
  return {
    check: (key, now) => store.check(key, now, window),
    take: (key, now) => store.take(key, now, window),
  };
}

export async function checkSharedOrLocal(
  shared: AsyncRateLimitStore | undefined,
  local: SlidingWindowLimiter,
  config: RateLimitConfig,
  namespace: string,
  key: string,
  now: number,
): Promise<RateLimitVerdict> {
  if (!shared) return local.check(key, now);
  const window = resolveWindow(config);
  try {
    return await shared.check(`${namespace}:${key}`, now, window);
  } catch (err) {
    log.warn("rate_limit.store_error", { op: "check", namespace, err });
    return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
  }
}

export async function takeSharedOrLocal(
  shared: AsyncRateLimitStore | undefined,
  local: SlidingWindowLimiter,
  config: RateLimitConfig,
  namespace: string,
  key: string,
  now: number,
): Promise<RateLimitVerdict> {
  if (!shared) return local.take(key, now);
  const window = resolveWindow(config);
  try {
    return await shared.take(`${namespace}:${key}`, now, window);
  } catch (err) {
    log.warn("rate_limit.store_error", { op: "take", namespace, err });
    return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
  }
}

export interface BoundRateLimiter {
  check(shared: AsyncRateLimitStore | undefined, key: string, now: number): Promise<RateLimitVerdict>;
  take(shared: AsyncRateLimitStore | undefined, key: string, now: number): Promise<RateLimitVerdict>;
}

export function createBoundRateLimiter(config: RateLimitConfig, namespace: string): BoundRateLimiter {
  const local = createSlidingWindowLimiter(config);
  return {
    check: (shared, key, now) => checkSharedOrLocal(shared, local, config, namespace, key, now),
    take: (shared, key, now) => takeSharedOrLocal(shared, local, config, namespace, key, now),
  };
}

interface TakeRow {
  allowed?: unknown;
  soonest_expires_at?: unknown;
  upserted_hits?: unknown;
  current_hits?: unknown;
}

interface CheckRow {
  hits?: unknown;
}

export function createPostgresRateLimitStore(
  sql: SqlExecutor,
  opts: { tableName?: string } = {},
): AsyncRateLimitStore & { ensureTable(): Promise<void> } {
  const tableName = opts.tableName ?? DEFAULT_TABLE_NAME;
  if (!TABLE_NAME_RE.test(tableName)) {
    throw new Error(`Invalid rate limit table name: ${tableName}`);
  }
  const quotedTable = `"${tableName}"`;
  const lockKey = rateLimitLockKey(tableName).toString();
  const lockSql = "SELECT pg_advisory_xact_lock($1::bigint)";
  const checkSql = `SELECT hits FROM ${quotedTable} WHERE bucket_key = $1`;
  const takeSql = [
    `WITH pruned AS (DELETE FROM ${quotedTable} WHERE expires_at <= $2::bigint AND bucket_key <> $1),`,
    `existing AS (SELECT count(*)::int AS active_buckets, bool_or(bucket_key = $1) AS has_key, min(expires_at) AS soonest_expires_at FROM ${quotedTable} WHERE expires_at > $2::bigint AND bucket_key NOT LIKE '__idem:%'),`,
    `upserted AS (`,
    `INSERT INTO ${quotedTable} (bucket_key, hits, expires_at)`,
    `SELECT $1, ARRAY[$2::bigint], ($2::bigint + $3::bigint) FROM existing`,
    `WHERE $4::int > 0 AND (COALESCE(existing.has_key, false) OR existing.active_buckets < $5::int)`,
    `ON CONFLICT (bucket_key) DO UPDATE`,
    `SET hits = (SELECT COALESCE(array_agg(t ORDER BY t), ARRAY[]::bigint[]) FROM unnest(array_append(ARRAY(SELECT h FROM unnest(${quotedTable}.hits) AS h WHERE $2::bigint - h < $3::bigint), $2::bigint)) AS t),`,
    `expires_at = GREATEST(${quotedTable}.expires_at, $2::bigint + $3::bigint)`,
    `WHERE (SELECT count(*) FROM unnest(${quotedTable}.hits) AS h WHERE $2::bigint - h < $3::bigint) < $4::int`,
    `RETURNING hits`,
    `)`,
    `SELECT EXISTS(SELECT 1 FROM upserted) AS allowed,`,
    `existing.soonest_expires_at,`,
    `(SELECT hits FROM upserted) AS upserted_hits,`,
    `(SELECT hits FROM ${quotedTable} WHERE bucket_key = $1) AS current_hits`,
    `FROM existing`,
  ].join(" ");
  const createTableSql =
    `CREATE UNLOGGED TABLE IF NOT EXISTS ${quotedTable} (` +
    `bucket_key text PRIMARY KEY, ` +
    `hits bigint[] NOT NULL, ` +
    `expires_at bigint NOT NULL)`;

  return {
    async ensureTable() {
      await sql.unsafe(createTableSql);
    },
    async check(key, now, window) {
      if (window.max <= 0) {
        return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
      }
      const rows = await sql.unsafe<CheckRow[]>(checkSql, [key]);
      const row = rows[0];
      if (!row) return { ok: true };
      if (!Array.isArray(row.hits)) {
        return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
      }
      const recent = parseHits(row.hits, now, window.windowMs);
      if (recent.length >= window.max) {
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, window.windowMs) };
      }
      return { ok: true };
    },
    async take(key, now, window) {
      if (window.max <= 0 || window.maxBuckets <= 0) {
        return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
      }
      const rows = await sql.begin(async (tx) => {
        await tx.unsafe(lockSql, [lockKey]);
        return tx.unsafe<TakeRow[]>(takeSql, [key, now, window.windowMs, window.max, window.maxBuckets]);
      });
      const row = rows[0];
      if (!row) {
        return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
      }
      if (row.allowed === true) return { ok: true };
      const recent = parseHits(row.current_hits, now, window.windowMs);
      if (recent.length >= window.max) {
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, window.windowMs) };
      }
      const soonest = Number(row.soonest_expires_at);
      if (Number.isFinite(soonest) && soonest > now) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((soonest - now) / 1000)) };
      }
      return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
    },
    async takeWithCount(key, now, window, idempotencyKey) {
      if (window.max <= 0 || window.maxBuckets <= 0) {
        return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
      }
      const idemKey = idempotencyKey ? `__idem:${idempotencyKey}` : null;
      return sql.begin(async (tx) => {
        await tx.unsafe(lockSql, [lockKey]);
        if (idemKey) {
          const cachedRows = await tx.unsafe<CheckRow[]>(
            `SELECT hits FROM ${quotedTable} WHERE bucket_key = $1 AND expires_at > $2::bigint`,
            [idemKey, now],
          );
          const cached = cachedRows[0]?.hits;
          if (Array.isArray(cached) && cached.length === 3) {
            const okFlag = Number(cached[0]);
            const count = Number(cached[1]);
            const retryAfterSeconds = Number(cached[2]);
            if (Number.isFinite(okFlag) && Number.isFinite(count) && Number.isFinite(retryAfterSeconds)) {
              return okFlag === 1 ? { ok: true, count } : { ok: false, retryAfterSeconds, count };
            }
          }
        }
        const rows = await tx.unsafe<TakeRow[]>(takeSql, [
          key,
          now,
          window.windowMs,
          window.max,
          window.maxBuckets,
        ]);
        const row = rows[0];
        if (!row) {
          return { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
        }
        let verdict: RateLimitCountVerdict;
        if (row.allowed === true) {
          verdict = { ok: true, count: parseHits(row.upserted_hits, now, window.windowMs).length };
        } else {
          const recent = parseHits(row.current_hits, now, window.windowMs);
          if (recent.length >= window.max) {
            verdict = {
              ok: false,
              retryAfterSeconds: retryAfter(recent, now, window.windowMs),
              count: recent.length,
            };
          } else {
            const soonest = Number(row.soonest_expires_at);
            verdict =
              Number.isFinite(soonest) && soonest > now
                ? { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((soonest - now) / 1000)) }
                : { ok: false, retryAfterSeconds: defaultRetryAfter(window.windowMs) };
          }
        }
        if (idemKey) {
          await tx.unsafe(
            `INSERT INTO ${quotedTable} (bucket_key, hits, expires_at) VALUES ($1, ARRAY[$2::bigint, $3::bigint, $4::bigint], $5::bigint) ON CONFLICT (bucket_key) DO UPDATE SET hits = EXCLUDED.hits, expires_at = EXCLUDED.expires_at`,
            [
              idemKey,
              verdict.ok ? 1 : 0,
              verdict.count ?? 0,
              verdict.ok ? 0 : verdict.retryAfterSeconds,
              now + window.windowMs,
            ],
          );
        }
        return verdict;
      });
    },
  };
}
