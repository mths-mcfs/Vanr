import { describe, expect, test } from "bun:test";
import { batchIdempotencyKey, type DebounceBatch, type DebounceClock, DebounceQueue } from "../src/debounce";

/** A clock the test moves by hand: timers fire in order as time passes. */
function manualClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: DebounceClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(++next, { at: now + ms, fn });
      return next;
    },
    clearTimeout: (h) => {
      timers.delete(h as number);
    },
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      await Promise.resolve();
    }
    now = end;
  };
  return { clock, advance };
}

interface Msg {
  id: string;
}
const msg = (id: string): Msg => ({ id });

/** A turn that waits until the test releases it, then persists only if the fence passes. */
function harness(quietMs = 1000, maxWaitMs = 5000) {
  const { clock, advance } = manualClock();
  const started: DebounceBatch<Msg>[] = [];
  const persisted: { key: string; ids: string[] }[] = [];
  const release: (() => void)[] = [];
  const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
    quietMs,
    maxWaitMs,
    clock,
    run: async (batch) => {
      started.push(batch);
      await new Promise<void>((resolve, reject) => {
        release.push(resolve);
        batch.signal.addEventListener("abort", () => reject(batch.signal.reason), { once: true });
      });
      if (queue.fence(batch))
        persisted.push({ key: batch.batchIdempotencyKey, ids: batch.items.map((i) => i.id) });
    },
  });
  const finishTurn = async () => {
    release.pop()?.();
    await queue.idle();
  };
  return { queue, advance, started, persisted, finishTurn };
}

describe("the debounce queue", () => {
  test("a burst within the quiet window becomes one batch, in arrival order", async () => {
    const h = harness();
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) {
      h.queue.push("conv", msg(id));
      await h.advance(400);
    }
    expect(h.started).toHaveLength(0);
    await h.advance(1000);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]?.generation).toBe(5);
    await h.finishTurn();
    expect(h.persisted).toEqual([
      {
        key: batchIdempotencyKey("conv", ["m1", "m2", "m3", "m4", "m5"]),
        ids: ["m1", "m2", "m3", "m4", "m5"],
      },
    ]);
    expect(h.queue.pending("conv")).toEqual([]);
  });

  test("a message arriving mid-generation aborts the stale turn, which persists nothing", async () => {
    const h = harness();
    h.queue.push("conv", msg("m1"));
    await h.advance(1000);
    const stale = h.started[0];
    h.queue.push("conv", msg("m2"));
    expect(stale?.signal.aborted).toBe(true);
    expect(stale && h.queue.fence(stale)).toBe(false);
    await h.queue.idle();
    await h.advance(1000);
    expect(h.started).toHaveLength(2);
    expect(h.started[1]?.items.map((i) => i.id)).toEqual(["m1", "m2"]);
    await h.finishTurn();
    expect(h.persisted.map((p) => p.ids)).toEqual([["m1", "m2"]]);
  });

  test("once fenced, a turn is no longer aborted and the new message waits for the next turn", async () => {
    const { clock, advance } = manualClock();
    const batches: DebounceBatch<Msg>[] = [];
    let unblock: () => void = () => {};
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 100,
      maxWaitMs: 1000,
      clock,
      run: async (batch) => {
        batches.push(batch);
        if (!queue.fence(batch) || batches.length > 1) return;
        await new Promise<void>((resolve) => {
          unblock = resolve;
        });
      },
    });
    queue.push("conv", msg("m1"));
    await advance(100);
    queue.push("conv", msg("m2"));
    expect(batches[0]?.signal.aborted).toBe(false);
    await advance(100);
    expect(batches).toHaveLength(1);
    unblock();
    await queue.idle();
    expect(batches.map((b) => b.items.map((i) => i.id))).toEqual([["m1"], ["m2"]]);
  });

  test("a steady stream still starts a turn by the maximum wait", async () => {
    const h = harness(1000, 3000);
    for (let i = 0; i < 10; i++) {
      h.queue.push("conv", msg(`m${i}`));
      await h.advance(500);
      if (h.started.length) break;
    }
    expect(h.started).toHaveLength(1);
    expect(h.started[0]?.items.length).toBeGreaterThanOrEqual(6);
    expect(h.started[0]?.items.length).toBeLessThanOrEqual(7);
  });

  test("conversations debounce independently and the same id is queued once", async () => {
    const h = harness();
    expect(h.queue.push("a", msg("x"))).toBe(true);
    expect(h.queue.push("a", msg("x"))).toBe(false);
    h.queue.push("b", msg("x"));
    expect(h.queue.generation("a")).toBe(1);
    await h.advance(1000);
    expect(h.started.map((b) => b.key).sort()).toEqual(["a", "b"]);
    expect(h.started[0]?.batchIdempotencyKey).not.toBe(h.started[1]?.batchIdempotencyKey);
  });

  test("a failed turn, or a persist that fails after the fence, keeps its batch for a retry under the same key", async () => {
    const { clock, advance } = manualClock();
    const errors: unknown[] = [];
    const keys: string[] = [];
    const saved: string[][] = [];
    const failures = ["model down", "insert failed"];
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 100,
      clock,
      run: async (batch) => {
        keys.push(batch.batchIdempotencyKey);
        const failure = failures.shift();
        if (failure === "model down") throw new Error(failure);
        if (!queue.fence(batch)) return;
        if (failure) throw new Error(failure);
        saved.push(batch.items.map((i) => i.id));
      },
      onError: (err) => errors.push(err),
    });
    queue.push("conv", msg("m1"));
    await advance(10);
    await queue.idle();
    expect(queue.pending("conv").map((i) => i.id)).toEqual(["m1"]);
    queue.retry("conv");
    await queue.idle();
    expect(queue.pending("conv").map((i) => i.id)).toEqual(["m1"]);
    queue.retry("conv");
    await queue.idle();
    expect(errors.map((e) => (e as Error).message)).toEqual(["model down", "insert failed"]);
    expect(saved).toEqual([["m1"]]);
    expect(new Set(keys)).toEqual(new Set([batchIdempotencyKey("conv", ["m1"])]));
    expect(queue.pending("conv")).toEqual([]);
  });

  /** Sol's probe: `a` fences at 10 and its save holds; `b` arrives during the save. */
  function overlap(saveFails: boolean) {
    const { clock, advance } = manualClock();
    const runs: { at: number; ids: string[] }[] = [];
    const saved = new Map<string, string[]>();
    const errors: string[] = [];
    const hold = Promise.withResolvers<void>();
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 80,
      clock,
      run: async (batch) => {
        const ids = batch.items.map((i) => i.id);
        runs.push({ at: clock.now(), ids });
        if (!queue.fence(batch)) return;
        if (!saved.has(batch.batchIdempotencyKey)) saved.set(batch.batchIdempotencyKey, ids);
        if (runs.length > 1) return;
        await hold.promise;
        if (saveFails) throw new Error("commit ack lost");
      },
      onError: (err) => errors.push((err as Error).message),
    });
    return { queue, advance, runs, saved, errors, release: hold.resolve };
  }

  test("a fenced save that fails retries as the same batch and key; a newer message gets its own batch", async () => {
    const o = overlap(true);
    o.queue.push("conv", msg("a"));
    await o.advance(10);
    o.queue.push("conv", msg("b"));
    await o.advance(10);
    expect(o.queue.pending("conv").map((i) => i.id)).toEqual(["a", "b"]);
    o.release();
    await o.queue.idle();
    expect(o.errors).toEqual(["commit ack lost"]);
    expect(o.runs.map((r) => r.ids)).toEqual([["a"], ["a"], ["b"]]);
    expect([...o.saved.values()]).toEqual([["a"], ["b"]]);
    expect([...o.saved.keys()]).toEqual([
      batchIdempotencyKey("conv", ["a"]),
      batchIdempotencyKey("conv", ["b"]),
    ]);
    expect(o.queue.pending("conv")).toEqual([]);
  });

  test("messages arriving while a fenced batch saves get their own deadline", async () => {
    const o = overlap(false);
    o.queue.push("conv", msg("a"));
    await o.advance(79);
    o.queue.push("conv", msg("b"));
    o.release();
    await o.queue.idle();
    await o.advance(6);
    o.queue.push("conv", msg("c"));
    await o.advance(15);
    await o.queue.idle();
    expect(o.runs).toEqual([
      { at: 10, ids: ["a"] },
      { at: 95, ids: ["b", "c"] },
    ]);
  });

  test("a save that keeps failing retries once for a passed deadline, then waits for retry", async () => {
    const { clock, advance } = manualClock();
    const hold = Promise.withResolvers<void>();
    const runs: string[][] = [];
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 80,
      clock,
      run: async (batch) => {
        if (!queue.fence(batch)) throw new Error("unexpected fence failure");
        runs.push(batch.items.map((i) => i.id));
        if (runs.length === 1) await hold.promise;
        // Capped so a self-retrying queue fails the assertions below instead of starving the event loop.
        if (runs.length < 20) throw new Error("save unavailable");
      },
    });
    queue.push("c", msg("a"));
    await advance(10);
    queue.push("c", msg("b"));
    await advance(10);
    const timer = new Promise<string>((resolve) => setTimeout(() => resolve("fired"), 50));
    hold.resolve();
    await queue.idle();
    expect(runs).toEqual([["a"], ["a"]]);
    expect(await timer).toBe("fired");
    queue.retry("c");
    await queue.idle();
    expect(runs).toEqual([["a"], ["a"], ["a"]]);
    expect(queue.pending("c").map((i) => i.id)).toEqual(["a", "b"]);
  });

  test("a fenced save that fails after close is not restored or retried", async () => {
    const started = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const saved: string[] = [];
    let attempts = 0;
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 1,
      maxWaitMs: 5,
      async run(batch) {
        if (!queue.fence(batch)) throw new Error("unexpected fence failure");
        if (++attempts === 1) {
          started.resolve();
          await save.promise;
          throw new Error("save unavailable");
        }
        saved.push(...batch.items.map((i) => i.id));
      },
      onError: (_err, batch) => queue.retry(batch.key),
    });
    queue.push("c", msg("a"));
    await started.promise;
    queue.close();
    save.resolve();
    await queue.idle();
    expect({ attempts, savedAfterClose: saved }).toEqual({ attempts: 1, savedAfterClose: [] });
    expect(queue.pending("c")).toEqual([]);
    expect(queue.push("c", msg("b"))).toBe(false);
  });

  test("closing from onError stops a retry the failed save already scheduled", async () => {
    const { clock, advance } = manualClock();
    const hold = Promise.withResolvers<void>();
    const runs: string[][] = [];
    let closed = false;
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 80,
      clock,
      run: async (batch) => {
        runs.push(batch.items.map((i) => i.id));
        if (!queue.fence(batch) || closed) return;
        await hold.promise;
        throw new Error("save rejected");
      },
      onError: () => {
        closed = true;
        queue.close();
      },
    });
    queue.push("c", msg("a"));
    await advance(10);
    queue.push("c", msg("b"));
    await advance(10);
    hold.resolve();
    await queue.idle();
    expect(runs).toEqual([["a"]]);
    expect(queue.pending("c")).toEqual([]);
  });

  test("a callback that throws before returning its promise goes to onError like a rejection", async () => {
    const { clock, advance } = manualClock();
    const errors: unknown[] = [];
    const queue = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 100,
      clock,
      run: () => {
        throw new Error("threw synchronously");
      },
      onError: (err) => errors.push(err),
    });
    queue.push("conv", msg("m1"));
    await advance(10);
    await queue.idle();
    expect(errors.map((e) => (e as Error).message)).toEqual(["threw synchronously"]);
    expect(queue.pending("conv").map((i) => i.id)).toEqual(["m1"]);
  });

  test("generations keep growing across quiet periods, after the conversation went idle", async () => {
    const h = harness(10, 100);
    for (const id of ["a", "b", "c"]) {
      h.queue.push("conv", msg(id));
      await h.advance(10);
      await h.finishTurn();
    }
    expect(h.started.map((b) => b.generation)).toEqual([1, 2, 3]);
    expect(h.queue.generation("conv")).toBe(3);
  });

  test("a turn that came due during a persist waits for a new quiet window after a newer arrival", async () => {
    const { clock, advance } = manualClock();
    const runs: { at: number; ids: string[] }[] = [];
    let now = 0;
    let unblock: () => void = () => {};
    const queue: DebounceQueue<Msg> = new DebounceQueue<Msg>({
      quietMs: 10,
      maxWaitMs: 80,
      clock,
      run: async (batch) => {
        runs.push({ at: clock.now(), ids: batch.items.map((i) => i.id) });
        queue.fence(batch);
        if (runs.length === 1) await new Promise<void>((resolve) => (unblock = resolve));
      },
    });
    const at = async (t: number) => {
      await advance(t - now);
      now = t;
    };
    queue.push("conv", msg("a"));
    await at(40);
    queue.push("conv", msg("b"));
    await at(50);
    queue.push("conv", msg("c"));
    await at(51);
    unblock();
    await queue.idle();
    await at(55);
    queue.push("conv", msg("d"));
    await at(65);
    await queue.idle();
    expect(runs).toEqual([
      { at: 10, ids: ["a"] },
      { at: 65, ids: ["b", "c", "d"] },
    ]);
  });

  test("the idempotency key depends only on the conversation and the set of message ids", () => {
    expect(batchIdempotencyKey("c", ["a", "b"])).toBe(batchIdempotencyKey("c", ["b", "a"]));
    expect(batchIdempotencyKey("c", ["a", "b"])).not.toBe(batchIdempotencyKey("c", ["ab"]));
    expect(batchIdempotencyKey("c", ["a\0b"])).not.toBe(batchIdempotencyKey("c", ["a", "b"]));
    expect(batchIdempotencyKey("c", ["a"])).not.toBe(batchIdempotencyKey("d", ["a"]));
    expect(batchIdempotencyKey("c\0a", [])).not.toBe(batchIdempotencyKey("c", ["a"]));
  });

  test("close aborts unfenced turns and stops the timers", async () => {
    const h = harness();
    h.queue.push("a", msg("m1"));
    await h.advance(1000);
    h.queue.push("b", msg("m2"));
    h.queue.close();
    expect(h.started[0]?.signal.aborted).toBe(true);
    await h.queue.idle();
    await h.advance(5000);
    expect(h.started).toHaveLength(1);
    expect(h.persisted).toEqual([]);
  });
});
