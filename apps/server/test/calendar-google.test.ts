// Google Calendar both ways against a Google simulated through `fetchExternal`: OAuth (code, refresh,
// `invalid_grant`), events.list with `syncToken` and pages, the 410, writes (insert, patch, delete) and the push
// channel (`watch`, `channels/stop`). The server's clock moves to expire a token and a channel without waiting.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarEvent, CalendarRange, GoogleCalendarStatus } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import { GOOGLE_LIMITS, googleSweep, syncGoogle } from "../src/calendar-google";
import { removeMember } from "../src/members";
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
  /** Runs at each list (a notice that arrives while a read is under way). */
  onList: (() => Promise<void>) | null = null;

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
        await this.onList?.();
        const st = url.searchParams.get("syncToken");
        if (st && (this.gone || !st.startsWith("st-"))) {
          this.gone = false;
          return json(410, { error: "gone" });
        }
        // An incremental read: everything changed after the token, deletions included. A full one: what exists.
        const since = st ? Number(st.slice(3)) : -1;
        const all = st ? [...this.events.values()].filter((e) => e.seq > since) : this.live();
        // A span (the days the window added): what overlaps it, as Google answers.
        const [tMin, tMax] = [url.searchParams.get("timeMin"), url.searchParams.get("timeMax")];
        const at = (w: When) => Date.parse(w.dateTime ?? `${w.date}T00:00:00Z`);
        const spanned = all.filter(
          (e) => (!tMax || at(e.start) < Date.parse(tMax)) && (!tMin || at(e.end) > Date.parse(tMin)),
        );
        if (tMin || tMax) all.splice(0, all.length, ...spanned);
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

  test("disconnecting takes the copy off Google; connecting again sends one; a copy left there is found by its mark, even with a new id", async () => {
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
    expect(copy?.id).toMatch(/^[0-9a-v]{40}$/);

    // Disconnecting deletes the copies sent from here; connecting again sends the copy back, with the same id.
    await disconnect(ana, w);
    await settle();
    expect(google.byTitle("Planning")).toEqual([]);
    await connect(ana, workspaceId);
    expect(google.byTitle("Planning").map((e) => e.id)).toEqual([copy?.id ?? ""]);
    expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });

    // Deleted there, and Google won't bring that id back: the copy goes again with an id Google gives.
    google.edit(copy?.id ?? "", { status: "cancelled" });
    google.deletedPatch = "gone";
    ok(await call(ana, "POST", `${w}/calendar/google/sync`));
    const [second] = google.byTitle("Planning");
    expect(second?.id).not.toBe(copy?.id);

    // Google refuses the token when she disconnects, so that copy stays there. Each time she connects again, the
    // copy's mark finds it: no second one.
    for (let round = 0; round < 2; round++) {
      google.refreshFails = true;
      skew += 2 * 3_600_000;
      await disconnect(ana, w);
      await settle();
      google.refreshFails = false;
      await connect(ana, workspaceId);
      expect(google.byTitle("Planning").map((e) => e.id)).toEqual([second?.id ?? ""]);
      expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });
    }
    expect(await titles(ana, w)).toEqual(["Planning"]);
    await removeEvent(beto, w, plan.id);
    await settle();
    expect(google.live()).toEqual([]);
    skew = 0;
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

    // Connecting again clears the error. Disconnecting drops here what came from there, and the copy sent from here
    // leaves Google Calendar.
    google.refreshFails = false;
    await connect(ana, workspaceId);
    expect(await status(ana, w)).toMatchObject({ error: null, imported: 2, sent: 1 });
    await disconnect(ana, w);
    expect((await seen(ana, w)).map((e) => e.id)).toEqual([mine.id]);
    await settle();
    expect(google.byTitle("From here")).toEqual([]);
    expect((await call(ana, "POST", `${w}/calendar/google/sync`)).status).toBe(404);
    skew = 0;
  }, 60_000);
});

describe("Google Calendar: what a full read, the window, the sweep and an unlinking keep", () => {
  const entries = (workspaceId: string) =>
    server.deps.db
      .select()
      .from(schema.calendarEntries)
      .where(eq(schema.calendarEntries.workspaceId, workspaceId));
  const sync = (p: Person, w: string) => call(p, "POST", `${w}/calendar/google/sync`);

  test("a 410 full read: the person's own event whose copy vanished goes here too; a shared one stays and its copy comes back", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-gone@gmail.test");
    await connect(ana, workspaceId);
    const mine = await createEvent(ana, w, {
      title: "Dentist",
      start: hour(9, 2),
      end: hour(10, 2),
      participants: [{ type: "person", id: ana.user.id }],
    });
    await createEvent(ana, w, {
      title: "Review",
      start: hour(14, 2),
      end: hour(15, 2),
      participants: [
        { type: "person", id: ana.user.id },
        { type: "person", id: beto.user.id },
      ],
    });
    await settle();
    // Both copies vanish without a trace (Google drops old deletions) and the read token expires.
    for (const title of ["Dentist", "Review"]) google.events.delete(google.byTitle(title)[0]?.id ?? "");
    google.gone = true;
    ok(await sync(ana, w));
    expect((await entries(workspaceId)).some((e) => e.id === mine.id)).toBe(false);
    expect(await titles(beto, w)).toEqual(["Review"]);
    expect(google.byTitle("Dentist")).toEqual([]);
    expect(google.byTitle("Review")).toHaveLength(1);
  }, 60_000);

  test("a linked event moved past the export window stays in step there; an import further ahead takes edits; days the import window gains come in", async () => {
    const { ana, workspaceId, w } = await team("ana-far@gmail.test");
    const later = google.put({
      summary: "Conference",
      start: { dateTime: new Date(BASE + 400 * DAY).toISOString() },
      end: { dateTime: new Date(BASE + 400 * DAY + 3_600_000).toISOString() },
    });
    const trip = google.put({
      summary: "Trip",
      start: { dateTime: new Date(BASE + 200 * DAY).toISOString() },
      end: { dateTime: new Date(BASE + 200 * DAY + 3_600_000).toISOString() },
    });
    await connect(ana, workspaceId);
    // Day 400 is past the year the import reads; day 200 is in it, but past the 180 days sent from here.
    expect((await entries(workspaceId)).map((e) => e.title).sort()).toEqual(["Trip"]);
    const event = await createEvent(ana, w, {
      title: "Offsite",
      start: hour(9, 10),
      end: hour(10, 10),
      participants: [{ type: "person", id: ana.user.id }],
    });
    await settle();
    // Moved to day 181: the copy moves with it instead of leaving Google.
    const farStart = new Date(BASE + 181 * DAY).toISOString();
    await updateEvent(ana, w, event.id, {
      start: farStart,
      end: new Date(BASE + 181 * DAY + 3_600_000).toISOString(),
    });
    await settle();
    expect(google.byTitle("Offsite").map((e) => e.start.dateTime)).toEqual([farStart]);
    // The trip from Google, renamed here: Google gets the new name.
    const here = (await entries(workspaceId)).find((e) => e.title === "Trip");
    await updateEvent(ana, w, here?.id ?? "", { title: "Trip to Lisbon" });
    await settle();
    expect(google.events.get(trip)?.summary).toBe("Trip to Lisbon");
    // Forty days on, day 400 is inside the year: it comes in though nothing changed on it.
    try {
      skew += 40 * DAY;
      ok(await sync(ana, w));
      expect((await entries(workspaceId)).some((e) => e.title === "Conference")).toBe(true);
      expect(google.events.get(later)?.summary).toBe("Conference");
    } finally {
      skew = 0;
    }
  }, 60_000);

  test("the sweep takes the calendars waiting longest first: five that keep failing can't hold every turn", async () => {
    const { ana, workspaceId } = await team("ana-turns@gmail.test");
    await connect(ana, workspaceId);
    const healthy = await connection(workspaceId, ana.user.id);
    // Five teammates whose links fail every time (their tokens can't be read), last tried an hour before Ana's.
    const longAgo = new Date(now().getTime() - 3_600_000);
    const failing: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await memberOf(server, workspaceId, `Failing ${i}`, `failing${i}-${n}@gcal.test`);
      const id = `gcon_failing_${n}_${i}`;
      failing.push(id);
      await server.deps.db.insert(schema.googleCalendarConnections).values({
        id,
        workspaceId,
        userId: p.user.id,
        email: `failing${i}@gmail.test`,
        accessToken: "not sealed",
        refreshToken: "not sealed",
        tokenExpiresAt: new Date(now().getTime() + DAY),
        syncedAt: longAgo,
        attemptedAt: longAgo,
        createdAt: longAgo,
      });
    }
    try {
      const synced = healthy.syncedAt?.getTime() ?? 0;
      for (let sweep = 0; sweep < 2; sweep++) {
        skew += 16 * 60_000;
        expect(await googleSweep(server.deps)).toBe(5);
        await settle();
      }
      const after = await connection(workspaceId, ana.user.id);
      expect(after.syncedAt?.getTime() ?? 0).toBeGreaterThan(synced);
      expect(after.error).toBe(null);
    } finally {
      skew = 0;
      await server.deps.db
        .delete(schema.googleCalendarConnections)
        .where(inArray(schema.googleCalendarConnections.id, failing));
    }
  }, 60_000);

  test("a read that reaches the page cap goes on from there next time, isn't a complete read, and removes nothing before its end", async () => {
    const { ana, workspaceId, w } = await team("ana-pages@gmail.test");
    for (let i = 0; i < 9; i++)
      google.put({
        summary: `Item ${i}`,
        start: { dateTime: hour(9 + i, 3) },
        end: { dateTime: hour(10 + i, 3) },
      });
    await connect(ana, workspaceId);
    expect(await titles(ana, w)).toHaveLength(9);
    const synced = (await connection(workspaceId, ana.user.id)).syncedAt;
    const pages = GOOGLE_LIMITS.pages;
    try {
      // Two pages of two per round. Item 0 vanished from Google, and the read token expired: a full read.
      GOOGLE_LIMITS.pages = 2;
      google.events.delete(google.byTitle("Item 0")[0]?.id ?? "");
      google.gone = true;
      skew += 60_000;
      ok(await sync(ana, w));
      // The read stopped at item 5: nothing left here yet, and the read isn't counted as done.
      expect(await titles(ana, w)).toHaveLength(9);
      const capped = await connection(workspaceId, ana.user.id);
      expect(capped.syncedAt?.getTime()).toBe(synced?.getTime());
      expect(capped.pageToken).not.toBe(null);
      expect(capped.dirty).toBe(true);
      // The next round goes on from item 5 and reaches the end: only then does item 0 leave here.
      ok(await sync(ana, w));
      expect(await titles(ana, w)).toEqual([
        "Item 1",
        "Item 2",
        "Item 3",
        "Item 4",
        "Item 5",
        "Item 6",
        "Item 7",
        "Item 8",
      ]);
      const done = await connection(workspaceId, ana.user.id);
      expect(done.pageToken).toBe(null);
      expect(done.syncedAt?.getTime() ?? 0).toBeGreaterThan(synced?.getTime() ?? 0);
    } finally {
      GOOGLE_LIMITS.pages = pages;
      skew = 0;
    }
  }, 60_000);

  test("an import that lands while the calendar unlinks goes with it: no event is left behind without its link", async () => {
    const { ana, workspaceId, w } = await team("ana-race@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    // A round's import commits right as the unlinking starts its write.
    const real = server.deps.db;
    let landed = false;
    const land = async () => {
      if (landed) return;
      landed = true;
      const id = `evt_late_${n}`;
      await real.insert(schema.calendarEntries).values({
        id,
        workspaceId,
        title: "Landed late",
        start: new Date(hour(9, 4)),
        end: new Date(hour(10, 4)),
        timezone: "UTC",
        participants: [{ type: "person", id: ana.user.id }],
        createdBy: { type: "person", id: ana.user.id },
        createdAt: now(),
        updatedAt: now(),
      });
      await real.insert(schema.googleCalendarPairs).values({
        connectionId: conn.id,
        entryId: id,
        occurrence: "",
        googleId: `late${n}`,
        origin: "google",
        hash: "x",
        start: new Date(hour(9, 4)),
      });
    };
    server.deps.db = new Proxy(real, {
      get: (db, key) => {
        if (key === "transaction")
          return async (...args: Parameters<typeof real.transaction>) => {
            await land();
            return db.transaction(...args);
          };
        if (key === "delete")
          return (table: Parameters<typeof real.delete>[0]) => {
            const del = db.delete(table);
            if (table !== schema.googleCalendarConnections) return del;
            return new Proxy(del, {
              get: (d, k) => {
                if (k === "where")
                  return (...a: Parameters<typeof del.where>) => {
                    const q = d.where(...a);
                    return land().then(() => q);
                  };
                const v = Reflect.get(d, k, d);
                return typeof v === "function" ? v.bind(d) : v;
              },
            });
          };
        const v = Reflect.get(db, key, db);
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    try {
      await disconnect(ana, w);
    } finally {
      server.deps.db = real;
    }
    expect(landed).toBe(true);
    expect((await entries(workspaceId)).map((e) => e.title)).toEqual([]);
  }, 60_000);

  test("removing a member ends their feed address and their Google link, also on rejoining; a round under way stops before its next write", async () => {
    const { ana, beto, workspaceId, w } = await team("beto-out@gmail.test");
    await connect(beto, workspaceId);
    const feed = ok(await call(beto, "POST", `${w}/calendar/feed`), 201) as { url: string };
    const path = new URL(feed.url).pathname;
    expect((await beto.browser.fetch(path)).status).toBe(200);
    // Two shared events to send: the round stops at the first insert, and Beto is removed meanwhile.
    const inserts = google.inserts;
    const held = holdNextInsert();
    for (const title of ["First", "Second"])
      await createEvent(ana, w, {
        title,
        start: hour(9, 2),
        end: hour(10, 2),
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
    try {
      await held.atInsert;
      ok(await call(ana, "DELETE", `${w}/members/${beto.user.id}`), 204);
    } finally {
      held.release();
    }
    await settle();
    // The insert that was already at Google went; the next write didn't, and the copies sent leave Google.
    expect(google.inserts).toBe(inserts + 1);
    expect(google.byTitle("Second")).toEqual([]);
    expect(google.live().filter((e) => e.extendedProperties?.private?.origin)).toEqual([]);
    expect(
      await server.deps.db
        .select()
        .from(schema.googleCalendarConnections)
        .where(eq(schema.googleCalendarConnections.workspaceId, workspaceId)),
    ).toEqual([]);
    // Back in the workspace, the old address stays dead.
    await server.deps.db
      .insert(schema.members)
      .values({ workspaceId, userId: beto.user.id, role: "member", handle: `beto${n}` });
    expect((await beto.browser.fetch(path)).status).toBe(404);
    connected.pop();
  }, 60_000);
});

test("a round that ends after its person was removed doesn't clear the mark that asks for a new consent", async () => {
  const { ana, beto, workspaceId } = await team("beto-ending@gmail.test");
  await connect(beto, workspaceId);
  const conn = await connection(workspaceId, beto.user.id);
  const real = server.deps.db;
  let removed = false;
  // Beto is removed just as the round writes its ending, after its last step checked he was still in.
  server.deps.db = new Proxy(real, {
    get: (db, key) => {
      if (key !== "update") {
        const v = Reflect.get(db, key, db);
        return typeof v === "function" ? v.bind(db) : v;
      }
      return (table: Parameters<typeof real.update>[0]) => {
        const update = db.update(table);
        if (table !== schema.googleCalendarConnections || removed) return update;
        return {
          set: (values: Record<string, unknown>) => {
            const set = update.set(values);
            if (!("syncingUntil" in values) || values.syncingUntil !== null) return set;
            return {
              where: async (...a: Parameters<typeof set.where>) => {
                removed = true;
                await removeMember(real, {
                  workspaceId,
                  actorId: ana.user.id,
                  target: beto.user.id,
                  at: new Date(),
                });
                return set.where(...a);
              },
            };
          },
        };
      };
    },
  });
  try {
    await syncGoogle(server.deps, conn.id);
  } finally {
    server.deps.db = real;
  }
  expect(removed).toBe(true);
  expect((await connection(workspaceId, beto.user.id)).error).toBe("reconnect");
  connected.pop();
});

test("a notice that comes during the round's last pass stays pending for the sweep", async () => {
  const { ana, workspaceId } = await team("ana-busy@gmail.test");
  await connect(ana, workspaceId);
  const conn = await connection(workspaceId, ana.user.id);
  // Every read gets a notice while it runs: each pass has one more to answer, the last one included.
  google.onList = async () => {
    await server.deps.db
      .update(schema.googleCalendarConnections)
      .set({ dirty: true })
      .where(eq(schema.googleCalendarConnections.id, conn.id));
  };
  try {
    await syncGoogle(server.deps, conn.id);
  } finally {
    google.onList = null;
  }
  expect((await connection(workspaceId, ana.user.id)).dirty).toBe(true);
});

test("a removal whose debate cleanup fails still unlinks the person's Google calendar", async () => {
  const { ana, beto, workspaceId, w } = await team("beto-seats@gmail.test");
  await connect(beto, workspaceId);
  const real = server.deps.db;
  server.deps.db = new Proxy(real, {
    get: (db, key) => {
      if (key === "select")
        return (...a: Parameters<typeof real.select>) => {
          const select = db.select(...a);
          return new Proxy(select, {
            get: (q, k) => {
              if (k === "from")
                return (table: Parameters<typeof select.from>[0]) => {
                  if (table === schema.debates) throw new Error("debates unavailable");
                  return q.from(table);
                };
              const v = Reflect.get(q, k, q);
              return typeof v === "function" ? v.bind(q) : v;
            },
          });
        };
      const v = Reflect.get(db, key, db);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  try {
    expect((await call(ana, "DELETE", `${w}/members/${beto.user.id}`)).status).toBe(500);
  } finally {
    server.deps.db = real;
  }
  await settle();
  expect(
    await server.deps.db
      .select()
      .from(schema.googleCalendarConnections)
      .where(eq(schema.googleCalendarConnections.workspaceId, workspaceId)),
  ).toEqual([]);
  connected.pop();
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
