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

function retryAfter(recent: readonly number[], now: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowMs - (now - (recent[0] ?? now))) / 1000));
}

export function createSlidingWindowLimiter(config: RateLimitConfig): SlidingWindowLimiter {
  const { max, windowMs, maxBuckets = 10_000 } = config;
  const hits = new Map<string, number[]>();
  let tick = 0;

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
      if (hits.size > maxBuckets || (hits.size === maxBuckets && !hits.has(key) && (tick++ & 0x3f) === 0)) {
        for (const [k, ts] of hits) if (!ts.some((t) => now - t < windowMs)) hits.delete(k);
      }
      if (!hits.has(key) && hits.size >= maxBuckets) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
      hits.delete(key);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: retryAfter(recent, now, windowMs) };
      }
      recent.push(now);
      hits.set(key, recent);
      return { ok: true };
    },
  };
}
