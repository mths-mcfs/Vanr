import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { RunnerError, validateProfileId } from "./access";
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
  scope: string;
  agentId: string;
  op: string;
  key: string;
  profileId?: string;
}

export interface LedgerRun {
  signal: AbortSignal;
  key: string;
  resumed: boolean;
  mutating(): void;
}

interface Shared {
  args: string;
  done: Promise<unknown>;
  readonly stopping: boolean;
  join(signal: AbortSignal): Promise<unknown>;
}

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

  private expired(path: string): boolean {
    try {
      if (this.now() - statSync(path).mtimeMs <= LEDGER_KEEP_MS) return false;
      rmSync(path, { force: true });
    } catch {}
    return true;
  }

  async once(
    at: LedgerKey,
    args: unknown,
    signal: AbortSignal,
    run: (r: LedgerRun) => Promise<unknown>,
  ): Promise<unknown> {
    if (signal.aborted) throw canceled();
    const id = sha(
      JSON.stringify(
        at.profileId === undefined
          ? [at.scope, at.agentId, at.op, at.key]
          : [at.scope, at.agentId, at.op, at.key, validateProfileId(at.profileId)],
      ),
    );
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

  private share(args: string, work: (signal: AbortSignal) => Promise<unknown>): Shared {
    const lifetime = new AbortController();
    let callers = 0;
    const done = work(lifetime.signal);
    // Detached caller ignores failure; remaining callers still observe it.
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
