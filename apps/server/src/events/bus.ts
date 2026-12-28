// Domain event outbox consumer: claims via `FOR UPDATE SKIP LOCKED`, fences writes by claim token, renews lease per subscriber, retries with backoff to `dead`. All times use DB `now()`.
import type { ActorRef, DomainEvent } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { randomId } from "@vanr/engine/ids";
import { and, asc, eq, gt, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { log } from "../logger";

const { domainEvents } = schema;
type EventRow = typeof domainEvents.$inferSelect;

export interface BusEvent extends DomainEvent {
  attempt: number;
  dedupeKey: string | null;
}

export interface Subscriber {
  name: string;
  types?: readonly string[];
  workspaceId?: string;
  /** Opt-in for untrusted (flag A) events; off by default. */
  untrusted?: boolean;
  handle(event: BusEvent): Promise<void>;
}

export interface BusOptions {
  batch?: number;
  baseBackoffMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  maxBackoffMs?: number;
  pollMs?: number;
  workerId?: string;
}

const DEFAULTS = {
  batch: 50,
  baseBackoffMs: 1_000,
  leaseMs: 60_000,
  maxAttempts: 8,
  maxBackoffMs: 10 * 60_000,
  pollMs: 1_000,
  workerId: "bus",
} satisfies Required<BusOptions>;

export function takes(sub: Subscriber, event: Pick<BusEvent, "type" | "untrusted" | "workspaceId">): boolean {
  if (sub.workspaceId !== undefined && sub.workspaceId !== event.workspaceId) return false;
  if (event.untrusted && !sub.untrusted) return false;
  if (!sub.types) return true;
  return sub.types.some((t) =>
    t === "*" ? true : t.endsWith(".*") ? event.type.startsWith(t.slice(0, -1)) : t === event.type,
  );
}

export function backoffMs(attempts: number, opts: Pick<BusOptions, "baseBackoffMs" | "maxBackoffMs"> = {}) {
  const base = opts.baseBackoffMs ?? DEFAULTS.baseBackoffMs;
  const max = opts.maxBackoffMs ?? DEFAULTS.maxBackoffMs;
  return Math.min(max, base * 2 ** Math.max(0, attempts - 1));
}

export function toBusEvent(row: EventRow): BusEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sectorId: row.sectorId,
    type: row.type,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    payload: row.payload,
    actor: (row.actor as ActorRef | null) ?? null,
    untrusted: row.untrusted,
    source: row.source,
    occurredAt: row.occurredAt.toISOString(),
    dedupeKey: row.dedupeKey,
    attempt: row.attempts,
  };
}

const after = (ms: number) => sql`now() + ${ms} * interval '1 millisecond'`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2_000);

/** Claims next due row; `partial` claims only `pending` rows without incrementing `attempts`. */
async function claim(
  db: Db,
  input: { token: string; leaseMs: number; id?: string; partial?: boolean },
): Promise<EventRow | null> {
  const where: (SQL | undefined)[] = [
    input.partial
      ? eq(domainEvents.status, "pending")
      : inArray(domainEvents.status, ["pending", "processing"]),
    lte(domainEvents.availableAt, sql`now()`),
  ];
  if (input.id) where.push(eq(domainEvents.id, input.id));
  // Idle poll avoids opening a transaction; locked claim below is authoritative.
  const [seen] = await db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(and(...where))
    .limit(1);
  if (!seen) return null;
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({ id: domainEvents.id })
      .from(domainEvents)
      .where(and(...where))
      .orderBy(asc(domainEvents.availableAt), asc(domainEvents.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [row] = await tx
      .update(domainEvents)
      .set({
        status: "processing",
        claimedBy: input.token,
        claimedAt: sql`now()`,
        availableAt: after(input.leaseMs),
        ...(input.partial ? {} : { attempts: sql`${domainEvents.attempts} + 1` }),
      })
      .where(eq(domainEvents.id, due.id))
      .returning();
    return row ?? null;
  });
}

/** Fenced write by claim token; `live` also requires an unexpired lease. */
async function fenced(
  db: Db,
  row: EventRow,
  token: string,
  set: PgUpdateSetSource<typeof domainEvents>,
  live = false,
) {
  const done = await db
    .update(domainEvents)
    .set(set)
    .where(
      and(
        eq(domainEvents.id, row.id),
        eq(domainEvents.claimedBy, token),
        eq(domainEvents.status, "processing"),
        live ? gt(domainEvents.availableAt, sql`now()`) : undefined,
      ),
    )
    .returning({ id: domainEvents.id });
  return done.length > 0;
}

type Outcome = "delivered" | "released" | "retry" | "dead" | "lost";

/** Runs remaining matching subscribers even if one fails; `partial` returns the row to `pending`. */
async function deliver(
  db: Db,
  row: EventRow,
  subs: readonly Subscriber[],
  input: { token: string; partial: boolean; opts: Required<BusOptions> },
): Promise<Outcome> {
  const { token, partial, opts } = input;
  if (!partial && row.attempts > opts.maxAttempts) {
    const dead = await fenced(db, row, token, {
      status: "dead",
      lastError: "lease expired on every attempt",
    });
    if (dead) log.error("domain_event.dead", { eventId: row.id, type: row.type, reason: "lease" });
    return dead ? "dead" : "lost";
  }
  const event = toBusEvent(row);
  const errors: string[] = [];
  const matching = subs.filter((sub) => takes(sub, event));
  // Rotate starting subscriber per attempt so one slow handler cannot starve others behind lease expiry.
  const start = matching.length > 0 ? (Math.max(1, row.attempts) - 1) % matching.length : 0;
  const rotated = [...matching.slice(start), ...matching.slice(0, start)];
  for (const sub of rotated.filter((s) => !row.deliveredTo.includes(s.name))) {
    if (!(await fenced(db, row, token, { availableAt: after(opts.leaseMs) }, true))) return "lost";
    try {
      await sub.handle(event);
    } catch (err) {
      log.warn("domain_event.subscriber_failed", {
        eventId: row.id,
        type: row.type,
        subscriber: sub.name,
        attempt: row.attempts,
        err,
      });
      errors.push(`${sub.name}: ${message(err)}`);
      continue;
    }
    const kept = await fenced(db, row, token, {
      deliveredTo: sql`${domainEvents.deliveredTo} || ${JSON.stringify([sub.name])}::jsonb`,
    });
    if (!kept) return "lost";
  }
  if (errors.length > 0) return failed(db, row, token, errors.join("; "), input);
  if (partial) {
    const back = await fenced(db, row, token, {
      status: "pending",
      claimedBy: null,
      availableAt: sql`now()`,
    });
    return back ? "released" : "lost";
  }
  const kept = await fenced(db, row, token, {
    status: "delivered",
    deliveredAt: sql`now()`,
    lastError: null,
  });
  return kept ? "delivered" : "lost";
}

/** Returns row to `pending` with backoff (or `dead`); `partial` hands straight back without counting an attempt. */
async function failed(
  db: Db,
  row: EventRow,
  token: string,
  error: string,
  { partial, opts }: { partial: boolean; opts: Required<BusOptions> },
): Promise<Outcome> {
  const lastError = error.slice(0, 2_000);
  if (partial) {
    const back = await fenced(db, row, token, {
      status: "pending",
      claimedBy: null,
      availableAt: sql`now()`,
      lastError,
    });
    return back ? "retry" : "lost";
  }
  const dead = row.attempts >= opts.maxAttempts;
  const kept = await fenced(db, row, token, {
    status: dead ? "dead" : "pending",
    ...(dead ? {} : { claimedBy: null, availableAt: after(backoffMs(row.attempts, opts)) }),
    lastError,
  });
  if (kept && dead) log.error("domain_event.dead", { eventId: row.id, type: row.type, reason: "attempts" });
  return kept ? (dead ? "dead" : "retry") : "lost";
}

const newToken = (workerId: string) => `${workerId}:${randomId(12)}`;

/** Delivers right after commit without blocking the bus; no-op if the bus already holds the row. */
export async function deliverNow(
  db: Db,
  eventId: string,
  subs: readonly Subscriber[],
  options: Pick<BusOptions, "leaseMs" | "workerId"> = {},
): Promise<boolean> {
  const opts = { ...DEFAULTS, ...options };
  const token = newToken(`${opts.workerId}:now`);
  const row = await claim(db, { token, leaseMs: opts.leaseMs, id: eventId, partial: true });
  if (!row) return false;
  return (await deliver(db, row, subs, { token, partial: true, opts })) === "released";
}

export class DomainEventBus {
  readonly #db: Db;
  readonly #opts: Required<BusOptions>;
  readonly #subs = new Map<string, Subscriber>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<number> | null = null;
  #started = false;
  #again = false;

  constructor(db: Db, options: BusOptions = {}) {
    this.#db = db;
    this.#opts = { ...DEFAULTS, ...options };
  }

  subscribe(sub: Subscriber): () => void {
    if (this.#subs.has(sub.name)) throw new Error(`domain event subscriber "${sub.name}" already registered`);
    this.#subs.set(sub.name, sub);
    return () => {
      if (this.#subs.get(sub.name) === sub) this.#subs.delete(sub.name);
    };
  }

  get subscribers(): readonly Subscriber[] {
    return [...this.#subs.values()];
  }

  tick(): Promise<number> {
    this.#running ??= this.#pass().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #pass(): Promise<number> {
    let delivered = 0;
    for (let n = 0; n < this.#opts.batch; n++) {
      const token = newToken(this.#opts.workerId);
      const row = await claim(this.#db, { token, leaseMs: this.#opts.leaseMs });
      if (!row) return delivered;
      const outcome = await deliver(this.#db, row, this.subscribers, {
        token,
        partial: false,
        opts: this.#opts,
      }).catch((err) => {
        log.error("domain_event.deliver_failed", { eventId: row.id, err });
        return "failed" as const;
      });
      if (outcome === "failed") return delivered;
      if (outcome === "delivered") delivered++;
    }
    this.#again = true;
    return delivered;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#schedule(0);
  }

  nudge(): void {
    if (!this.#started) return;
    if (this.#running) this.#again = true;
    else this.#schedule(0);
  }

  #schedule(ms: number) {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.tick()
        .catch((err) => log.error("domain_event.tick_failed", { err }))
        .finally(() => {
          const again = this.#again;
          this.#again = false;
          if (this.#started) this.#schedule(again ? 0 : this.#opts.pollMs);
        });
    }, ms);
    this.#timer.unref?.();
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running?.catch(() => undefined);
  }
}

export const DECISION_RESOLVED = "process.decision_resolved";
export const DECISION_TOPIC = "decision";

const WAKE_HOPS = 5;

export interface WakeTarget {
  send(workflowId: string, message: unknown, topic: string, idempotencyKey: string): Promise<void>;
  workflowFor(event: BusEvent): Promise<string | null>;
}

export function workflowFromPayload(event: Pick<BusEvent, "payload">): string | null {
  const { workflowId, runId } = event.payload;
  if (typeof workflowId === "string" && workflowId) return workflowId;
  if (typeof runId === "string" && runId) return `proc:${runId}`;
  return null;
}

/** Sends `wake:<event id>` (idempotent); re-checks current workflow after each send to follow concurrent version forks. */
export function decisionWakeRelay(target: WakeTarget): Subscriber {
  return {
    name: "process.decision_wake",
    types: [DECISION_RESOLVED],
    async handle(event) {
      let workflowId = await target.workflowFor(event);
      if (!workflowId) {
        log.info("domain_event.wake_without_waiter", { eventId: event.id });
        return;
      }
      const message = { eventId: event.id, ...event.payload };
      for (let hop = 0; hop < WAKE_HOPS; hop++) {
        await target.send(workflowId, message, DECISION_TOPIC, `wake:${event.id}`);
        const now = await target.workflowFor(event);
        if (!now || now === workflowId) return;
        workflowId = now;
      }
      throw new Error(`the workflow waiting for ${event.id} changed ${WAKE_HOPS} times during the wake`);
    },
  };
}
