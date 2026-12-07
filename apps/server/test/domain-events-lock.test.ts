// The domain event bus on a real Postgres, where buses on several connections claim the same outbox at once.
// The claim selects the due rows FOR UPDATE SKIP LOCKED and marks them `processing` in the same transaction:
// a second bus skips a row the first one holds, so no event runs on two buses at the same time.
// The forced tests hold the first claim right after its locked select until the second one has passed its own
// select (lock-double.ts); with VANR_TEST_DROP_LOCKS=1 the double leaves FOR UPDATE out, both claim the row
// and both deliver it, and each must fail on its outcome (LOCK_OUTCOME_MISMATCH). Also here: many buses over
// one queue, the crash between a decision wake and its acknowledgement (P7), the lease that brings back a row
// whose worker died, and the backoff into the dead letter. These run only where VANR_TEST_POSTGRES_URL is set.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { DomainEventInput } from "@vanr/contract";
import { type Db, insertDomainEvent, type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import {
  DECISION_RESOLVED,
  DomainEventBus,
  decisionWakeRelay,
  deliverNow,
  type Subscriber,
  type WakeTarget,
  workflowFromPayload,
} from "../src/events/bus";
import { forcedPair, gate, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const { domainEvents } = schema;
const TEST_MS = 30_000;

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("the domain event outbox on Postgres"), () => {
  let opened: OpenDb;
  let db: Db;
  let admin: postgres.Sql;

  beforeAll(async () => {
    const url = await testDatabaseUrl("events");
    opened = await openDb({ kind: "postgres", url });
    db = opened.db;
    admin = postgres(url, { max: 1, onnotice: () => {} });
    await db.insert(schema.workspaces).values({ id: "w1", name: "W1" });
    await db.insert(schema.sectors).values({ id: "sec_ops", workspaceId: "w1", name: "Ops", slug: "ops" });
  }, TEST_MS);
  afterAll(async () => {
    await admin?.end({ timeout: 5 });
    await opened?.close();
  }, TEST_MS);
  beforeEach(() => db.delete(domainEvents));

  async function emit(input: Partial<DomainEventInput> = {}): Promise<string> {
    const id = await insertDomainEvent(db, { workspaceId: "w1", type: "base.row_updated", ...input });
    if (!id) throw new Error("deduped");
    return id;
  }
  const statuses = async (ids: string[]) =>
    (await db.select().from(domainEvents).where(inArray(domainEvents.id, ids))).map((r) => r.status);
  const due = (id: string) =>
    db
      .update(domainEvents)
      .set({ availableAt: sql`now() - interval '1 second'` })
      .where(eq(domainEvents.id, id));

  /**
   * One subscriber shared by every bus, counting each delivery of each event and the most deliveries running at
   * once. `ms` keeps each delivery running a while, so two buses that both claimed a row overlap in it.
   */
  function counter(ms = 0) {
    const count = new Map<string, number>();
    let running = 0;
    const stats = { parallel: 0 };
    const sub: Subscriber = {
      name: "count",
      async handle(e) {
        count.set(e.id, (count.get(e.id) ?? 0) + 1);
        stats.parallel = Math.max(stats.parallel, ++running);
        await Bun.sleep(ms);
        running--;
      },
    };
    return { sub, count, stats };
  }

  test(
    "forced: two buses claiming the same due event deliver it once",
    async () => {
      const id = await emit();
      const { sub, count, stats } = counter(200);
      const run = await forcedPair(
        admin,
        "domain-events-claim",
        "select",
        (side, hooks) => {
          const bus = new DomainEventBus(instrumented(db, hooks), { workerId: side });
          bus.subscribe(sub);
          return bus.tick();
        },
        { match: "domain_events" },
      );
      outcome(
        "domain-events-claim",
        {
          deliveries: count.get(id) ?? 0,
          parallel: stats.parallel,
          delivered: [run.a, run.b],
          status: await statuses([id]),
        },
        { deliveries: 1, parallel: 1, delivered: [1, 0], status: ["delivered"] },
      );
    },
    TEST_MS,
  );

  test(
    "forced: a producer's own delivery skips the event a bus is claiming",
    async () => {
      const id = await emit();
      const { sub, count, stats } = counter(200);
      const run = await forcedPair(
        admin,
        "domain-events-now",
        "select",
        async (side, hooks) => {
          const inst = instrumented(db, hooks);
          if (side === "B") return (await deliverNow(inst, id, [sub])) ? "now" : "skipped";
          const bus = new DomainEventBus(inst, { workerId: side });
          bus.subscribe(sub);
          return (await bus.tick()) === 1 ? "bus" : "none";
        },
        { match: "domain_events" },
      );
      outcome(
        "domain-events-now",
        {
          deliveries: count.get(id) ?? 0,
          parallel: stats.parallel,
          runs: [run.a, run.b],
          status: await statuses([id]),
        },
        { deliveries: 1, parallel: 1, runs: ["bus", "skipped"], status: ["delivered"] },
      );
    },
    TEST_MS,
  );

  test(
    "four buses on one queue deliver every event exactly once",
    async () => {
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) ids.push(await emit({ dedupeKey: `many:${i}` }));
      const { sub, count } = counter();
      const buses = ["a", "b", "c", "d"].map((w) => {
        const bus = new DomainEventBus(db, { workerId: w, batch: 3 });
        bus.subscribe(sub);
        return bus;
      });
      for (let round = 0; round < 30; round++) {
        const settled = await Promise.all(buses.map((b) => b.tick()));
        if (settled.every((n) => n === 0) && (await statuses(ids)).every((s) => s === "delivered")) break;
      }
      expect([...count.values()].every((n) => n === 1)).toBe(true);
      expect(count.size).toBe(40);
      expect(new Set(await statuses(ids))).toEqual(new Set(["delivered"]));
    },
    TEST_MS,
  );

  test(
    "a worker whose lease ran out mid-batch starts nothing on a row another worker delivered",
    async () => {
      const first = await emit({ dedupeKey: "stale:1" });
      const second = await emit({ dedupeKey: "stale:2" });
      const visits: { worker: string; id: string; status: string }[] = [];
      const statusOf = async (id: string) => (await statuses([id]))[0] ?? "gone";
      const held = gate();
      const resume = gate();
      const subscriber = (worker: string, pause: boolean): Subscriber => ({
        name: "visit",
        async handle(e) {
          visits.push({ worker, id: e.id, status: await statusOf(e.id) });
          if (pause && e.id === first) {
            held.open();
            await resume.opened;
          }
        },
      });
      const stale = new DomainEventBus(db, { workerId: "stale", batch: 2 });
      stale.subscribe(subscriber("stale", true));
      const staleTick = stale.tick();
      try {
        await held.opened;
        // The stale worker's handler outlives its lease; the fresh worker takes both rows and delivers them.
        await due(first);
        await due(second);
        const fresh = new DomainEventBus(db, { workerId: "fresh", batch: 2 });
        fresh.subscribe(subscriber("fresh", false));
        expect(await fresh.tick()).toBe(2);
      } finally {
        resume.open();
      }
      expect(await staleTick).toBe(0);
      expect(visits.filter((v) => v.status !== "processing")).toEqual([]);
      expect(visits.map((v) => `${v.worker}:${v.id === first ? 1 : 2}`)).toEqual([
        "stale:1",
        "fresh:1",
        "fresh:2",
      ]);
      expect(await statuses([first, second])).toEqual(["delivered", "delivered"]);
    },
    TEST_MS,
  );

  test(
    "a crash between a decision wake and its acknowledgement wakes the process once after the lease (P7)",
    async () => {
      const keys = new Set<string>();
      const sent: unknown[] = [];
      const dbos: WakeTarget = {
        // DBOS 5.3 keeps one message per destination and idempotency key.
        async send(workflowId, message, _topic, key) {
          if (keys.has(`${workflowId} ${key}`)) return;
          keys.add(`${workflowId} ${key}`);
          sent.push({ workflowId, message });
        },
        workflowFor: async (e) => workflowFromPayload(e),
      };
      const id = await emit({
        type: DECISION_RESOLVED,
        sectorId: "sec_ops",
        payload: { runId: "run_1", decisionId: "dec_1" },
        dedupeKey: "decision:dec_1",
      });
      // The first worker's connection dies right after the send.
      let dead = false;
      const dying = new Proxy(db, {
        get(t, p) {
          if (dead) throw new Error("connection terminated");
          const v = Reflect.get(t, p, t);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      const relay = decisionWakeRelay(dbos);
      const first = new DomainEventBus(dying, { workerId: "first" });
      first.subscribe({
        ...relay,
        async handle(e) {
          await relay.handle(e);
          dead = true;
        },
      });
      await first.tick();
      expect(await statuses([id])).toEqual(["processing"]);

      const second = new DomainEventBus(db, { workerId: "second" });
      second.subscribe(decisionWakeRelay(dbos));
      // Still under the first worker's lease.
      expect(await second.tick()).toBe(0);
      await due(id);
      expect(await second.tick()).toBe(1);
      expect(sent).toEqual([
        { workflowId: "proc:run_1", message: { eventId: id, runId: "run_1", decisionId: "dec_1" } },
      ]);
      const [row] = await db.select().from(domainEvents).where(eq(domainEvents.id, id));
      expect(row).toMatchObject({ status: "delivered", attempts: 2, deliveredTo: ["process.decision_wake"] });
    },
    TEST_MS,
  );

  test(
    "a failing event backs off and ends in the dead letter",
    async () => {
      const id = await emit();
      const bus = new DomainEventBus(db, { maxAttempts: 2, baseBackoffMs: 60_000 });
      bus.subscribe({
        name: "broken",
        async handle() {
          throw new Error("nope");
        },
      });
      await bus.tick();
      const [first] = await db.select().from(domainEvents).where(eq(domainEvents.id, id));
      expect(first).toMatchObject({ status: "pending", attempts: 1 });
      expect((first?.availableAt.getTime() ?? 0) - Date.now()).toBeGreaterThan(50_000);
      expect(await bus.tick()).toBe(0);
      await due(id);
      await bus.tick();
      const [last] = await db.select().from(domainEvents).where(eq(domainEvents.id, id));
      expect(last).toMatchObject({ status: "dead", attempts: 2, lastError: "broken: nope" });
    },
    TEST_MS,
  );
});
