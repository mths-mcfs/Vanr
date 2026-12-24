import { describe, expect, test } from "bun:test";
import { createSlidingWindowLimiter } from "../src/rate-limit";

describe("createSlidingWindowLimiter", () => {
  test("enforces max per window, returns retryAfterSeconds, and resets after windowMs", () => {
    const limiter = createSlidingWindowLimiter({ max: 2, windowMs: 10_000 });
    expect(limiter.take("a", 0)).toEqual({ ok: true });
    expect(limiter.take("a", 2_000)).toEqual({ ok: true });
    expect(limiter.check("a", 3_000)).toEqual({ ok: false, retryAfterSeconds: 7 });
    expect(limiter.take("a", 3_000)).toEqual({ ok: false, retryAfterSeconds: 7 });
    // Separate key is independent.
    expect(limiter.take("b", 3_000)).toEqual({ ok: true });
    // Window rolls off the first hit at t=10_000.
    expect(limiter.check("a", 10_000)).toEqual({ ok: true });
    expect(limiter.take("a", 10_000)).toEqual({ ok: true });
    expect(limiter.take("a", 10_500)).toEqual({ ok: false, retryAfterSeconds: 2 });
  });

  test("fails closed instead of evicting active buckets when maxBuckets is saturated", () => {
    const limiter = createSlidingWindowLimiter({ max: 1, windowMs: 60_000, maxBuckets: 2 });
    expect(limiter.take("k1", 0)).toEqual({ ok: true });
    expect(limiter.take("k2", 10_000)).toEqual({ ok: true });
    expect(limiter.take("k3", 20_000)).toEqual({ ok: false, retryAfterSeconds: 40 });
    expect(limiter.check("k1", 20_000)).toEqual({ ok: false, retryAfterSeconds: 40 });
    expect(limiter.check("k2", 20_000)).toEqual({ ok: false, retryAfterSeconds: 50 });
    expect(limiter.take("k3", 60_000)).toEqual({ ok: true });
    expect(limiter.check("k2", 60_000)).toEqual({ ok: false, retryAfterSeconds: 10 });
  });

  test("preserves chronological order and window boundaries on out-of-order completion timestamps", () => {
    const limiter = createSlidingWindowLimiter({ max: 2, windowMs: 10_000 });
    expect(limiter.take("k", 5_000)).toEqual({ ok: true });
    expect(limiter.take("k", 2_000)).toEqual({ ok: true });
    expect(limiter.check("k", 6_000)).toEqual({ ok: false, retryAfterSeconds: 6 });
    expect(limiter.take("k", 11_999)).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(limiter.take("k", 12_000)).toEqual({ ok: true });
    expect(limiter.check("k", 12_500)).toEqual({ ok: false, retryAfterSeconds: 3 });
    expect(limiter.check("k", 15_000)).toEqual({ ok: true });
  });

  test("check does not consume a slot", () => {
    const limiter = createSlidingWindowLimiter({ max: 1, windowMs: 10_000 });
    expect(limiter.check("x", 0)).toEqual({ ok: true });
    expect(limiter.check("x", 1)).toEqual({ ok: true });
    expect(limiter.take("x", 2)).toEqual({ ok: true });
    expect(limiter.check("x", 3)).toEqual({ ok: false, retryAfterSeconds: 10 });
  });
});
