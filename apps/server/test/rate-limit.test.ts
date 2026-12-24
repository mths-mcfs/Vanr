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

  test("evicts oldest buckets when distinct keys exceed maxBuckets inside the window", () => {
    const limiter = createSlidingWindowLimiter({ max: 1, windowMs: 60_000, maxBuckets: 2 });
    expect(limiter.take("k1", 0)).toEqual({ ok: true });
    expect(limiter.take("k2", 1)).toEqual({ ok: true });
    // k3 evicts oldest active key k1, keeping total buckets bounded.
    expect(limiter.take("k3", 2)).toEqual({ ok: true });
    expect(limiter.check("k2", 3)).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(limiter.check("k3", 3)).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(limiter.check("k1", 3)).toEqual({ ok: true });
  });

  test("check does not consume a slot", () => {
    const limiter = createSlidingWindowLimiter({ max: 1, windowMs: 10_000 });
    expect(limiter.check("x", 0)).toEqual({ ok: true });
    expect(limiter.check("x", 1)).toEqual({ ok: true });
    expect(limiter.take("x", 2)).toEqual({ ok: true });
    expect(limiter.check("x", 3)).toEqual({ ok: false, retryAfterSeconds: 10 });
  });
});
