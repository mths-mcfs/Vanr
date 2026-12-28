// Coalesces inbound message bursts per conversation into one turn. Each arrival bumps the generation
// and aborts any unfenced running turn so its messages move into the next batch. A turn persists nothing
// until `fence` accepts its generation; once fenced, newer messages wait for the next batch instead of
// aborting it. A failed fenced turn retries as the same batch/key before newer messages; a deadline that
// elapsed during a failed turn grants at most one follow-up run so failures never spin in a loop.
import { createHash } from "node:crypto";

export interface DebounceClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: DebounceClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface DebounceBatch<T> {
  key: string;
  generation: number;
  /** Order-independent key stable across restarts; callers use it as the durable persistence key. */
  batchIdempotencyKey: string;
  items: readonly T[];
  /** Aborted when a newer message arrives before the batch is fenced. */
  signal: AbortSignal;
}

export class StaleGenerationError extends Error {
  constructor(key: string, generation: number) {
    super(`Generation ${generation} of ${key} was superseded by a newer message`);
    this.name = "StaleGenerationError";
  }
}

export interface DebounceOptions<T> {
  /** Silence after the last message before starting a turn. */
  quietMs: number;
  /** Maximum wait for the oldest pending message regardless of burst length. */
  maxWaitMs: number;
  run(batch: DebounceBatch<T>): Promise<void>;
  /**
   * Called once the lane settles when a still-current turn fails (superseded turn failures are dropped);
   * its messages stay pending so the handler may call `retry` immediately.
   */
  onError?(err: unknown, batch: DebounceBatch<T>): void;
  clock?: DebounceClock;
}

interface Running<T> {
  batch: DebounceBatch<T>;
  controller: AbortController;
  committed: boolean;
  done: Promise<void>;
}

interface Lane<T> {
  queued: { item: T; at: number }[];
  timer: unknown;
  running: Running<T> | null;
  due: boolean;
  failed: DebounceBatch<T> | null;
}

/** Order-independent, restart-stable idempotency key for a conversation and set of message ids. */
export function batchIdempotencyKey(key: string, ids: readonly string[]): string {
  const encoded = JSON.stringify([key, [...ids].sort()]);
  return `desk-batch:${createHash("sha256").update(encoded).digest("hex")}`;
}

export class DebounceQueue<T extends { id: string }> {
  private readonly lanes = new Map<string, Lane<T>>();
  /** Outlives idle lanes, so a conversation's generations only grow within this process. */
  private readonly generations = new Map<string, number>();
  private readonly clock: DebounceClock;
  private closed = false;

  constructor(private readonly options: DebounceOptions<T>) {
    this.clock = options.clock ?? systemClock;
  }

  /** Queues a message; returns false if its id is already pending/running or after `close`. */
  push(key: string, item: T): boolean {
    if (this.closed) return false;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { queued: [], timer: null, running: null, due: false, failed: null };
      this.lanes.set(key, lane);
    }
    if (this.unanswered(lane).some((p) => p.id === item.id)) return false;
    const now = this.clock.now();
    lane.queued.push({ item, at: now });
    this.generations.set(key, this.generation(key) + 1);
    const running = lane.running;
    if (running && !running.committed)
      running.controller.abort(new StaleGenerationError(key, running.batch.generation));
    if (lane.timer !== null) this.clock.clearTimeout(lane.timer);
    lane.due = false;
    const oldest = lane.queued[0]?.at ?? now;
    const delay = Math.max(0, Math.min(this.options.quietMs, oldest + this.options.maxWaitMs - now));
    lane.timer = this.clock.setTimeout(() => {
      if (lane.timer === null) return;
      lane.timer = null;
      this.start(key);
    }, delay);
    return true;
  }

  /**
   * Accepts the batch for persistence only if it is still the conversation's current generation.
   * Once fenced, newer messages wait for the next turn instead of aborting this one.
   */
  fence(batch: DebounceBatch<T>): boolean {
    const lane = this.lanes.get(batch.key);
    const running = lane?.running;
    if (!lane || running?.batch !== batch) return false;
    if (running.committed) return true;
    if (batch.signal.aborted || batch.generation !== this.generation(batch.key)) return false;
    running.committed = true;
    this.dequeue(lane, batch.items);
    return true;
  }

  generation(key: string): number {
    return this.generations.get(key) ?? 0;
  }

  /** Re-runs the failed fenced batch as-is, or otherwise the currently queued messages. */
  retry(key: string): void {
    const lane = this.lanes.get(key);
    if (!lane || (!lane.failed && !lane.queued.length)) return;
    if (!lane.failed && lane.timer !== null) {
      this.clock.clearTimeout(lane.timer);
      lane.timer = null;
    }
    this.start(key);
  }

  pending(key: string): readonly T[] {
    const lane = this.lanes.get(key);
    return lane ? this.unanswered(lane) : [];
  }

  async idle(): Promise<void> {
    for (;;) {
      const running = [...this.lanes.values()].flatMap((l) => (l.running ? [l.running.done] : []));
      if (!running.length) return;
      await Promise.all(running);
    }
  }

  /** Stops timers and aborts unfenced turns; running fenced saves finish without chaining more work. */
  close(): void {
    this.closed = true;
    for (const [key, lane] of this.lanes) {
      if (lane.timer !== null) this.clock.clearTimeout(lane.timer);
      lane.timer = null;
      lane.queued = [];
      lane.failed = null;
      lane.due = false;
      if (lane.running && !lane.running.committed)
        lane.running.controller.abort(new StaleGenerationError(key, lane.running.batch.generation));
    }
  }

  private start(key: string): void {
    const lane = this.lanes.get(key);
    if (!lane || this.closed) return;
    if (lane.running) {
      lane.due = true;
      return;
    }
    lane.due = false;
    const controller = new AbortController();
    if (lane.failed) {
      const batch = { ...lane.failed, signal: controller.signal };
      lane.failed = null;
      this.run(lane, batch, controller, true);
      return;
    }
    if (!lane.queued.length) {
      if (lane.timer === null) this.lanes.delete(key);
      return;
    }
    const items = lane.queued.map((q) => q.item);
    const batch: DebounceBatch<T> = {
      key,
      generation: this.generation(key),
      batchIdempotencyKey: batchIdempotencyKey(
        key,
        items.map((i) => i.id),
      ),
      items,
      signal: controller.signal,
    };
    this.run(lane, batch, controller, false);
  }

  private run(lane: Lane<T>, batch: DebounceBatch<T>, controller: AbortController, committed: boolean): void {
    const running: Running<T> = { batch, controller, committed, done: Promise.resolve() };
    lane.running = running;
    running.done = Promise.resolve()
      // A turn that `close` beat to its start (from `onError`, say) never starts: it ends empty.
      .then(() => (this.closed ? undefined : this.options.run(batch)))
      .then(
        () => {
          if (!running.committed && !controller.signal.aborted) this.dequeue(lane, batch.items);
          this.settle(lane, batch.key, true);
        },
        (err: unknown) => {
          if (running.committed && !this.closed) lane.failed = batch;
          // A superseded turn did not fail: the newer batch goes on.
          const superseded = controller.signal.aborted;
          this.settle(lane, batch.key, superseded);
          if (!superseded) this.options.onError?.(err, batch);
        },
      );
  }

  /** After a failure, only a deadline that passed mid-turn schedules one retry. */
  private settle(lane: Lane<T>, key: string, ok: boolean): void {
    lane.running = null;
    const ready = lane.timer === null && lane.queued.length > 0;
    if (lane.due || (ok && ready)) this.start(key);
    else if (!lane.queued.length && lane.timer === null && !lane.failed) this.lanes.delete(key);
  }

  private unanswered(lane: Lane<T>): T[] {
    const fenced = lane.failed ?? (lane.running?.committed ? lane.running.batch : null);
    return [...(fenced?.items ?? []), ...lane.queued.map((q) => q.item)];
  }

  private dequeue(lane: Lane<T>, items: readonly T[]): void {
    const done = new Set(items.map((i) => i.id));
    lane.queued = lane.queued.filter((q) => !done.has(q.item.id));
  }
}
