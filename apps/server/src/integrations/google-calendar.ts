// Google Calendar API client: OAuth with offline access, incremental reads (`syncToken`; a 410 asks for a full
// read again), event writes and the push channel (`watch`). Only the primary calendar. The addresses are Google's
// fixed ones, so the fetch is the plain one (without the internal network guard, which is for addresses that come
// from outside). The tests swap the fetch for a simulated API.
import { z } from "zod";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/calendar/v3";
const EVENTS = `${API}/calendars/primary/events`;
const EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const GOOGLE_SCOPES = `openid email ${EVENTS_SCOPE}`;
const TIMEOUT_MS = 20_000;

/** The `syncToken` is no longer valid (410): the read starts over. */
export class GoogleGone extends Error {}
/** Google refused the refresh token: the person connects again. */
export class GoogleReconnect extends Error {}
export class GoogleError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface GoogleTokens {
  accessToken: string;
  /** Comes only when the code is exchanged (and sometimes on a refresh). */
  refreshToken?: string;
  expiresAt: Date;
}

const when = z.object({
  dateTime: z.string().optional(),
  date: z.string().optional(),
  timeZone: z.string().optional(),
});
const googleEvent = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: when.optional(),
  end: when.optional(),
  recurringEventId: z.string().optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
export type GoogleEvent = z.infer<typeof googleEvent>;
const eventPage = z.object({
  items: z.array(googleEvent).default([]),
  nextPageToken: z.string().optional(),
  nextSyncToken: z.string().optional(),
});
export type GooglePage = z.infer<typeof eventPage>;

/**
 * What goes to Google for an event here. `origin` marks the copy sent from here (the read recognizes it and
 * doesn't bring it back); null for an event that came from there and was edited here.
 */
export interface GoogleEventInput {
  summary: string;
  description: string | null;
  location: string | null;
  start: { dateTime: string } | { date: string };
  end: { dateTime: string } | { date: string };
  origin: string | null;
  /** On a copy sent from here: the entry, occurrence and link it is a copy of, so that link finds it again. */
  entry?: string | null;
}

/** Some fields of an event, changed alone: the rest stays as the calendar has it. */
export type GoogleEventFields = Partial<
  Pick<GoogleEventInput, "summary" | "description" | "location" | "start" | "end">
>;

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number(),
  id_token: z.string().optional(),
  scope: z.string().optional(),
});

export interface GoogleCalendarApi {
  authUrl(input: { state: string; redirectUri: string }): string;
  /** Exchanges the returned code for the tokens and the account's email (from the `id_token`, straight from Google). */
  exchange(input: { code: string; redirectUri: string }): Promise<Required<GoogleTokens> & { email: string }>;
  refresh(refreshToken: string): Promise<GoogleTokens>;
  /** With `timeMin`/`timeMax` (never with a `syncToken`): only the events in that span, for days the window adds. */
  list(
    token: string,
    q: { syncToken?: string | null; pageToken?: string; timeMin?: Date; timeMax?: Date },
  ): Promise<GooglePage>;
  /**
   * With `id` (base32hex, 5 to 1024 characters) the event is born with it; an id that already exists in the
   * calendar, even of a deleted event, gives `GoogleError` 409.
   */
  insert(token: string, e: GoogleEventInput, id?: string): Promise<{ id: string }>;
  patch(token: string, id: string, e: GoogleEventInput): Promise<void>;
  /** Changes only the fields given. */
  update(token: string, id: string, fields: GoogleEventFields): Promise<void>;
  /** The event with this id (a deleted one comes as `cancelled`); null when the calendar has none. */
  get(token: string, id: string): Promise<GoogleEvent | null>;
  /** Deleted there (404, 410) counts as deleted. */
  remove(token: string, id: string): Promise<void>;
  watch(
    token: string,
    w: { id: string; token: string; address: string },
  ): Promise<{ resourceId: string; expiration: Date }>;
  stop(token: string, w: { id: string; resourceId: string }): Promise<void>;
}

/** The private keys only Vanr writes on its copies: another app's `origin` or `entry` is never taken for one. */
const VANR_ORIGIN = "vanrOrigin";
const VANR_ENTRY = "vanrEntry";

/** Vanr's mark on an event read from Google, when it is one of Vanr's copies. */
export const vanrMark = (e: GoogleEvent | null | undefined) => ({
  origin: e?.extendedProperties?.private?.[VANR_ORIGIN],
  entry: e?.extendedProperties?.private?.[VANR_ENTRY],
});

/** `confirmed` also brings back an event deleted there while the one here still holds (patch). */
const body = (e: GoogleEventInput) => ({
  status: "confirmed",
  summary: e.summary,
  description: e.description ?? "",
  location: e.location ?? "",
  start: e.start,
  end: e.end,
  ...(e.origin
    ? {
        extendedProperties: {
          private: { [VANR_ORIGIN]: e.origin, ...(e.entry ? { [VANR_ENTRY]: e.entry } : {}) },
        },
      }
    : {}),
});

export function createGoogleCalendarApi(
  client: { clientId: string; clientSecret: string },
  fetchFn: typeof fetch,
  now: () => Date,
): GoogleCalendarApi {
  const call = async (url: string, init: RequestInit & { token?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("authorization", `Bearer ${init.token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return fetchFn(url, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  };
  const fail = async (res: Response, what: string) => {
    const text = await res.text().catch(() => "");
    throw new GoogleError(res.status, `${what}: ${res.status} ${text.slice(0, 200)}`);
  };
  const tokens = async (form: Record<string, string>) => {
    const res = await call(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...form }),
    });
    if (res.status === 400 || res.status === 401) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      if (err.error === "invalid_grant") throw new GoogleReconnect("The refresh token was refused");
      throw new GoogleError(res.status, `token: ${err.error ?? res.status}`);
    }
    if (!res.ok) await fail(res, "token");
    return tokenResponse.parse(await res.json());
  };
  return {
    authUrl: ({ state, redirectUri }) =>
      `${AUTH_URL}?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GOOGLE_SCOPES,
        access_type: "offline",
        // Without `consent`, a second connection of the same account comes back without a refresh_token.
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      })}`,
    async exchange({ code, redirectUri }) {
      const t = await tokens({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
      if (!t.refresh_token) throw new GoogleError(400, "token: no refresh_token");
      // The person may untick the calendar on the consent screen: a sign-in alone is not a connection.
      if (!t.scope?.split(" ").includes(EVENTS_SCOPE))
        throw new GoogleError(403, "token: calendar access not granted");
      const claims = JSON.parse(Buffer.from(t.id_token?.split(".")[1] ?? "", "base64url").toString() || "{}");
      const email = z.object({ email: z.string().min(1) }).safeParse(claims);
      if (!email.success) throw new GoogleError(400, "token: no email in id_token");
      return {
        accessToken: t.access_token,
        refreshToken: t.refresh_token,
        expiresAt: new Date(now().getTime() + t.expires_in * 1000),
        email: email.data.email,
      };
    },
    async refresh(refreshToken) {
      const t = await tokens({ grant_type: "refresh_token", refresh_token: refreshToken });
      return {
        accessToken: t.access_token,
        ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}),
        expiresAt: new Date(now().getTime() + t.expires_in * 1000),
      };
    },
    async list(token, q) {
      // `singleEvents`: a series comes as occurrences, as the calendar here keeps what comes from outside.
      const params = new URLSearchParams({ singleEvents: "true", maxResults: "250", showDeleted: "true" });
      if (q.syncToken) params.set("syncToken", q.syncToken);
      if (q.pageToken) params.set("pageToken", q.pageToken);
      if (q.timeMin) params.set("timeMin", q.timeMin.toISOString());
      if (q.timeMax) params.set("timeMax", q.timeMax.toISOString());
      const res = await call(`${EVENTS}?${params}`, { token });
      if (res.status === 410) throw new GoogleGone("The sync token expired");
      if (!res.ok) await fail(res, "events.list");
      return eventPage.parse(await res.json());
    },
    async insert(token, e, id) {
      const res = await call(EVENTS, {
        method: "POST",
        token,
        body: JSON.stringify(id ? { id, ...body(e) } : body(e)),
      });
      if (!res.ok) await fail(res, "events.insert");
      return z.object({ id: z.string() }).parse(await res.json());
    },
    async patch(token, id, e) {
      const res = await call(`${EVENTS}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        token,
        body: JSON.stringify(body(e)),
      });
      if (!res.ok) await fail(res, "events.patch");
    },
    async update(token, id, fields) {
      const res = await call(`${EVENTS}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        token,
        body: JSON.stringify(fields),
      });
      if (!res.ok) await fail(res, "events.patch");
    },
    async get(token, id) {
      const res = await call(`${EVENTS}/${encodeURIComponent(id)}`, { token });
      if (res.status === 404 || res.status === 410) return null;
      if (!res.ok) await fail(res, "events.get");
      return googleEvent.parse(await res.json());
    },
    async remove(token, id) {
      const res = await call(`${EVENTS}/${encodeURIComponent(id)}`, { method: "DELETE", token });
      if (!res.ok && res.status !== 404 && res.status !== 410) await fail(res, "events.delete");
    },
    async watch(token, w) {
      const res = await call(`${EVENTS}/watch`, {
        method: "POST",
        token,
        body: JSON.stringify({ id: w.id, type: "web_hook", address: w.address, token: w.token }),
      });
      if (!res.ok) await fail(res, "events.watch");
      const r = z.object({ resourceId: z.string(), expiration: z.coerce.number() }).parse(await res.json());
      return { resourceId: r.resourceId, expiration: new Date(r.expiration) };
    },
    async stop(token, w) {
      const res = await call(`${API}/channels/stop`, { method: "POST", token, body: JSON.stringify(w) });
      if (!res.ok && res.status !== 404) await fail(res, "channels.stop");
    },
  };
}
