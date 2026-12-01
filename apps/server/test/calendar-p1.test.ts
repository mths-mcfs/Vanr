// The calendar's second half: an agent's proposal with up to three times, picked in the conversation (the card,
// who decides, two picks at once, a private channel), and the routines' future runs with their estimated cost and
// "skip this one", which the scheduler honours and the history shows only once its time comes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarEvent, CalendarRange, Message, RoutineEstimate } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer, TestSocket } from "./harness";
import { type Called, call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Monday 2026-11-02, 10:00 UTC, moving with the real clock; `jumpTo` moves the clock forward.
const BASE = Date.parse("2026-11-02T10:00:00Z");
const realStart = Date.now();
let skew = 0;
const now = () => new Date(BASE + skew + (Date.now() - realStart));
const jumpTo = (iso: string) => {
  skew = Date.parse(iso) - (BASE + (Date.now() - realStart));
};

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@calendar-p1.test`;

const ok = (res: Called, status = 200) => {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

/** Ana (owner), Beto and Carla (members); Lia in #general. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Agenda");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
  const handle = async (who: Person) => {
    const [m] = await server.deps.db
      .select({ handle: schema.members.handle })
      .from(schema.members)
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, who.user.id)));
    return m?.handle ?? "";
  };
  const w = ws(workspaceId);
  return { workspaceId, general, ana, beto, carla, lia, handle, w };
}
type Team = Awaited<ReturnType<typeof team>>;

const slot = (day: number, hour: number) => ({
  start: new Date(BASE + day * DAY + hour * HOUR).toISOString(),
  end: new Date(BASE + day * DAY + (hour + 1) * HOUR).toISOString(),
});

/** Lia, asked by Ana in `channelId`, proposes "Sync" with three times and Beto; the proposal's id and card. */
async function propose(t: Team, channelId = t.general) {
  const [a, b, c] = [slot(1, 2), slot(2, 4), slot(3, 6)];
  const run = await toolRun(server, { workspaceId: t.workspaceId, agent: t.lia, channelId, asker: t.ana });
  const res = await run.call("propose_calendar_event", {
    title: "Sync",
    ...a,
    alternatives: [b, c],
    handles: [`@${await t.handle(t.beto)}`],
  });
  expect(res.isError).toBe(false);
  const [row] = await server.deps.db
    .select()
    .from(schema.calendarProposals)
    .where(eq(schema.calendarProposals.workspaceId, t.workspaceId));
  if (!row) throw new Error("no proposal");
  return { id: row.id, messageId: row.messageId, options: [a, b, c] as const };
}
const proposal = (t: Team, who: Person, id: string) => call(who, "GET", `${t.w}/calendar/proposals/${id}`);
const confirm = (t: Team, who: Person, id: string, option: number) =>
  call(who, "POST", `${t.w}/calendar/proposals/${id}/confirm`, { option });

describe("a proposal with up to three times, picked in the conversation", () => {
  test(
    "the card goes to the conversation; a participant picks the second time and it becomes the event; a reader sees the state",
    async () => {
      const t = await team();
      const socket = await TestSocket.open(t.carla.browser, t.workspaceId);
      await socket.subscribe(t.general);
      const p = await propose(t);
      const { messages } = ok(await call(t.carla, "GET", `${t.w}/channels/${t.general}/messages`)) as {
        messages: Message[];
      };
      const card = messages.find((m) => m.meta.calendarProposal?.proposalId === p.id);
      expect(card?.id).toBe(p.messageId ?? "");
      expect(card?.author).toEqual({ type: "agent", id: t.lia.id });
      // Carla reads the conversation: she sees the proposal, but isn't a participant and doesn't pick.
      expect(ok(await proposal(t, t.carla, p.id))).toMatchObject({
        status: "pending",
        options: p.options,
        chosen: null,
      });
      expect((await confirm(t, t.carla, p.id, 0)).status).toBe(403);
      expect((await confirm(t, t.beto, p.id, 3)).status).toBe(400);

      const event = ok(await confirm(t, t.beto, p.id, 1), 201) as CalendarEvent;
      expect(event).toMatchObject({ title: "Sync", start: p.options[1].start, end: p.options[1].end });
      expect((await socket.event("calendar_proposal.updated")).event).toMatchObject({ proposalId: p.id });
      expect(ok(await proposal(t, t.carla, p.id))).toMatchObject({
        status: "confirmed",
        chosen: 1,
        decidedBy: t.beto.user.id,
        eventId: event.id,
      });
      // Decided: picking again or dismissing is a 409 and nothing changes.
      expect((await confirm(t, t.ana, p.id, 0)).status).toBe(409);
      expect((await call(t.ana, "POST", `${t.w}/calendar/proposals/${p.id}/dismiss`)).status).toBe(409);
      expect(ok(await proposal(t, t.carla, p.id))).toMatchObject({ status: "confirmed", chosen: 1 });
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: two participants pick at once, and only one event is made",
    async () => {
      const t = await team();
      const p = await propose(t);
      const results = await Promise.all([confirm(t, t.ana, p.id, 0), confirm(t, t.beto, p.id, 2)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const events = await server.deps.db
        .select()
        .from(schema.calendarEntries)
        .where(eq(schema.calendarEntries.workspaceId, t.workspaceId));
      expect(events.map((e) => e.title)).toEqual(["Sync"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a private channel doesn't leak the proposal, not even to an admin outside it; more than three times and a repeated time are refused",
    async () => {
      const t = await team();
      const secret = await seedChannel(server, t.workspaceId, {
        name: "board",
        visibility: "private",
        members: [t.ana],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: t.lia.id });
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent: t.lia,
        channelId: secret,
        asker: t.ana,
      });
      const [a, b, c, d] = [slot(1, 1), slot(1, 3), slot(1, 5), slot(1, 7)];
      expect(
        (await run.call("propose_calendar_event", { title: "X", ...a, alternatives: [b, c, d] })).isError,
      ).toBe(true);
      const twice = await run.call("propose_calendar_event", { title: "X", ...a, alternatives: [a] });
      expect(twice.isError).toBe(true);
      expect(twice.content).toContain("same time appears twice");
      expect(
        (await run.call("propose_calendar_event", { title: "Board only", ...a, alternatives: [b] })).isError,
      ).toBe(false);
      const [row] = await server.deps.db
        .select()
        .from(schema.calendarProposals)
        .where(eq(schema.calendarProposals.title, "Board only"));
      const id = row?.id ?? "";
      // Only Ana takes part, in the private channel: Carla (outside it) doesn't see it even by id.
      expect((await proposal(t, t.carla, id)).status).toBe(404);
      expect((await confirm(t, t.carla, id, 0)).status).toBe(404);
      // An admin who isn't in the channel: configuring the workspace doesn't open it.
      await server.deps.db
        .update(schema.members)
        .set({ role: "admin" })
        .where(
          and(eq(schema.members.workspaceId, t.workspaceId), eq(schema.members.userId, t.carla.user.id)),
        );
      expect((await proposal(t, t.carla, id)).status).toBe(404);
      expect((await confirm(t, t.carla, id, 0)).status).toBe(404);
      // In the channel she reads it; once she leaves, she no longer does.
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "person", memberId: t.carla.user.id });
      expect(ok(await proposal(t, t.carla, id))).toMatchObject({ title: "Board only" });
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, t.carla.user.id),
          ),
        );
      expect((await proposal(t, t.carla, id)).status).toBe(404);
      expect((await confirm(t, t.carla, id, 0)).status).toBe(404);
      expect(ok(await proposal(t, t.ana, id))).toMatchObject({ title: "Board only" });
    },
    SERVER_TEST_MS,
  );
});

// Every day at 10:00 in São Paulo (13:00 UTC).
const daily = {
  kind: "schedule" as const,
  rule: { freq: "daily" as const, times: ["10:00"], timezone: "America/Sao_Paulo" },
};
const executionsOf = async (routineId: string) =>
  (
    await server.deps.db
      .select()
      .from(schema.routineExecutions)
      .where(eq(schema.routineExecutions.routineId, routineId))
  ).sort((a, b) =>
    String(a.scheduledFor?.toISOString()).localeCompare(String(b.scheduledFor?.toISOString())),
  );
const tick = async () => {
  await server.runtime.tick();
  await server.deps.runtime.settle();
};

async function routine(t: Team, name: string, target: unknown, who: Person = t.ana) {
  return ok(
    await call(who, "POST", `${t.w}/routines`, {
      agentId: t.lia.id,
      name,
      prompt: name,
      target,
      trigger: daily,
      active: true,
    }),
    201,
  ) as { id: string };
}
const skip = (t: Team, who: Person, id: string, at: string, on: boolean) =>
  call(who, "POST", `${t.w}/routines/${id}/skips`, { at, skip: on });
const runsIn = async (t: Team, who: Person, days: number) =>
  (
    ok(
      await call(
        who,
        "GET",
        `${t.w}/calendar?from=${encodeURIComponent(now().toISOString())}&to=${encodeURIComponent(new Date(now().getTime() + days * DAY).toISOString())}`,
      ),
    ) as CalendarRange
  ).routines;

describe("the estimated cost of each future run and “skip this one”", () => {
  test(
    "the cost on the run; a skipped run: the scheduler doesn't run it, the screen shows it struck, and it's undone only before its time",
    async () => {
      jumpTo("2026-11-02T10:00:00Z");
      const t = await team();
      const r = await routine(t, "Summary", { kind: "channel", channelId: t.general });
      const doc = await routine(t, "Report", { kind: "file" });
      const [today, tomorrow] = ["2026-11-02T13:00:00.000Z", "2026-11-03T13:00:00.000Z"];

      const slots = await runsIn(t, t.ana, 3);
      expect(slots.filter((x) => x.routineId === r.id).map((x) => x.at)).toEqual([
        today,
        tomorrow,
        "2026-11-04T13:00:00.000Z",
      ]);
      // The routine's own estimate: a file has a ceiling; a channel conversation only what was measured (nothing yet).
      const docSlot = slots.find((x) => x.routineId === doc.id);
      expect(docSlot?.estimate).toEqual(
        ok(await call(t.ana, "GET", `${t.w}/routines/${doc.id}/estimate`)) as RoutineEstimate,
      );
      expect(docSlot?.estimate.upToUsd).toBeGreaterThan(0);
      expect(slots.find((x) => x.routineId === r.id)).toMatchObject({
        canSkip: true,
        estimate: { upToUsd: null, recent: null },
      });
      // Beto sees the #general routine but didn't make it: he sees the cost and doesn't skip.
      expect((await runsIn(t, t.beto, 3)).find((x) => x.routineId === r.id)?.canSkip).toBe(false);
      expect((await skip(t, t.beto, r.id, today, true)).status).toBe(403);

      // A time the routine doesn't have, or one already past, doesn't count.
      expect((await skip(t, t.ana, r.id, "2026-11-02T14:00:00.000Z", true)).body.error.code).toBe(
        "routine.skip_not_run",
      );
      expect((await skip(t, t.ana, r.id, "2026-11-01T13:00:00.000Z", true)).body.error.code).toBe(
        "routine.skip_past",
      );
      // Skipping twice is the same skip.
      expect(ok(await skip(t, t.ana, r.id, today, true))).toEqual({ at: today, skipped: true });
      expect(ok(await skip(t, t.ana, r.id, today, true))).toEqual({ at: today, skipped: true });
      ok(await skip(t, t.ana, r.id, tomorrow, true));
      ok(await skip(t, t.ana, r.id, tomorrow, false));
      expect(
        (await runsIn(t, t.ana, 3)).filter((x) => x.routineId === r.id).map((x) => x.skipped ?? false),
      ).toEqual([true, false, false]);
      // Before its time the skip is neither the last run nor in the history.
      expect(ok(await call(t.ana, "GET", `${t.w}/routines/${r.id}/runs`)).runs).toEqual([]);
      const listed = ok(await call(t.ana, "GET", `${t.w}/routines`)).routines as {
        id: string;
        lastRun: unknown;
      }[];
      expect(listed.find((x) => x.id === r.id)?.lastRun).toBeNull();

      // Its time comes: the scheduler passes the skipped time without running it; the file routine runs.
      jumpTo("2026-11-02T13:00:30Z");
      await tick();
      expect((await executionsOf(r.id)).map((x) => [x.status, x.reason, x.runId])).toEqual([
        ["skipped", "user", null],
      ]);
      expect((await executionsOf(doc.id)).map((x) => x.status)).toEqual(["ok"]);
      expect(ok(await call(t.ana, "GET", `${t.w}/routines/${r.id}/runs`)).runs[0]).toMatchObject({
        status: "skipped",
        scheduledFor: today,
        summaryKey: "routines.run.userSkipped",
        summaryVars: { name: "Ana" },
      });
      expect((await skip(t, t.ana, r.id, today, false)).body.error.code).toBe("routine.skip_past");
      // The next day (the skip was undone) it runs as usual.
      jumpTo("2026-11-03T13:00:30Z");
      await tick();
      expect((await executionsOf(r.id)).map((x) => x.status)).toEqual(["skipped", "ok"]);

      // A run that would open Ana's direct conversation with the agent doesn't open it just to be skipped.
      const note = await routine(t, "Note", { kind: "dm" });
      const dms = async () =>
        (await server.deps.db.select().from(schema.channels).where(eq(schema.channels.kind, "dm"))).length;
      const before = await dms();
      ok(await skip(t, t.ana, note.id, "2026-11-04T13:00:00.000Z", true));
      expect(await dms()).toBe(before);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: whoever doesn't see the routine can't skip it; a recorded time doesn't become a skip; changing the time drops the skips",
    async () => {
      jumpTo("2026-11-02T10:00:00Z");
      const t = await team();
      const secret = await seedChannel(server, t.workspaceId, {
        name: "board",
        visibility: "private",
        members: [t.ana],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: t.lia.id });
      const r = await routine(t, "Board", { kind: "channel", channelId: secret });
      const [today, tomorrow] = ["2026-11-02T13:00:00.000Z", "2026-11-03T13:00:00.000Z"];
      expect((await skip(t, t.beto, r.id, today, true)).status).toBe(404);
      expect((await runsIn(t, t.beto, 2)).some((x) => x.routineId === r.id)).toBe(false);

      // The time already has a recorded run (the fire came first): skipping doesn't replace it.
      await server.deps.db.insert(schema.routineExecutions).values({
        id: `rrun_${++n}`,
        routineId: r.id,
        at: now(),
        status: "pending",
        trigger: "schedule",
        scheduledFor: new Date(today),
      });
      const taken = await skip(t, t.ana, r.id, today, true);
      expect([taken.status, taken.body.error.code]).toEqual([409, "routine.skip_taken"]);
      expect((await executionsOf(r.id)).map((x) => x.status)).toEqual(["pending"]);

      ok(await skip(t, t.ana, r.id, tomorrow, true));
      ok(
        await call(t.ana, "PATCH", `${t.w}/routines/${r.id}`, {
          triggers: [{ ...daily, rule: { ...daily.rule, times: ["11:00"] } }],
        }),
      );
      expect((await executionsOf(r.id)).map((x) => x.status)).toEqual(["pending"]);
      // The new series doesn't inherit the skip: the old time no longer exists.
      expect((await skip(t, t.ana, r.id, tomorrow, true)).body.error.code).toBe("routine.skip_not_run");
    },
    SERVER_TEST_MS,
  );

  test(
    "a time that comes while the skip waits for the routine's lock isn't skipped",
    async () => {
      jumpTo("2026-11-03T12:59:00Z");
      const t = await team();
      const r = await routine(t, "Standup", { kind: "channel", channelId: t.general });
      const time = "2026-11-03T13:00:00.000Z";
      const real = server.deps.db;
      server.deps.db = new Proxy(real, {
        get: (db, key) => {
          if (key === "transaction")
            return (...args: Parameters<typeof real.transaction>) => {
              jumpTo("2026-11-03T13:00:30Z");
              return db.transaction(...args);
            };
          const v = Reflect.get(db, key, db);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      try {
        const res = await skip(t, t.ana, r.id, time, true);
        expect([res.status, res.body.error?.code]).toEqual([400, "routine.skip_past"]);
      } finally {
        server.deps.db = real;
        skew = 0;
      }
      expect((await executionsOf(r.id)).filter((x) => x.status === "skipped")).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a schedule edit that lands while a skip is being written leaves no skip for a time the routine no longer has",
    async () => {
      const t = await team();
      const r = await routine(t, "Digest", { kind: "channel", channelId: t.general });
      const tomorrow = "2026-11-03T13:00:00.000Z";
      // The edit runs at the last moment before the skip writes: as it starts its transaction, or (with no
      // transaction) just before the insert of the skip.
      const real = server.deps.db;
      let edited = false;
      const editFirst = async () => {
        if (edited) return;
        edited = true;
        ok(
          await call(t.ana, "PATCH", `${t.w}/routines/${r.id}`, {
            triggers: [{ ...daily, rule: { ...daily.rule, times: ["11:00"] } }],
          }),
        );
      };
      const pass = <T extends object>(target: T, key: string | symbol) => {
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      };
      const late = <T extends object>(query: T) =>
        new Proxy(query, {
          get: (q, key) =>
            key === "then"
              ? (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
                  editFirst().then(() => (q as unknown as Promise<unknown>).then(ok, ko))
              : pass(q, key),
        });
      server.deps.db = new Proxy(real, {
        get: (db, key) => {
          if (key === "transaction")
            return async (...args: Parameters<typeof real.transaction>) => {
              await editFirst();
              return db.transaction(...args);
            };
          if (key === "insert")
            return (table: Parameters<typeof real.insert>[0]) => {
              const insert = db.insert(table);
              if (table !== schema.routineExecutions) return insert;
              return new Proxy(insert, {
                get: (i, k) =>
                  k === "values"
                    ? (...v: Parameters<typeof insert.values>) =>
                        new Proxy(i.values(...v), {
                          get: (q, kk) =>
                            kk === "onConflictDoNothing"
                              ? (...c: unknown[]) =>
                                  late((q.onConflictDoNothing as (...a: unknown[]) => object)(...c))
                              : pass(q, kk),
                        })
                    : pass(i, k),
              });
            };
          return pass(db, key);
        },
      });
      try {
        const res = await skip(t, t.ana, r.id, tomorrow, true);
        expect(edited).toBe(true);
        expect([res.status, res.body.error?.code]).toEqual([400, "routine.skip_not_run"]);
      } finally {
        server.deps.db = real;
      }
      expect((await executionsOf(r.id)).filter((x) => x.status === "skipped")).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
