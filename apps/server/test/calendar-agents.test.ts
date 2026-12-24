// The calendar with agents: what the agents will do (routine runs by the scheduler's rule, the queue, the
// event-triggered routines, due dates and sessions), an agent's change with its history and undo, available
// time in the asking person's zone, a past proposal refused, the per-person ICS feed and outside calendars that
// come in as busy time only. Every issue-derived entry follows the issue's visibility.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  AppNotification,
  CalendarEvent,
  CalendarEventChange,
  CalendarRange,
  Message,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { busyFromIcs } from "@vanr/engine/ics";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { refreshDueOutsideCalendars, refreshOutsideCalendar } from "../src/calendar-ics";
import { openDm } from "../src/channels";
import { postMessage } from "../src/messages";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, settle, signedIn, startTestServer, TestSocket } from "./harness";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { channelRow, seedAgent, toolRun, undo } from "./tool-run";

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Monday 2026-11-02, 10:00 UTC (07:00 in São Paulo), moving with the real clock.
const BASE = Date.parse("2026-11-02T10:00:00Z");
const realStart = Date.now();
const now = () => new Date(BASE + (Date.now() - realStart));
const iso = (ms: number) => new Date(ms).toISOString();

/** Outside calendars served by the test: the path picks the ICS. */
const icsBodies = new Map<string, string>();
/** Holds the next answer for a path (read when asked, sent when released): a slow calendar. */
const icsHolds = new Map<string, { reached: () => void; release: Promise<void> }>();
const external: typeof fetch = Object.assign(
  async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/redirect")
      return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/x.ics" } });
    if (url.pathname === "/huge") return new Response("BEGIN:VCALENDAR\r\n".padEnd(2_100_000, "X"));
    if (url.pathname === "/costly") {
      // Under the size cap, but thousands of endless daily series inside the window.
      const ev = "BEGIN:VEVENT\r\nUID:x\r\nDTSTART:20261001T090000Z\r\nRRULE:FREQ=DAILY\r\nEND:VEVENT\r\n";
      return new Response(`BEGIN:VCALENDAR\r\n${ev.repeat(20_000)}END:VCALENDAR\r\n`);
    }
    const text = icsBodies.get(url.pathname);
    const hold = icsHolds.get(url.pathname);
    if (hold) {
      icsHolds.delete(url.pathname);
      hold.reached();
      await hold.release;
    }
    return text
      ? new Response(text, { headers: { "content-type": "text/calendar" } })
      : new Response("nope", { status: 404 });
  },
  { preconnect: () => {} },
);

let server: RunningServer;
beforeAll(async () => {
  // No internal network: the SSRF attempts must be refused.
  server = await startTestServer({ now, fetchExternal: external, env: { ALLOW_PRIVATE_NETWORKS: "false" } });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@calendar-agents.test`;

const call = async (who: Person, workspaceId: string, method: string, path: string, data?: unknown) => {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: res.status === 204 ? null : await body(res) };
};
const ok = async <T>(p: ReturnType<typeof call>, status = 200): Promise<T> => {
  const res = await p;
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
};

/** Ana (owner, São Paulo), Beto and Caio; Lia in #general, asked by Ana. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Agenda");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  await server.deps.db
    .update(schema.members)
    .set({ timezone: "America/Sao_Paulo" })
    .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, ana.user.id)));
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
  const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
  return { workspaceId, general, ana, beto, caio, lia, ...run };
}
type Team = Awaited<ReturnType<typeof team>>;

/** Lia's run in her direct conversation with `who`, asked by them. */
const dmRun = async (t: Team, who: Person) =>
  toolRun(server, {
    workspaceId: t.workspaceId,
    agent: t.lia,
    channelId: await openDm(server.deps.db, {
      workspaceId: t.workspaceId,
      userId: who.user.id,
      other: { type: "agent", id: t.lia.id },
    }),
    asker: who,
  });

const week = (t: Team, who: Person = t.ana) =>
  ok<CalendarRange>(
    call(
      who,
      t.workspaceId,
      "GET",
      `/calendar?from=${encodeURIComponent(iso(BASE))}&to=${encodeURIComponent(iso(BASE + 7 * DAY))}`,
    ),
  );
const createEvent = (t: Team, who: Person, data: unknown) =>
  ok<CalendarEvent>(call(who, t.workspaceId, "POST", "/calendar/events", data), 201);
const changesOf = async (t: Team, eventId: string) =>
  (
    await ok<{ changes: CalendarEventChange[] }>(
      call(t.ana, t.workspaceId, "GET", `/calendar/events/${eventId}/changes`),
    )
  ).changes;
const notices = async (t: Team, who: Person) =>
  (await ok<{ items: AppNotification[] }>(call(who, t.workspaceId, "GET", "/notifications"))).items;

async function routine(
  t: Team,
  opts: { name: string; channelId?: string; trigger: unknown; extraTriggers?: unknown[]; createdBy?: Person },
) {
  const id = newId("rtn");
  await server.deps.db.insert(schema.routines).values({
    id,
    workspaceId: t.workspaceId,
    name: opts.name,
    prompt: opts.name,
    agentId: t.lia.id,
    target: { kind: "channel", channelId: opts.channelId ?? t.general },
    trigger: opts.trigger as Record<string, unknown>,
    extraTriggers: (opts.extraTriggers ?? []) as Record<string, unknown>[],
    createdBy: (opts.createdBy ?? t.ana).user.id,
    createdAt: new Date(BASE),
  });
  return id;
}

async function issue(t: Team, who: Person, data: Record<string, unknown>) {
  return ok<{ id: string; number: number }>(call(who, t.workspaceId, "POST", "/issues", data), 201);
}

async function openSession(t: Team, issueId: string) {
  await server.deps.db.insert(schema.issueSessions).values({
    id: newId("ises"),
    workspaceId: t.workspaceId,
    issueId,
    agentId: t.lia.id,
    state: "active",
    trigger: "assign",
    createdAt: new Date(BASE),
    updatedAt: new Date(BASE + HOUR),
  });
}

describe("calendar with agents", () => {
  test(
    "what the agents will do: runs by the scheduler's rule, event routines, due dates and sessions, by visibility",
    async () => {
      const t = await team();
      const { ana, beto, caio, lia } = t;
      // count 3: the calendar counts as the scheduler does (series rule and anchor) and shows no fourth run.
      await routine(t, {
        name: "Daily summary",
        trigger: {
          kind: "schedule",
          rule: { freq: "daily", times: ["09:00"], timezone: "America/Sao_Paulo", count: 3 },
        },
      });
      await routine(t, { name: "Triage", trigger: { kind: "event", event: "issue.created" } });
      // An event trigger first and a timed one after it: the timed one still reaches the calendar.
      await routine(t, {
        name: "Mixed",
        trigger: { kind: "event", event: "issue.created" },
        extraTriggers: [
          { kind: "schedule", rule: { freq: "daily", times: ["15:00"], timezone: "UTC", count: 1 } },
        ],
      });
      const secret = await seedChannel(server, t.workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana, caio],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: lia.id });
      await routine(t, {
        name: "Private",
        channelId: secret,
        trigger: {
          kind: "schedule",
          rule: { freq: "daily", times: ["10:00"], timezone: "America/Sao_Paulo" },
        },
      });
      const due = iso(BASE + 2 * DAY).slice(0, 10);
      const open = await issue(t, ana, {
        title: "Report",
        dueDate: due,
        assignee: { type: "person", id: ana.user.id },
        delegate: { type: "agent", id: lia.id },
      });
      // The delegation opens a session of its own and hands Lia a run in the background; the run's end closes that
      // session. Read before that end (a slow host), the calendar would list the issue twice: the run ends first.
      await settle(server);
      await openSession(t, open.id);
      const hidden = await issue(t, ana, {
        title: "Private report",
        dueDate: due,
        channelId: secret,
        assignee: { type: "person", id: caio.user.id },
      });
      await openSession(t, hidden.id);

      const r = await week(t);
      expect(r.routines.filter((x) => x.name === "Daily summary" && !x.queued).map((x) => x.at)).toEqual([
        "2026-11-02T12:00:00.000Z",
        "2026-11-03T12:00:00.000Z",
        "2026-11-04T12:00:00.000Z",
      ]);
      expect(r.routines.filter((x) => x.name === "Mixed" && !x.queued).map((x) => x.at)).toEqual([
        "2026-11-02T15:00:00.000Z",
      ]);
      expect(r.eventRoutines.map((x) => [x.name, x.kind]).sort()).toEqual([
        ["Mixed", "event"],
        ["Triage", "event"],
      ]);
      expect(r.dueItems.find((d) => d.issueId === open.id)).toMatchObject({
        date: due,
        assignee: { type: "person", id: ana.user.id },
        delegate: { type: "agent", id: lia.id },
      });
      expect(r.sessions.map((s) => s.issueId).sort()).toEqual([open.id, hidden.id].sort());
      expect(r.routines.some((x) => x.name === "Private")).toBe(true);

      // Beto never had the private channel: no routine, due date or session from it.
      const forBeto = await week(t, beto);
      expect(forBeto.routines.some((x) => x.name === "Private")).toBe(false);
      expect(forBeto.routines.some((x) => x.name === "Daily summary")).toBe(true);
      expect(forBeto.dueItems.map((d) => d.issueId)).toEqual([open.id]);
      expect(forBeto.sessions.map((s) => s.issueId)).toEqual([open.id]);

      // Caio sees it while in the channel, and not after he leaves.
      expect((await week(t, caio)).dueItems.map((d) => d.issueId).sort()).toEqual(
        [open.id, hidden.id].sort(),
      );
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, caio.user.id),
          ),
        );
      const left = await week(t, caio);
      expect(left.dueItems.map((d) => d.issueId)).toEqual([open.id]);
      expect(left.sessions.map((s) => s.issueId)).toEqual([open.id]);
      expect(left.routines.some((x) => x.name === "Private")).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "a queued or skipped run recorded for a private conversation stays with its readers after the routine moves",
    async () => {
      const t = await team();
      const { ana, beto, caio, lia } = t;
      const secret = await seedChannel(server, t.workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana, caio],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: lia.id });
      const id = await routine(t, {
        name: "Moved",
        channelId: secret,
        trigger: {
          kind: "schedule",
          rule: { freq: "daily", times: ["10:00"], timezone: "America/Sao_Paulo" },
        },
      });
      const queuedAt = "2026-11-04T18:00:00.000Z";
      const skippedAt = "2026-11-03T13:00:00.000Z";
      await server.deps.db.insert(schema.routineExecutions).values([
        {
          id: newId("rexe"),
          routineId: id,
          at: now(),
          status: "queued",
          trigger: "schedule",
          scheduledFor: new Date(queuedAt),
          channelId: secret,
        },
        {
          id: newId("rexe"),
          routineId: id,
          at: now(),
          status: "skipped",
          reason: "user",
          trigger: "schedule",
          scheduledFor: new Date(skippedAt),
          channelId: secret,
        },
      ]);
      // The routine now posts to #general: everyone sees its times, but not what was recorded for #secret.
      await server.deps.db
        .update(schema.routines)
        .set({ target: { kind: "channel", channelId: t.general } })
        .where(eq(schema.routines.id, id));
      const marks = async (who: Person) => {
        const runs = (await week(t, who)).routines.filter((x) => x.name === "Moved");
        return {
          some: runs.length > 0,
          queued: runs.filter((x) => x.queued).map((x) => x.at),
          skipped: runs.filter((x) => x.skipped).map((x) => x.at),
        };
      };
      expect(await marks(caio)).toEqual({ some: true, queued: [queuedAt], skipped: [skippedAt] });
      // Beto never read #secret.
      expect(await marks(beto)).toEqual({ some: true, queued: [], skipped: [] });
      // Caio leaves it.
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, caio.user.id),
          ),
        );
      expect(await marks(caio)).toEqual({ some: true, queued: [], skipped: [] });
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent moves an event: the history says who, the person undoes it; after a later edit, undo is refused",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto } = t;
      // The events with people on them change only from the asking person's own conversation with the agent.
      const { call: tool } = await dmRun(t, ana);
      const start = BASE + DAY + 4 * HOUR;
      const event = await createEvent(t, ana, {
        title: "Coffee",
        start: iso(start),
        end: iso(start + HOUR),
        description: "Bring the budget",
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
      const moved = start + 2 * HOUR;
      const out = await tool("update_calendar_event", {
        eventId: event.id,
        start: iso(moved),
        title: "Afternoon coffee",
      });
      expect(out.isError).toBe(false);
      expect(out.content).toContain("America/Sao_Paulo");
      const changes = await changesOf(t, event.id);
      expect(changes[0]).toMatchObject({
        kind: "updated",
        actor: { type: "agent", id: t.lia.id },
        before: { title: "Coffee", start: iso(start) },
        after: { title: "Afternoon coffee", start: iso(moved), end: iso(moved + HOUR) },
        undone: false,
      });
      expect(changes.at(-1)).toMatchObject({ kind: "created", actor: { type: "person", id: ana.user.id } });
      // The history tells when and what it was called, not the notes, place or people of each version.
      expect(JSON.stringify(changes)).not.toContain("Bring the budget");
      // Beto takes part: he gets the notice of the agent's change.
      expect((await notices(t, beto)).find((x) => x.kind === "calendar_change")).toMatchObject({
        source: { calendarEventId: event.id },
      });

      expect((await undo(ana, workspaceId, changes[0]?.actionId ?? "")).status).toBe(200);
      const back = (await week(t)).events.find((e) => e.id === event.id);
      expect([back?.title, back?.start]).toEqual(["Coffee", iso(start)]);
      const after = await changesOf(t, event.id);
      expect(after[0]).toMatchObject({ kind: "undone", actor: { type: "person", id: ana.user.id } });
      expect(after.find((c) => c.actionId)?.undone).toBe(true);

      // Moved again and Ana edited it after: undo doesn't overwrite Ana.
      await tool("update_calendar_event", { eventId: event.id, start: iso(moved) });
      const second = (await changesOf(t, event.id))[0];
      await ok(call(ana, workspaceId, "PATCH", `/calendar/events/${event.id}`, { title: "Coffee and cake" }));
      expect(await undo(ana, workspaceId, second?.actionId ?? "")).toEqual({
        status: 409,
        code: "action.changed_since",
      });
      // A change to whole day after the agent's is a change too: undo doesn't put hours on a whole-day event.
      await tool("update_calendar_event", { eventId: event.id, start: iso(moved + HOUR) });
      const third = (await changesOf(t, event.id))[0];
      await server.deps.db
        .update(schema.calendarEntries)
        .set({ allDay: true })
        .where(eq(schema.calendarEntries.id, event.id));
      expect(await undo(ana, workspaceId, third?.actionId ?? "")).toEqual({
        status: 409,
        code: "action.changed_since",
      });
      await server.deps.db
        .update(schema.calendarEntries)
        .set({ allDay: false })
        .where(eq(schema.calendarEntries.id, event.id));
      // Made a series after the agent's move: putting the old time back would move every occurrence.
      await tool("update_calendar_event", { eventId: event.id, start: iso(moved + 2 * HOUR) });
      const fourth = (await changesOf(t, event.id))[0];
      await ok(
        call(ana, workspaceId, "PATCH", `/calendar/events/${event.id}`, {
          rule: { freq: "daily", count: 3, timezone: "America/Sao_Paulo" },
        }),
      );
      expect(await undo(ana, workspaceId, fourth?.actionId ?? "")).toEqual({
        status: 409,
        code: "action.changed_since",
      });
      await server.deps.db
        .update(schema.calendarEntries)
        .set({ rule: null })
        .where(eq(schema.calendarEntries.id, event.id));
      // Moved to another time zone after it: the same.
      await tool("update_calendar_event", { eventId: event.id, start: iso(moved + 3 * HOUR) });
      const fifth = (await changesOf(t, event.id))[0];
      await server.deps.db
        .update(schema.calendarEntries)
        .set({ timezone: "Europe/Lisbon" })
        .where(eq(schema.calendarEntries.id, event.id));
      expect(await undo(ana, workspaceId, fifth?.actionId ?? "")).toEqual({
        status: 409,
        code: "action.changed_since",
      });

      // Caio asked the agent while taking part; Beto then opened the event to everyone without him: Caio still
      // sees it, but putting it back is a change he can no longer make.
      const caioRun = await dmRun(t, t.caio);
      const lunch = await createEvent(t, beto, {
        title: "Lunch",
        start: iso(start),
        end: iso(start + HOUR),
        participants: [
          { type: "person", id: beto.user.id },
          { type: "person", id: t.caio.user.id },
        ],
      });
      expect(
        (await caioRun.call("update_calendar_event", { eventId: lunch.id, start: iso(moved) })).isError,
      ).toBe(false);
      const caioChange = (
        await ok<{ changes: CalendarEventChange[] }>(
          call(beto, workspaceId, "GET", `/calendar/events/${lunch.id}/changes`),
        )
      ).changes[0];
      await ok(call(beto, workspaceId, "PATCH", `/calendar/events/${lunch.id}`, { participants: [] }));
      expect((await undo(t.caio, workspaceId, caioChange?.actionId ?? "")).status).toBe(403);

      // A series and a past time stay with the person.
      const series = await createEvent(t, ana, {
        title: "Standup",
        start: iso(start),
        end: iso(start + 15 * 60_000),
        rule: { freq: "daily", timezone: "America/Sao_Paulo" },
      });
      expect((await tool("update_calendar_event", { eventId: series.id, title: "X" })).content).toContain(
        "repeats",
      );
      // Taking one occurrence out keeps the series: its history says "updated", not "deleted".
      await ok(
        call(
          ana,
          workspaceId,
          "DELETE",
          `/calendar/events/${series.id}?scope=this&instanceStart=${encodeURIComponent(series.start)}`,
        ),
        204,
      );
      expect((await changesOf(t, series.id))[0]).toMatchObject({ kind: "updated" });
      expect(
        (await tool("update_calendar_event", { eventId: event.id, start: iso(BASE - DAY) })).content,
      ).toContain("past");
      // An event the asking person doesn't see: the agent doesn't find it either.
      const own = await createEvent(t, beto, {
        title: "Beto's only",
        start: iso(start),
        end: iso(start + 15 * 60_000),
        participants: [{ type: "person", id: beto.user.id }],
      });
      expect((await tool("update_calendar_event", { eventId: own.id, title: "Taken" })).isError).toBe(true);
      expect((await week(t, beto)).events.find((e) => e.id === own.id)?.title).toBe("Beto's only");
    },
    SERVER_TEST_MS,
  );

  test(
    "from a channel an agent changes only an event everyone sees; one private to some people changes only from the asker's own DM",
    async () => {
      const t = await team();
      const { workspaceId, general, ana, beto, caio } = t;
      const start = BASE + DAY + 4 * HOUR;
      const times = { start: iso(start), end: iso(start + HOUR) };
      const secret = await createEvent(t, ana, {
        title: "Layoffs plan",
        ...times,
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
      const open = await createEvent(t, ana, { title: "All hands", ...times, participants: [] });
      const move = { start: iso(start + 2 * HOUR) };
      const startOf = async (id: string) => (await week(t)).events.find((e) => e.id === id)?.start;
      // The run's reply in #general carries the receipts of its actions, as the runtime links them; Caio reads it.
      const cardsCaioReads = async () => {
        const { message } = await postMessage(server.deps, {
          workspaceId,
          channel: await channelRow(server, general),
          author: { type: "agent", id: t.lia.id },
          body: "Done",
          clientId: null,
        });
        if (t.actions.length > 0)
          await server.deps.db
            .update(schema.reversibleActions)
            .set({ messageId: message.id })
            .where(inArray(schema.reversibleActions.id, t.actions));
        const read = await ok<{ messages: Message[] }>(
          call(caio, workspaceId, "GET", `/channels/${general}/messages`),
        );
        return read.messages.flatMap((m) => m.actions.map((a) => [a.kind, a.target.title]));
      };

      const refused = await t.call("update_calendar_event", { eventId: secret.id, ...move });
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("your own direct conversation");
      expect(refused.content).not.toContain("Layoffs");
      expect(await startOf(secret.id)).toBe(times.start);
      expect((await changesOf(t, secret.id)).map((c) => c.kind)).toEqual(["created"]);
      expect(await cardsCaioReads()).toEqual([]);

      expect((await t.call("update_calendar_event", { eventId: open.id, ...move })).isError).toBe(false);
      expect(await startOf(open.id)).toBe(move.start);
      expect(await cardsCaioReads()).toEqual([["calendar_event_updated", "All hands"]]);

      const own = await dmRun(t, ana);
      expect((await own.call("update_calendar_event", { eventId: secret.id, ...move })).isError).toBe(false);
      expect(await startOf(secret.id)).toBe(move.start);
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent's edit: an event made private while it was on its way isn't changed for an admin outside it; a whole day stays whole",
    async () => {
      const t = await team();
      const { ana, beto, caio, call: tool } = t;
      const start = BASE + DAY + 4 * HOUR;
      const open = await createEvent(t, beto, { title: "Open", start: iso(start), end: iso(start + HOUR) });
      // Ana (an admin) asks; Beto makes it private for himself and Caio as the edit starts.
      const real = server.deps.db;
      let hidden = false;
      server.deps.db = new Proxy(real, {
        get: (db, key) => {
          if (key === "transaction")
            return async (...a: Parameters<typeof real.transaction>) => {
              if (!hidden) {
                hidden = true;
                await db
                  .update(schema.calendarEntries)
                  .set({
                    participants: [
                      { type: "person", id: beto.user.id },
                      { type: "person", id: caio.user.id },
                    ],
                  })
                  .where(eq(schema.calendarEntries.id, open.id));
              }
              return db.transaction(...a);
            };
          const v = Reflect.get(db, key, db);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      let out: { isError: boolean; content: string };
      try {
        out = await tool("update_calendar_event", { eventId: open.id, title: "Renamed by Ana" });
      } finally {
        server.deps.db = real;
      }
      expect(hidden).toBe(true);
      expect(out.isError).toBe(true);
      const [row] = await server.deps.db
        .select()
        .from(schema.calendarEntries)
        .where(eq(schema.calendarEntries.id, open.id));
      expect(row?.title).toBe("Open");

      // A whole day from São Paulo's midnight: ending at noon the same day is refused, as in the form.
      const day = await createEvent(t, ana, {
        title: "Offsite",
        start: "2026-11-05T03:00:00.000Z",
        end: "2026-11-06T03:00:00.000Z",
        allDay: true,
        timezone: "America/Sao_Paulo",
      });
      const noon = await tool("update_calendar_event", { eventId: day.id, end: "2026-11-05T15:00:00.000Z" });
      expect(noon.isError).toBe(true);
      const moved = await tool("update_calendar_event", {
        eventId: day.id,
        start: "2026-11-06T03:00:00.000Z",
        end: "2026-11-07T03:00:00.000Z",
      });
      expect(moved.isError).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "the history shows each version only to who saw it: never had it, lost it, invited in the renaming edit",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto, caio } = t;
      const read = (who: Person, id: string) =>
        call(who, workspaceId, "GET", `/calendar/events/${id}/changes`);
      const titles = async (who: Person, id: string) =>
        (await ok<{ changes: CalendarEventChange[] }>(read(who, id))).changes.map((c) => [
          c.before?.title ?? null,
          c.after?.title ?? null,
        ]);
      const edit = (id: string, data: unknown) =>
        ok(call(ana, workspaceId, "PATCH", `/calendar/events/${id}`, data));
      const pair = [
        { type: "person", id: ana.user.id },
        { type: "person", id: beto.user.id },
      ];
      // Never had it: a private event opened to the workspace keeps its private past from Caio.
      const plan = await createEvent(t, ana, {
        title: "Private: restructuring plan",
        start: iso(BASE + DAY + 2 * HOUR),
        end: iso(BASE + DAY + 3 * HOUR),
        participants: pair,
      });
      expect((await read(caio, plan.id)).status).toBe(404);
      await edit(plan.id, { title: "Team sync", participants: [] });
      expect(await titles(caio, plan.id)).toEqual([
        [null, "Team sync"],
        [null, null],
      ]);
      expect(await titles(beto, plan.id)).toEqual([
        ["Private: restructuring plan", "Team sync"],
        [null, "Private: restructuring plan"],
      ]);
      // Invited in the same edit that renamed it: Caio sees the new name, not the old one.
      const secret = await createEvent(t, ana, {
        title: "Secret",
        start: iso(BASE + DAY + 4 * HOUR),
        end: iso(BASE + DAY + 5 * HOUR),
        participants: pair,
      });
      await edit(secret.id, { title: "Open", participants: [...pair, { type: "person", id: caio.user.id }] });
      expect(await titles(caio, secret.id)).toEqual([
        [null, "Open"],
        [null, null],
      ]);
      // Lost it: out of the event, Caio reads nothing; back in a later version, only what he was in shows.
      const one = await createEvent(t, ana, {
        title: "One",
        start: iso(BASE + DAY + 6 * HOUR),
        end: iso(BASE + DAY + 7 * HOUR),
        participants: [{ type: "person", id: caio.user.id }],
      });
      await edit(one.id, { title: "Two", participants: [{ type: "person", id: beto.user.id }] });
      expect((await read(caio, one.id)).status).toBe(404);
      await edit(one.id, { title: "Three", participants: [] });
      expect(await titles(caio, one.id)).toEqual([
        [null, "Three"],
        ["One", null],
        [null, "One"],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "list_events in a shared conversation shows the person's private events as busy only; in their DM, in full",
    async () => {
      const t = await team();
      const { workspaceId, ana, lia, call: tool } = t;
      const start = BASE + DAY + 2 * HOUR;
      const window = { from: iso(BASE), to: iso(BASE + 3 * DAY) };
      const mine = await createEvent(t, ana, {
        title: "Dentist",
        start: iso(start),
        end: iso(start + HOUR),
        location: "Clinic",
        participants: [{ type: "person", id: ana.user.id }],
      });
      await createEvent(t, ana, {
        title: "All hands",
        start: iso(start + 3 * HOUR),
        end: iso(start + 4 * HOUR),
      });
      const shared = (await tool("list_events", window)).content;
      expect(shared).toContain("All hands");
      expect(shared).toContain("busy");
      expect(shared).not.toContain("Dentist");
      expect(shared).not.toContain("Clinic");
      expect(shared).not.toContain(mine.id);
      const dm = await openDm(server.deps.db, {
        workspaceId,
        userId: ana.user.id,
        other: { type: "agent", id: lia.id },
      });
      const own = await toolRun(server, { workspaceId, agent: lia, channelId: dm, asker: ana });
      const inDm = (await own.call("list_events", window)).content;
      expect(inDm).toContain(`[${mine.id}]`);
      expect(inDm).toContain("Dentist · Clinic");
    },
    SERVER_TEST_MS,
  );

  test(
    "a proposal whose card fails to post doesn't stay pending; one still waiting for its card stays off the calendar",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto, call: tool } = t;
      const [handle] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const start = BASE + DAY + 3 * HOUR;
      // The run fails with it (it is not the agent's input that is wrong).
      await expect(
        tool(
          "propose_calendar_event",
          { title: "Lost card", start: iso(start), end: iso(start + HOUR), handles: [`@${handle?.handle}`] },
          {
            postCard: async () => {
              throw new Error("the conversation is gone");
            },
          },
        ),
      ).rejects.toThrow("the conversation is gone");
      expect(await server.deps.db.select().from(schema.calendarProposals)).toEqual([]);
      expect((await notices(t, beto)).some((x) => x.kind === "calendar_proposal")).toBe(false);
      // Recorded with its conversation but no card yet (a crash between the two): nobody sees it pending.
      await server.deps.db.insert(schema.calendarProposals).values({
        id: newId("prop"),
        workspaceId,
        agentId: t.lia.id,
        title: "Half made",
        start: new Date(start),
        end: new Date(start + HOUR),
        options: [{ start: iso(start), end: iso(start + HOUR) }],
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
        channelId: t.general,
        createdAt: now(),
      });
      expect((await week(t, beto)).proposals).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a card saved before a later step failed keeps its proposal; a notice that fails doesn't stop the others",
    async () => {
      const t = await team();
      const { workspaceId, beto, caio, call: tool } = t;
      const handles = await server.deps.db
        .select({ userId: schema.members.userId, handle: schema.members.handle })
        .from(schema.members)
        .where(eq(schema.members.workspaceId, workspaceId));
      const handleOf = (id: string) => `@${handles.find((h) => h.userId === id)?.handle}`;
      const channel = await channelRow(server, t.general);
      const real = server.deps.db;
      let failNext = false;
      let posted = "";
      server.deps.db = new Proxy(real, {
        get: (db, key) => {
          if (key === "transaction")
            return (...a: Parameters<typeof real.transaction>) => {
              if (failNext) {
                failNext = false;
                throw new Error("the notice store is down");
              }
              return db.transaction(...a);
            };
          const v = Reflect.get(db, key, db);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      const start = BASE + DAY + 5 * HOUR;
      let answer: { content: string };
      try {
        answer = await tool(
          "propose_calendar_event",
          {
            title: "Saved card",
            start: iso(start),
            end: iso(start + HOUR),
            handles: [handleOf(beto.user.id), handleOf(caio.user.id)],
          },
          {
            // The card is saved, then a step after it fails; the next write (Beto's notice) fails too.
            postCard: async (body, meta, opts) => {
              const { message } = await postMessage(server.deps, {
                workspaceId,
                channel,
                author: { type: "agent", id: t.lia.id },
                body,
                meta,
                clientId: opts?.clientId ?? null,
              });
              posted = message.id;
              failNext = true;
              throw new Error("publishing the card failed");
            },
          },
        );
      } finally {
        server.deps.db = real;
      }
      expect(answer.content).toContain("1 participant(s) didn't get the notice");
      const [proposal] = await server.deps.db
        .select()
        .from(schema.calendarProposals)
        .where(eq(schema.calendarProposals.workspaceId, workspaceId));
      expect(proposal?.messageId).toBe(posted);
      expect((await notices(t, beto)).some((x) => x.kind === "calendar_proposal")).toBe(false);
      expect((await notices(t, caio)).some((x) => x.kind === "calendar_proposal")).toBe(true);
      expect((await week(t, caio)).proposals.map((p) => p.title)).toEqual(["Saved card"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the card's link fails to save: the proposal still shows to the invitees and the tool doesn't fail into a retry",
    async () => {
      const t = await team();
      const { workspaceId, beto, call: tool } = t;
      const [handle] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const real = server.deps.db;
      server.deps.db = new Proxy(real, {
        get: (db, key) => {
          if (key === "update")
            return (table: Parameters<typeof real.update>[0]) => {
              if (table !== schema.calendarProposals) return db.update(table);
              return { set: () => ({ where: () => Promise.reject(new Error("the link write failed")) }) };
            };
          const v = Reflect.get(db, key, db);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      const start = BASE + DAY + 5 * HOUR;
      let answer: { content: string };
      try {
        answer = await tool("propose_calendar_event", {
          title: "Linked late",
          start: iso(start),
          end: iso(start + HOUR),
          handles: [`@${handle?.handle}`],
        });
      } finally {
        server.deps.db = real;
      }
      expect(answer.content).toContain("Proposed");
      expect((await week(t, beto)).proposals.map((p) => p.title)).toEqual(["Linked late"]);
      const rows = await server.deps.db
        .select()
        .from(schema.calendarProposals)
        .where(eq(schema.calendarProposals.workspaceId, workspaceId));
      expect(rows).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "an invitee who can't read the card's conversation is sent to the calendar, and the notice still reaches them",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto } = t;
      const oneToOne = await seedChannel(server, workspaceId, {
        name: "one-to-one",
        visibility: "private",
        members: [ana],
      });
      const agent = await seedAgent(server, workspaceId, ana, { name: "Rui", channels: [oneToOne] });
      const run = await toolRun(server, { workspaceId, agent, channelId: oneToOne, asker: ana });
      const [handle] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const start = BASE + DAY + 3 * HOUR;
      const proposed = await run.call("propose_calendar_event", {
        title: "Planning",
        start: iso(start),
        end: iso(start + HOUR),
        handles: [`@${handle?.handle}`],
      });
      expect(proposed.isError).toBe(false);
      const notice = (await notices(t, beto)).find((x) => x.kind === "calendar_proposal");
      // No conversation in the source: it opens the calendar, and delivery has no channel to refuse it for.
      expect(notice?.source).toEqual({ calendarProposalId: expect.any(String), label: "Planning" });
      const [p] = (await week(t, beto)).proposals;
      expect(p).toMatchObject({
        id: notice?.source.calendarProposalId,
        title: "Planning",
        status: "pending",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "available time in the asking person's zone, with outside busy time; a past proposal is refused and the participant hears of one",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto, call: tool } = t;
      // 9:00 in São Paulo is 12:00 UTC; the old UTC rule suggested 10:00 UTC (7:00 for Ana).
      const free = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(free.content.split("\n")[0]).toContain("2026-11-02 09:00 → 2026-11-02 09:30 America/Sao_Paulo");
      // Ana's outside calendar is busy from 9:00 to 10:00 (São Paulo).
      icsBodies.set(
        "/ana.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nSUMMARY:Doctor\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nEND:VEVENT\r\nEND:VCALENDAR",
      );
      await ok(
        call(ana, workspaceId, "POST", "/calendar/outside-calendars", {
          name: "Personal",
          url: "https://93.184.215.14/ana.ics",
        }),
        201,
      );
      const busy = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(busy.content.split("\n")[0]).toContain("2026-11-02 10:00");
      expect(busy.content).not.toContain("Doctor");
      // In a zone 5:45 from UTC the suggestions still start on the local hour or half hour.
      await server.deps.db
        .update(schema.members)
        .set({ timezone: "Asia/Kathmandu" })
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, ana.user.id)));
      const nepal = await tool("find_available_time", { durationMinutes: 480, days: 2 });
      expect(nepal.content.split("\n")[0]).toContain("09:00 → 2026-11-03 17:00 Asia/Kathmandu");
      await server.deps.db
        .update(schema.members)
        .set({ timezone: "America/Sao_Paulo" })
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, ana.user.id)));

      const ws = await TestSocket.open(beto.browser, workspaceId);
      const past = await tool("propose_calendar_event", {
        title: "Yesterday",
        start: iso(BASE - DAY),
        end: iso(BASE - DAY + HOUR),
      });
      expect(past.isError).toBe(true);
      expect(past.content).toContain("past");
      const twice = await tool("propose_calendar_event", {
        title: "Twice",
        start: iso(BASE + DAY),
        end: iso(BASE + DAY + HOUR),
        alternatives: [{ start: iso(BASE + DAY), end: iso(BASE + DAY + HOUR) }],
      });
      expect(twice.content).toContain("twice");
      const [handle] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const okStart = BASE + DAY + 5 * HOUR;
      const proposed = await tool("propose_calendar_event", {
        title: "Sync",
        start: iso(okStart),
        end: iso(okStart + 30 * 60_000),
        alternatives: [{ start: iso(okStart + DAY), end: iso(okStart + DAY + 30 * 60_000) }],
        handles: [`@${handle?.handle}`],
      });
      expect(proposed.isError).toBe(false);
      expect(t.cards.at(-1)?.meta).toMatchObject({ calendarProposal: { proposalId: expect.any(String) } });
      expect((await notices(t, beto)).find((x) => x.kind === "calendar_proposal")).toMatchObject({
        source: { label: "Sync", channelId: t.general },
        latest: { start: iso(okStart) },
      });
      await ws.event("calendar_proposal.list_updated");
      const [p] = (await week(t, beto)).proposals;
      expect(p).toMatchObject({
        title: "Sync",
        status: "pending",
        options: [{ start: iso(okStart) }, { start: iso(okStart + DAY) }],
      });
      // Beto picks the second time: that one becomes the event.
      const event = await ok<CalendarEvent>(
        call(beto, workspaceId, "POST", `/calendar/proposals/${p?.id}/confirm`, { option: 1 }),
        201,
      );
      expect(event.start).toBe(iso(okStart + DAY));
      ws.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a proposal shows by its options: none in the range or none left to pick keeps it off; a time begun while claiming is refused",
    async () => {
      const t = await team();
      const { ana, lia, workspaceId } = t;
      const at = now().getTime();
      const proposal = async (title: string, options: { start: number; end: number }[]) => {
        const id = newId("prp");
        await server.deps.db.insert(schema.calendarProposals).values({
          id,
          workspaceId,
          agentId: lia.id,
          title,
          start: new Date(Math.min(...options.map((o) => o.start))),
          end: new Date(Math.max(...options.map((o) => o.end))),
          participants: [{ type: "person", id: ana.user.id }],
          options: options.map((o) => ({ start: iso(o.start), end: iso(o.end) })),
        });
        return id;
      };
      // Days before the week and weeks after it: the span covers the week, no option is in it.
      await proposal("Around", [
        { start: at - 2 * DAY, end: at - 2 * DAY + HOUR },
        { start: at + 18 * DAY, end: at + 18 * DAY + HOUR },
      ]);
      // Its only time began a quarter of an hour ago: it can't be picked any more.
      await proposal("Begun", [{ start: at - HOUR / 4, end: at + HOUR }]);
      const kept = await proposal("Kept", [
        { start: at - HOUR / 4, end: at + HOUR },
        { start: at + 2 * DAY, end: at + 2 * DAY + HOUR },
      ]);
      expect((await week(t)).proposals.map((p) => p.title)).toEqual(["Kept"]);

      // A time still ahead at the first check that begins while the claim waits: the claim goes back.
      const soon = await proposal("Soon", [{ start: at + 5 * 60_000, end: at + HOUR }]);
      const clock = server.deps.now;
      const db = server.deps.db;
      server.deps.db = new Proxy(db, {
        get: (real, key) => {
          if (key === "transaction")
            return (...args: Parameters<typeof db.transaction>) => {
              server.deps.now = () => new Date(at + 10 * 60_000);
              return real.transaction(...args);
            };
          const v = Reflect.get(real, key, real);
          return typeof v === "function" ? v.bind(real) : v;
        },
      });
      try {
        const late = await call(ana, workspaceId, "POST", `/calendar/proposals/${soon}/confirm`, {
          option: 0,
        });
        expect(late.status).toBe(400);
        expect(late.json.error.code).toBe("calendar.past");
      } finally {
        server.deps.db = db;
        server.deps.now = clock;
      }
      const [row] = await server.deps.db
        .select()
        .from(schema.calendarProposals)
        .where(eq(schema.calendarProposals.id, soon));
      expect(row?.status).toBe("pending");
      expect((await week(t)).proposals.map((p) => p.id)).toContain(kept);
    },
    SERVER_TEST_MS,
  );

  test(
    "an outside calendar never read to its end: no time is suggested over it, until a read reaches its end",
    async () => {
      const t = await team();
      const { workspaceId, ana, call: tool } = t;
      // A daily series at 9:00 São Paulo the reader can't follow: the first read is incomplete and keeps nothing.
      icsBodies.set(
        "/first.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      await ok(
        call(ana, workspaceId, "POST", "/calendar/outside-calendars", {
          name: "Personal",
          url: "https://93.184.215.14/first.ics",
        }),
        201,
      );
      const [cal] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.workspaceId, workspaceId));
      expect(cal?.error).toBe("calendar.outside_incomplete");
      const blind = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(blind.content).toContain("hasn't been read in full");
      expect(blind.content).toContain("an outside calendar of yours");
      expect(blind.content).not.toContain("America/Sao_Paulo");
      // The same time as a plain event: the next read reaches its end, and 9:00 is busy.
      icsBodies.set(
        "/first.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      await server.deps.db
        .update(schema.outsideCalendars)
        .set({ fetchedAt: new Date(BASE - DAY) })
        .where(eq(schema.outsideCalendars.id, cal?.id ?? ""));
      await refreshDueOutsideCalendars(server.deps, 50);
      const seen = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(seen.content.split("\n")[0]).toContain("2026-11-02 10:00");
      // A later read can't follow the series again: the busy times kept miss it, so no time is suggested.
      icsBodies.set(
        "/first.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      await server.deps.db
        .update(schema.outsideCalendars)
        .set({ fetchedAt: new Date(BASE - DAY) })
        .where(eq(schema.outsideCalendars.id, cal?.id ?? ""));
      await refreshDueOutsideCalendars(server.deps, 50);
      const again = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(again.content).toContain("hasn't been read in full");
      // A read that then fails outright doesn't vouch for those busy times again.
      icsBodies.set("/first.ics", "not a calendar");
      await server.deps.db
        .update(schema.outsideCalendars)
        .set({ fetchedAt: new Date(BASE - DAY) })
        .where(eq(schema.outsideCalendars.id, cal?.id ?? ""));
      await refreshDueOutsideCalendars(server.deps, 50);
      const [failed] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.id, cal?.id ?? ""));
      expect(failed?.error).toBe("calendar.outside_not_ics");
      const still = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(still.content).toContain("hasn't been read in full");
    },
    SERVER_TEST_MS,
  );

  test(
    "an older read of an outside calendar that ends late doesn't undo what a newer read found",
    async () => {
      const t = await team();
      const { workspaceId, ana, call: tool } = t;
      icsBodies.set("/late.ics", "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
      await ok(
        call(ana, workspaceId, "POST", "/calendar/outside-calendars", {
          name: "Late",
          url: "https://93.184.215.14/late.ics",
        }),
        201,
      );
      const [cal] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.workspaceId, workspaceId));
      if (!cal) throw new Error("no calendar");
      // The older read gets an empty calendar and answers late.
      let reached = () => {};
      let release = () => {};
      const atFetch = new Promise<void>((r) => {
        reached = r;
      });
      icsHolds.set("/late.ics", { reached, release: new Promise<void>((r) => (release = r)) });
      const older = refreshOutsideCalendar(server.deps, cal);
      await atFetch;
      try {
        // Meanwhile a newer read finds a series it can't follow: the busy times can't be vouched for.
        icsBodies.set(
          "/late.ics",
          "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        );
        expect((await refreshOutsideCalendar(server.deps, cal)).error).toBe("calendar.outside_incomplete");
      } finally {
        release();
      }
      await older;
      const [after] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.id, cal.id));
      expect([after?.error, after?.readAt]).toEqual(["calendar.outside_incomplete", null]);
      expect((await tool("find_available_time", { durationMinutes: 30, days: 1 })).content).toContain(
        "hasn't been read in full",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "a time search blocked by a colleague's unread outside calendar names them only in the asker's own DM",
    async () => {
      const t = await team();
      const { workspaceId, beto, lia, call: tool } = t;
      icsBodies.set(
        "/beto.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      await ok(
        call(beto, workspaceId, "POST", "/calendar/outside-calendars", {
          name: "Personal",
          url: "https://93.184.215.14/beto.ics",
        }),
        201,
      );
      const [b] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const handle = `@${b?.handle}`;
      const inChannel = (await tool("find_available_time", { handles: [handle] })).content;
      expect(inChannel).toContain("an outside calendar of someone you named hasn't been read in full");
      expect(inChannel).not.toContain(handle);
      const dm = await openDm(server.deps.db, {
        workspaceId,
        userId: t.ana.user.id,
        other: { type: "agent", id: lia.id },
      });
      const own = await toolRun(server, { workspaceId, agent: lia, channelId: dm, asker: t.ana });
      expect((await own.call("find_available_time", { handles: [handle] })).content).toContain(`(${handle})`);
    },
    SERVER_TEST_MS,
  );

  test(
    "more outside busy times than one read holds: no time is suggested as free",
    async () => {
      const t = await team();
      const { workspaceId, ana, call: tool } = t;
      icsBodies.set("/many.ics", "BEGIN:VCALENDAR\r\nEND:VCALENDAR");
      await ok(
        call(ana, workspaceId, "POST", "/calendar/outside-calendars", {
          name: "Busy",
          url: "https://93.184.215.14/many.ics",
        }),
        201,
      );
      const [cal] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.workspaceId, workspaceId));
      // Seconds-long busy times in the evening: one past what a read keeps.
      const evening = Date.parse("2026-11-02T23:00:00Z");
      await server.deps.db.insert(schema.outsideBusyTimes).values(
        Array.from({ length: 2001 }, (_, i) => ({
          workspaceId,
          calendarId: cal?.id ?? "",
          userId: ana.user.id,
          start: new Date(evening + i * 1000),
          end: new Date(evening + i * 1000 + 500),
        })),
      );
      const answer = await tool("find_available_time", { durationMinutes: 30, days: 1 });
      expect(answer.content).toContain("Too many busy times");
      // The person's own calendar view reads every one of them.
      expect((await week(t)).busy).toHaveLength(2001);
    },
    SERVER_TEST_MS,
  );

  test(
    "the ICS feed per person: only what they see, the token revocable and replaceable",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto, caio } = t;
      const at = BASE + DAY;
      await createEvent(t, ana, {
        title: "Ana's meeting",
        start: iso(at),
        end: iso(at + HOUR),
        participants: [{ type: "person", id: ana.user.id }],
      });
      await createEvent(t, beto, {
        title: "Beto's appointment",
        start: iso(at),
        end: iso(at + HOUR),
        participants: [{ type: "person", id: beto.user.id }],
      });
      const summary = await routine(t, {
        name: "Summary",
        trigger: {
          kind: "schedule",
          rule: { freq: "daily", times: ["09:00"], timezone: "America/Sao_Paulo" },
        },
      });
      const onceAt = iso(BASE + DAY + 5 * HOUR);
      const once = await routine(t, {
        name: "Just once",
        trigger: { kind: "once", at: onceAt, timezone: "UTC" },
      });
      // A timed trigger after an event trigger: the feed reads every trigger, not only the first.
      await routine(t, {
        name: "Late timer",
        trigger: { kind: "event", event: "issue.created" },
        extraTriggers: [{ kind: "schedule", rule: { freq: "daily", times: ["16:00"], timezone: "UTC" } }],
      });
      const due = iso(BASE + 3 * DAY).slice(0, 10);
      await issue(t, ana, { title: "Ana's due date", dueDate: due });
      await issue(t, beto, { title: "Beto's due date", dueDate: due });
      const secret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana, caio],
      });
      await issue(t, ana, {
        title: "Private due date",
        dueDate: due,
        channelId: secret,
        assignee: { type: "person", id: caio.user.id },
      });
      await issue(t, ana, {
        title: "Hidden from Beto",
        dueDate: due,
        channelId: secret,
        assignee: { type: "person", id: beto.user.id },
      });

      expect(await ok(call(ana, workspaceId, "GET", "/calendar/feed"))).toEqual({
        active: false,
        createdAt: null,
      });
      const feed = await ok<{ url: string }>(call(ana, workspaceId, "POST", "/calendar/feed"), 201);
      expect(feed.url).toMatch(/\/api\/v1\/calendar-feeds\/ics_[A-Za-z0-9_-]{43}\.ics$/);
      const path = new URL(feed.url).pathname;
      const get = (p: string) => fetch(`${server.url}${p}`);
      const res = await get(path);
      expect(res.headers.get("content-type")).toContain("text/calendar");
      // A revoked address isn't answered from a calendar app's cache.
      expect(res.headers.get("cache-control")).toBe("no-store");
      const ics = await res.text();
      expect(ics).toContain("SUMMARY:Ana's meeting");
      expect(ics).toContain("SUMMARY:Summary · Lia");
      expect(ics).toContain("SUMMARY:Late timer · Lia");
      expect(ics).toContain("Ana's due date");
      expect(ics).not.toContain("Beto's appointment");
      expect(ics).not.toContain("Beto's due date");
      expect(busyFromIcs(ics, { from: new Date(BASE), to: new Date(BASE + 2 * DAY) }).length).toBeGreaterThan(
        1,
      );
      // "Skip this one" takes that run off the feed: the one-time routine goes, and one day of the daily one.
      expect(ics).toContain("SUMMARY:Just once · Lia");
      const skipped = "2026-11-04T12:00:00.000Z";
      expect(ics).toContain(`routine-${summary}-${skipped}@vanr`);
      await ok(call(ana, workspaceId, "POST", `/routines/${once}/skips`, { at: onceAt, skip: true }));
      await ok(call(ana, workspaceId, "POST", `/routines/${summary}/skips`, { at: skipped, skip: true }));
      const fewer = await (await get(path)).text();
      expect(fewer).not.toContain("Just once");
      expect(fewer).not.toContain(`routine-${summary}-${skipped}@vanr`);
      expect(fewer).toContain(`routine-${summary}-2026-11-05T12:00:00.000Z@vanr`);
      // The token doesn't come back through the API and isn't stored in clear.
      expect(JSON.stringify(await ok(call(ana, workspaceId, "GET", "/calendar/feed")))).not.toContain("ics_");
      const token = path.split("/").at(-1)?.replace(".ics", "") ?? "";
      expect(JSON.stringify(await server.deps.db.select().from(schema.calendarIcsFeeds))).not.toContain(
        token,
      );

      // Replacing revokes the old one; revoking turns it off; a made-up token and another shape are 404.
      const second = await ok<{ url: string }>(call(ana, workspaceId, "POST", "/calendar/feed"), 201);
      expect((await get(path)).status).toBe(404);
      const path2 = new URL(second.url).pathname;
      expect((await get(path2)).status).toBe(200);
      expect((await get(`/api/v1/calendar-feeds/ics_${"A".repeat(43)}.ics`)).status).toBe(404);
      expect((await get("/api/v1/calendar-feeds/anything")).status).toBe(404);
      await ok(call(ana, workspaceId, "DELETE", "/calendar/feed"), 204);
      expect((await get(path2)).status).toBe(404);

      // Two creations at once leave one address working, never two.
      const both = await Promise.all([1, 2, 3].map(() => call(ana, workspaceId, "POST", "/calendar/feed")));
      expect(both.map((r) => r.status)).toEqual([201, 201, 201]);
      const live = await Promise.all(
        both.map(async (r) => (await get(new URL((r.json as { url: string }).url).pathname)).status),
      );
      expect(live.filter((st) => st === 200)).toHaveLength(1);
      // The database holds that line too: a second live address for Ana can't be written.
      const twin = server.deps.db.insert(schema.calendarIcsFeeds).values({
        id: newId("icsf"),
        workspaceId,
        userId: ana.user.id,
        tokenHash: "x".repeat(64),
      });
      expect(
        await twin.then(
          () => "written",
          () => "refused",
        ),
      ).toBe("refused");

      // An issue in a channel Beto never had stays out of his feed, even assigned to him.
      const betoFeed = await ok<{ url: string }>(call(beto, workspaceId, "POST", "/calendar/feed"), 201);
      const betoIcs = await (await get(new URL(betoFeed.url).pathname)).text();
      expect(betoIcs).toContain("Beto's due date");
      expect(betoIcs).not.toContain("Hidden from Beto");
      // Caio sees the private due date while in the channel, not after he leaves it.
      const caioPath = new URL(
        (await ok<{ url: string }>(call(caio, workspaceId, "POST", "/calendar/feed"), 201)).url,
      ).pathname;
      expect(await (await get(caioPath)).text()).toContain("Private due date");
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, caio.user.id),
          ),
        );
      expect(await (await get(caioPath)).text()).not.toContain("Private due date");

      // Whoever leaves the workspace loses the feed.
      await server.deps.db
        .delete(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      expect((await get(new URL(betoFeed.url).pathname)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "an outside calendar comes in as busy only; the secret address is sealed; SSRF and oversized bodies are refused",
    async () => {
      const t = await team();
      const { workspaceId, ana, beto } = t;
      icsBodies.set(
        "/secret-path-123/basic.ics",
        [
          "BEGIN:VCALENDAR",
          "BEGIN:VEVENT",
          "UID:1",
          "SUMMARY:Therapy",
          "LOCATION:Hidden Street 1",
          "DTSTART;TZID=America/Sao_Paulo:20261103T140000",
          "DTEND;TZID=America/Sao_Paulo:20261103T150000",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
      );
      const add = (who: Person, name: string, url: string) =>
        call(who, workspaceId, "POST", "/calendar/outside-calendars", { name, url });
      const src = await ok<{ id: string }>(
        add(ana, "Personal", "webcal://93.184.215.14/secret-path-123/basic.ics"),
        201,
      );
      expect(src).toMatchObject({ name: "Personal", host: "93.184.215.14", error: null, busyCount: 1 });
      expect(
        JSON.stringify(await ok(call(ana, workspaceId, "GET", "/calendar/outside-calendars"))),
      ).not.toContain("secret-path-123");
      const r = await week(t);
      expect(r.busy).toEqual([{ start: "2026-11-03T17:00:00.000Z", end: "2026-11-03T18:00:00.000Z" }]);
      expect(JSON.stringify(r)).not.toContain("Therapy");
      const stored = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.id, src.id));
      expect(JSON.stringify(stored)).not.toContain("secret-path-123");
      expect(JSON.stringify(await server.deps.db.select().from(schema.outsideBusyTimes))).not.toContain(
        "Therapy",
      );
      // The busy time is Ana's only; Beto can't refresh or remove her calendar.
      expect((await week(t, beto)).busy).toEqual([]);
      expect(
        (await call(beto, workspaceId, "POST", `/calendar/outside-calendars/${src.id}/refresh`)).status,
      ).toBe(404);
      expect((await call(beto, workspaceId, "DELETE", `/calendar/outside-calendars/${src.id}`)).status).toBe(
        404,
      );

      // Attacks: the internal network, cloud metadata, http without TLS, credentials in the address, a redirect inside.
      for (const url of [
        "https://127.0.0.1/cal.ics",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/cal.ics",
        "https://[::1]/cal.ics",
      ])
        expect((await add(ana, "x", url)).json.error.code).toBe("blocked_host");
      expect((await add(ana, "x", "http://93.184.215.14/a.ics")).json.error.code).toBe("invalid_url");
      expect((await add(ana, "x", "https://u:p@93.184.215.14/a.ics")).json.error.code).toBe("invalid_url");
      const redirected = await ok<{ id: string }>(add(ana, "r", "https://93.184.215.14/redirect"), 201);
      expect(redirected).toMatchObject({ error: "blocked_host", busyCount: 0 });
      expect(await ok(add(ana, "h", "https://93.184.215.14/huge"), 201)).toMatchObject({
        error: "calendar.outside_too_large",
      });
      const costly = await ok<{ id: string }>(add(ana, "c", "https://93.184.215.14/costly"), 201);
      expect(costly).toMatchObject({ error: "calendar.outside_too_complex", busyCount: 0 });
      await ok(call(ana, workspaceId, "DELETE", `/calendar/outside-calendars/${costly.id}`), 204);
      expect(await ok(add(ana, "n", "https://93.184.215.14/missing"), 201)).toMatchObject({
        error: "calendar.outside_status",
      });
      // Up to 5 calendars per person.
      await ok(add(ana, "5", "https://93.184.215.14/missing-2"), 201);
      expect((await add(ana, "6", "https://93.184.215.14/x")).json.error.code).toBe("calendar.outside_limit");

      // The tick reads a stale calendar again: the new busy time replaces the old.
      icsBodies.set(
        "/secret-path-123/basic.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:2\r\nDTSTART:20261104T120000Z\r\nDTEND:20261104T123000Z\r\nEND:VEVENT\r\nEND:VCALENDAR",
      );
      await server.deps.db
        .update(schema.outsideCalendars)
        .set({ fetchedAt: new Date(BASE - DAY) })
        .where(eq(schema.outsideCalendars.id, src.id));
      expect(await refreshDueOutsideCalendars(server.deps, 50)).toBeGreaterThanOrEqual(1);
      const fresh = await week(t);
      expect(fresh.busy).toContainEqual({
        start: "2026-11-04T12:00:00.000Z",
        end: "2026-11-04T12:30:00.000Z",
      });
      expect(fresh.busy).not.toContainEqual({
        start: "2026-11-03T17:00:00.000Z",
        end: "2026-11-03T18:00:00.000Z",
      });

      // A file cut short, or one with more busy times than are kept, leaves the ones already read.
      const stale = () =>
        server.deps.db
          .update(schema.outsideCalendars)
          .set({ fetchedAt: new Date(BASE - DAY) })
          .where(eq(schema.outsideCalendars.id, src.id));
      const kept = { start: "2026-11-04T12:00:00.000Z", end: "2026-11-04T12:30:00.000Z" };
      icsBodies.set(
        "/secret-path-123/basic.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:3\r\nDTSTART:20261105T120000Z\r\n",
      );
      await stale();
      await refreshDueOutsideCalendars(server.deps, 50);
      expect((await week(t)).busy).toContainEqual(kept);
      const hours = Array.from({ length: 2001 }, (_, i) => {
        const at = (h: number) =>
          new Date(BASE + (i + h) * 3_600_000).toISOString().replace(/[-:]|\.\d{3}/g, "");
        return `BEGIN:VEVENT\r\nUID:h${i}\r\nDTSTART:${at(0)}\r\nDTEND:${at(0.5)}\r\nEND:VEVENT\r\n`;
      });
      icsBodies.set("/secret-path-123/basic.ics", `BEGIN:VCALENDAR\r\n${hours.join("")}END:VCALENDAR\r\n`);
      await stale();
      await refreshDueOutsideCalendars(server.deps, 50);
      expect((await week(t)).busy).toContainEqual(kept);
      const [after] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.id, src.id));
      expect(after?.error).toBe("calendar.outside_too_complex");
      // A repeat the reader can't follow (BYWEEKNO) would show its other days as free: the old ones stay too.
      icsBodies.set(
        "/secret-path-123/basic.ics",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTART:20261103T090000Z\r\nDTEND:20261103T100000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      await stale();
      await refreshDueOutsideCalendars(server.deps, 50);
      expect((await week(t)).busy).toContainEqual(kept);
      const [unread] = await server.deps.db
        .select()
        .from(schema.outsideCalendars)
        .where(eq(schema.outsideCalendars.id, src.id));
      expect(unread?.error).toBe("calendar.outside_incomplete");
      await ok(call(ana, workspaceId, "DELETE", `/calendar/outside-calendars/${src.id}`), 204);
    },
    SERVER_TEST_MS,
  );
});
