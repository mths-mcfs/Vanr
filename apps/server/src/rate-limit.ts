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
}

export interface AsyncRateLimitStore {
  check(key: string, now: number, window: RateLimitWindow): Promise<RateLimitVerdict>;
  take(key: string, now: number, window: RateLimitWindow): Promise<RateLimitVerdict>;
}

export interface SqlExecutor {
  unsafe<T extends unknown[] = Record<string, unknown>[]>(
    query: string,
    parameters?: (string | number | boolean | null)[],
  ): Promise<T>;
}

const DEFAULT_MAX_BUCKETS = 10_000;
const DEFAULT_TABLE_NAME = "vanr_rate_limits";
const TABLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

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
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, window.windowMs) };
      }
      insertSorted(recent, now);
      hits.set(key, recent);
      return { ok: true };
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

interface TakeRow {
  allowed?: unknown;
  soonest_expires_at?: unknown;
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
  const checkSql = `SELECT hits FROM ${quotedTable} WHERE bucket_key = $1`;
  const takeSql = [
    `WITH pruned AS (DELETE FROM ${quotedTable} WHERE expires_at <= $2::bigint AND bucket_key <> $1),`,
    `existing AS (SELECT count(*)::int AS active_buckets, bool_or(bucket_key = $1) AS has_key, min(expires_at) AS soonest_expires_at FROM ${quotedTable} WHERE expires_at > $2::bigint),`,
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
      const rows = await sql.unsafe<TakeRow[]>(takeSql, [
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
  };
}
