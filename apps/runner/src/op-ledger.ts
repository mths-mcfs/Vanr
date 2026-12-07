// Answers of the requests that carry an idempotency key (`IDEMPOTENT_OPS`), kept on disk: a retry after a dropped
// connection, a server restart or a runner restart gets the first success instead of running the op again. A
// failure is not kept, so a retry runs again (a staging's own journal makes a promote safe to run again). The same
// key arriving while the first request still runs waits for its answer. A key used again with other arguments is
// refused. Answers are per scope and agent and go away after a week.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { RunnerError } from "./access";
import { ensureDir, writePrivate } from "./config";

const KEEP_MS = 7 * 24 * 3600_000;

const record = z.object({ op: z.string(), args: z.string(), data: z.unknown() });

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface LedgerKey {
  /** `scopeKey` of the request. */
  scope: string;
  agentId: string;
  op: string;
  key: string;
}

export class OpLedger {
  private readonly running = new Map<string, { args: string; done: Promise<unknown> }>();

  constructor(
    private readonly dir: string,
    now = Date.now(),
  ) {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      try {
        if (now - statSync(p).mtimeMs > KEEP_MS) rmSync(p, { force: true });
      } catch {
        // gone meanwhile
      }
    }
  }

  async once(at: LedgerKey, args: unknown, run: () => Promise<unknown>): Promise<unknown> {
    const id = sha(JSON.stringify([at.scope, at.agentId, at.op, at.key]));
    const argsHash = sha(JSON.stringify(args));
    const reused = () =>
      new RunnerError("bad_request", "This idempotency key was already used for another request");
    const live = this.running.get(id);
    if (live) {
      if (live.args !== argsHash) throw reused();
      return live.done;
    }
    const path = join(this.dir, `${id}.json`);
    if (existsSync(path)) {
      const kept = record.parse(JSON.parse(readFileSync(path, "utf8")));
      if (kept.op !== at.op || kept.args !== argsHash) throw reused();
      return kept.data;
    }
    const done = run().then((data) => {
      ensureDir(this.dir);
      writePrivate(path, JSON.stringify({ op: at.op, args: argsHash, data }));
      return data;
    });
    this.running.set(id, { args: argsHash, done });
    try {
      return await done;
    } finally {
      this.running.delete(id);
    }
  }
}
