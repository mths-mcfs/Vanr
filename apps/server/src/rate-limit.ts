// In-process keyed sliding-window rate limiter with bounded bucket memory.

export interface RateLimitConfig {
  max: number;
  windowMs: number;
  maxBuckets?: number;
}

export type RateLimitVerdict = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface SlidingWindowLimiter {
  /** Rejects without consuming a slot if the key is already at `max` in the current window. */
  check(key: string, now: number): RateLimitVerdict;
  /** Records a hit when within the window; otherwise returns `retryAfterSeconds`. */
  take(key: string, now: number): RateLimitVerdict;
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

export function createSlidingWindowLimiter(config: RateLimitConfig): SlidingWindowLimiter {
  const { max, windowMs, maxBuckets = 10_000 } = config;
  const hits = new Map<string, number[]>();

  return {
    check(key, now) {
      const recent = pruneWindow(hits, key, now, windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, windowMs) };
      }
      return { ok: true };
    },
    take(key, now) {
      const recent = pruneWindow(hits, key, now, windowMs);
      if (!hits.has(key) && hits.size >= maxBuckets) {
        for (const [k, ts] of hits) if (!ts.some((t) => now - t < windowMs)) hits.delete(k);
        // Never evict an active bucket: fail closed while all buckets hold live entries in the window.
        if (hits.size >= maxBuckets) {
          return { ok: false, retryAfterSeconds: soonestBucketFreeSeconds(hits, now, windowMs) };
        }
      }
      hits.delete(key);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, windowMs) };
      }
      insertSorted(recent, now);
      hits.set(key, recent);
      return { ok: true };
    },
  };
}
