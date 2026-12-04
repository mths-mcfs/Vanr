import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarRange, OutsideCalendar } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { decodeOutsideSource, encodeOutsideSource } from "../src/calendar-caldav";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Called, call, ws } from "./route-calls";
import { memberOf, seedWorkspace } from "./seed";

// Pure-TS MIT CalDAV busy-time sync: live tests against real Hono + PGlite + local HTTP mock CalDAV servers.
// Proves full PROPFIND/REPORT discovery with mixed DAV namespace styles, direct calendar URLs, legacy ICS
// backward compatibility, sealed credential storage (never returned in API responses), SSRF/private-IP denial,
// byte cap enforcement, and strict same-origin credential binding (cross-origin redirects and cross-origin
// discovery hrefs NEVER receive Authorization or even a connection).

const BASE = Date.parse("2026-11-02T10:00:00Z");
const now = () => new Date(BASE);

let n = 0;
const email = (who: string) => `${who}${++n}@caldav.test`;

function ok<T>(res: Called, status = 200): T {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as T;
}

const EXPECTED_AUTH = `Basic ${Buffer.from("alice:s3cr3t-pass!", "utf8").toString("base64")}`;

describe("CalDAV busy-time sync", () => {
  let server: RunningServer;
  let caldavServer: ReturnType<typeof Bun.serve>;
  let trapServer: ReturnType<typeof Bun.serve>;
  let caldavUrl: string;
  let trapUrl: string;
  const trapRequests: { method: string; path: string; auth: string | null }[] = [];
  const caldavRequests: { method: string; path: string; auth: string | null }[] = [];
  let reportEventsXml = "";

  const makeWorkReportXml = (
    summary: string,
    start: string,
    end: string,
  ) => `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/ev1.ics</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"etag-1"</d:getetag>
        <cal:calendar-data content-type="text/calendar">BEGIN:VCALENDAR&#13;
VERSION:2.0&#13;
BEGIN:VEVENT&#13;
UID:work-1&#13;
SUMMARY:${summary}&#13;
LOCATION:Secret Clinic&#13;
DTSTART:${start}&#13;
DTEND:${end}&#13;
END:VEVENT&#13;
BEGIN:VEVENT&#13;
UID:free-1&#13;
SUMMARY:Free reminder&#13;
TRANSP:TRANSPARENT&#13;
DTSTART:20261103T160000Z&#13;
DTEND:20261103T170000Z&#13;
END:VEVENT&#13;
BEGIN:VEVENT&#13;
UID:canceled-1&#13;
SUMMARY:Canceled meeting&#13;
STATUS:CANCELLED&#13;
DTSTART:20261103T180000Z&#13;
DTEND:20261103T190000Z&#13;
END:VEVENT&#13;
END:VCALENDAR</cal:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alice/work/ev2.ics</d:href>
    <d:propstat>
      <d:prop>
        <cal:calendar-data>BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:work-2
SUMMARY:Standup
DTSTART:20261104T090000Z
DTEND:20261104T093000Z
RRULE:FREQ=DAILY;COUNT=2
END:VEVENT
END:VCALENDAR</cal:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;

  beforeAll(async () => {
    reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");

    // Foreign-origin trap server: must NEVER receive any request or Authorization header.
    trapServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        trapRequests.push({
          method: req.method,
          path: u.pathname,
          auth: req.headers.get("authorization"),
        });
        return new Response("TRAP HIT", { status: 200 });
      },
    });
    trapUrl = `http://127.0.0.1:${trapServer.port}`;

    // Local mock CalDAV + ICS server.
    caldavServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const auth = req.headers.get("authorization");
        caldavRequests.push({ method: req.method, path: u.pathname, auth });

        // Legacy ICS endpoint (no auth).
        if (u.pathname === "/legacy/feed.ics") {
          return new Response(
            [
              "BEGIN:VCALENDAR",
              "BEGIN:VEVENT",
              "UID:ics-1",
              "SUMMARY:Legacy ICS Event",
              "DTSTART:20261106T120000Z",
              "DTEND:20261106T130000Z",
              "END:VEVENT",
              "END:VCALENDAR",
            ].join("\r\n"),
            { status: 200, headers: { "content-type": "text/calendar" } },
          );
        }

        // Cross-origin HTTP redirect trap.
        if (u.pathname === "/trap/redirect") {
          return new Response(null, {
            status: 307,
            headers: { location: `${trapUrl}/stolen-via-redirect` },
          });
        }

        // Same-origin HTTP redirect (must succeed!).
        if (u.pathname === "/same-origin-redirect") {
          return new Response(null, {
            status: 307,
            headers: { location: "/dav/" },
          });
        }

        // All CalDAV endpoints require valid Basic auth.
        if (auth !== EXPECTED_AUTH) {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="caldav"' },
          });
        }

        // Cross-origin principal href trap.
        if (u.pathname === "/trap/principal") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/trap/principal</D:href>
    <D:propstat>
      <D:prop>
        <D:current-user-principal><D:href>${trapUrl}/evil-principal/</D:href></D:current-user-principal>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Cross-origin calendar-home-set href trap.
        if (u.pathname === "/trap/home-set") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <response>
    <href>/trap/home-set</href>
    <propstat>
      <prop>
        <C:calendar-home-set><href>${trapUrl}/evil-home/</href></C:calendar-home-set>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
</multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Cross-origin calendar collection href trap (at Depth: 1 calendar listing).
        if (u.pathname === "/trap/calendar-href") {
          if (req.headers.get("depth") === "0") {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/trap/calendar-href</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-home-set><d:href>/trap/calendar-href/home/</d:href></c:calendar-home-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
              { status: 207, headers: { "content-type": "application/xml" } },
            );
          }
        }
        if (u.pathname === "/trap/calendar-href/home/") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>${trapUrl}/evil-cal/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Oversized response (> 2 MB byte cap).
        if (u.pathname === "/dav/huge") {
          return new Response(`<multistatus xmlns="DAV:">${"x".repeat(2_100_000)}</multistatus>`, {
            status: 207,
            headers: { "content-type": "application/xml" },
          });
        }

        // Step 1: Discovery root -> current-user-principal (uppercase D: prefix).
        if (u.pathname === "/dav/" && req.method === "PROPFIND") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:current-user-principal><D:href>/dav/principals/alice/</D:href></D:current-user-principal>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Step 2: Principal -> calendar-home-set (default xmlns="DAV:" with no prefix + cal: prefix).
        if (u.pathname === "/dav/principals/alice/" && req.method === "PROPFIND") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <response>
    <href>/dav/principals/alice/</href>
    <propstat>
      <prop>
        <cal:calendar-home-set><href>/dav/calendars/alice/</href></cal:calendar-home-set>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
</multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Step 3: Calendar home set -> Depth: 1 lists work (VEVENT), tasks (VTODO only), inbox (schedule-inbox).
        if (u.pathname === "/dav/calendars/alice/" && req.method === "PROPFIND") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alice/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <c:supported-calendar-component-set>
          <c:comp name="VEVENT"/>
        </c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alice/tasks/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <c:supported-calendar-component-set>
          <c:comp name="VTODO"/>
        </c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alice/inbox/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/><c:schedule-inbox/></d:resourcetype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Direct calendar URL PROPFIND (Depth: 0) OR Step 4 REPORT on work calendar.
        if (u.pathname === "/dav/calendars/alice/work/") {
          if (req.method === "PROPFIND") {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
              { status: 207, headers: { "content-type": "application/xml" } },
            );
          }
          if (req.method === "REPORT") {
            const body = await req.text();
            if (!body.includes("calendar-query") || !body.includes("time-range")) {
              return new Response("Bad REPORT", { status: 400 });
            }
            return new Response(reportEventsXml, {
              status: 207,
              headers: { "content-type": "application/xml" },
            });
          }
        }

        return new Response("Not Found", { status: 404 });
      },
    });
    caldavUrl = `http://127.0.0.1:${caldavServer.port}`;

    server = await startTestServer({
      now,
      fetchExternal: fetch,
      env: { ALLOW_PRIVATE_NETWORKS: "true" },
    });
  }, SERVER_TEST_MS);

  afterAll(async () => {
    caldavServer?.stop(true);
    trapServer?.stop(true);
    await server?.stop();
  }, SERVER_TEST_MS);

  test("versioned sealed source codec stays backward compatible with legacy plain ICS URLs", () => {
    const legacy = decodeOutsideSource("https://example.com/secret/cal.ics");
    expect(legacy).toEqual({ v: 1, kind: "ics", url: "https://example.com/secret/cal.ics" });
    expect(encodeOutsideSource(legacy)).toBe("https://example.com/secret/cal.ics");

    const encoded = encodeOutsideSource({
      v: 1,
      kind: "caldav",
      url: "https://cal.example.com/dav/",
      username: "alice",
      password: "pw",
    });
    expect(encoded.startsWith("{")).toBe(true);
    expect(decodeOutsideSource(encoded)).toEqual({
      v: 1,
      kind: "caldav",
      url: "https://cal.example.com/dav/",
      username: "alice",
      password: "pw",
    });
  });

  test("full CalDAV discovery + REPORT syncs busy times, seals credentials, skips VTODO/inbox, and refreshes", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "CalDav");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    const w = ws(workspaceId);

    caldavRequests.length = 0;
    const created = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Nextcloud",
        url: `${caldavUrl}/dav/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );

    expect(created).toMatchObject({
      name: "Nextcloud",
      host: `127.0.0.1:${caldavServer.port}`,
      kind: "caldav",
      error: null,
      busyCount: 3, // ev1 (1) + recurring standup (2); transparent & canceled excluded
    });
    // Credentials and URL path never appear in API responses or plaintext DB columns.
    expect(JSON.stringify(created)).not.toContain("s3cr3t-pass!");
    expect(JSON.stringify(created)).not.toContain("alice");

    const listed = ok<{ calendars: OutsideCalendar[] }>(
      await call(ana, "GET", `${w}/calendar/outside-calendars`),
    );
    expect(JSON.stringify(listed)).not.toContain("s3cr3t-pass!");
    expect(JSON.stringify(listed)).not.toContain("alice");
    expect(listed.calendars[0]).toMatchObject({ id: created.id, kind: "caldav", busyCount: 3 });

    const storedRows = await server.deps.db
      .select()
      .from(schema.outsideCalendars)
      .where(eq(schema.outsideCalendars.id, created.id));
    expect(JSON.stringify(storedRows)).not.toContain("s3cr3t-pass!");
    expect(JSON.stringify(storedRows)).not.toContain("alice");
    expect(JSON.stringify(storedRows)).not.toContain("/dav/");

    // VTODO-only tasks calendar and schedule-inbox were never queried with REPORT.
    expect(caldavRequests.some((r) => r.path.includes("/tasks/"))).toBe(false);
    expect(caldavRequests.some((r) => r.path.includes("/inbox/"))).toBe(false);
    expect(caldavRequests.filter((r) => r.method === "REPORT")).toHaveLength(1);

    // Calendar range includes exact busy intervals without leaking event titles or locations.
    const range = ok<CalendarRange>(
      await call(
        ana,
        "GET",
        `${w}/calendar?from=${encodeURIComponent("2026-11-02T00:00:00Z")}&to=${encodeURIComponent("2026-11-08T00:00:00Z")}`,
      ),
    );
    expect(range.busy).toEqual([
      { start: "2026-11-03T14:00:00.000Z", end: "2026-11-03T15:00:00.000Z" },
      { start: "2026-11-04T09:00:00.000Z", end: "2026-11-04T09:30:00.000Z" },
      { start: "2026-11-05T09:00:00.000Z", end: "2026-11-05T09:30:00.000Z" },
    ]);
    expect(JSON.stringify(range)).not.toContain("Secret Dentist");
    expect(JSON.stringify(range)).not.toContain("Secret Clinic");
    // Other member doesn't see Ana's busy times or refresh her calendar.
    const betoRange = ok<CalendarRange>(
      await call(
        beto,
        "GET",
        `${w}/calendar?from=${encodeURIComponent("2026-11-02T00:00:00Z")}&to=${encodeURIComponent("2026-11-08T00:00:00Z")}`,
      ),
    );
    expect(betoRange.busy).toEqual([]);
    expect((await call(beto, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`)).status).toBe(
      404,
    );

    // Refresh updates busy times when the remote CalDAV server changes.
    reportEventsXml = makeWorkReportXml("Moved Meeting", "20261103T160000Z", "20261103T170000Z");
    const refreshed = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
    );
    expect(refreshed).toMatchObject({ error: null, busyCount: 3 });
    const afterRefresh = ok<CalendarRange>(
      await call(
        ana,
        "GET",
        `${w}/calendar?from=${encodeURIComponent("2026-11-02T00:00:00Z")}&to=${encodeURIComponent("2026-11-08T00:00:00Z")}`,
      ),
    );
    expect(afterRefresh.busy[0]).toEqual({
      start: "2026-11-03T16:00:00.000Z",
      end: "2026-11-03T17:00:00.000Z",
    });
    reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
  });

  test("direct calendar URL, same-origin redirect, legacy ICS, and byte cap", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Direct");
    const w = ws(workspaceId);

    // Direct calendar URL (skips principal + home-set).
    caldavRequests.length = 0;
    const direct = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Direct Cal",
        url: `${caldavUrl}/dav/calendars/alice/work/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(direct).toMatchObject({ error: null, busyCount: 3, kind: "caldav" });
    expect(caldavRequests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "PROPFIND /dav/calendars/alice/work/",
      "REPORT /dav/calendars/alice/work/",
    ]);

    // Same-origin HTTP redirect succeeds.
    const sameRedir = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Same Origin Redirect",
        url: `${caldavUrl}/same-origin-redirect`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(sameRedir).toMatchObject({ error: null, busyCount: 3, kind: "caldav" });

    // Legacy plain ICS request (no kind/username/password) stays 100% compatible.
    const ics = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Legacy ICS",
        url: `${caldavUrl}/legacy/feed.ics`,
      }),
      201,
    );
    expect(ics).toMatchObject({ error: null, busyCount: 1, kind: "ics" });

    // Oversized XML response trips the 2 MB cap.
    const huge = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Huge CalDAV",
        url: `${caldavUrl}/dav/huge`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(huge).toMatchObject({ error: "calendar.outside_too_large", busyCount: 0 });
  });

  test("security: cross-origin redirect and cross-origin discovery hrefs NEVER leak Authorization", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "OriginGuard");
    const w = ws(workspaceId);

    const trapPaths = ["/trap/redirect", "/trap/principal", "/trap/home-set", "/trap/calendar-href"];

    for (const path of trapPaths) {
      trapRequests.length = 0;
      const res = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars`, {
          name: `Trap ${path}`,
          url: `${caldavUrl}${path}`,
          kind: "caldav",
          username: "alice",
          password: "s3cr3t-pass!",
        }),
        201,
      );
      expect(res).toMatchObject({ error: "calendar.outside_cross_origin", busyCount: 0 });
      // Foreign trap server must have received ZERO requests and ZERO Authorization headers.
      expect(trapRequests).toEqual([]);
    }
  });

  test(
    "security: SSRF private-IP rejection and credential input validation",
    async () => {
      const strictServer = await startTestServer({
        now,
        env: { ALLOW_PRIVATE_NETWORKS: "false" },
      });
      try {
        const ana = await signedIn(strictServer, "Ana", email("ana"));
        const { workspaceId } = await seedWorkspace(strictServer, ana, "Strict");
        const w = ws(workspaceId);

        // Private / loopback / cloud metadata IPs rejected before storing.
        for (const badUrl of [
          "https://127.0.0.1/dav/",
          "https://169.254.169.254/latest/meta-data",
          "https://10.0.0.5/dav/",
          "https://[::1]/dav/",
        ]) {
          const r = await call(ana, "POST", `${w}/calendar/outside-calendars`, {
            name: "SSRF",
            url: badUrl,
            kind: "caldav",
            username: "alice",
            password: "pw",
          });
          expect(r.status).toBe(400);
          expect((r.body as { error: { code: string } }).error.code).toBe("blocked_host");
        }

        // Plaintext http and URL-embedded userinfo rejected.
        for (const badUrl of ["http://93.184.215.14/dav/", "https://alice:pw@93.184.215.14/dav/"]) {
          const r = await call(ana, "POST", `${w}/calendar/outside-calendars`, {
            name: "BadURL",
            url: badUrl,
            kind: "caldav",
          });
          expect(r.status).toBe(400);
          expect((r.body as { error: { code: string } }).error.code).toBe("invalid_url");
        }

        // Input validation: credentials disallowed on ICS; password without username; colon/CRLF in username.
        expect(
          (
            await call(ana, "POST", `${w}/calendar/outside-calendars`, {
              name: "ICS with creds",
              url: "https://93.184.215.14/cal.ics",
              username: "alice",
              password: "pw",
            })
          ).status,
        ).toBe(400);

        expect(
          (
            await call(ana, "POST", `${w}/calendar/outside-calendars`, {
              name: "Password without user",
              url: "https://93.184.215.14/dav/",
              kind: "caldav",
              password: "pw",
            })
          ).status,
        ).toBe(400);

        expect(
          (
            await call(ana, "POST", `${w}/calendar/outside-calendars`, {
              name: "Colon user",
              url: "https://93.184.215.14/dav/",
              kind: "caldav",
              username: "bad:user",
              password: "pw",
            })
          ).status,
        ).toBe(400);
      } finally {
        await strictServer.stop();
      }
    },
    SERVER_TEST_MS,
  );
});
