// Coalesces a burst of inbound messages per conversation into one turn. Every arrival bumps the
// conversation's generation; an arrival while a turn is generating aborts that turn, and its messages
// go into the next batch. A turn persists nothing until `fence` accepts its batch: the fence passes only
// for the current generation, and once it passes the batch's messages count as answered.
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
  /** The same messages always give the same key, across restarts: the caller's unique key for persisting. */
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
  /** Silence after the last message before the turn starts. */
  quietMs: number;
  /** Longest a pending message waits for its turn to start, however long the burst. */
  maxWaitMs: number;
  run(batch: DebounceBatch<T>): Promise<void>;
  /** A turn that failed while still current (a superseded turn's failure is expected and dropped). */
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
  pending: T[];
  generation: number;
  /** When the oldest pending message arrived. */
  firstAt: number | null;
  timer: unknown;
  running: Running<T> | null;
  /** The timer fired during a turn: start the next one as soon as it ends. */
  due: boolean;
}

export function batchIdempotencyKey(key: string, ids: readonly string[]): string {
  const hash = createHash("sha256").update(key);
  for (const id of ids) hash.update("\0").update(id);
  return `desk-batch:${hash.digest("hex")}`;
}

export class DebounceQueue<T extends { id: string }> {
  private readonly lanes = new Map<string, Lane<T>>();
  private readonly clock: DebounceClock;

  constructor(private readonly options: DebounceOptions<T>) {
    this.clock = options.clock ?? systemClock;
  }

  /** Queues a message; false when the same id is already waiting. */
  push(key: string, item: T): boolean {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { pending: [], generation: 0, firstAt: null, timer: null, running: null, due: false };
      this.lanes.set(key, lane);
    }
    if (lane.pending.some((p) => p.id === item.id)) return false;
    lane.pending.push(item);
    lane.generation++;
    const now = this.clock.now();
    lane.firstAt ??= now;
    const running = lane.running;
    if (running && !running.committed)
      running.controller.abort(new StaleGenerationError(key, running.batch.generation));
    if (lane.timer !== null) this.clock.clearTimeout(lane.timer);
    const delay = Math.max(0, Math.min(this.options.quietMs, lane.firstAt + this.options.maxWaitMs - now));
    lane.timer = this.clock.setTimeout(() => {
      if (lane.timer === null) return;
      lane.timer = null;
      this.start(key);
    }, delay);
    return true;
  }

  /**
   * Accepts the batch for persisting when it is still the conversation's newest generation. After it
   * passes, newer messages no longer abort this turn; they wait for the next one.
   */
  fence(batch: DebounceBatch<T>): boolean {
    const lane = this.lanes.get(batch.key);
    const running = lane?.running;
    if (!lane || running?.batch !== batch) return false;
    if (running.committed) return true;
    if (batch.signal.aborted || batch.generation !== lane.generation) return false;
    running.committed = true;
    this.consume(lane, batch.items);
    return true;
  }

  generation(key: string): number {
    return this.lanes.get(key)?.generation ?? 0;
  }

  pending(key: string): readonly T[] {
    return this.lanes.get(key)?.pending ?? [];
  }

  /** Resolves when no turn is running and none is waiting on a turn that is running. */
  async idle(): Promise<void> {
    for (;;) {
      const running = [...this.lanes.values()].flatMap((l) => (l.running ? [l.running.done] : []));
      if (!running.length) return;
      await Promise.all(running);
    }
  }

  /** Stops every timer and aborts every unfenced turn; pending messages are dropped. */
  close(): void {
    for (const [key, lane] of this.lanes) {
      if (lane.timer !== null) this.clock.clearTimeout(lane.timer);
      lane.timer = null;
      lane.pending = [];
      lane.due = false;
      if (lane.running && !lane.running.committed)
        lane.running.controller.abort(new StaleGenerationError(key, lane.running.batch.generation));
    }
  }

  private start(key: string): void {
    const lane = this.lanes.get(key);
    if (!lane) return;
    if (lane.running) {
      lane.due = true;
      return;
    }
    lane.due = false;
    if (!lane.pending.length) {
      if (lane.timer === null) this.lanes.delete(key);
      return;
    }
    const items = [...lane.pending];
    const controller = new AbortController();
    const batch: DebounceBatch<T> = {
      key,
      generation: lane.generation,
      batchIdempotencyKey: batchIdempotencyKey(
        key,
        items.map((i) => i.id),
      ),
      items,
      signal: controller.signal,
    };
    const running: Running<T> = { batch, controller, committed: false, done: Promise.resolve() };
    lane.running = running;
    running.done = this.options
      .run(batch)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) this.options.onError?.(err, batch);
      })
      .finally(() => {
        lane.running = null;
        // A turn that ended current without fencing (nothing to say, or failed) still answered its batch.
        if (!running.committed && !controller.signal.aborted) this.consume(lane, items);
        if (lane.due) this.start(key);
        else if (!lane.pending.length && lane.timer === null) this.lanes.delete(key);
      });
  }

  private consume(lane: Lane<T>, items: readonly T[]): void {
    const done = new Set(items.map((i) => i.id));
    lane.pending = lane.pending.filter((p) => !done.has(p.id));
    if (!lane.pending.length) lane.firstAt = null;
  }
}
