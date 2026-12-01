// Google Calendar both ways against a Google simulated through `fetchExternal`: OAuth (code, refresh,
// `invalid_grant`), events.list with `syncToken` and pages, the 410, writes (insert, patch, delete) and the push
// channel (`watch`, `channels/stop`). The server's clock moves to expire a token and a channel without waiting.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarEvent, CalendarRange, GoogleCalendarStatus } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { googleSweep, syncGoogle } from "../src/calendar-google";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Called, call, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const DAY = 86_400_000;
const BASE = Date.parse("2026-11-02T12:00:00Z");
const realStart = Date.now();
let skew = 0;
const now = () => new Date(BASE + skew + (Date.now() - realStart));

type When = { dateTime?: string; date?: string; timeZone?: string };
interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start: When;
  end: When;
  extendedProperties?: { private?: Record<string, string> };
  seq: number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const idToken = (email: string) =>
  `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url")}.sig`;

/** The primary calendar of one Google account, with what the server calls on it. */
class FakeGoogle {
  events = new Map<string, GEvent>();
  seq = 0;
  n = 0;
  email = "ana@gmail.test";
  access = "";
  refreshFails = false;
  /** What the person allowed on the consent screen. */
  granted = "openid email https://www.googleapis.com/auth/calendar.events";
  /** The next list with a `syncToken` answers 410. */
  gone = false;
  watches: { id: string; token: string; address: string }[] = [];
  stops: string[] = [];
  refreshes = 0;
  inserts = 0;
  /** A patch on a deleted event: Google brings it back (`status: confirmed`) or answers 404. */
  deletedPatch: "restore" | "gone" = "restore";
  /** Hold the next inserts, one each, until released (a round that outlives its lease). */
  holds: { reached: () => void; release: Promise<void> }[] = [];

  reset(email: string) {
    this.events.clear();
    this.email = email;
    this.refreshFails = false;
    this.granted = "openid email https://www.googleapis.com/auth/calendar.events";
    this.gone = false;
    this.watches = [];
    this.stops = [];
    this.refreshes = 0;
    this.inserts = 0;
    this.deletedPatch = "restore";
    this.holds = [];
  }
  put(e: Omit<GEvent, "id" | "seq"> & { id?: string }): string {
    const id = e.id ?? `g${++this.n}`;
    this.events.set(id, { ...e, id, seq: ++this.seq });
    return id;
  }
  edit(id: string, patch: Partial<GEvent>) {
    const e = this.events.get(id);
    if (!e) throw new Error(`no google event ${id}`);
    this.events.set(id, { ...e, ...patch, id, seq: ++this.seq });
  }
  live() {
    return [...this.events.values()].filter((e) => e.status !== "cancelled");
  }
  byTitle(summary: string) {
    return this.live().filter((e) => e.summary === summary);
  }

  fetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? init.body : String(init.body ?? "");
      if (url.href === "https://oauth2.googleapis.com/token") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code") {
          if (form.get("code") !== "good-code") return json(400, { error: "invalid_grant" });
          this.access = `at-${++this.n}`;
          return json(200, {
            access_token: this.access,
            refresh_token: `rt-${this.n}`,
            expires_in: 3600,
            id_token: idToken(this.email),
            scope: this.granted,
          });
        }
        this.refreshes++;
        if (this.refreshFails) return json(400, { error: "invalid_grant" });
        this.access = `at-${++this.n}`;
        return json(200, { access_token: this.access, expires_in: 3600 });
      }
      if (url.origin !== "https://www.googleapis.com") return json(500, { error: `unexpected ${url.href}` });
      if (new Headers(init.headers).get("authorization") !== `Bearer ${this.access}`)
        return json(401, { error: "unauthorized" });
      const path = url.pathname.replace("/calendar/v3", "");
      if (path === "/calendars/primary/events" && method === "GET") {
        const st = url.searchParams.get("syncToken");
        if (st && (this.gone || !st.startsWith("st-"))) {
          this.gone = false;
          return json(410, { error: "gone" });
        }
        // An incremental read: everything changed after the token, deletions included. A full one: what exists.
        const since = st ? Number(st.slice(3)) : -1;
        const all = st ? [...this.events.values()].filter((e) => e.seq > since) : this.live();
        const off = Number(url.searchParams.get("pageToken") ?? 0);
        const more = off + 2 < all.length;
        return json(200, {
          items: all.slice(off, off + 2).map(({ seq: _, ...e }) => e),
          ...(more ? { nextPageToken: String(off + 2) } : { nextSyncToken: `st-${this.seq}` }),
        });
      }
      if (path === "/calendars/primary/events" && method === "POST") {
        this.inserts++;
        const hold = this.holds.shift();
        if (hold) {
          hold.reached();
          await hold.release;
        }
        const e = JSON.parse(body);
        // An id chosen by the sender: Google refuses one that exists, even deleted.
        if (e.id && (!/^[0-9a-v]{5,1024}$/.test(e.id) || this.events.has(e.id)))
          return json(e.id && this.events.has(e.id) ? 409 : 400, { error: "duplicate" });
        return json(200, { id: this.put(e) });
      }
      if (path === "/calendars/primary/events/watch") {
        const w = JSON.parse(body);
        this.watches.push(w);
        return json(200, { resourceId: `res-${w.id}`, expiration: String(now().getTime() + 7 * DAY) });
      }
      if (path === "/channels/stop") {
        this.stops.push(JSON.parse(body).id);
        return new Response(null, { status: 204 });
      }
      const m = path.match(/^\/calendars\/primary\/events\/(.+)$/);
      const e = m?.[1] ? this.events.get(decodeURIComponent(m[1])) : undefined;
      if (!e) return json(404, { error: "not found" });
      if (e.status === "cancelled" && (method !== "PATCH" || this.deletedPatch === "gone"))
        return json(404, { error: "not found" });
      if (method === "PATCH") {
        this.edit(e.id, JSON.parse(body));
        return json(200, { id: e.id });
      }
      if (method === "DELETE") {
        this.edit(e.id, { status: "cancelled" });
        return new Response(null, { status: 204 });
      }
      return json(500, { error: `unexpected ${method} ${path}` });
    },
    { preconnect: () => {} },
  ) as typeof fetch;
}

const google = new FakeGoogle();
let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    now,
    fetchExternal: google.fetch,
    env: {
      GOOGLE_CLIENT_ID: "client-id",
      GOOGLE_CLIENT_SECRET: "client-secret",
      GOOGLE_PUSH_URL: "https://hooks.test",
    },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);
// Each test disconnects what it connected, even when it fails: one test's sweep doesn't reach another's calendar.
const connected: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const off of connected.splice(0)) await off().catch(() => {});
  await settle();
});

let n = 0;
const settle = () => server.deps.runtime.settle();
const hour = (h: number, day = 1) => new Date(BASE + day * DAY + (h - 12) * 3_600_000).toISOString();

const ok = (res: Called, status = 200) => {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

async function team(account: string) {
  google.reset(account);
  const ana = await signedIn(server, "Ana", `ana${++n}@gcal.test`);
  const { workspaceId } = await seedWorkspace(server, ana, `Agenda ${n}`);
  const beto = await memberOf(server, workspaceId, "Beto", `beto${n}@gcal.test`);
  return { ana, beto, workspaceId, w: ws(workspaceId) };
}

const status = async (p: Person, w: string) =>
  ok(await call(p, "GET", `${w}/calendar/google`)) as GoogleCalendarStatus;
const disconnect = async (p: Person, w: string) => ok(await call(p, "DELETE", `${w}/calendar/google`), 204);
const createEvent = async (p: Person, w: string, data: unknown) =>
  ok(await call(p, "POST", `${w}/calendar/events`, data), 201) as CalendarEvent;
const updateEvent = async (p: Person, w: string, id: string, data: unknown) =>
  ok(await call(p, "PATCH", `${w}/calendar/events/${id}`, data)) as CalendarEvent;
const removeEvent = async (p: Person, w: string, id: string) =>
  ok(await call(p, "DELETE", `${w}/calendar/events/${id}`), 204);
const callback = (p: Person, query: string) => p.browser.fetch(`/api/v1/calendar/google/callback?${query}`);
const consentUrl = async (p: Person, w: string) =>
  new URL((ok(await call(p, "POST", `${w}/calendar/google/connect`)) as { url: string }).url);

async function connect(p: Person, workspaceId: string) {
  const w = ws(workspaceId);
  connected.push(() => disconnect(p, w));
  const state = (await consentUrl(p, w)).searchParams.get("state") ?? "";
  const res = await callback(p, `code=good-code&state=${encodeURIComponent(state)}`);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(
    `${server.deps.config.publicUrl}/workspace/${workspaceId}/calendar?google=connected`,
  );
  await settle();
}

async function seen(p: Person, w: string): Promise<CalendarEvent[]> {
  const t = now().getTime();
  const from = encodeURIComponent(new Date(t - 20 * DAY).toISOString());
  const to = encodeURIComponent(new Date(t + 60 * DAY).toISOString());
  return (ok(await call(p, "GET", `${w}/calendar?from=${from}&to=${to}`)) as CalendarRange).events;
}
const titles = async (p: Person, w: string) => (await seen(p, w)).map((e) => e.title).sort();

/** Holds the next insert at Google: `atInsert` when it arrives, `release` lets it go on. */
function holdNextInsert() {
  let reached = () => {};
  let release = () => {};
  const atInsert = new Promise<void>((r) => {
    reached = r;
  });
  google.holds.push({
    reached,
    release: new Promise<void>((r) => {
      release = r;
    }),
  });
  return { atInsert, release };
}

async function connection(workspaceId: string, userId: string) {
  const rows = await server.deps.db
    .select()
    .from(schema.googleCalendarConnections)
    .where(eq(schema.googleCalendarConnections.workspaceId, workspaceId));
  const row = rows.find((r) => r.userId === userId);
  if (!row) throw new Error("no connection");
  return row;
}

/** Google's notice on the open channel (the latest `watch`), as Google sends it: without a body. */
async function notify(token?: string) {
  const w = google.watches.at(-1);
  if (!w) throw new Error("no channel");
  const res = await fetch(`${server.url}/api/v1/hooks/google-calendar`, {
    method: "POST",
    headers: {
      "x-goog-channel-id": w.id,
      "x-goog-channel-token": token ?? w.token,
      "x-goog-resource-state": "exists",
    },
  });
  await settle();
  return res.status;
}

describe("Google Calendar both ways", () => {
  test("connecting: the link counts only for whoever asked; denying returns unconnected; connecting brings the calendar to that person only", async () => {
    const { ana, beto, workspaceId, w } = await team("ana@gmail.test");
    google.put({ summary: "Dentist", start: { dateTime: hour(14) }, end: { dateTime: hour(15) } });
    google.put({ summary: "Vacation", start: { date: "2026-11-10" }, end: { date: "2026-11-12" } });
    google.put({
      summary: "Lunch",
      location: "Downtown",
      start: { dateTime: hour(12, 2) },
      end: { dateTime: hour(13, 2) },
    });
    const gone = google.put({
      summary: "Canceled",
      start: { dateTime: hour(9) },
      end: { dateTime: hour(10) },
    });
    google.edit(gone, { status: "cancelled" });

    expect(await status(ana, w)).toMatchObject({ configured: true, email: null });
    const consent = await consentUrl(ana, w);
    expect(consent.origin + consent.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(consent.searchParams.get("access_type")).toBe("offline");
    expect(consent.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/calendar.events");
    expect(consent.searchParams.get("redirect_uri")).toBe(
      `${server.deps.config.publicUrl}/api/v1/calendar/google/callback`,
    );
    const raw = consent.searchParams.get("state") ?? "";
    const state = encodeURIComponent(raw);
    const mid = Math.floor(raw.length / 2);
    const tampered = encodeURIComponent(
      `${raw.slice(0, mid)}${raw[mid] === "A" ? "B" : "A"}${raw.slice(mid + 1)}`,
    );

    // Signed in but the calendar left unticked: no connection.
    google.granted = "openid email";
    const partial = await callback(ana, `code=good-code&state=${state}`);
    expect(partial.headers.get("location")).toBe(
      `${server.deps.config.publicUrl}/workspace/${workspaceId}/calendar?google=failed`,
    );
    expect(await status(ana, w)).toMatchObject({ email: null });
    google.granted = "openid email https://www.googleapis.com/auth/calendar.events";

    // Attack: Ana's consent link sent to Beto doesn't link Beto's calendar to Ana's account.
    const stolen = await callback(beto, `code=good-code&state=${state}`);
    expect(stolen.status).toBe(400);
    expect(((await stolen.json()) as { error: { code: string } }).error.code).toBe("calendar.google_state");
    expect((await callback(ana, `code=good-code&state=${tampered}`)).status).toBe(400);
    expect(await status(beto, w)).toMatchObject({ email: null });

    const denied = await callback(ana, `error=access_denied&state=${state}`);
    expect(denied.headers.get("location")).toEndWith(`/workspace/${workspaceId}/calendar?google=denied`);
    const refused = await callback(ana, `code=bad-code&state=${state}`);
    expect(refused.headers.get("location")).toEndWith(`/workspace/${workspaceId}/calendar?google=failed`);
    expect(await status(ana, w)).toMatchObject({ email: null });

    await connect(ana, workspaceId);
    expect(await status(ana, w)).toMatchObject({
      email: "ana@gmail.test",
      push: true,
      error: null,
      imported: 3,
      sent: 0,
    });
    expect(google.watches).toHaveLength(1);
    expect(google.watches[0]?.address).toBe("https://hooks.test/api/v1/hooks/google-calendar");
    // What came from Google is Ana's only: Beto, in the same workspace, doesn't see it.
    expect(await titles(ana, w)).toEqual(["Dentist", "Lunch", "Vacation"]);
    expect(await titles(beto, w)).toEqual([]);
    const vacation = (await seen(ana, w)).find((e) => e.title === "Vacation");
    expect(vacation).toMatchObject({ allDay: true, startDate: "2026-11-10", endDate: "2026-11-11" });
    // Nothing goes back to Google: what came from there doesn't become a copy.
    expect(google.live()).toHaveLength(3);

    await disconnect(ana, w);
    expect(await titles(ana, w)).toEqual([]);
    expect(google.stops).toEqual([google.watches[0]?.id ?? ""]);
    expect(await status(ana, w)).toMatchObject({ email: null, imported: 0 });
  }, 60_000);

  test("from here to there: what the person sees goes to Google and stays the same; the copy doesn't come back; a team event follows here", async () => {
    const { ana, beto, workspaceId, w } = await team("ana2@gmail.test");
    await connect(ana, workspaceId);
    const all = await createEvent(beto, w, { title: "All hands", start: hour(10), end: hour(11) });
    const oneOnOne = await createEvent(beto, w, {
      title: "1:1",
      start: hour(15),
      end: hour(16),
      participants: [
        { type: "person", id: ana.user.id },
        { type: "person", id: beto.user.id },
      ],
    });
    const focus = await createEvent(ana, w, {
      title: "Focus",
      start: hour(9, 3),
      end: hour(11, 3),
      participants: [{ type: "person", id: ana.user.id }],
    });
    // An event of Beto's only: not on Ana's calendar, so not on her Google.
    await createEvent(beto, w, {
      title: "Beto's only",
      start: hour(8),
      end: hour(9),
      participants: [{ type: "person", id: beto.user.id }],
    });
    await settle();
    expect(
      google
        .live()
        .map((e) => e.summary)
        .sort(),
    ).toEqual(["1:1", "All hands", "Focus"]);
    const copy = google.byTitle("All hands")[0];
    expect(copy?.start).toEqual({ dateTime: hour(10) });
    expect(copy?.extendedProperties?.private?.origin).toBeTruthy();
    // The next read recognises the copies: nothing shows twice here.
    expect(await notify()).toBe(204);
    expect(await titles(ana, w)).toEqual(["1:1", "All hands", "Focus"]);
    expect(await status(ana, w)).toMatchObject({ sent: 3, imported: 0 });

    // Changed here: changed there.
    await updateEvent(beto, w, all.id, { title: "All hands (room 2)", location: "Room 2" });
    await settle();
    expect(google.byTitle("All hands (room 2)")[0]?.location).toBe("Room 2");

    // Editing there the copy of an event with someone else doesn't change it here: the copy is redone.
    const copyId = google.byTitle("1:1")[0]?.id ?? "";
    google.edit(copyId, { summary: "changed at Google" });
    expect(await notify()).toBe(204);
    expect((await seen(beto, w)).find((e) => e.id === oneOnOne.id)?.title).toBe("1:1");
    expect(google.events.get(copyId)?.summary).toBe("1:1");

    // On an event of Ana's only, editing the copy there counts here; deleting there deletes here.
    const focusCopy = google.byTitle("Focus")[0]?.id ?? "";
    google.edit(focusCopy, { summary: "Deep focus", end: { dateTime: hour(12, 3) } });
    expect(await notify()).toBe(204);
    expect((await seen(ana, w)).find((e) => e.id === focus.id)).toMatchObject({
      title: "Deep focus",
      end: hour(12, 3),
    });
    google.edit(focusCopy, { status: "cancelled" });
    expect(await notify()).toBe(204);
    expect((await seen(ana, w)).some((e) => e.id === focus.id)).toBe(false);

    // Deleted here: gone there. Ana stops taking part: gone there too.
    await removeEvent(beto, w, all.id);
    await updateEvent(beto, w, oneOnOne.id, { participants: [{ type: "person", id: beto.user.id }] });
    await settle();
    expect(google.live()).toEqual([]);
    expect(await status(ana, w)).toMatchObject({ sent: 0 });

    // An event Ana made with nobody in it is the workspace's: her edits and deletes there don't change it here.
    const townHall = await createEvent(ana, w, { title: "Town hall", start: hour(13), end: hour(14) });
    await settle();
    const hallCopy = google.byTitle("Town hall")[0]?.id ?? "";
    google.edit(hallCopy, { summary: "Ana's own now" });
    expect(await notify()).toBe(204);
    google.edit(hallCopy, { status: "cancelled" });
    expect(await notify()).toBe(204);
    expect((await seen(beto, w)).find((e) => e.id === townHall.id)?.title).toBe("Town hall");
  }, 60_000);

  test("disconnecting and connecting again doesn't duplicate: the copy left there is adopted", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-re@gmail.test");
    await connect(ana, workspaceId);
    const plan = await createEvent(beto, w, {
      title: "Planning",
      start: hour(10, 2),
      end: hour(11, 2),
      participants: [
        { type: "person", id: ana.user.id },
        { type: "person", id: beto.user.id },
      ],
    });
    await settle();
    const [copy] = google.byTitle("Planning");

    // Disconnecting leaves the copy there; connecting again (a new connection) knows its mark and adopts it.
    await disconnect(ana, w);
    await connect(ana, workspaceId);
    expect(google.byTitle("Planning").map((e) => e.id)).toEqual([copy?.id ?? ""]);
    expect(await titles(ana, w)).toEqual(["Planning"]);
    expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });

    // Deleted there while disconnected: it comes back with the same id (Google restores it on the patch)...
    await disconnect(ana, w);
    google.edit(copy?.id ?? "", { status: "cancelled" });
    await connect(ana, workspaceId);
    expect(google.byTitle("Planning").map((e) => e.id)).toEqual([copy?.id ?? ""]);
    // ...or, when Google won't touch the deleted one, a new copy goes, only one.
    await disconnect(ana, w);
    google.edit(copy?.id ?? "", { status: "cancelled" });
    google.deletedPatch = "gone";
    await connect(ana, workspaceId);
    const again = google.byTitle("Planning");
    expect(again).toHaveLength(1);
    expect(again[0]?.id).not.toBe(copy?.id);
    expect(copy?.id).toMatch(/^[0-9a-v]{40}$/);
    await removeEvent(beto, w, plan.id);
    await settle();
    expect(google.live()).toEqual([]);
  }, 60_000);

  test("a round that outlives its lease: another takes over, neither duplicates the copy, and the old one doesn't release the new lease", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-lease@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    const first = holdNextInsert();
    const second = holdNextInsert();
    // Both held inserts go and the clock comes back even when a check fails: the cleanup never waits on them.
    try {
      // The change wakes the first round, which stops at the insert (a slow Google).
      await createEvent(beto, w, {
        title: "Review",
        start: hour(14, 2),
        end: hour(15, 2),
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
      await first.atInsert;
      // Past the lease (2 min): another round takes the calendar and also reaches the insert.
      skew += 3 * 60_000;
      const late = syncGoogle(server.deps, conn.id);
      await second.atInsert;
      const lease = (await connection(workspaceId, ana.user.id)).syncingUntil;
      expect(lease?.getTime()).toBeGreaterThan(now().getTime());
      // The first one ends: it writes the copy but doesn't release the lease, which is the second's.
      first.release();
      await new Promise((r) => setTimeout(r, 300));
      expect((await connection(workspaceId, ana.user.id)).syncingUntil?.getTime()).toBe(lease?.getTime());
      expect(google.byTitle("Review")).toHaveLength(1);
      // The second finds the copy by its id (409) and adopts it; the lease goes at the end.
      second.release();
      await late;
      await settle();
      expect(google.byTitle("Review")).toHaveLength(1);
      expect(google.inserts).toBe(2);
      expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });
      expect(await connection(workspaceId, ana.user.id)).toMatchObject({ syncingUntil: null, error: null });
    } finally {
      first.release();
      second.release();
      skew = 0;
    }
  }, 60_000);

  test("a round that lost its lease while inserting doesn't overwrite the newer copy the next round sent", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-stale@gmail.test");
    await connect(ana, workspaceId);
    const first = holdNextInsert();
    const until = async (done: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 50));
    };
    try {
      const event = await createEvent(beto, w, {
        title: "Review",
        start: hour(14, 2),
        end: hour(15, 2),
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
      await first.atInsert;
      // Past the first round's lease, the rename wakes another round, which sends the copy with the new title.
      skew += 3 * 60_000;
      await updateEvent(beto, w, event.id, { title: "Review moved" });
      await until(() => google.byTitle("Review moved").length === 1);
      await until(async () => (await connection(workspaceId, ana.user.id)).syncingUntil === null);
      expect(google.byTitle("Review moved")).toHaveLength(1);
      // The first round's insert answers 409; it has no lease left, so it stops before patching the old title.
      first.release();
      await settle();
      expect(google.byTitle("Review")).toEqual([]);
      expect(google.byTitle("Review moved")).toHaveLength(1);
    } finally {
      first.release();
      skew = 0;
    }
  }, 60_000);

  test("attack: a notice at the push address without the channel's token doesn't wake the read", async () => {
    const { ana, workspaceId, w } = await team("ana3@gmail.test");
    await connect(ana, workspaceId);
    google.put({ summary: "New there", start: { dateTime: hour(14) }, end: { dateTime: hour(15) } });
    expect(await notify("guessed-token")).toBe(404);
    const blank = await fetch(`${server.url}/api/v1/hooks/google-calendar`, { method: "POST" });
    expect(blank.status).toBe(404);
    await settle();
    expect(await titles(ana, w)).toEqual([]);
    // The right notice (no body, no JSON, as Google sends it) brings the event.
    expect(await notify()).toBe(204);
    expect(await titles(ana, w)).toEqual(["New there"]);
  }, 60_000);

  test("a 410 reads from scratch and drops what vanished; channel and token renewed; revoked access asks to reconnect and the sweep stops trying", async () => {
    const { ana, workspaceId, w } = await team("ana4@gmail.test");
    for (const s of ["A", "B", "C"])
      google.put({ summary: s, start: { dateTime: hour(10, 2) }, end: { dateTime: hour(11, 2) } });
    await connect(ana, workspaceId);
    const mine = await createEvent(ana, w, {
      title: "From here",
      start: hour(16),
      end: hour(17),
      participants: [{ type: "person", id: ana.user.id }],
    });
    await settle();
    expect(await titles(ana, w)).toEqual(["A", "B", "C", "From here"]);

    // The read token expired (410) and B left the calendar without notice: the full read drops B here.
    const b = google.byTitle("B")[0]?.id ?? "";
    google.events.delete(b);
    google.gone = true;
    expect(ok(await call(ana, "POST", `${w}/calendar/google/sync`))).toMatchObject({
      error: null,
      imported: 2,
      sent: 1,
    });
    expect(await titles(ana, w)).toEqual(["A", "C", "From here"]);

    // Six and a half days later: the channel expires tomorrow and the access token expired. The sweep renews both.
    const first = google.watches[0]?.id;
    skew += 6.5 * DAY;
    expect(await googleSweep(server.deps)).toBe(1);
    await settle();
    expect(google.refreshes).toBe(1);
    expect(google.watches).toHaveLength(2);
    expect(google.stops).toEqual([first ?? ""]);
    expect(await notify()).toBe(204);

    // Google revoked access: the screen asks to connect again and the sweep doesn't insist.
    google.refreshFails = true;
    skew += 2 * 3_600_000;
    expect(ok(await call(ana, "POST", `${w}/calendar/google/sync`))).toMatchObject({ error: "reconnect" });
    const tries = google.refreshes;
    skew += 30 * 60_000;
    expect(await googleSweep(server.deps)).toBe(0);
    await settle();
    expect(google.refreshes).toBe(tries);

    // Connecting again clears the error. Disconnecting drops here what came from there; the copy stays there.
    google.refreshFails = false;
    await connect(ana, workspaceId);
    expect(await status(ana, w)).toMatchObject({ error: null, imported: 2, sent: 1 });
    await disconnect(ana, w);
    expect((await seen(ana, w)).map((e) => e.id)).toEqual([mine.id]);
    expect(google.byTitle("From here")).toHaveLength(1);
    expect((await call(ana, "POST", `${w}/calendar/google/sync`)).status).toBe(404);
    skew = 0;
  }, 60_000);
});

test("someone who left the workspace: the sweep no longer reads their Google calendar", async () => {
  const { beto, workspaceId } = await team("beto@gmail.test");
  await connect(beto, workspaceId);
  skew += 30 * 60_000;
  await server.deps.db
    .delete(schema.members)
    .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
  expect(await googleSweep(server.deps)).toBe(0);
  skew = 0;
  // Beto can't disconnect any more: the connection goes with the test.
  connected.pop();
  await server.deps.db
    .delete(schema.googleCalendarConnections)
    .where(eq(schema.googleCalendarConnections.workspaceId, workspaceId));
}, 60_000);

test(
  "without Google configured on the server, the screen doesn't offer to connect",
  async () => {
    const plain = await startTestServer();
    try {
      const ana = await signedIn(plain, "Ana", "ana@plain.test");
      const { workspaceId } = await seedWorkspace(plain, ana, "No Google");
      const w = ws(workspaceId);
      expect(await status(ana, w)).toMatchObject({ configured: false, email: null });
      const res = await call(ana, "POST", `${w}/calendar/google/connect`);
      expect([res.status, res.body.error.code]).toEqual([404, "calendar.google_unconfigured"]);
    } finally {
      await plain.stop();
    }
  },
  SERVER_TEST_MS,
);
