// Serializes first-user creation on closed single-instance installs; skips queue once any user exists.
import { AsyncLocalStorage } from "node:async_hooks";
import { schema } from "@vanr/engine/db";
import { count } from "drizzle-orm";
import type { AppDeps } from "./context";
import { errorBody } from "./http";
import { log } from "./logger";

export interface SignupQueueLimits {
  maxBodyBytes: number;
  bodyMs: number;
  waitMs: number;
  sectionMs: number;
  maxWaiting: number;
  bodyDeadline: (ms: number) => Deadline;
  waitDeadline: (ms: number) => Deadline;
  sectionDeadline: (ms: number) => Deadline;
  stuckInsertMs: number;
  every: (ms: number, check: () => void) => () => void;
}

export interface Deadline {
  passed: Promise<void>;
  cancel(): void;
}

const realDeadline = (ms: number): Deadline => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { passed, cancel: () => clearTimeout(timer) };
};

export const SIGNUP_QUEUE_LIMITS: SignupQueueLimits = {
  maxBodyBytes: 16 * 1024,
  bodyMs: 10_000,
  waitMs: 10_000,
  sectionMs: 15_000,
  maxWaiting: 32,
  bodyDeadline: realDeadline,
  waitDeadline: realDeadline,
  sectionDeadline: realDeadline,
  stuckInsertMs: 60_000,
  every: (ms, check) => {
    const timer = setInterval(check, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

const RETRY_AFTER_S = 5;

const rejection = (status: 408 | 413 | 503, code: string, message: string) =>
  Response.json(errorBody(code, message), {
    status,
    headers: status === 503 ? { "retry-after": String(RETRY_AFTER_S) } : undefined,
  });

const busy = () => rejection(503, "signup_busy", "Sign-up is busy; try again in a few seconds");

/** First-user slot: `deciding` may expire after deadline; `inserting` stays held until DB settles (outcome unknown). */
type Place =
  | { kind: "free" }
  | { kind: "deciding"; section: number; since: number }
  | { kind: "inserting"; section: number; since: number };

export interface PlaceTurn {
  run<T>(work: () => Promise<T>): Promise<T>;
  expire(): void;
}

export type SignupHealth = { status: "ok" } | { status: "waiting_for_database"; waitingSeconds: number };

export class FirstUserPlace {
  private place: Place = { kind: "free" };
  private sections = 0;
  private readonly current = new AsyncLocalStorage<number>();

  constructor(private readonly now: () => number = Date.now) {}

  begin(): PlaceTurn | null {
    if (this.place.kind !== "free") return null;
    const id = ++this.sections;
    this.place = { kind: "deciding", section: id, since: this.now() };
    const mine = () => this.place.kind !== "free" && this.place.section === id;
    return {
      run: (work) => {
        const run = this.current.run(id, work);
        run
          .finally(() => {
            if (mine()) this.place = { kind: "free" };
          })
          .catch(() => {});
        return run;
      },
      expire: () => {
        if (this.place.kind === "deciding" && this.place.section === id) this.place = { kind: "free" };
      },
    };
  }

  /** Atomically promotes `deciding` -> `inserting` right before user INSERT if still owner. */
  claimInsert(): boolean {
    const id = this.current.getStore();
    if (this.place.kind !== "deciding" || this.place.section !== id) return false;
    this.place = { kind: "inserting", section: id, since: this.now() };
    return true;
  }

  insertingForMs(): number | null {
    return this.place.kind === "inserting" ? this.now() - this.place.since : null;
  }

  health(stuckInsertMs: number): SignupHealth {
    const ms = this.insertingForMs();
    return ms !== null && ms > stuckInsertMs
      ? { status: "waiting_for_database", waitingSeconds: Math.floor(ms / 1000) }
      : { status: "ok" };
  }
}

export async function signupDecision(
  place: FirstUserPlace,
  input: { users: () => Promise<number>; invited: () => Promise<boolean> },
): Promise<"allow" | "closed" | "busy"> {
  const empty = (await input.users()) === 0;
  if (empty && place.claimInsert()) return "allow";
  if (await input.invited()) return "allow";
  return empty ? "busy" : "closed";
}

export function signupGate(
  deps: Pick<AppDeps, "db" | "auth">,
  limits: SignupQueueLimits,
  firstUser: FirstUserPlace,
) {
  const queue = oneAtATime(limits);
  return async (req: Request): Promise<Response> => {
    const read = await readBody(req, limits);
    if (read instanceof Response) return read;
    const buffered = new Request(req.url, { method: req.method, headers: req.headers, body: read });
    const [row] = await deps.db.select({ n: count() }).from(schema.users);
    if ((row?.n ?? 0) > 0) return deps.auth.handler(buffered);
    return queue((whenLate) => {
      const turn = firstUser.begin();
      if (!turn) return Promise.resolve(busy());
      whenLate(() => turn.expire());
      return turn.run(() => deps.auth.handler(buffered));
    }, req.signal);
  };
}

async function readBody(req: Request, limits: SignupQueueLimits): Promise<Uint8Array | null | Response> {
  if (!req.body) return null;
  const tooLarge = () => rejection(413, "payload_too_large", "The request body is too large");
  if (Number(req.headers.get("content-length") ?? 0) > limits.maxBodyBytes) return tooLarge();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline = limits.bodyDeadline(limits.bodyMs);
  const late = deadline.passed.then(() => "late" as const);
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === "late") return rejection(408, "request_timeout", "The request body took too long");
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limits.maxBodyBytes) return tooLarge();
      chunks.push(next.value);
    }
  } finally {
    deadline.cancel();
    reader.cancel().catch(() => {});
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.byteLength;
  }
  return body;
}

function oneAtATime(limits: SignupQueueLimits) {
  let running = false;
  const waiting: (() => void)[] = [];
  const next = () => {
    running = false;
    waiting.shift()?.();
  };
  type Task = (whenLate: (fn: () => void) => void) => Promise<Response>;
  const runNow = async (task: Task): Promise<Response> => {
    running = true;
    const deadline = limits.sectionDeadline(limits.sectionMs);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      deadline.cancel();
      next();
    };
    const late = deadline.passed.then(() => "late" as const);
    let onLate = () => {};
    const work = task((fn) => {
      onLate = fn;
    });
    try {
      const out = await Promise.race([work, late]);
      if (out !== "late") return out;
      log.error("signup.section_timed_out", { ms: limits.sectionMs });
      onLate();
      work.catch(() => {});
      return busy();
    } finally {
      release();
    }
  };
  return (task: Task, signal: AbortSignal): Promise<Response> => {
    if (!running) return runNow(task);
    if (waiting.length >= limits.maxWaiting) return Promise.resolve(busy());
    return new Promise<Response>((resolve) => {
      const deadline = limits.waitDeadline(limits.waitMs);
      const leave = (answer: Response) => {
        const i = waiting.indexOf(turn);
        if (i >= 0) waiting.splice(i, 1);
        deadline.cancel();
        signal.removeEventListener("abort", gaveUp);
        resolve(answer);
      };
      const gaveUp = () => leave(new Response(null, { status: 499 }));
      const turn = () => {
        deadline.cancel();
        signal.removeEventListener("abort", gaveUp);
        resolve(runNow(task));
      };
      deadline.passed.then(() => {
        if (waiting.includes(turn)) leave(busy());
      });
      signal.addEventListener("abort", gaveUp, { once: true });
      waiting.push(turn);
    });
  };
}
