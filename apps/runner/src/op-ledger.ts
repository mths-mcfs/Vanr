// Answers of the requests that carry an idempotency key (`IDEMPOTENT_OPS`), kept on disk: a retry after a dropped
// connection, a server restart or a runner restart gets the first success instead of running the op again.
//
// An op that changes the disk calls `mutating()` right before it does, after its own checks: that writes the
// request's identity (op, key, arguments). A retry that finds it without an answer (the runner stopped, or the
// answer could not be written, after the op may have changed the disk) runs with `resumed`, and the op answers
// from what it left on disk (a staging's commit journal begun under this key, its missing folder). A failure
// before `mutating()` leaves nothing, so its retry runs as new. A failure, and a run every caller gave up on,
// leave no answer. The same key arriving while the first request still runs shares it: the run stops only once
// every caller has gone, and a retry arriving while such a run stops waits for it to end, then runs anew. A key
// used again with other arguments is refused. Entries go away a week after they were written.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { RunnerError } from "./access";
import { ensureDir, writePrivate } from "./config";

export const LEDGER_KEEP_MS = 7 * 24 * 3600_000;

const record = z.object({
  op: z.string(),
  args: z.string(),
  done: z.boolean(),
  data: z.unknown().optional(),
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface LedgerKey {
  /** `scopeKey` of the request. */
  scope: string;
  agentId: string;
  op: string;
  key: string;
}

/**
 * What the op gets: its own signal (aborted once every caller gave up), the request's key, whether an earlier
 * run of it may have changed the disk, and `mutating()` to call right before it changes the disk itself.
 */
export interface LedgerRun {
  signal: AbortSignal;
  key: string;
  resumed: boolean;
  mutating(): void;
}

interface Shared {
  args: string;
  done: Promise<unknown>;
  /** Every caller left: the run is stopping and takes no one new. */
  readonly stopping: boolean;
  join(signal: AbortSignal): Promise<unknown>;
}

/** Waits for a stopping run to end, or for this caller to leave. */
function ended(run: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const leave = () => reject(canceled());
    signal.addEventListener("abort", leave, { once: true });
    const settle = () => {
      signal.removeEventListener("abort", leave);
      resolve();
    };
    run.then(settle, settle);
  });
}

const canceled = () => new RunnerError("canceled", "Canceled");

/** A validation every caller canceled says so in its outcome; it is not an answer to keep. */
const isCanceled = (data: unknown) =>
  typeof data === "object" && data !== null && (data as { outcome?: unknown }).outcome === "canceled";

export class OpLedger {
  private readonly running = new Map<string, Shared>();

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) this.expired(join(dir, f));
  }

  /** Removes the entry when it is older than the retention; `true` when it was. */
  private expired(path: string): boolean {
    try {
      if (this.now() - statSync(path).mtimeMs <= LEDGER_KEEP_MS) return false;
      rmSync(path, { force: true });
    } catch {
      // gone meanwhile
    }
    return true;
  }

  async once(
    at: LedgerKey,
    args: unknown,
    signal: AbortSignal,
    run: (r: LedgerRun) => Promise<unknown>,
  ): Promise<unknown> {
    if (signal.aborted) throw canceled();
    const id = sha(JSON.stringify([at.scope, at.agentId, at.op, at.key]));
    const argsHash = sha(JSON.stringify(args));
    const reused = () =>
      new RunnerError("bad_request", "This idempotency key was already used for another request");
    let live = this.running.get(id);
    while (live?.stopping) {
      await ended(live.done, signal);
      live = this.running.get(id);
    }
    if (live) {
      if (live.args !== argsHash) throw reused();
      return live.join(signal);
    }
    const path = join(this.dir, `${id}.json`);
    let resumed = false;
    if (existsSync(path) && !this.expired(path)) {
      const kept = record.parse(JSON.parse(readFileSync(path, "utf8")));
      if (kept.op !== at.op || kept.args !== argsHash) throw reused();
      if (kept.done) return kept.data;
      resumed = true;
    }
    const shared = this.share(argsHash, async (own) => {
      const mutating = () => {
        ensureDir(this.dir);
        writePrivate(path, JSON.stringify({ op: at.op, args: argsHash, done: false }));
      };
      const data = await run({ signal: own, key: at.key, resumed, mutating });
      if (own.aborted || isCanceled(data)) return data;
      if (!existsSync(this.dir)) ensureDir(this.dir);
      writePrivate(path, JSON.stringify({ op: at.op, args: argsHash, done: true, data }));
      return data;
    });
    this.running.set(id, shared);
    const leave = () => {
      if (this.running.get(id) === shared) this.running.delete(id);
    };
    void shared.done.then(leave, leave);
    return shared.join(signal);
  }

  /** One run for every caller of a key: each caller leaves on its own signal, the run stops when none is left. */
  private share(args: string, work: (signal: AbortSignal) => Promise<unknown>): Shared {
    const lifetime = new AbortController();
    let callers = 0;
    const done = work(lifetime.signal);
    // A caller that left does not wait for the rest, but the run's own failure is still seen by those that stay.
    done.catch(() => {});
    return {
      args,
      done,
      get stopping() {
        return lifetime.signal.aborted;
      },
      join: (signal) => {
        if (signal.aborted) return Promise.reject(canceled());
        callers += 1;
        return new Promise((resolve, reject) => {
          const leave = () => {
            callers -= 1;
            if (callers === 0) lifetime.abort();
            reject(canceled());
          };
          signal.addEventListener("abort", leave, { once: true });
          done.then(
            (data) => {
              signal.removeEventListener("abort", leave);
              resolve(data);
            },
            (err) => {
              signal.removeEventListener("abort", leave);
              reject(err);
            },
          );
        });
      },
    };
  }
}
