// Google Calendar both ways against a Google simulated through `fetchExternal`: OAuth (code, refresh,
// `invalid_grant`), events.list with `syncToken` and pages, the 410, writes (insert, patch, delete) and the push
// channel (`watch`, `channels/stop`). The server's clock moves to expire a token and a channel without waiting.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarEvent, CalendarRange, GoogleCalendarStatus } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import { copyIdOf, GOOGLE_LIMITS, googleSweep, syncGoogle } from "../src/calendar-google";
import { removeMember } from "../src/members";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Called, call, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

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
  transparency?: string;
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
  /** Every access token given since the reset: two links of one account each keep theirs. */
  tokens = new Set<string>();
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
  /** Deletes answer 503 (an outage while the copies leave). */
  deleteFails = false;
  /** Hold the next deletes, one each, until released (a removal still on its way). */
  deleteHolds: { reached: () => void; release: Promise<void> }[] = [];
  /** Hold the next patches, one each, until released (a change still on its way). */
  patchHolds: { reached: () => void; release: Promise<void> }[] = [];
  /** Hold the answers of the next patches, already saved, one each, until released (a slow answer). */
  patchReplyHolds: { reached: () => void; release: Promise<void> }[] = [];
  /** Every patch's body, in order. */
  patches: { id: string; body: Record<string, unknown> }[] = [];
  /** Hold the next reads of one event, one each, until released (Google slow to answer). */
  getHolds: { reached: () => void; release: Promise<void> }[] = [];
  /** Runs at each code exchange (something that happens while the person is on the consent screen). */
  onExchange: (() => Promise<void>) | null = null;
  /** Runs at each list (a notice that arrives while a read is under way). */
  onList: (() => Promise<void>) | null = null;

  reset(email: string) {
    this.events.clear();
    this.tokens.clear();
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
    this.deleteFails = false;
    this.deleteHolds = [];
    this.getHolds = [];
    this.patchHolds = [];
    this.patchReplyHolds = [];
    this.patches = [];
    this.onExchange = null;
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
          await this.onExchange?.();
          this.access = `at-${++this.n}`;
          this.tokens.add(this.access);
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
        this.tokens.add(this.access);
        return json(200, { access_token: this.access, expires_in: 3600 });
      }
      if (url.origin !== "https://www.googleapis.com") return json(500, { error: `unexpected ${url.href}` });
      if (!this.tokens.has(new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? ""))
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
      if (m && method === "DELETE") {
        if (this.deleteFails) return json(503, { error: "backend" });
        const hold = this.deleteHolds.shift();
        if (hold) {
          hold.reached();
          await hold.release;
        }
      }
      if (m && method === "PATCH") {
        const hold = this.patchHolds.shift();
        if (hold) {
          hold.reached();
          await hold.release;
        }
      }
      const e = m?.[1] ? this.events.get(decodeURIComponent(m[1])) : undefined;
      if (!e) return json(404, { error: "not found" });
      if (method === "GET") {
        const hold = this.getHolds.shift();
        if (hold) {
          hold.reached();
          await hold.release;
        }
        const { seq: _, ...shown } = { ...e, ...this.events.get(e.id) };
        return json(200, shown);
      }
      if (e.status === "cancelled" && (method !== "PATCH" || this.deletedPatch === "gone"))
        return json(404, { error: "not found" });
      if (method === "PATCH") {
        this.patches.push({ id: e.id, body: JSON.parse(body) });
        this.edit(e.id, JSON.parse(body));
        const { seq: _, ...saved } = this.events.get(e.id) ?? e;
        const hold = this.patchReplyHolds.shift();
        if (hold) {
          hold.reached();
          await hold.release;
        }
        return json(200, saved);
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
  const { workspaceId, general } = await seedWorkspace(server, ana, `Agenda ${n}`);
  const beto = await memberOf(server, workspaceId, "Beto", `beto${n}@gcal.test`);
  return { ana, beto, workspaceId, general, w: ws(workspaceId) };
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

function holdNextDelete() {
  let reached = () => {};
  let release = () => {};
  const atDelete = new Promise<void>((r) => {
    reached = r;
  });
  google.deleteHolds.push({
    reached,
    release: new Promise<void>((r) => {
      release = r;
    }),
  });
  return { atDelete, release };
}

function holdNextPatch() {
  let reached = () => {};
  let release = () => {};
  const atPatch = new Promise<void>((r) => {
    reached = r;
  });
  google.patchHolds.push({
    reached,
    release: new Promise<void>((r) => {
      release = r;
    }),
  });
  return { atPatch, release };
}

/** Holds the answer of the next patch at Google, the change already saved: `atReply`, then `release`. */
function holdNextPatchReply() {
  let reached = () => {};
  let release = () => {};
  const atReply = new Promise<void>((r) => {
    reached = r;
  });
  google.patchReplyHolds.push({
    reached,
    release: new Promise<void>((r) => {
      release = r;
    }),
  });
  return { atReply, release };
}

function holdNextGet() {
  let reached = () => {};
  let release = () => {};
  const atGet = new Promise<void>((r) => {
    reached = r;
  });
  google.getHolds.push({
    reached,
    release: new Promise<void>((r) => {
      release = r;
    }),
  });
  return { atGet, release };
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

const cleanups = (workspaceId: string) =>
  server.deps.db
    .select()
    .from(schema.googleCalendarCleanups)
    .where(eq(schema.googleCalendarCleanups.workspaceId, workspaceId));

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
    expect(copy?.extendedProperties?.private?.vanrOrigin).toBeTruthy();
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

  test("disconnecting takes the copy off Google; connecting again sends a new one; a copy Google kept goes when that account links again", async () => {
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

    // Disconnecting deletes the copies sent from here; connecting again sends the copy back, under the new link's id.
    await disconnect(ana, w);
    await settle();
    expect(google.byTitle("Planning")).toEqual([]);
    await connect(ana, workspaceId);
    const [again] = google.byTitle("Planning");
    expect(again?.id).toMatch(/^[0-9a-v]{40}$/);
    expect(again?.id).not.toBe(copy?.id);
    expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });

    // Deleted there, and Google won't bring that id back: the copy goes again with an id Google gives.
    google.edit(again?.id ?? "", { status: "cancelled" });
    google.deletedPatch = "gone";
    ok(await call(ana, "POST", `${w}/calendar/google/sync`));
    const live = google.byTitle("Planning");
    expect(live).toHaveLength(1);
    expect(live[0]?.id).not.toBe(again?.id);

    // Google refuses the token when she disconnects, so that copy stays there, kept for removal. Linking that account
    // again removes it: the new link's copy is the only one, each time.
    for (let round = 0; round < 2; round++) {
      const [left] = google.byTitle("Planning");
      google.refreshFails = true;
      skew += 2 * 3_600_000;
      await disconnect(ana, w);
      await settle();
      expect(google.byTitle("Planning").map((e) => e.id)).toEqual([left?.id ?? ""]);
      google.refreshFails = false;
      await connect(ana, workspaceId);
      const now = google.byTitle("Planning");
      expect(now).toHaveLength(1);
      expect(now[0]?.id).not.toBe(left?.id);
      expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });
      expect(await cleanups(workspaceId)).toEqual([]);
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
    expect(google.live().filter((e) => e.extendedProperties?.private?.vanrOrigin)).toEqual([]);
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

describe("Google Calendar: copies, consents and stale rounds", () => {
  const entries = (workspaceId: string) =>
    server.deps.db
      .select()
      .from(schema.calendarEntries)
      .where(eq(schema.calendarEntries.workspaceId, workspaceId));
  const sync = (p: Person, w: string) => call(p, "POST", `${w}/calendar/google/sync`);
  const own = (p: Person, w: string, title: string, day = 2) =>
    createEvent(p, w, {
      title,
      start: hour(7, day),
      end: hour(8, day),
      participants: [{ type: "person", id: p.user.id }],
    });

  test("the copy's id takes the server's secret: the same ids under another secret give another id", () => {
    const id = copyIdOf("secret-one", "gcon_1", "evt_1", "");
    expect(id).toMatch(/^[0-9a-v]{40}$/);
    expect(copyIdOf("secret-one", "gcon_1", "evt_1", "")).toBe(id);
    expect(copyIdOf("secret-two", "gcon_1", "evt_1", "")).not.toBe(id);
  });

  test("attack: an event Vanr didn't make, sitting at the copy's id, is left alone and the copy goes under another id", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-planted@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    const held = holdNextInsert();
    try {
      const event = await createEvent(beto, w, {
        title: "Acquisition talk",
        description: "price is 40M",
        start: hour(15, 3),
        end: hour(16, 3),
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
      await held.atInsert;
      const planted = copyIdOf(server.deps.config.authSecret, conn.id, event.id, "");
      google.put({
        id: planted,
        summary: "Planted by someone else",
        start: { dateTime: hour(9, -700) },
        end: { dateTime: hour(10, -700) },
      });
      held.release();
      await settle();
      expect(google.events.get(planted)).toMatchObject({ summary: "Planted by someone else" });
      expect(google.events.get(planted)?.description).toBeUndefined();
      const [copy] = google.byTitle("Acquisition talk");
      expect(copy?.id).not.toBe(planted);
      const pairs = await server.deps.db
        .select()
        .from(schema.googleCalendarPairs)
        .where(eq(schema.googleCalendarPairs.connectionId, conn.id));
      expect(pairs.map((p) => p.googleId)).toEqual([copy?.id ?? ""]);
    } finally {
      held.release();
    }
  }, 60_000);

  test("reconnecting while the old copies can't leave yet: the new link doesn't take them, their late removal deletes nothing here", async () => {
    const { ana, workspaceId, w } = await team("ana-outage@gmail.test");
    await connect(ana, workspaceId);
    const gym = await own(ana, w, "Gym");
    await settle();
    const [old] = google.byTitle("Gym");
    // Google is down for deletes while she disconnects and links the same account again.
    google.deleteFails = true;
    await disconnect(ana, w);
    await settle();
    expect(await cleanups(workspaceId)).toHaveLength(1);
    await connect(ana, workspaceId);
    expect(google.byTitle("Gym")).toHaveLength(2);
    expect(await status(ana, w)).toMatchObject({ sent: 1, imported: 0 });
    // Google is back: the next round removes the old copy, and reading its removal deletes nothing here.
    google.deleteFails = false;
    ok(await sync(ana, w));
    ok(await sync(ana, w));
    expect(google.byTitle("Gym").map((e) => e.id)).not.toContain(old?.id ?? "");
    expect(google.byTitle("Gym")).toHaveLength(1);
    expect((await entries(workspaceId)).map((e) => e.id)).toContain(gym.id);
    expect(await cleanups(workspaceId)).toEqual([]);
  }, 60_000);

  test("reconnecting while the old link's removal is on its way keeps the person's own event", async () => {
    const { ana, workspaceId, w } = await team("ana-inflight@gmail.test");
    await connect(ana, workspaceId);
    const gym = await own(ana, w, "Gym");
    await settle();
    const held = holdNextDelete();
    try {
      const [old] = google.byTitle("Gym");
      await disconnect(ana, w);
      await held.atDelete;
      // Linked again while that removal waits at Google (the helper would wait for it to end), and the new link's
      // own removal of it fails for now: its first read sees the old copy still there.
      google.deleteFails = true;
      const state = (await consentUrl(ana, w)).searchParams.get("state") ?? "";
      expect((await callback(ana, `code=good-code&state=${encodeURIComponent(state)}`)).status).toBe(302);
      ok(await sync(ana, w));
      expect(google.events.get(old?.id ?? "")?.status).not.toBe("cancelled");
      const conn = await connection(workspaceId, ana.user.id);
      const pairs = await server.deps.db
        .select()
        .from(schema.googleCalendarPairs)
        .where(eq(schema.googleCalendarPairs.connectionId, conn.id));
      expect(pairs.map((p) => p.googleId)).not.toContain(old?.id ?? "");
      google.deleteFails = false;
      held.release();
      await settle();
      ok(await sync(ana, w));
      expect((await entries(workspaceId)).map((e) => e.id)).toContain(gym.id);
      expect(google.byTitle("Gym")).toHaveLength(1);
    } finally {
      held.release();
    }
  }, 60_000);

  test("two consents of one person at once: another account starts with its own pairs and cursor, and the person's event survives its full read", async () => {
    const { ana, workspaceId, w } = await team("ana-first@gmail.test");
    const gym = await own(ana, w, "Gym");
    const stateOf = async () => (await consentUrl(ana, w)).searchParams.get("state") ?? "";
    const [second, first] = [await stateOf(), await stateOf()];
    connected.push(() => disconnect(ana, w));
    // The second account's return pauses right after it read the link, inside its transaction or out of it.
    const real = server.deps.db;
    let armed = true;
    let reached = () => {};
    const atRead = new Promise<void>((r) => {
      reached = r;
    });
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    // A query on the link that, once awaited, waits at the gate after it read.
    const gated = <Q extends object>(q: Q): Q =>
      new Proxy(q, {
        get: (target, k) => {
          const v = Reflect.get(target, k, target);
          if (k === "then")
            return (ok: (rows: unknown) => unknown, ko: (err: unknown) => unknown) =>
              (v as (a: unknown, b?: unknown) => Promise<unknown>)
                .call(target, async (rows: unknown) => {
                  reached();
                  await gate;
                  return rows;
                })
                .then(ok, ko);
          if (typeof v !== "function") return v;
          return (...a: unknown[]) => {
            const r = v.apply(target, a);
            return r && typeof r === "object" && "then" in r ? gated(r) : r;
          };
        },
      });
    const pausing = <D extends object>(target: D): D =>
      new Proxy(target, {
        get: (db, key) => {
          const v = Reflect.get(db, key, db);
          if (key === "transaction")
            return (fn: (tx: unknown) => unknown, ...rest: unknown[]) =>
              (v as (...a: unknown[]) => unknown).call(db, (tx: object) => fn(pausing(tx)), ...rest);
          if (key === "select")
            return (...fields: unknown[]) => {
              const select = (v as (...a: unknown[]) => { from: (t: unknown) => object }).apply(db, fields);
              return new Proxy(select, {
                get: (sel, k) => {
                  if (k !== "from") return Reflect.get(sel, k, sel);
                  return (table: unknown) => {
                    const from = sel.from(table);
                    if (table !== schema.googleCalendarConnections || !armed) return from;
                    armed = false;
                    return gated(from);
                  };
                },
              });
            };
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
    server.deps.db = pausing(real);
    let firstDone = false;
    try {
      google.reset("ana-second@gmail.test");
      const back = callback(ana, `code=good-code&state=${encodeURIComponent(second)}`);
      await atRead;
      // The first account's return comes while the second holds its read of the link.
      google.reset("ana-first@gmail.test");
      const front = callback(ana, `code=good-code&state=${encodeURIComponent(first)}`).then((res) => {
        firstDone = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 300));
      // It decides only after the second one is written.
      expect(firstDone).toBe(false);
      open();
      expect((await back).status).toBe(302);
      expect((await front).status).toBe(302);
      await settle();
    } finally {
      open();
      server.deps.db = real;
    }
    // The fake shows the calendar of the account the link ended on; that account's read token expires.
    const conn = await connection(workspaceId, ana.user.id);
    if (conn.email !== google.email) google.reset(conn.email);
    google.gone = true;
    ok(await sync(ana, w));
    expect((await entries(workspaceId)).map((e) => e.id)).toContain(gym.id);
    const pairs = await server.deps.db
      .select()
      .from(schema.googleCalendarPairs)
      .where(eq(schema.googleCalendarPairs.connectionId, conn.id));
    const live = new Set(google.live().map((e) => e.id));
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.filter((p) => !live.has(p.googleId))).toEqual([]);
  }, 60_000);

  test("a round that lost its lease mid-page doesn't apply its stale cancellation or move the cursor", async () => {
    const { ana, workspaceId, w } = await team("ana-stalepage@gmail.test");
    await connect(ana, workspaceId);
    const gym = await own(ana, w, "Gym");
    await settle();
    const conn = await connection(workspaceId, ana.user.id);
    const [copy] = google.byTitle("Gym");
    google.edit(copy?.id ?? "", { status: "cancelled" });
    const real = server.deps.db;
    let armed = true;
    let reached = () => {};
    const atApply = new Promise<void>((r) => {
      reached = r;
    });
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    server.deps.db = new Proxy(real, {
      get: (db, key) => {
        if (key === "transaction" && armed)
          return async (...args: Parameters<typeof real.transaction>) => {
            armed = false;
            reached();
            await gate;
            return db.transaction(...args);
          };
        const v = Reflect.get(db, key, db);
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    let stale: Promise<void> = Promise.resolve();
    try {
      stale = syncGoogle(server.deps, conn.id);
      await atApply;
      // She brings the copy back on Google; past the lease, a newer round reads it and ends.
      google.edit(copy?.id ?? "", { status: "confirmed" });
      skew += 121_000;
      await syncGoogle(server.deps, conn.id);
      const cursor = (await connection(workspaceId, ana.user.id)).syncToken;
      open();
      await stale;
      expect((await connection(workspaceId, ana.user.id)).syncToken).toBe(cursor);
    } finally {
      open();
      await stale.catch(() => {});
      server.deps.db = real;
      skew = 0;
    }
    expect((await entries(workspaceId)).map((e) => e.id)).toContain(gym.id);
    expect(google.byTitle("Gym")).toHaveLength(1);
  }, 60_000);

  test("an import later shared in Vanr is a Vanr event: Google's edit and deletion don't reach it, and disconnecting keeps it", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-sharedimport@gmail.test");
    const gid = google.put({
      summary: "Lunch",
      start: { dateTime: hour(12, 2) },
      end: { dateTime: hour(13, 2) },
    });
    google.put({ summary: "Dinner", start: { dateTime: hour(19, 2) }, end: { dateTime: hour(20, 2) } });
    await connect(ana, workspaceId);
    for (const title of ["Lunch", "Dinner"]) {
      const row = (await entries(workspaceId)).find((e) => e.title === title);
      await updateEvent(ana, w, row?.id ?? "", {
        participants: [
          { type: "person", id: ana.user.id },
          { type: "person", id: beto.user.id },
        ],
      });
    }
    await settle();
    expect(await titles(beto, w)).toEqual(["Dinner", "Lunch"]);
    // Renamed on Google: the one here rules, and Vanr doesn't write over the person's own event either (A39).
    google.edit(gid, { summary: "Lunch moved" });
    ok(await sync(ana, w));
    expect(await titles(beto, w)).toEqual(["Dinner", "Lunch"]);
    expect(google.events.get(gid)?.summary).toBe("Lunch moved");
    // Deleted on Google: it stays here for both.
    google.edit(gid, { status: "cancelled" });
    ok(await sync(ana, w));
    expect(await titles(beto, w)).toEqual(["Dinner", "Lunch"]);
    // Beto leaves the dinner: it is Ana's alone again, but it stays a Vanr event. Google's rename doesn't reach it.
    const dinner = (await entries(workspaceId)).find((e) => e.title === "Dinner");
    await updateEvent(ana, w, dinner?.id ?? "", { participants: [{ type: "person", id: ana.user.id }] });
    await settle();
    const dinnerThere = google.byTitle("Dinner")[0]?.id ?? "";
    google.edit(dinnerThere, { summary: "Dinner moved" });
    ok(await sync(ana, w));
    expect(await titles(ana, w)).toEqual(["Dinner", "Lunch"]);
    // Disconnecting: the dinner, still linked as it came from Google, stays too.
    expect(await status(ana, w)).toMatchObject({ imported: 1 });
    await disconnect(ana, w);
    await settle();
    expect(await titles(beto, w)).toEqual(["Lunch"]);
    expect(await titles(ana, w)).toEqual(["Dinner", "Lunch"]);
    connected.pop();
  }, 60_000);

  test("a round that lost its lease after reading a page doesn't write back its older cursor", async () => {
    const { ana, workspaceId, w } = await team("ana-stalecursor@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    const real = server.deps.db;
    let armed = true;
    let reached = () => {};
    const atSave = new Promise<void>((r) => {
      reached = r;
    });
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    // The stale round stops right before it saves the cursor it read.
    server.deps.db = new Proxy(real, {
      get: (db, key) => {
        if (key !== "update") {
          const v = Reflect.get(db, key, db);
          return typeof v === "function" ? v.bind(db) : v;
        }
        return (table: Parameters<typeof real.update>[0]) => {
          const update = db.update(table);
          if (table !== schema.googleCalendarConnections) return update;
          return new Proxy(update, {
            get: (u, k) => {
              if (k !== "set") {
                const v = Reflect.get(u, k, u);
                return typeof v === "function" ? v.bind(u) : v;
              }
              return (values: Record<string, unknown>) => {
                const set = u.set(values as Parameters<typeof u.set>[0]);
                if (!armed || !("syncToken" in values)) return set;
                armed = false;
                return {
                  where: (...a: Parameters<typeof set.where>) => ({
                    returning: async (...r: Parameters<ReturnType<typeof set.where>["returning"]>) => {
                      reached();
                      await gate;
                      return set.where(...a).returning(...r);
                    },
                  }),
                };
              };
            },
          });
        };
      },
    });
    let stale: Promise<void> = Promise.resolve();
    try {
      stale = syncGoogle(server.deps, conn.id);
      await atSave;
      // Meanwhile something new on Google, and past the lease a newer round reads it and saves its cursor.
      google.put({ summary: "New", start: { dateTime: hour(9, 3) }, end: { dateTime: hour(10, 3) } });
      skew += 121_000;
      await syncGoogle(server.deps, conn.id);
      const cursor = (await connection(workspaceId, ana.user.id)).syncToken;
      open();
      await stale;
      expect((await connection(workspaceId, ana.user.id)).syncToken).toBe(cursor);
    } finally {
      open();
      await stale.catch(() => {});
      server.deps.db = real;
      skew = 0;
    }
    expect(await titles(ana, w)).toEqual(["New"]);
  }, 60_000);

  test("a round that lost its lease while Google answered which event holds the copy's id doesn't write its older copy", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-slowget@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    await own(ana, w, "Marker");
    await settle();
    const origin = google.byTitle("Marker")[0]?.extendedProperties?.private?.vanrOrigin ?? "";
    const insert = holdNextInsert();
    const get = holdNextGet();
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
      await insert.atInsert;
      // A copy of this link already sits at the id (a crash before its pair): the insert answers 409.
      const id = copyIdOf(server.deps.config.authSecret, conn.id, event.id, "");
      google.put({
        id,
        summary: "Review",
        start: { dateTime: hour(14, 2) },
        end: { dateTime: hour(15, 2) },
        extendedProperties: { private: { vanrOrigin: origin, vanrEntry: `${event.id}||${conn.id}` } },
      });
      insert.release();
      await get.atGet;
      // Past the lease, the rename wakes another round, which takes the copy and writes the new title.
      skew += 3 * 60_000;
      await updateEvent(beto, w, event.id, { title: "Review moved" });
      // The rename's own round or this one writes it; the stale round still waits on its GET, so no settle here.
      await syncGoogle(server.deps, conn.id);
      for (let i = 0; i < 100 && google.events.get(id)?.summary !== "Review moved"; i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(google.events.get(id)?.summary).toBe("Review moved");
      get.release();
      await settle();
      expect(google.events.get(id)?.summary).toBe("Review moved");
      expect(google.byTitle("Review")).toEqual([]);
    } finally {
      insert.release();
      get.release();
      skew = 0;
    }
  }, 60_000);

  test("a consent that ends after its person left the workspace links nothing", async () => {
    const { ana, beto, workspaceId, w } = await team("beto-leaving@gmail.test");
    const state = (await consentUrl(beto, w)).searchParams.get("state") ?? "";
    google.onExchange = async () => {
      google.onExchange = null;
      ok(await call(ana, "DELETE", `${w}/members/${beto.user.id}`), 204);
    };
    const res = await callback(beto, `code=good-code&state=${encodeURIComponent(state)}`);
    expect(res.headers.get("location")).toContain("google=failed");
    await settle();
    const rows = await server.deps.db
      .select()
      .from(schema.googleCalendarConnections)
      .where(eq(schema.googleCalendarConnections.workspaceId, workspaceId));
    expect(rows).toEqual([]);
  }, 60_000);

  test("a backfill stopped at the page cap goes on from its page next round, and its window moves once it ends", async () => {
    const { ana, workspaceId, w } = await team("ana-backfill@gmail.test");
    for (let i = 0; i < 5; i++)
      google.put({
        summary: `Far ${i}`,
        start: { dateTime: new Date(BASE + (380 + i) * DAY).toISOString() },
        end: { dateTime: new Date(BASE + (380 + i) * DAY + 3_600_000).toISOString() },
      });
    await connect(ana, workspaceId);
    const before = (await connection(workspaceId, ana.user.id)).importedUntil;
    const pages = GOOGLE_LIMITS.pages;
    try {
      GOOGLE_LIMITS.pages = 1;
      skew += 40 * DAY;
      for (let round = 0; round < 3; round++) ok(await sync(ana, w));
      const far = (await entries(workspaceId)).map((e) => e.title).filter((t) => t.startsWith("Far"));
      expect(far.sort()).toEqual(["Far 0", "Far 1", "Far 2", "Far 3", "Far 4"]);
      const after = await connection(workspaceId, ana.user.id);
      expect(after.importedUntil?.getTime() ?? 0).toBeGreaterThan(before?.getTime() ?? 0);
      expect(after).toMatchObject({ backfillTo: null, backfillToken: null });
    } finally {
      GOOGLE_LIMITS.pages = pages;
      skew = 0;
    }
  }, 60_000);

  test("the sweep: overdue calendars first, the longest waiting first, then a pending notice", async () => {
    const { workspaceId } = await team("ana-order@gmail.test");
    const at = now().getTime();
    // A notice on one tried a minute ago, a notice on one overdue by a minute, and one overdue by 45 minutes.
    const rows = [
      { id: `gcon_recent_${n}`, dirty: true, ago: 60_000 },
      { id: `gcon_dirtylate_${n}`, dirty: true, ago: 16 * 60_000 },
      { id: `gcon_late_${n}`, dirty: false, ago: 60 * 60_000 },
    ];
    for (const [i, r] of rows.entries()) {
      const p = await memberOf(server, workspaceId, `Order ${i}`, `order${i}-${n}@gcal.test`);
      const tried = new Date(at - r.ago);
      await server.deps.db.insert(schema.googleCalendarConnections).values({
        id: r.id,
        workspaceId,
        userId: p.user.id,
        email: `order${i}@gmail.test`,
        accessToken: "not sealed",
        refreshToken: "not sealed",
        tokenExpiresAt: new Date(at + DAY),
        dirty: r.dirty,
        attemptedAt: tried,
        createdAt: tried,
      });
    }
    const ids = rows.map((r) => r.id);
    const tried = async () => {
      const found = await server.deps.db
        .select()
        .from(schema.googleCalendarConnections)
        .where(inArray(schema.googleCalendarConnections.id, ids));
      return rows.filter((r) => (found.find((f) => f.id === r.id)?.attemptedAt?.getTime() ?? 0) > at - r.ago);
    };
    try {
      expect(await googleSweep(server.deps, 1)).toBe(1);
      await settle();
      expect((await tried()).map((r) => r.id)).toEqual([`gcon_late_${n}`]);
      expect(await googleSweep(server.deps, 1)).toBe(1);
      await settle();
      expect((await tried()).map((r) => r.id)).toEqual([`gcon_dirtylate_${n}`, `gcon_late_${n}`]);
    } finally {
      await server.deps.db
        .delete(schema.googleCalendarConnections)
        .where(inArray(schema.googleCalendarConnections.id, ids));
    }
  }, 60_000);

  test("an unlinking that stopped after its first step waits for a new consent: neither the sweep nor a round takes it", async () => {
    const { ana, workspaceId } = await team("ana-stuck@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    await server.deps.db
      .update(schema.googleCalendarConnections)
      .set({ error: "unlinking", syncingUntil: new Date(now().getTime() + 20 * 60_000) })
      .where(eq(schema.googleCalendarConnections.id, conn.id));
    try {
      skew += 21 * 60_000;
      await googleSweep(server.deps);
      await syncGoogle(server.deps, conn.id);
      await settle();
      expect((await connection(workspaceId, ana.user.id)).attemptedAt?.getTime()).toBe(
        conn.attemptedAt?.getTime(),
      );
    } finally {
      skew = 0;
    }
  }, 60_000);
});

describe("Google Calendar: copies nothing tracks, who rules an import, and whose changes go back", () => {
  const entries = (workspaceId: string) =>
    server.deps.db
      .select()
      .from(schema.calendarEntries)
      .where(eq(schema.calendarEntries.workspaceId, workspaceId));
  const entry = async (workspaceId: string, title: string) => {
    const row = (await entries(workspaceId)).find((e) => e.title === title);
    if (!row) throw new Error(`no event ${title}`);
    return row;
  };
  const sync = (p: Person, w: string) => call(p, "POST", `${w}/calendar/google/sync`);
  const both = (a: Person, b: Person) => [
    { type: "person", id: a.user.id },
    { type: "person", id: b.user.id },
  ];

  test("a copy sent under an id Google chose by a round that outlived its lease joins the removals: disconnecting leaves none", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-latefallback@gmail.test");
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    await createEvent(beto, w, {
      title: "Review",
      start: hour(14, 2),
      end: hour(15, 2),
      participants: both(ana, beto),
    });
    await settle();
    const [first] = google.byTitle("Review");
    // Ana deletes the copy on Google: the shared event stays here, and its copy goes again under an id Google picks.
    google.edit(first?.id ?? "", { status: "cancelled" });
    // The send at the copy's own id answers 409 at once; the one under Google's id is held past the lease.
    google.holds.push({ reached: () => {}, release: Promise.resolve() });
    const late = holdNextInsert();
    try {
      const slow = syncGoogle(server.deps, conn.id);
      await late.atInsert;
      skew += 3 * 60_000;
      await syncGoogle(server.deps, conn.id);
      expect(google.byTitle("Review")).toHaveLength(1);
      late.release();
      await slow;
      await settle();
      // The late copy lands too, and nothing pairs it: it is kept for removal.
      expect(google.byTitle("Review")).toHaveLength(2);
      expect(await cleanups(workspaceId)).toHaveLength(1);
      await disconnect(ana, w);
      await settle();
      expect(google.byTitle("Review")).toEqual([]);
      connected.pop();
    } finally {
      late.release();
      skew = 0;
    }
  }, 60_000);

  test("a copy with the person's mark that nothing tracks leaves Google: a second one of a paired event, and an earlier link's when that account links again", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-strays@gmail.test");
    await connect(ana, workspaceId);
    await createEvent(beto, w, {
      title: "Review",
      start: hour(14, 2),
      end: hour(15, 2),
      participants: both(ana, beto),
    });
    await settle();
    const [copy] = google.byTitle("Review");
    if (!copy) throw new Error("no copy");
    const stray = () =>
      google.put({
        summary: "Review",
        start: copy.start,
        end: copy.end,
        extendedProperties: copy.extendedProperties,
      });
    // A second copy of the same occurrence (a send that ended after its round lost the calendar).
    stray();
    ok(await sync(ana, w));
    await settle();
    expect(google.byTitle("Review").map((e) => e.id)).toEqual([copy.id]);
    // After disconnecting, a stray of that link lands: linking the account again takes it off.
    await disconnect(ana, w);
    connected.pop();
    await settle();
    expect(google.byTitle("Review")).toEqual([]);
    stray();
    await connect(ana, workspaceId);
    await settle();
    const left = google.byTitle("Review");
    expect(left).toHaveLength(1);
    expect(left[0]?.extendedProperties?.private?.vanrEntry).not.toBe(
      copy.extendedProperties?.private?.vanrEntry,
    );
    expect(await titles(beto, w)).toEqual(["Review"]);
  }, 60_000);

  test("an import Vanr rules stays when Google deletes it: after a replacement copy and unsharing, and with an agent invited", async () => {
    const { ana, beto, workspaceId, general, w } = await team("ana-rules@gmail.test");
    const lunchThere = google.put({
      summary: "Lunch",
      start: { dateTime: hour(12, 2) },
      end: { dateTime: hour(13, 2) },
    });
    const pitchThere = google.put({
      summary: "Pitch",
      start: { dateTime: hour(15, 2) },
      end: { dateTime: hour(16, 2) },
    });
    await connect(ana, workspaceId);
    const lunch = await entry(workspaceId, "Lunch");
    await updateEvent(ana, w, lunch.id, { participants: both(ana, beto) });
    await settle();
    // Deleted on Google: Lunch stays here, and a copy of it goes back.
    google.edit(lunchThere, { status: "cancelled" });
    ok(await sync(ana, w));
    await settle();
    const [replacement] = google.byTitle("Lunch");
    expect(replacement?.id).not.toBe(lunchThere);
    // Beto leaves it, then Ana deletes the replacement on Google: it is still a Vanr event.
    await updateEvent(ana, w, lunch.id, { participants: [{ type: "person", id: ana.user.id }] });
    await settle();
    google.edit(replacement?.id ?? "", { status: "cancelled" });
    ok(await sync(ana, w));
    await settle();
    expect(await titles(ana, w)).toContain("Lunch");
    // An agent invited shares it too: Google's deletion doesn't reach it.
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    const pitch = await entry(workspaceId, "Pitch");
    await updateEvent(ana, w, pitch.id, {
      participants: [
        { type: "person", id: ana.user.id },
        { type: "agent", id: lia.id },
      ],
    });
    await settle();
    google.edit(pitchThere, { status: "cancelled" });
    ok(await sync(ana, w));
    await settle();
    expect(await titles(ana, w)).toContain("Pitch");
  }, 60_000);

  test("A39: once an import is shared in Vanr, no change or deletion reaches its Google original, the person's own included", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-a39@gmail.test");
    const there = google.put({
      summary: "Client call",
      start: { dateTime: hour(9, 2) },
      end: { dateTime: hour(10, 2) },
    });
    const memo = google.put({
      summary: "Memo",
      start: { dateTime: hour(14, 2) },
      end: { dateTime: hour(15, 2) },
    });
    await connect(ana, workspaceId);
    // Before it is shared, her own event goes both ways: her rename reaches Google.
    const call = await entry(workspaceId, "Client call");
    await updateEvent(ana, w, call.id, { title: "Client call (draft)" });
    await settle();
    const before = google.events.get(there);
    expect(before?.summary).toBe("Client call (draft)");
    const sent = google.patches.length;
    await updateEvent(ana, w, call.id, { participants: both(ana, beto) });
    await settle();
    await updateEvent(beto, w, call.id, { title: "Moved by Beto", start: hour(14, 2), end: hour(15, 2) });
    await settle();
    await updateEvent(ana, w, call.id, {
      title: "Client call (final)",
      end: hour(16, 2),
      timezone: "Asia/Tokyo",
    });
    await settle();
    // Taking Beto off doesn't hand it back to Google either.
    await updateEvent(ana, w, call.id, { participants: [{ type: "person", id: ana.user.id }] });
    await updateEvent(ana, w, call.id, { location: "Room 2" });
    await settle();
    ok(await sync(ana, w));
    expect(google.patches.slice(sent).filter((p) => p.id === there)).toEqual([]);
    expect(google.events.get(there)).toEqual(before);
    expect(await entry(workspaceId, "Client call (final)")).toMatchObject({
      id: call.id,
      location: "Room 2",
    });
    // Deleted by Ana herself: the original stays, and a full read doesn't bring it back as a new event.
    await removeEvent(ana, w, call.id);
    await settle();
    ok(await sync(ana, w));
    expect(google.events.get(there)).toEqual(before);
    google.gone = true;
    ok(await sync(ana, w));
    await settle();
    expect(await titles(ana, w)).toEqual(["Memo"]);
    // Her own event never shared still leaves Google when she deletes it here.
    await removeEvent(ana, w, (await entry(workspaceId, "Memo")).id);
    await settle();
    expect(google.events.get(memo)?.status).toBe("cancelled");
  }, 60_000);

  test("the free-time search doesn't trust a first Google read that still has pages left", async () => {
    const { ana, workspaceId, general, w } = await team("ana-firstread@gmail.test");
    google.put({ summary: "Far 1", start: { dateTime: hour(9, 5) }, end: { dateTime: hour(10, 5) } });
    google.put({ summary: "Far 2", start: { dateTime: hour(11, 5) }, end: { dateTime: hour(12, 5) } });
    // On the second page: a meeting over today's first free half hour.
    google.put({ summary: "Board", start: { dateTime: hour(12, 0) }, end: { dateTime: hour(14, 0) } });
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
    const pages = GOOGLE_LIMITS.pages;
    try {
      GOOGLE_LIMITS.pages = 1;
      await connect(ana, workspaceId);
      expect(await titles(ana, w)).toEqual(["Far 1", "Far 2"]);
      const blind = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
      expect(blind.content).toContain("hasn't been read in full");
      ok(await sync(ana, w));
      const seen = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
      expect(seen.content.split("\n")[0]).toContain("(2026-11-02T14:00:00.000Z)");
      // An incremental read stopped at the page cap: the meeting on its next page isn't known yet either.
      google.put({ summary: "Far 3", start: { dateTime: hour(9, 6) }, end: { dateTime: hour(10, 6) } });
      google.put({ summary: "Far 4", start: { dateTime: hour(11, 6) }, end: { dateTime: hour(12, 6) } });
      google.put({ summary: "Review", start: { dateTime: hour(14, 0) }, end: { dateTime: hour(16, 0) } });
      ok(await sync(ana, w));
      expect(await titles(ana, w)).not.toContain("Review");
      const capped = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
      expect(capped.content).toContain("hasn't been read in full");
      ok(await sync(ana, w));
      const after = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
      expect(after.content.split("\n")[0]).toContain("(2026-11-02T16:00:00.000Z)");
    } finally {
      GOOGLE_LIMITS.pages = pages;
    }
  }, 60_000);

  test("the same Google account linked in two workspaces: one's copies don't come into the other", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-twice@gmail.test");
    const { workspaceId: other } = await seedWorkspace(server, ana, "Elsewhere");
    await connect(ana, workspaceId);
    await connect(ana, other);
    // Another app's own marks are ordinary events, whatever their shape: they come in.
    google.put({
      summary: "Client follow-up",
      start: { dateTime: hour(10, 3) },
      end: { dateTime: hour(11, 3) },
      extendedProperties: { private: { origin: "crm" } },
    });
    google.put({
      summary: "Booking",
      start: { dateTime: hour(11, 3) },
      end: { dateTime: hour(12, 3) },
      extendedProperties: { private: { origin: "0123456789abcdef0123456789abcdef", entry: "a|b|c" } },
    });
    await createEvent(beto, w, {
      title: "Acquisition talk",
      description: "price is 40M",
      start: hour(15, 3),
      end: hour(16, 3),
      participants: both(ana, beto),
    });
    await settle();
    expect(google.byTitle("Acquisition talk")).toHaveLength(1);
    ok(await sync(ana, ws(other)));
    ok(await sync(ana, w));
    await settle();
    expect(await titles(ana, ws(other))).toEqual(["Booking", "Client follow-up"]);
    expect(google.byTitle("Acquisition talk")).toHaveLength(1);
  }, 60_000);

  test("A39: an import shared and then deleted while a round is under way keeps its Google original", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-a39race@gmail.test");
    // Further ahead than the copies' window: the round meets it only in its pairs, read before the share.
    const there = google.put({
      summary: "Offsite",
      start: { dateTime: hour(9, 200) },
      end: { dateTime: hour(10, 200) },
    });
    await connect(ana, workspaceId);
    const notes = await createEvent(ana, w, {
      title: "Notes",
      start: hour(14, 2),
      end: hour(15, 2),
      participants: [{ type: "person", id: ana.user.id }],
    });
    await settle();
    const offsite = await entry(workspaceId, "Offsite");
    // The round holds on its copy patch, after it read the pairs; meanwhile Ana shares the import, then deletes it.
    const held = holdNextPatch();
    try {
      await updateEvent(ana, w, notes.id, { title: "Notes (final)" });
      await held.atPatch;
      await updateEvent(ana, w, offsite.id, { participants: both(ana, beto) });
      await removeEvent(ana, w, offsite.id);
    } finally {
      held.release();
    }
    await settle();
    ok(await sync(ana, w));
    expect(google.events.get(there)?.status).not.toBe("cancelled");
    expect(google.events.get(there)?.summary).toBe("Offsite");
  }, 60_000);

  test("Google busy times follow Google: what Google saved after Vanr's write, an all-day event's own zone, and Free", async () => {
    const { ana, workspaceId, w } = await team("ana-busyfollow@gmail.test");
    await server.deps.db
      .update(schema.members)
      .set({ timezone: "America/Sao_Paulo" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, ana.user.id)));
    const board = google.put({
      summary: "Board",
      start: { dateTime: hour(12, 1) },
      end: { dateTime: hour(14, 1) },
    });
    const trip = google.put({
      summary: "Trip",
      start: { date: "2026-11-04", timeZone: "Asia/Tokyo" },
      end: { date: "2026-11-05", timeZone: "Asia/Tokyo" },
    });
    google.put({
      summary: "Focus",
      transparency: "transparent",
      start: { dateTime: hour(9, 1) },
      end: { dateTime: hour(10, 1) },
    });
    const gym = google.put({
      summary: "Gym",
      start: { dateTime: hour(18, 1) },
      end: { dateTime: hour(19, 1) },
    });
    await connect(ana, workspaceId);
    const busy = async () =>
      Object.fromEntries(
        (
          await server.deps.db
            .select()
            .from(schema.googleCalendarBusyTimes)
            .where(eq(schema.googleCalendarBusyTimes.workspaceId, workspaceId))
        ).map((r) => [r.googleId, [r.start.toISOString(), r.end.toISOString()]]),
      );
    expect(await busy()).toEqual({
      [board]: [hour(12, 1), hour(14, 1)],
      [trip]: ["2026-11-03T15:00:00.000Z", "2026-11-04T15:00:00.000Z"],
      [gym]: [hour(18, 1), hour(19, 1)],
    });
    // Ana stretches her own event here: once the sync is done, its busy time is the one Google saved.
    await updateEvent(ana, w, (await entry(workspaceId, "Board")).id, { end: hour(18, 1) });
    await settle();
    expect((await busy())[board]).toEqual([hour(12, 1), hour(18, 1)]);
    // Marked Free in Google: it stops blocking time.
    google.edit(gym, { transparency: "transparent" });
    ok(await sync(ana, w));
    expect(Object.keys(await busy()).sort()).toEqual([board, trip].sort());
  }, 60_000);

  const marks = async (entryId: string) => {
    const [pair] = await server.deps.db
      .select({ frozen: schema.googleCalendarPairs.frozen, free: schema.googleCalendarPairs.free })
      .from(schema.googleCalendarPairs)
      .where(
        and(eq(schema.googleCalendarPairs.entryId, entryId), eq(schema.googleCalendarPairs.origin, "google")),
      );
    const [row] = await server.deps.db
      .select({ ruledHere: schema.calendarEntries.ruledHere })
      .from(schema.calendarEntries)
      .where(eq(schema.calendarEntries.id, entryId));
    return { ...pair, ...row };
  };

  test("A39: a round waiting on another write doesn't PATCH an import its person shared meanwhile", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-a39wait@gmail.test");
    const there = google.put({
      summary: "Client meeting",
      start: { dateTime: hour(14, 2) },
      end: { dateTime: hour(15, 2) },
    });
    await connect(ana, workspaceId);
    const notes = await createEvent(ana, w, {
      title: "Notes",
      start: hour(9, 2),
      end: hour(10, 2),
      participants: [{ type: "person", id: ana.user.id }],
    });
    await settle();
    const [copy] = google.byTitle("Notes");
    const meeting = await entry(workspaceId, "Client meeting");
    // Changes the next round will send, written straight to the events (no round starts for them): the copy's first.
    for (const [id, title] of [
      [notes.id, "Notes (final)"],
      [meeting.id, "Owner edit waiting to sync"],
    ])
      await server.deps.db
        .update(schema.calendarEntries)
        .set({ title })
        .where(eq(schema.calendarEntries.id, id ?? ""));
    const sent = google.patches.length;
    const held = holdNextPatch();
    let round: Promise<void> = Promise.resolve();
    try {
      round = syncGoogle(server.deps, (await connection(workspaceId, ana.user.id)).id);
      await held.atPatch;
      await updateEvent(ana, w, meeting.id, { participants: both(ana, beto) });
      expect(await marks(meeting.id)).toMatchObject({ frozen: true, ruledHere: true });
      expect(google.patches.slice(sent)).toEqual([]);
    } finally {
      held.release();
    }
    await round;
    await settle();
    ok(await sync(ana, w));
    expect(google.patches.slice(sent).map((p) => p.id)).toEqual([copy?.id ?? "no copy"]);
    expect(google.events.get(there)?.summary).toBe("Client meeting");
  }, 60_000);

  test("renaming a tentative import of the person's own keeps it tentative in Google; a copy still goes confirmed", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-tentative@gmail.test");
    const there = google.put({
      summary: "Maybe lunch",
      status: "tentative",
      start: { dateTime: hour(12, 2) },
      end: { dateTime: hour(13, 2) },
    });
    await connect(ana, workspaceId);
    await updateEvent(ana, w, (await entry(workspaceId, "Maybe lunch")).id, { title: "Maybe lunch (Fri)" });
    await settle();
    expect(google.events.get(there)).toMatchObject({ summary: "Maybe lunch (Fri)", status: "tentative" });
    const review = await createEvent(beto, w, {
      title: "Review",
      start: hour(15, 2),
      end: hour(16, 2),
      participants: both(ana, beto),
    });
    await settle();
    await updateEvent(beto, w, review.id, { title: "Review moved" });
    await settle();
    const [copy] = google.byTitle("Review moved");
    expect(google.patches.filter((p) => p.id === copy?.id).at(-1)?.body.status).toBe("confirmed");
  }, 60_000);

  test("A39: a repeat freezes an import for good, like sharing it with a teammate, an agent, the workspace or only from one occurrence on", async () => {
    const { ana, beto, workspaceId, general, w } = await team("ana-e32@gmail.test");
    const there = google.put({
      summary: "Client meeting",
      start: { dateTime: hour(14, 2) },
      end: { dateTime: hour(15, 2) },
    });
    const callThere = google.put({
      summary: "Client call",
      description: "with ACME",
      start: { dateTime: hour(16, 2) },
      end: { dateTime: hour(17, 2) },
    });
    for (const [summary, h] of [
      ["Team", 9],
      ["Bot", 10],
      ["All", 11],
    ] as const)
      google.put({ summary, start: { dateTime: hour(h, 3) }, end: { dateTime: hour(h + 1, 3) } });
    await connect(ana, workspaceId);
    const sent = google.patches.length;
    const meeting = await entry(workspaceId, "Client meeting");
    await updateEvent(ana, w, meeting.id, { rule: { freq: "daily", count: 3, timezone: "UTC" } });
    expect(await marks(meeting.id)).toMatchObject({ frozen: true, ruledHere: true });
    await updateEvent(ana, w, meeting.id, { rule: null });
    await updateEvent(ana, w, meeting.id, { title: "Client meeting (moved)" });
    await settle();
    ok(await sync(ana, w));
    expect(await marks(meeting.id)).toMatchObject({ frozen: true, ruledHere: true });
    // Shared only from its second occurrence on: the part shared and the rest of the series stay off the original.
    const call = await entry(workspaceId, "Client call");
    await updateEvent(ana, w, call.id, { rule: { freq: "daily", count: 5, timezone: "UTC" } });
    const later = await updateEvent(ana, w, call.id, {
      participants: both(ana, beto),
      scope: "following",
      instanceStart: hour(16, 3),
    });
    expect(await marks(call.id)).toMatchObject({ frozen: true, ruledHere: true });
    await updateEvent(ana, w, later.id, { title: "Call renamed", description: "notes", scope: "all" });
    await removeEvent(ana, w, later.id);
    await settle();
    ok(await sync(ana, w));
    expect(google.events.get(there)?.summary).toBe("Client meeting");
    expect(google.events.get(callThere)).toMatchObject({ summary: "Client call", description: "with ACME" });
    expect(google.events.get(callThere)?.status).not.toBe("cancelled");
    expect(google.patches.slice(sent).filter((p) => p.id === there || p.id === callThere)).toEqual([]);
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    for (const [title, participants] of [
      ["Team", both(ana, beto)],
      [
        "Bot",
        [
          { type: "person", id: ana.user.id },
          { type: "agent", id: lia.id },
        ],
      ],
      ["All", []],
    ] as const) {
      const row = await entry(workspaceId, title);
      await updateEvent(ana, w, row.id, { participants });
      expect(await marks(row.id)).toMatchObject({ frozen: true, ruledHere: true });
    }
  }, 60_000);

  test("E32: an event marked Free in Google shows here but the time search leaves its time free, until Google marks it busy", async () => {
    const { ana, workspaceId, general, w } = await team("ana-freeimport@gmail.test");
    const focus = google.put({
      summary: "Focus (Free)",
      transparency: "transparent",
      start: { dateTime: hour(12, 0) },
      end: { dateTime: hour(14, 0) },
    });
    await connect(ana, workspaceId);
    expect(await titles(ana, w)).toEqual(["Focus (Free)"]);
    const row = await entry(workspaceId, "Focus (Free)");
    expect(await marks(row.id)).toMatchObject({ free: true });
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
    const free = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
    expect(free.content.split("\n")[0]).toContain("(2026-11-02T12:30:00.000Z)");
    google.edit(focus, { transparency: "opaque" });
    ok(await sync(ana, w));
    expect(await marks(row.id)).toMatchObject({ free: false });
    const busy = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
    expect(busy.content.split("\n")[0]).toContain("(2026-11-02T14:00:00.000Z)");
  }, 60_000);

  test("an import Google marked Free after the round's read is free in the time search once Vanr's patch returns", async () => {
    const { ana, workspaceId, general, w } = await team("ana-freepatch@gmail.test");
    const board = google.put({
      summary: "Board",
      start: { dateTime: hour(12, 0) },
      end: { dateTime: hour(14, 0) },
    });
    await connect(ana, workspaceId);
    const row = await entry(workspaceId, "Board");
    expect(await marks(row.id)).toMatchObject({ free: false });
    const held = holdNextPatch();
    try {
      await updateEvent(ana, w, row.id, { title: "Board (agenda)" });
      await held.atPatch;
      google.edit(board, { transparency: "transparent" });
    } finally {
      held.release();
    }
    await settle();
    expect(google.events.get(board)).toMatchObject({
      summary: "Board (agenda)",
      transparency: "transparent",
    });
    expect(await marks(row.id)).toMatchObject({ free: true });
    const busy = await server.deps.db
      .select()
      .from(schema.googleCalendarBusyTimes)
      .where(eq(schema.googleCalendarBusyTimes.workspaceId, workspaceId));
    expect(busy).toHaveLength(0);
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
    const free = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
    expect(free.content.split("\n")[0]).toContain("(2026-11-02T12:30:00.000Z)");
  }, 60_000);

  test("a round that lost its lease while Google answered its import patch writes neither the Free mark nor the busy time", async () => {
    const { ana, workspaceId, w } = await team("ana-freelease@gmail.test");
    const board = google.put({
      summary: "Board",
      start: { dateTime: hour(12, 0) },
      end: { dateTime: hour(14, 0) },
    });
    await connect(ana, workspaceId);
    const conn = await connection(workspaceId, ana.user.id);
    const row = await entry(workspaceId, "Board");
    const busy = () =>
      server.deps.db
        .select()
        .from(schema.googleCalendarBusyTimes)
        .where(eq(schema.googleCalendarBusyTimes.workspaceId, workspaceId));
    const slow = holdNextPatchReply();
    try {
      // Google saves the rename while the event is busy, and its answer is slow.
      await updateEvent(ana, w, row.id, { title: "Board (agenda)" });
      await slow.atReply;
      // Meanwhile the person marks it Free in Google, and past the lease another round reads that.
      google.edit(board, { transparency: "transparent" });
      skew += 3 * 60_000;
      await syncGoogle(server.deps, conn.id);
      expect(await marks(row.id)).toMatchObject({ free: true });
      expect(await busy()).toHaveLength(0);
    } finally {
      slow.release();
      skew = 0;
    }
    await settle();
    expect(await marks(row.id)).toMatchObject({ free: true });
    expect(await busy()).toHaveLength(0);
  }, 60_000);

  test("the time search counts Google busy time no event here shows: an import a teammate deleted, and a copy from another workspace", async () => {
    const { ana, beto, workspaceId, general, w } = await team("ana-busy@gmail.test");
    const board = google.put({
      summary: "Board",
      start: { dateTime: hour(12, 0) },
      end: { dateTime: hour(14, 0) },
    });
    await connect(ana, workspaceId);
    const row = await entry(workspaceId, "Board");
    await updateEvent(ana, w, row.id, { participants: both(ana, beto) });
    await settle();
    await removeEvent(beto, w, row.id);
    await settle();
    google.gone = true;
    ok(await sync(ana, w));
    expect(google.events.get(board)?.status).not.toBe("cancelled");
    expect(await titles(ana, w)).toEqual([]);
    const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
    const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
    const here = await run.call("find_available_time", { durationMinutes: 30, days: 1 });
    expect(here.content.split("\n")[0]).toContain("(2026-11-02T14:00:00.000Z)");
    // The same account linked in another workspace: the meeting's details stay out, its time doesn't.
    const { workspaceId: other, general: otherGeneral } = await seedWorkspace(server, ana, "Elsewhere");
    google.edit(board, { status: "cancelled" });
    await createEvent(beto, w, {
      title: "Offsite",
      start: hour(12, 0),
      end: hour(14, 0),
      participants: both(ana, beto),
    });
    await settle();
    expect(google.byTitle("Offsite")).toHaveLength(1);
    await connect(ana, other);
    expect(await titles(ana, ws(other))).toEqual([]);
    const lia2 = await seedAgent(server, other, ana, { channels: [otherGeneral] });
    const run2 = await toolRun(server, {
      workspaceId: other,
      agent: lia2,
      channelId: otherGeneral,
      asker: ana,
    });
    const elsewhere = await run2.call("find_available_time", { durationMinutes: 30, days: 1 });
    expect(elsewhere.content.split("\n")[0]).toContain("(2026-11-02T14:00:00.000Z)");
  }, 60_000);

  test("a copy change on its way while the person disconnects doesn't bring the removed copy back for good", async () => {
    const { ana, beto, workspaceId, w } = await team("ana-patchunlink@gmail.test");
    await connect(ana, workspaceId);
    const event = await createEvent(beto, w, {
      title: "Review",
      start: hour(14, 2),
      end: hour(15, 2),
      participants: both(ana, beto),
    });
    await settle();
    const [copy] = google.byTitle("Review");
    const held = holdNextPatch();
    const until = async (done: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 50));
    };
    try {
      await updateEvent(beto, w, event.id, { title: "Review moved" });
      await held.atPatch;
      // Ana disconnects while the rename is on its way: the copy is removed and its record goes.
      await disconnect(ana, w);
      connected.pop();
      await until(
        async () =>
          google.events.get(copy?.id ?? "")?.status === "cancelled" &&
          (await cleanups(workspaceId)).length === 0,
      );
      expect(google.events.get(copy?.id ?? "")?.status).toBe("cancelled");
    } finally {
      held.release();
    }
    await settle();
    expect(google.live().filter((e) => e.extendedProperties?.private?.vanrOrigin)).toEqual([]);
  }, 60_000);
});
