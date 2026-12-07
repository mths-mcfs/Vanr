// The consumer of the domain event outbox (`domain_events`). A mutation writes its event in its own transaction
// (`insertDomainEvent`); the bus claims pending rows later and hands each one to the subscribers that take it.
//
// Claim: one short transaction selects the due rows `FOR UPDATE SKIP LOCKED` and marks them `processing` with a
// lease (`available_at` moves to the lease's end) and a claim token in `claimed_by`. Two buses never take the
// same row at once: the second one skips the locked rows. The lease is what recovers a crash: a row still
// `processing` past its lease is due again, and the next claim counts another attempt.
//
// Delivery: each subscriber that succeeds is appended to `delivered_to`, so a retry skips it. Every write after
// the claim is fenced by the claim token: a bus whose lease ran out and was taken over writes nothing. A
// subscriber can still run twice when the process dies between its effect and the append (the row's lease
// expires and the next claim runs it again), so subscribers make their effect idempotent on the event id
// (`decisionWakeRelay` sends with `wake:<event id>` as its idempotency key).
//
// Failure: the row goes back to `pending` with an exponential backoff, and to `dead` once it used up its
// attempts (a failing subscriber, or a row whose lease expired that many times because it kills its worker).
// All times are the database's (`now()`), the clock that wrote `available_at` in the first place.
import type { ActorRef, DomainEvent } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { randomId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { log } from "../logger";

const { domainEvents } = schema;
type EventRow = typeof domainEvents.$inferSelect;

/** An event as a subscriber gets it: the row's contract fields, its dedupe key and which attempt this is. */
export interface BusEvent extends DomainEvent {
  /** 1 on the first delivery; a retry after a failure or an expired lease counts up. */
  attempt: number;
  dedupeKey: string | null;
}

export interface Subscriber {
  /** Stable and unique on the bus: `delivered_to` records it, so a retry skips a subscriber that succeeded. */
  name: string;
  /**
   * The event types it takes: an exact type (`issue.created`), a prefix (`base.*`) or `*`. Without it, every
   * type.
   */
  types?: readonly string[];
  /** Only this workspace's events. */
  workspaceId?: string;
  /**
   * Takes events whose content came from outside the workspace (flag A, `untrusted`). Off by default: a
   * customer's message or an email never drives a subscriber that didn't ask for it.
   */
  untrusted?: boolean;
  /** Runs the effect. It may run again for the same event after a crash, so it must be idempotent on `event.id`. */
  handle(event: BusEvent): Promise<void>;
}

export interface BusOptions {
  /** Rows per claim. */
  batch?: number;
  /** First retry delay; each further attempt doubles it, up to `maxBackoffMs`. */
  baseBackoffMs?: number;
  /** How long a claim holds a row before another bus may take it again. Renewed after each subscriber. */
  leaseMs?: number;
  maxAttempts?: number;
  maxBackoffMs?: number;
  /** Pause between ticks when the last one left nothing due. */
  pollMs?: number;
  /** Prefix of the claim tokens, to tell the workers apart in `claimed_by`. */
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

/** Whether `sub` takes `event`. */
export function takes(sub: Subscriber, event: Pick<BusEvent, "type" | "untrusted" | "workspaceId">): boolean {
  if (sub.workspaceId !== undefined && sub.workspaceId !== event.workspaceId) return false;
  if (event.untrusted && !sub.untrusted) return false;
  if (!sub.types) return true;
  return sub.types.some((t) =>
    t === "*" ? true : t.endsWith(".*") ? event.type.startsWith(t.slice(0, -1)) : t === event.type,
  );
}

/** The delay before attempt `attempts + 1`, after `attempts` failed. */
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

/**
 * Claims up to `batch` due rows for `token`. `ids` limits it to those rows. A `partial` claim (a producer
 * delivering its own event right after the commit) takes only a `pending` row, whatever its `available_at`,
 * and counts no attempt: the bus that delivers the rest counts them.
 */
async function claim(
  db: Db,
  input: { token: string; batch: number; leaseMs: number; ids?: readonly string[]; partial?: boolean },
): Promise<EventRow[]> {
  return db.transaction(async (tx) => {
    const where: (SQL | undefined)[] = input.partial
      ? [eq(domainEvents.status, "pending")]
      : [inArray(domainEvents.status, ["pending", "processing"]), lte(domainEvents.availableAt, sql`now()`)];
    if (input.ids) where.push(inArray(domainEvents.id, [...input.ids]));
    const due = await tx
      .select({ id: domainEvents.id })
      .from(domainEvents)
      .where(and(...where))
      .orderBy(asc(domainEvents.availableAt), asc(domainEvents.id))
      .limit(input.batch)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(domainEvents)
      .set({
        status: "processing",
        claimedBy: input.token,
        claimedAt: sql`now()`,
        availableAt: after(input.leaseMs),
        ...(input.partial ? {} : { attempts: sql`${domainEvents.attempts} + 1` }),
      })
      .where(
        inArray(
          domainEvents.id,
          due.map((r) => r.id),
        ),
      )
      .returning();
  });
}

/** Writes to a row this claim still holds; false once another claim took it over. */
async function fenced(db: Db, row: EventRow, token: string, set: PgUpdateSetSource<typeof domainEvents>) {
  const done = await db
    .update(domainEvents)
    .set(set)
    .where(
      and(
        eq(domainEvents.id, row.id),
        eq(domainEvents.claimedBy, token),
        eq(domainEvents.status, "processing"),
      ),
    )
    .returning({ id: domainEvents.id });
  return done.length > 0;
}

type Outcome = "delivered" | "released" | "retry" | "dead" | "lost";

/**
 * Runs the subscribers that take a claimed row and haven't handled it yet, then settles the row. A `partial`
 * delivery hands the row back as `pending` once its subscribers ran (or failed), for the bus to finish.
 */
async function deliver(
  db: Db,
  row: EventRow,
  subs: readonly Subscriber[],
  input: { token: string; partial: boolean; opts: Required<BusOptions> },
): Promise<Outcome> {
  const { token, partial, opts } = input;
  if (!partial && row.attempts > opts.maxAttempts) {
    // Its lease expired on every attempt: the event takes its worker down with it.
    const dead = await fenced(db, row, token, {
      status: "dead",
      lastError: "lease expired on every attempt",
    });
    if (dead) log.error("domain_event.dead", { eventId: row.id, type: row.type, reason: "lease" });
    return dead ? "dead" : "lost";
  }
  const event = toBusEvent(row);
  for (const sub of subs) {
    if (row.deliveredTo.includes(sub.name) || !takes(sub, event)) continue;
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
      return failed(db, row, token, err, input);
    }
    const kept = await fenced(db, row, token, {
      deliveredTo: sql`${domainEvents.deliveredTo} || ${JSON.stringify([sub.name])}::jsonb`,
      availableAt: after(opts.leaseMs),
    });
    if (!kept) return "lost";
  }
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

/**
 * Settles a row whose subscriber failed: back to `pending` after the backoff, or `dead` on its last attempt. A
 * `partial` delivery hands it straight back: the bus retries the subscriber and counts the attempt.
 */
async function failed(
  db: Db,
  row: EventRow,
  token: string,
  err: unknown,
  { partial, opts }: { partial: boolean; opts: Required<BusOptions> },
): Promise<Outcome> {
  if (partial) {
    const back = await fenced(db, row, token, {
      status: "pending",
      claimedBy: null,
      availableAt: sql`now()`,
      lastError: message(err),
    });
    return back ? "retry" : "lost";
  }
  const dead = row.attempts >= opts.maxAttempts;
  const kept = await fenced(db, row, token, {
    status: dead ? "dead" : "pending",
    ...(dead ? {} : { claimedBy: null, availableAt: after(backoffMs(row.attempts, opts)) }),
    lastError: message(err),
  });
  if (kept && dead) log.error("domain_event.dead", { eventId: row.id, type: row.type, reason: "attempts" });
  return kept ? (dead ? "dead" : "retry") : "lost";
}

const newToken = (workerId: string) => `${workerId}:${randomId(12)}`;

/**
 * Delivers one event to `subs` right after the transaction that wrote it committed, without waiting for the
 * bus. The row goes back to `pending` afterwards (with the subscribers that succeeded in `delivered_to`), so
 * the bus still delivers it to everyone else and retries a subscriber that failed here. When the bus holds
 * the row already, this does nothing: the bus delivers it. True when every subscriber that takes it succeeded.
 */
export async function deliverNow(
  db: Db,
  eventId: string,
  subs: readonly Subscriber[],
  options: Pick<BusOptions, "leaseMs" | "workerId"> = {},
): Promise<boolean> {
  const opts = { ...DEFAULTS, ...options };
  const token = newToken(`${opts.workerId}:now`);
  const [row] = await claim(db, { token, batch: 1, leaseMs: opts.leaseMs, ids: [eventId], partial: true });
  if (!row) return false;
  return (await deliver(db, row, subs, { token, partial: true, opts })) === "released";
}

/**
 * The bus: subscribers, and a loop that claims and delivers due events until `stop`. `tick` runs one pass
 * (the tests drive it by hand). `stop` clears the timer and waits for the pass in progress, so nothing runs
 * after it resolves.
 */
export class DomainEventBus {
  readonly #db: Db;
  readonly #opts: Required<BusOptions>;
  readonly #subs = new Map<string, Subscriber>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<number> | null = null;
  #started = false;
  /** The last pass filled its batch, or a producer nudged during it: the next pass runs at once. */
  #again = false;

  constructor(db: Db, options: BusOptions = {}) {
    this.#db = db;
    this.#opts = { ...DEFAULTS, ...options };
  }

  /** Adds a subscriber; returns the function that removes it. */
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

  /**
   * One pass: claims a batch and delivers it, a row after the other. Returns how many rows it settled as
   * delivered. A pass already in progress is joined, not started twice.
   */
  tick(): Promise<number> {
    this.#running ??= this.#pass().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #pass(): Promise<number> {
    const token = newToken(this.#opts.workerId);
    const rows = await claim(this.#db, { token, batch: this.#opts.batch, leaseMs: this.#opts.leaseMs });
    const subs = this.subscribers;
    let delivered = 0;
    for (const row of rows) {
      const outcome = await deliver(this.#db, row, subs, { token, partial: false, opts: this.#opts }).catch(
        (err) => {
          // The database went away mid-delivery: the lease brings the row back.
          log.error("domain_event.deliver_failed", { eventId: row.id, err });
          return "lost" as const;
        },
      );
      if (outcome === "delivered") delivered++;
    }
    if (rows.length === this.#opts.batch) this.#again = true;
    return delivered;
  }

  /** Starts the loop. Idempotent. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#schedule(0);
  }

  /** Runs a pass soon instead of after the poll pause (a producer that just committed an event). */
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

  /** Stops the loop and waits for the pass in progress. */
  async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running?.catch(() => undefined);
  }
}

// ---- process.decision_resolved wake relay (P7) ----

export const DECISION_RESOLVED = "process.decision_resolved";
/** The topic a process workflow waits on (`DBOS.recv`) for a resolved decision. */
export const DECISION_TOPIC = "decision";

export interface WakeTarget {
  /** `DBOS.send`: one message per idempotency key, however many times it is called. */
  send(workflowId: string, message: unknown, topic: string, idempotencyKey: string): Promise<void>;
  /**
   * The workflow waiting for the decision now (a run forked onto a new version has a new id), or null when
   * nothing waits any more (the run ended or was canceled).
   */
  workflowFor(event: BusEvent): Promise<string | null>;
}

/** The workflow the event names: `payload.workflowId`, else the process run's `proc:<runId>`. */
export function workflowFromPayload(event: Pick<BusEvent, "payload">): string | null {
  const { workflowId, runId } = event.payload;
  if (typeof workflowId === "string" && workflowId) return workflowId;
  if (typeof runId === "string" && runId) return `proc:${runId}`;
  return null;
}

/**
 * Wakes the process waiting on a resolved decision. The decision commits its wake intent in the same
 * transaction (`process.decision_resolved`); this delivers it after the commit. A worker that dies after
 * `send` and before the bus records the delivery runs it again on the next claim, and the idempotency key
 * (`wake:<event id>`) makes that second send a no-op.
 */
export function decisionWakeRelay(target: WakeTarget): Subscriber {
  return {
    name: "process.decision_wake",
    types: [DECISION_RESOLVED],
    async handle(event) {
      const workflowId = await target.workflowFor(event);
      if (!workflowId) {
        log.info("domain_event.wake_without_waiter", { eventId: event.id });
        return;
      }
      await target.send(
        workflowId,
        { eventId: event.id, ...event.payload },
        DECISION_TOPIC,
        `wake:${event.id}`,
      );
    },
  };
}
