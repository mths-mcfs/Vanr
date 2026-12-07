// The domain event bus on PGlite: who gets each event, retries with backoff, the dead letter, the lease that
// brings back a row whose worker died, the fencing of a worker whose lease was taken over, the decision wake
// relay that survives a crash between its effect and its acknowledgement (P7), the producer's own delivery
// right after its commit, and a clean start and stop. Then the producers on a test server: Issues (with the
// `issue.created` routine trigger, P9), Bases and Calendar record their events in the mutation's transaction. The race of two buses on one row is in
// test/domain-events-lock.test.ts, on a real Postgres.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ActorRef, DomainEventInput } from "@vanr/contract";
import { type Db, insertDomainEvent, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq, sql } from "drizzle-orm";
import { body, SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { seedAgent } from "../../test/route-calls";
import { type Person, seedWorkspace } from "../../test/seed";
import { createDatabase, createRow, deleteRows, updateRow } from "../bases/write";
import { recordChange } from "../calendar";
import type { AppDeps } from "../context";
import { addComment, createIssue, issueRoutines, updateIssue } from "../issues";
import type { RunningServer } from "../server";
import {
  type BusEvent,
  backoffMs,
  DECISION_RESOLVED,
  DECISION_TOPIC,
  DomainEventBus,
  decisionWakeRelay,
  deliverNow,
  type Subscriber,
  takes,
  type WakeTarget,
  workflowFromPayload,
} from "./bus";

const { domainEvents } = schema;

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openDb({ kind: "pglite", dataDir: null }));
  await db.insert(schema.workspaces).values([
    { id: "w1", name: "W1" },
    { id: "w2", name: "W2" },
  ]);
  await db.insert(schema.sectors).values({ id: "sec_ops", workspaceId: "w1", name: "Ops", slug: "ops" });
});
afterAll(() => close());
beforeEach(() => db.delete(domainEvents));

async function emit(input: Partial<DomainEventInput> = {}): Promise<string> {
  const id = await insertDomainEvent(db, { workspaceId: "w1", type: "base.row_updated", ...input });
  if (!id) throw new Error("deduped");
  return id;
}
async function rowOf(id: string) {
  const [row] = await db.select().from(domainEvents).where(eq(domainEvents.id, id));
  if (!row) throw new Error("no event");
  return row;
}
/** Moves the row's deadline (its lease or its backoff) into the past: time passed. */
const due = (id: string) =>
  db
    .update(domainEvents)
    .set({ availableAt: sql`now() - interval '1 second'` })
    .where(eq(domainEvents.id, id));

/** A subscriber that records what it got. */
function recorder(name: string, extra: Partial<Subscriber> = {}) {
  const got: BusEvent[] = [];
  const sub: Subscriber = {
    name,
    async handle(e) {
      got.push(e);
    },
    ...extra,
  };
  return { sub, got };
}

/** The database a worker uses until it dies: every call after `kill` throws, as a lost connection does. */
function killable(target: Db) {
  let dead = false;
  const proxied = new Proxy(target, {
    get(t, p) {
      if (dead) throw new Error("connection terminated");
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db: proxied, kill: () => (dead = true) };
}

describe("who gets an event", () => {
  test("by exact type, by prefix, by workspace, and untrusted only to who asks for it", () => {
    const e = { type: "base.row_updated", workspaceId: "w1", untrusted: false };
    const sub = (s: Partial<Subscriber>): Subscriber => ({ name: "s", handle: async () => {}, ...s });
    expect(takes(sub({}), e)).toBe(true);
    expect(takes(sub({ types: ["base.row_updated"] }), e)).toBe(true);
    expect(takes(sub({ types: ["base.*"] }), e)).toBe(true);
    expect(takes(sub({ types: ["*"] }), e)).toBe(true);
    expect(takes(sub({ types: ["base.row_created", "issue.*"] }), e)).toBe(false);
    // A prefix stops at the dot: `base.*` is not `baseline.x`.
    expect(takes(sub({ types: ["base.*"] }), { ...e, type: "baseline.x" })).toBe(false);
    expect(takes(sub({ workspaceId: "w2" }), e)).toBe(false);
    expect(takes(sub({}), { ...e, untrusted: true })).toBe(false);
    expect(takes(sub({ untrusted: true }), { ...e, untrusted: true })).toBe(true);
  });

  test("each subscriber gets the event once, with its workspace, sector, provenance, dedupe key and payload", async () => {
    const bus = new DomainEventBus(db);
    const all = recorder("all");
    const issuesOnly = recorder("issues", { types: ["issue.*"] });
    const other = recorder("w2", { workspaceId: "w2" });
    for (const r of [all, issuesOnly, other]) bus.subscribe(r.sub);
    const id = await emit({
      sectorId: "sec_ops",
      subjectKind: "base_row",
      subjectId: "dbr_1",
      actor: { type: "person", id: "u1" },
      payload: { version: 2 },
      dedupeKey: "base.row_updated:dbr_1@2",
    });
    expect(await bus.tick()).toBe(1);
    expect(await bus.tick()).toBe(0);
    expect(all.got).toEqual([
      expect.objectContaining({
        id,
        workspaceId: "w1",
        sectorId: "sec_ops",
        type: "base.row_updated",
        subjectKind: "base_row",
        subjectId: "dbr_1",
        actor: { type: "person", id: "u1" },
        untrusted: false,
        source: null,
        dedupeKey: "base.row_updated:dbr_1@2",
        payload: { version: 2 },
        attempt: 1,
      }),
    ]);
    expect(issuesOnly.got).toEqual([]);
    expect(other.got).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "delivered", attempts: 1, deliveredTo: ["all"] });
  });

  test("an untrusted event reaches only a subscriber that takes them, and still settles", async () => {
    const bus = new DomainEventBus(db);
    const plain = recorder("plain");
    const desk = recorder("desk", { untrusted: true });
    bus.subscribe(plain.sub);
    bus.subscribe(desk.sub);
    const id = await emit({ type: "desk.message", untrusted: true, source: "desk:brg_1" });
    await bus.tick();
    expect(plain.got).toEqual([]);
    expect(desk.got.map((e) => [e.untrusted, e.source])).toEqual([[true, "desk:brg_1"]]);
    expect((await rowOf(id)).status).toBe("delivered");
  });

  test("a second subscriber with the same name is refused, and unsubscribing stops delivery", async () => {
    const bus = new DomainEventBus(db);
    const r = recorder("one");
    const off = bus.subscribe(r.sub);
    expect(() => bus.subscribe(r.sub)).toThrow("already registered");
    off();
    await emit();
    await bus.tick();
    expect(r.got).toEqual([]);
  });
});

describe("retries", () => {
  test("a failure goes back to pending with an exponential backoff, and the retry skips who already succeeded", async () => {
    const bus = new DomainEventBus(db, { baseBackoffMs: 60_000 });
    const ok = recorder("ok");
    let fails = 2;
    const flaky = recorder("flaky", {
      async handle(e) {
        if (fails-- > 0) throw new Error(`boom ${e.attempt}`);
        flaky.got.push(e);
      },
    });
    bus.subscribe(ok.sub);
    bus.subscribe(flaky.sub);
    const id = await emit();

    expect(await bus.tick()).toBe(0);
    let row = await rowOf(id);
    expect(row).toMatchObject({
      status: "pending",
      attempts: 1,
      deliveredTo: ["ok"],
      lastError: "flaky: boom 1",
      claimedBy: null,
    });
    // Not due before its backoff: about a minute away.
    const wait = row.availableAt.getTime() - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThan(70_000);
    expect(await bus.tick()).toBe(0);
    expect((await rowOf(id)).attempts).toBe(1);

    await due(id);
    expect(await bus.tick()).toBe(0);
    row = await rowOf(id);
    expect(row).toMatchObject({ status: "pending", attempts: 2, lastError: "flaky: boom 2" });
    // The second backoff doubles the first.
    expect(row.availableAt.getTime() - Date.now()).toBeGreaterThan(110_000);

    await due(id);
    expect(await bus.tick()).toBe(1);
    expect(await rowOf(id)).toMatchObject({
      status: "delivered",
      attempts: 3,
      deliveredTo: ["ok", "flaky"],
      lastError: null,
    });
    expect(ok.got).toHaveLength(1);
    expect(flaky.got.map((e) => e.attempt)).toEqual([3]);
  });

  // `healthy` returns at once; the others outlive the 200ms lease, then return (`slow-success…`) or throw.
  test.each([
    { names: ["fail", "healthy"], maxAttempts: 2, deliveredTo: ["healthy"] },
    { names: ["slow-success", "healthy", "fail"], maxAttempts: 2, deliveredTo: ["slow-success", "healthy"] },
    {
      names: ["slow-success-1", "healthy", "fail-1", "fail-2", "fail-3", "slow-success-2"],
      maxAttempts: 8,
      deliveredTo: ["slow-success-1", "healthy", "slow-success-2"],
    },
  ])(
    "subscribers that outlive their lease don't keep a healthy one from running: $names",
    async ({ names, maxAttempts, deliveredTo }) => {
      // One attempt per tick.
      const bus = new DomainEventBus(db, { leaseMs: 200, maxAttempts, batch: 1 });
      const calls: [number, string][] = [];
      for (const name of names) {
        bus.subscribe({
          name,
          async handle({ attempt }) {
            calls.push([attempt, name]);
            if (name === "healthy") return;
            await Bun.sleep(300);
            if (name.startsWith("fail")) throw new Error("too slow");
          },
        });
      }
      const id = await emit();
      for (let n = 0; n <= maxAttempts && (await rowOf(id)).status !== "dead"; n++) await bus.tick();
      // The first attempt's lease runs out before it reaches the healthy one; the next attempt starts with it.
      expect(calls.filter(([, name]) => name === "healthy")).toEqual([[2, "healthy"]]);
      expect(await rowOf(id)).toMatchObject({ status: "dead", deliveredTo });
    },
    10_000,
  );

  test("the backoff doubles up to its cap", () => {
    const opts = { baseBackoffMs: 1_000, maxBackoffMs: 5_000 };
    expect([1, 2, 3, 4, 5].map((n) => backoffMs(n, opts))).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  test("an event that fails every attempt ends dead and is never claimed again", async () => {
    const bus = new DomainEventBus(db, { maxAttempts: 3, baseBackoffMs: 10 });
    let calls = 0;
    bus.subscribe({
      name: "broken",
      async handle() {
        calls++;
        throw new Error("always");
      },
    });
    const id = await emit();
    for (let i = 0; i < 5; i++) {
      await due(id);
      await bus.tick();
    }
    expect(calls).toBe(3);
    expect(await rowOf(id)).toMatchObject({ status: "dead", attempts: 3, lastError: "broken: always" });
  });
});

describe("crashes", () => {
  test("a row whose worker died comes back after its lease, and not before", async () => {
    const dying = killable(db);
    const first = new DomainEventBus(dying.db, { workerId: "first" });
    first.subscribe({
      name: "slow",
      async handle() {
        dying.kill();
      },
    });
    const id = await emit();
    await first.tick();
    const held = await rowOf(id);
    expect(held).toMatchObject({ status: "processing", attempts: 1, deliveredTo: [] });
    expect(held.claimedBy).toStartWith("first:");

    const second = new DomainEventBus(db, { workerId: "second" });
    const r = recorder("slow");
    second.subscribe(r.sub);
    expect(await second.tick()).toBe(0);
    expect(r.got).toEqual([]);

    await due(id);
    expect(await second.tick()).toBe(1);
    expect(r.got.map((e) => e.attempt)).toEqual([2]);
    const row = await rowOf(id);
    expect(row).toMatchObject({ status: "delivered", attempts: 2, deliveredTo: ["slow"] });
    expect(row.claimedBy).toStartWith("second:");
  });

  test("a worker whose lease was taken over writes nothing", async () => {
    const id = await emit();
    let resume!: () => void;
    const paused = new Promise<void>((r) => {
      resume = r;
    });
    let reached!: () => void;
    const atEffect = new Promise<void>((r) => {
      reached = r;
    });
    const stale = new DomainEventBus(db, { workerId: "stale" });
    stale.subscribe({
      name: "s",
      async handle() {
        reached();
        await paused;
      },
    });
    const staleTick = stale.tick();
    await atEffect;
    // Its lease runs out while it is stuck; another worker takes the row and fails it.
    await due(id);
    const fresh = new DomainEventBus(db, { workerId: "fresh", baseBackoffMs: 60_000 });
    fresh.subscribe({
      name: "s",
      async handle() {
        throw new Error("fresh failed");
      },
    });
    await fresh.tick();
    resume();
    expect(await staleTick).toBe(0);
    // The stale worker's success didn't overwrite the fresh worker's outcome.
    expect(await rowOf(id)).toMatchObject({
      status: "pending",
      attempts: 2,
      deliveredTo: [],
      lastError: "s: fresh failed",
    });
  });

  test("an event whose lease expires on every attempt ends dead", async () => {
    const id = await emit();
    for (let i = 0; i < 3; i++) {
      const dying = killable(db);
      const bus = new DomainEventBus(dying.db, { maxAttempts: 2 });
      bus.subscribe({
        name: "poison",
        async handle() {
          dying.kill();
        },
      });
      await bus.tick();
      await due(id);
    }
    const after = new DomainEventBus(db, { maxAttempts: 2 });
    const r = recorder("poison");
    after.subscribe(r.sub);
    await after.tick();
    expect(r.got).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "dead", lastError: "lease expired on every attempt" });
  });
});

describe("decision wake relay (P7)", () => {
  /** DBOS 5.3's mailbox: `send` delivers once per destination and idempotency key. */
  function mailbox() {
    const keys = new Set<string>();
    const delivered: { workflowId: string; message: unknown; topic: string }[] = [];
    const calls: string[] = [];
    const target: WakeTarget = {
      async send(workflowId, message, topic, key) {
        calls.push(key);
        if (keys.has(`${workflowId} ${key}`)) return;
        keys.add(`${workflowId} ${key}`);
        delivered.push({ workflowId, message, topic });
      },
      async workflowFor(event) {
        return workflowFromPayload(event);
      },
    };
    return { target, delivered, calls };
  }

  test("the waiting workflow is the payload's, else the run's", () => {
    expect(workflowFromPayload({ payload: { workflowId: "proc:run_1:v2", runId: "run_1" } })).toBe(
      "proc:run_1:v2",
    );
    expect(workflowFromPayload({ payload: { runId: "run_1" } })).toBe("proc:run_1");
    expect(workflowFromPayload({ payload: {} })).toBeNull();
  });

  test("a crash between the wake and its acknowledgement wakes the workflow once after the retry", async () => {
    const box = mailbox();
    const dying = killable(db);
    const first = new DomainEventBus(dying.db, { workerId: "first" });
    const relay = decisionWakeRelay(box.target);
    first.subscribe({
      ...relay,
      async handle(e) {
        await relay.handle(e);
        // The send went out; the worker dies before it records the delivery.
        dying.kill();
      },
    });
    const id = await emit({
      type: DECISION_RESOLVED,
      sectorId: "sec_ops",
      subjectKind: "decision",
      subjectId: "dec_1",
      payload: { runId: "run_1", decisionId: "dec_1", outcome: "approved" },
      dedupeKey: "decision:dec_1",
    });
    await first.tick();
    expect(box.delivered).toHaveLength(1);
    expect((await rowOf(id)).status).toBe("processing");

    await due(id);
    const second = new DomainEventBus(db, { workerId: "second" });
    second.subscribe(decisionWakeRelay(box.target));
    expect(await second.tick()).toBe(1);

    // Sent twice under the same key, delivered once, and the row settled.
    expect(box.calls).toEqual([`wake:${id}`, `wake:${id}`]);
    expect(box.delivered).toEqual([
      {
        workflowId: "proc:run_1",
        topic: DECISION_TOPIC,
        message: { eventId: id, runId: "run_1", decisionId: "dec_1", outcome: "approved" },
      },
    ]);
    expect(await rowOf(id)).toMatchObject({
      status: "delivered",
      attempts: 2,
      deliveredTo: ["process.decision_wake"],
    });
  });

  test("a run forked between the lookup and the send gets the wake on its new workflow before the ack", async () => {
    const box = mailbox();
    let current = "proc:run_1";
    const statusAtSend: Record<string, string> = {};
    let id = "";
    const bus = new DomainEventBus(db);
    bus.subscribe(
      decisionWakeRelay({
        async send(workflowId, message, topic, key) {
          statusAtSend[workflowId] = (await rowOf(id)).status;
          await box.target.send(workflowId, message, topic, key);
          // The run forks onto a new version while the first send is on its way.
          if (workflowId === "proc:run_1") current = "proc:run_1:f1";
        },
        workflowFor: async () => current,
      }),
    );
    id = await emit({ type: DECISION_RESOLVED, payload: { runId: "run_1" } });
    expect(await bus.tick()).toBe(1);
    expect(box.delivered.map((d) => d.workflowId)).toEqual(["proc:run_1", "proc:run_1:f1"]);
    expect(statusAtSend).toEqual({ "proc:run_1": "processing", "proc:run_1:f1": "processing" });
    expect((await rowOf(id)).status).toBe("delivered");
  });

  test("a run that keeps forking fails the wake, for the bus to retry", async () => {
    let n = 0;
    const bus = new DomainEventBus(db, { baseBackoffMs: 60_000 });
    bus.subscribe(decisionWakeRelay({ send: async () => {}, workflowFor: async () => `proc:run_1:f${n++}` }));
    const id = await emit({ type: DECISION_RESOLVED, payload: { runId: "run_1" } });
    expect(await bus.tick()).toBe(0);
    expect(await rowOf(id)).toMatchObject({ status: "pending", attempts: 1, deliveredTo: [] });
  });

  test("a failing subscriber ahead of the relay doesn't hold the wake back", async () => {
    const box = mailbox();
    const bus = new DomainEventBus(db, { baseBackoffMs: 60_000 });
    bus.subscribe({
      name: "audit",
      types: ["*"],
      async handle() {
        throw new Error("audit down");
      },
    });
    bus.subscribe(decisionWakeRelay(box.target));
    const id = await emit({ type: DECISION_RESOLVED, payload: { runId: "run_1" } });
    expect(await bus.tick()).toBe(0);
    expect(box.delivered.map((d) => d.workflowId)).toEqual(["proc:run_1"]);
    expect(await rowOf(id)).toMatchObject({
      status: "pending",
      attempts: 1,
      deliveredTo: ["process.decision_wake"],
      lastError: "audit: audit down",
    });
    // The retry runs only the subscriber that failed.
    await due(id);
    await bus.tick();
    expect(box.calls).toHaveLength(1);
  });

  test("a decision with no workflow waiting any more settles without a send", async () => {
    const box = mailbox();
    const bus = new DomainEventBus(db);
    bus.subscribe(decisionWakeRelay({ ...box.target, workflowFor: async () => null }));
    const id = await emit({ type: DECISION_RESOLVED, payload: { runId: "run_gone" } });
    expect(await bus.tick()).toBe(1);
    expect(box.calls).toEqual([]);
    expect((await rowOf(id)).status).toBe("delivered");
  });

  test("an untrusted event never wakes a process", async () => {
    const box = mailbox();
    const bus = new DomainEventBus(db);
    bus.subscribe(decisionWakeRelay(box.target));
    await emit({
      type: DECISION_RESOLVED,
      untrusted: true,
      source: "desk:brg_1",
      payload: { runId: "run_1" },
    });
    await bus.tick();
    expect(box.calls).toEqual([]);
  });
});

describe("the producer's own delivery", () => {
  test("runs its subscriber now and leaves the rest to the bus, which skips it", async () => {
    const mine = recorder("mine");
    const id = await emit();
    expect(await deliverNow(db, id, [mine.sub])).toBe(true);
    expect(mine.got).toHaveLength(1);
    // No attempt counted, back to pending for the bus.
    expect(await rowOf(id)).toMatchObject({
      status: "pending",
      attempts: 0,
      deliveredTo: ["mine"],
      claimedBy: null,
    });

    const bus = new DomainEventBus(db);
    const others = recorder("others");
    bus.subscribe(mine.sub);
    bus.subscribe(others.sub);
    expect(await bus.tick()).toBe(1);
    expect(mine.got).toHaveLength(1);
    expect(others.got).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ status: "delivered", deliveredTo: ["mine", "others"] });
  });

  test("a failure here is retried by the bus", async () => {
    const id = await emit();
    let fail = true;
    const sub: Subscriber = {
      name: "mine",
      async handle() {
        if (fail) throw new Error("not now");
      },
    };
    expect(await deliverNow(db, id, [sub])).toBe(false);
    expect(await rowOf(id)).toMatchObject({
      status: "pending",
      attempts: 0,
      deliveredTo: [],
      lastError: "mine: not now",
    });
    fail = false;
    const bus = new DomainEventBus(db);
    bus.subscribe(sub);
    expect(await bus.tick()).toBe(1);
  });

  test("leaves a row in its backoff alone", async () => {
    const id = await emit();
    const bus = new DomainEventBus(db, { baseBackoffMs: 60_000 });
    bus.subscribe({
      name: "mine",
      async handle() {
        throw new Error("down");
      },
    });
    await bus.tick();
    const before = await rowOf(id);
    const mine = recorder("mine");
    expect(await deliverNow(db, id, [mine.sub])).toBe(false);
    expect(mine.got).toEqual([]);
    expect((await rowOf(id)).availableAt).toEqual(before.availableAt);
  });

  test("does nothing to a row the bus holds", async () => {
    const id = await emit();
    await db
      .update(domainEvents)
      .set({ status: "processing", claimedBy: "bus:x", availableAt: sql`now() + interval '1 minute'` })
      .where(eq(domainEvents.id, id));
    const mine = recorder("mine");
    expect(await deliverNow(db, id, [mine.sub])).toBe(false);
    expect(mine.got).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "processing", claimedBy: "bus:x" });
  });
});

describe("start and stop", () => {
  test("the loop delivers what comes in, and stop waits for the pass in progress", async () => {
    const bus = new DomainEventBus(db, { pollMs: 20 });
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const seen: string[] = [];
    let finished = false;
    bus.subscribe({
      name: "s",
      async handle(e) {
        seen.push(e.id);
        if (seen.length === 2) {
          await hold;
          finished = true;
        }
      },
    });
    bus.start();
    bus.start();
    const a = await emit();
    bus.nudge();
    for (let i = 0; i < 100 && seen.length < 1; i++) await Bun.sleep(10);
    expect(seen).toEqual([a]);

    const b = await emit();
    for (let i = 0; i < 100 && seen.length < 2; i++) await Bun.sleep(10);
    expect(seen).toEqual([a, b]);
    // Stopping while the second delivery is in flight: stop resolves only after it.
    const stopped = bus.stop();
    let done = false;
    stopped.then(() => {
      done = true;
    });
    await Bun.sleep(30);
    expect(done).toBe(false);
    release();
    await stopped;
    expect(finished).toBe(true);
    expect((await rowOf(b)).status).toBe("delivered");

    // Nothing runs after stop.
    const c = await emit();
    await Bun.sleep(80);
    expect(seen).toEqual([a, b]);
    expect((await rowOf(c)).status).toBe("pending");
  });
});

// ---- the producers: each mutation records its event in its own transaction ----

describe("the producers", () => {
  let server: RunningServer;
  let deps: AppDeps;
  let workspaceId: string;
  let ana: Person;
  const person = (p: Person): ActorRef => ({ type: "person", id: p.user.id });

  beforeAll(async () => {
    server = await startTestServer();
    deps = server.deps;
    ana = await signedIn(server, "Ana", "ana@events.test");
    ({ workspaceId } = await seedWorkspace(server, ana, "Events"));
  }, SERVER_TEST_MS);
  afterAll(() => server?.stop(), SERVER_TEST_MS);

  const eventsOf = (subjectId: string) =>
    deps.db
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.subjectId, subjectId))
      .orderBy(domainEvents.createdAt, domainEvents.id);

  test(
    "issues: created, updated and commented, each with its transaction; a rolled-back edit records nothing",
    async () => {
      const issue = await createIssue(deps, {
        workspaceId,
        title: "Broken login",
        description: "Since Monday",
        labels: ["bug"],
        author: person(ana),
      });
      await updateIssue(deps, issue, { title: "Broken sign-in" }, person(ana));
      await expect(
        updateIssue(deps, issue, { title: "Never saved" }, person(ana), async () => {
          throw new Error("undo");
        }),
      ).rejects.toThrow("undo");
      await addComment(deps, issue, { text: "Looking", attachments: [] }, person(ana));
      const events = await eventsOf(issue.id);
      expect(events.map((e) => [e.type, e.payload.changes ?? null])).toEqual([
        ["issue.created", null],
        ["issue.updated", ["title"]],
        ["issue.commented", null],
      ]);
      expect(events[0]).toMatchObject({
        workspaceId,
        sectorId: null,
        subjectKind: "issue",
        actor: person(ana),
        dedupeKey: `issue.created:${issue.id}`,
        payload: { number: issue.number, title: "Broken login", labels: ["bug"], channelId: null },
        // The routines heard of it right after the commit; the bus delivers it to everyone else.
        status: "pending",
        deliveredTo: ["routines.issue_created"],
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "issues: an edit with no timeline entry still records issue.updated (a reorder, a linked pull request)",
    async () => {
      const issue = await createIssue(deps, { workspaceId, title: "Reorder me", author: person(ana) });
      const moved = await updateIssue(deps, issue, { boardPosition: 25 }, person(ana));
      expect(moved.boardPosition).not.toBe(issue.boardPosition);
      await updateIssue(deps, moved, { pullRequests: ["https://github.com/acme/app/pull/7"] }, person(ana));
      const events = await eventsOf(issue.id);
      expect(events.map((e) => [e.type, e.payload.changes ?? null])).toEqual([
        ["issue.created", null],
        ["issue.updated", ["boardPosition"]],
        ["issue.updated", ["pullRequests"]],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "issues: the routine fires once per issue however many times its event is delivered",
    async () => {
      const agent = await seedAgent(server, workspaceId, ana, "triager");
      const routineId = newId("rtn");
      await deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId,
        name: "Triage",
        prompt: "Triage the new issue",
        agentId: agent.id,
        target: { kind: "debate", agentIds: [agent.id], roundLimit: 1 },
        trigger: { kind: "event", event: "issue.created" },
        createdBy: ana.user.id,
      });
      const fires = async () => {
        await settle(server);
        return deps.db
          .select({ key: schema.routineExecutions.dedupeKey })
          .from(schema.routineExecutions)
          .where(eq(schema.routineExecutions.routineId, routineId));
      };
      try {
        const issue = await createIssue(deps, { workspaceId, title: "Slow page", author: person(ana) });
        expect(await fires()).toEqual([{ key: `event:issue.created:${issue.id}` }]);
        // The worker died after the routine fired and before it recorded the delivery: the bus runs it again.
        const [event] = await eventsOf(issue.id);
        if (!event) throw new Error("no event");
        await deps.db.update(domainEvents).set({ deliveredTo: [] }).where(eq(domainEvents.id, event.id));
        const bus = new DomainEventBus(deps.db);
        bus.subscribe(issueRoutines(deps));
        expect(await bus.tick()).toBeGreaterThanOrEqual(1);
        expect(await fires()).toEqual([{ key: `event:issue.created:${issue.id}` }]);
        // An issue an agent opens records its event and fires nothing, from the bus too.
        const byAgent = await createIssue(deps, {
          workspaceId,
          title: "From an agent",
          author: { type: "agent", id: agent.id },
        });
        await bus.tick();
        expect((await eventsOf(byAgent.id)).map((e) => e.status)).toEqual(["delivered"]);
        expect(await fires()).toHaveLength(1);
      } finally {
        await deps.db.update(schema.routines).set({ active: false }).where(eq(schema.routines.id, routineId));
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "bases: row created, updated and deleted, with the owning database's sector",
    async () => {
      await deps.db
        .insert(schema.sectors)
        .values({ id: "sec_sales", workspaceId, name: "Sales", slug: "sales" });
      const base = await createDatabase(deps, { workspaceId, title: "Leads", actor: person(ana) });
      await deps.db
        .update(schema.dbDatabases)
        .set({ sectorId: "sec_sales" })
        .where(eq(schema.dbDatabases.id, base.id));
      const [table] = await deps.db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.databaseId, base.id));
      if (!table) throw new Error("no table");
      const title = table.titlePropId;
      const row = await createRow(deps, table, { props: { [title]: "Acme" }, actor: person(ana) });
      await updateRow(deps, table, row.id, { props: { [title]: "Acme Inc" }, actor: person(ana) });
      await deleteRows(deps, table, [row.id], person(ana));
      const events = await eventsOf(row.id);
      expect(events.map((e) => [e.type, e.sectorId, e.dedupeKey, e.payload])).toEqual([
        [
          "base.row_created",
          "sec_sales",
          `base.row_created:${row.id}@1`,
          { databaseId: base.id, tableId: table.id, version: 1 },
        ],
        [
          "base.row_updated",
          "sec_sales",
          `base.row_updated:${row.id}@2`,
          { databaseId: base.id, tableId: table.id, version: 2, props: [title] },
        ],
        [
          "base.row_deleted",
          "sec_sales",
          `base.row_deleted:${row.id}`,
          { databaseId: base.id, tableId: table.id, version: 2 },
        ],
      ]);
      // A database of no sector records events of no sector.
      await deps.db
        .update(schema.dbDatabases)
        .set({ sectorId: null })
        .where(eq(schema.dbDatabases.id, base.id));
      const other = await createRow(deps, table, { props: { [title]: "Beta" }, actor: person(ana) });
      expect((await eventsOf(other.id)).map((e) => e.sectorId)).toEqual([null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "calendar: every change of an event records its domain event with its history",
    async () => {
      const call = async (method: string, path: string, data?: unknown) => {
        const res = await ana.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
        return { status: res.status, json: res.status === 204 ? null : await body(res) };
      };
      const created = await call("POST", "/calendar/events", {
        title: "Standup",
        start: "2026-12-08T12:00:00.000Z",
        end: "2026-12-08T12:15:00.000Z",
      });
      expect(created.status).toBe(201);
      const id = (created.json as { id: string }).id;
      expect((await call("PATCH", `/calendar/events/${id}`, { title: "Daily" })).status).toBe(200);
      expect((await call("DELETE", `/calendar/events/${id}`)).status).toBe(204);
      const events = await eventsOf(id);
      expect(events.map((e) => [e.type, e.subjectKind, e.sectorId, e.actor])).toEqual([
        ["calendar.event_created", "calendar_event", null, person(ana)],
        ["calendar.event_updated", "calendar_event", null, person(ana)],
        ["calendar.event_deleted", "calendar_event", null, person(ana)],
      ]);
      const changes = await deps.db
        .select({ id: schema.calendarEntryChanges.id })
        .from(schema.calendarEntryChanges)
        .where(eq(schema.calendarEntryChanges.entryId, id))
        .orderBy(schema.calendarEntryChanges.at, schema.calendarEntryChanges.id);
      expect(events.map((e) => e.payload.changeId).sort()).toEqual(changes.map((c) => c.id).sort());
    },
    SERVER_TEST_MS,
  );

  test(
    "calendar: a history entry without the opt-in (Google sync's) records no domain event",
    async () => {
      const res = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/calendar/events`, "POST", {
        title: "From Google",
        start: "2026-12-09T12:00:00.000Z",
        end: "2026-12-09T13:00:00.000Z",
      });
      const id = ((await body(res)) as { id: string }).id;
      const [row] = await deps.db
        .select()
        .from(schema.calendarEntries)
        .where(eq(schema.calendarEntries.id, id));
      if (!row) throw new Error("no event");
      await deps.db.transaction((tx) =>
        recordChange(
          { ...deps, db: tx },
          { workspaceId, entryId: id, actor: person(ana), kind: "updated", before: row, after: row },
        ),
      );
      const history = await deps.db
        .select({ id: schema.calendarEntryChanges.id })
        .from(schema.calendarEntryChanges)
        .where(eq(schema.calendarEntryChanges.entryId, id));
      expect(history).toHaveLength(2);
      expect((await eventsOf(id)).map((e) => e.type)).toEqual(["calendar.event_created"]);
    },
    SERVER_TEST_MS,
  );
});
