import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarRange, OutsideCalendar } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { decodeOutsideSource, encodeOutsideSource, fetchCalDavBusy } from "../src/calendar-caldav";
import { unreadOutside } from "../src/calendar-ics";
import type { AppDeps } from "../src/context";
import { guardedFetch } from "../src/integrations/net";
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
  let multiHomeOneOverride: string | null = null;
  const fetchDav = (path: string) =>
    fetchCalDavBusy(
      server.deps,
      { v: 1, kind: "caldav", url: `${caldavUrl}${path}`, username: "alice", password: "s3cr3t-pass!" },
      {
        range: { from: new Date(BASE), to: new Date(BASE + 7 * 86_400_000) },
        timezone: "UTC",
        maxBytes: 2_000_000,
        timeoutMs: 15_000,
        busyMax: 2000,
      },
    );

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

        // Non-multistatus XML response (must reject with outside_not_caldav).
        if (u.pathname === "/dav/not-caldav") {
          return new Response(`<html><body>Not a CalDAV server</body></html>`, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        // S2: Depth 1 home listing with HTTP 500 on child resourcetype.
        if (u.pathname === "/dav/broken-home/" && req.method === "PROPFIND") {
          const depth = req.headers.get("depth");
          const body =
            depth === "0"
              ? `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/broken-home/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/dav/broken-home/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
              : `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/broken-home/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/broken-home/child/</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 500 Internal Server Error</d:status></d:propstat></d:response></d:multistatus>`;
          return new Response(`<?xml version="1.0" encoding="utf-8"?>${body}`, {
            status: 207,
            headers: { "content-type": "application/xml" },
          });
        }

        // S3: Multiple calendar-home-set hrefs (two same-origin homes; also one with foreign second home).
        if (u.pathname === "/dav/multi-home/" && req.method === "PROPFIND") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/multi-home/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/dav/multi-home/one/</d:href><d:href>/dav/multi-home/two/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        if (u.pathname === "/dav/multi-home-trap/" && req.method === "PROPFIND") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/multi-home-trap/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/dav/multi-home/one/</d:href><d:href>${trapUrl}/evil-home/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        const multiHome = /^\/dav\/multi-home\/(one|two)\/$/.exec(u.pathname);
        if (multiHome && req.method === "PROPFIND") {
          const which = multiHome[1];
          const body =
            which === "one" && multiHomeOneOverride !== null
              ? multiHomeOneOverride
              : `<d:response><d:href>/dav/multi-home/${which}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/multi-home/${which}/cal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        const multiCal = /^\/dav\/multi-home\/(one|two)\/cal\/$/.exec(u.pathname);
        if (multiCal && req.method === "REPORT") {
          const day = multiCal[1] === "one" ? "03" : "04";
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${u.pathname}e.ics</d:href><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:mh-${day}\r\nDTSTART:202611${day}T100000Z\r\nDTEND:202611${day}T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // S8: Nested calendar under ordinary collection, cyclic collections, depth/count caps, cross-origin subfolder.
        if (req.method === "PROPFIND") {
          const ms = (inner: string) =>
            new Response(
              `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${inner}</d:multistatus>`,
              { status: 207, headers: { "content-type": "application/xml" } },
            );
          const colRow = (href: string, extra = "") =>
            `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/>${extra}</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          const homeRow = (href: string) =>
            `<d:response><d:href>${href}</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>${href}</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          if (u.pathname === "/dav/nested/")
            return ms(
              req.headers.get("depth") === "0"
                ? homeRow("/dav/nested/")
                : `${colRow("/dav/nested/")}${colRow("/dav/nested/team/")}`,
            );
          if (u.pathname === "/dav/nested/team/")
            return ms(`${colRow("/dav/nested/team/")}${colRow("/dav/nested/team/cal/", "<c:calendar/>")}`);
          if (u.pathname === "/dav/cycle/")
            return ms(
              req.headers.get("depth") === "0"
                ? homeRow("/dav/cycle/")
                : `${colRow("/dav/cycle/")}${colRow("/dav/cycle/a/")}`,
            );
          if (u.pathname === "/dav/cycle/a/")
            return ms(`${colRow("/dav/cycle/a/")}${colRow("/dav/cycle/")}${colRow("/dav/cycle/b/")}`);
          if (u.pathname === "/dav/cycle/b/")
            return ms(
              `${colRow("/dav/cycle/b/")}${colRow("/dav/cycle/a/")}${colRow("/dav/nested/team/cal/", "<c:calendar/>")}`,
            );
          const deepMatch = /^\/dav\/deep\/(\d+)\/$/.exec(u.pathname);
          if (deepMatch) {
            const d = Number(deepMatch[1]);
            return ms(
              d === 0 && req.headers.get("depth") === "0"
                ? homeRow("/dav/deep/0/")
                : `${colRow(`/dav/deep/${d}/`)}${colRow(`/dav/deep/${d + 1}/`)}`,
            );
          }
          if (u.pathname === "/dav/wide/")
            return ms(
              req.headers.get("depth") === "0"
                ? homeRow("/dav/wide/")
                : `${colRow("/dav/wide/")}${Array.from({ length: 30 }, (_, i) => colRow(`/dav/wide/f-${i + 1}/`)).join("")}`,
            );
          if (u.pathname === "/dav/nested-trap/")
            return ms(
              req.headers.get("depth") === "0"
                ? homeRow("/dav/nested-trap/")
                : `${colRow("/dav/nested-trap/")}${colRow(`${trapUrl}/evil-sub/`)}`,
            );
          if (u.pathname === "/dav/pct/") return ms(homeRow("/dav/jo%c3%a3o/"));
          if (/^\/dav\/jo%c3%a3o\/$/i.test(u.pathname))
            return ms(`${colRow("/dav/jo%C3%A3o/")}${colRow("/dav/jo%C3%A3o/cal/", "<c:calendar/>")}`);
          if (u.pathname === "/dav/pct-tilde/") return ms(homeRow("/dav/%7Ealice/"));
          if (/^\/dav\/(%7e|~)alice\/$/i.test(u.pathname))
            return ms(`${colRow("/dav/~alice/")}${colRow("/dav/jo%C3%A3o/cal/", "<c:calendar/>")}`);
          if (u.pathname === "/dav/pct-alpha/") return ms(homeRow("/dav/%61lice/"));
          if (/^\/dav\/(%61|a)lice\/$/i.test(u.pathname))
            return ms(`${colRow("/dav/alice/")}${colRow("/dav/jo%C3%A3o/cal/", "<c:calendar/>")}`);
          if (u.pathname === "/dav/pct-slash-ok/") return ms(homeRow("/dav/team%2Fops/"));
          if (/^\/dav\/team%2fops\/$/i.test(u.pathname))
            return ms(`${colRow("/dav/team%2fops/")}${colRow("/dav/jo%C3%A3o/cal/", "<c:calendar/>")}`);
          if (u.pathname === "/dav/pct-slash-bad/") return ms(homeRow("/dav/team%2Fbad/"));
          if (/^\/dav\/team%2fbad\/$/i.test(u.pathname))
            return ms(`${colRow("/dav/team/bad/")}${colRow("/dav/jo%C3%A3o/cal/", "<c:calendar/>")}`);
        }
        if (/^\/dav\/jo%c3%a3o\/cal\/$/i.test(u.pathname) && req.method === "REPORT") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/jo%C3%A3o/cal/e.ics</d:href><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:pct-1\r\nDTSTART:20261105T120000Z\r\nDTEND:20261105T130000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        if (u.pathname === "/dav/nested/team/cal/" && req.method === "REPORT") {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/nested/team/cal/e.ics</d:href><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:nested-1\r\nDTSTART:20261105T100000Z\r\nDTEND:20261105T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }

        // Calendar count cap tests: /dav/many/20/ (20 VEVENT + 1 VTODO) and /dav/many/21/ (21 VEVENT).
        const manyMatch = /^\/dav\/many\/(20|21)\/$/.exec(u.pathname);
        if (manyMatch && req.method === "PROPFIND") {
          const total = Number(manyMatch[1]);
          if (req.headers.get("depth") === "0") {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>${u.pathname}</d:href>
    <d:propstat>
      <d:prop><c:calendar-home-set><d:href>${u.pathname}</d:href></c:calendar-home-set></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
              { status: 207, headers: { "content-type": "application/xml" } },
            );
          }
          const selfItem = `
  <d:response>
    <d:href>${u.pathname}</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`;
          const items = Array.from(
            { length: total },
            (_, i) => `
  <d:response>
    <d:href>/dav/many/cal-${i + 1}/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`,
          ).join("");
          const vtodoExtra = `
  <d:response>
    <d:href>/dav/many/tasks-only/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`;
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${selfItem}${items}${vtodoExtra}</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        const manyCalMatch = /^\/dav\/many\/cal-(\d+)\/$/.exec(u.pathname);
        if (manyCalMatch && req.method === "REPORT") {
          const idx = Number(manyCalMatch[1]);
          const day = String(3 + Math.floor((idx - 1) / 4)).padStart(2, "0");
          const hour = String(8 + ((idx - 1) % 4) * 2).padStart(2, "0");
          const endHour = String(9 + ((idx - 1) % 4) * 2).padStart(2, "0");
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>${u.pathname}ev.ics</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-data>BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:many-${idx}
DTSTART:202611${day}T${hour}0000Z
DTEND:202611${day}T${endHour}0000Z
END:VEVENT
END:VCALENDAR</c:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          );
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

  test("regression: empty multistatus clears busy times while non-multistatus XML still fails", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "EmptyMultistatus");
    const w = ws(workspaceId);

    const created = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Clearable Cal",
        url: `${caldavUrl}/dav/calendars/alice/work/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(created).toMatchObject({ error: null, busyCount: 3 });

    try {
      // Self-closing namespaced empty multistatus clears busy times.
      reportEventsXml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"/>`;
      const clearedNs = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(clearedNs).toMatchObject({ error: null, busyCount: 0 });

      // Restore events, then clear with bare `<multistatus/>` (parsed as `doc.multistatus === ""`).
      reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
      expect(
        ok<OutsideCalendar>(await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`)),
      ).toMatchObject({ error: null, busyCount: 3 });

      reportEventsXml = `<multistatus/>`;
      const clearedBare = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(clearedBare).toMatchObject({ error: null, busyCount: 0 });
      expect(
        await unreadOutside(server.deps, workspaceId, [ana.user.id], new Date(BASE + 7 * 86_400_000)),
      ).toEqual([]);

      // S1: Restore events, then truncated XML must NOT clear busy times.
      reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
      expect(
        ok<OutsideCalendar>(await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`)),
      ).toMatchObject({ error: null, busyCount: 3 });

      reportEventsXml = `<d:multistatus xmlns:d="DAV:">`;
      const truncated = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(truncated).toMatchObject({ error: "calendar.outside_not_caldav", busyCount: 3 });
    } finally {
      reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
    }

    // Non-multistatus XML/HTML still fails with calendar.outside_not_caldav.
    const badXml = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Not CalDAV",
        url: `${caldavUrl}/dav/not-caldav`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(badXml).toMatchObject({ error: "calendar.outside_not_caldav", busyCount: 0 });
  });

  test("regression: MAX_DISCOVERED_CALENDARS accepts 20 eligible collections and rejects 21 as outside_too_complex", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "CapCheck");
    const w = ws(workspaceId);

    const exactly20 = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Twenty Cals",
        url: `${caldavUrl}/dav/many/20/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(exactly20).toMatchObject({ error: null, busyCount: 20 });

    const twentyOne = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "TwentyOne Cals",
        url: `${caldavUrl}/dav/many/21/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(twentyOne).toMatchObject({ error: "calendar.outside_too_complex", busyCount: 0 });
  });

  test("regression: HTTP 207 partial REPORT failures fail sync instead of silently skipping events", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Partial207");
    const w = ws(workspaceId);

    const created = ok<OutsideCalendar>(
      await call(ana, "POST", `${w}/calendar/outside-calendars`, {
        name: "Partial Report Cal",
        url: `${caldavUrl}/dav/calendars/alice/work/`,
        kind: "caldav",
        username: "alice",
        password: "s3cr3t-pass!",
      }),
      201,
    );
    expect(created).toMatchObject({ error: null, busyCount: 3 });

    const until = new Date(BASE + 7 * 86_400_000);
    expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([]);

    try {
      // S1/S4: Listed event with 200 ETag and missing calendar-data must fail incomplete and clear readAt.
      reportEventsXml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      expect(
        ok<OutsideCalendar>(await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`)),
      ).toMatchObject({ error: "calendar.outside_incomplete", busyCount: 3 });
      expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([ana.user.id]);

      // S1: Empty/attributed response or propstat and malformed optional-prop status must fail incomplete, preserve busy times, and clear readAt.
      const okCalPropstat = `<d:propstat><d:prop><cal:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bad-status-1\r\nDTSTART:20261103T140000Z\r\nDTEND:20261103T150000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</cal:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
      for (const badXml of [
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response/></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response xml:lang="en"/></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href><d:propstat/></d:response></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href>${okCalPropstat}<d:propstat xml:lang="en"/></d:response></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href>${okCalPropstat}<d:propstat><d:prop><d:getetag/></d:prop><d:status><x/></d:status></d:propstat></d:response></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href>${okCalPropstat}<d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 200 OK<x/></d:status></d:propstat></d:response></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href>${okCalPropstat}<d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 200 OK</d:status><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>`,
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/dav/calendars/alice/work/ev1.ics</d:href><d:propstat><d:prop><cal:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bare-status-1\r\nDTSTART:20261103T140000Z\r\nDTEND:20261103T150000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</cal:calendar-data></d:prop><d:status>200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      ]) {
        reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
        expect(
          ok<OutsideCalendar>(
            await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
          ),
        ).toMatchObject({ error: null, busyCount: 3 });
        expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([]);

        reportEventsXml = badXml;
        expect(
          ok<OutsideCalendar>(
            await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
          ),
        ).toMatchObject({ error: "calendar.outside_incomplete", busyCount: 3 });
        expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([ana.user.id]);
      }
      await expect(fetchDav("/dav/calendars/alice/work/")).rejects.toMatchObject({
        status: 502,
        code: "calendar.outside_incomplete",
      });

      // Restore complete read so readAt is vouched for again.
      reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
      expect(
        ok<OutsideCalendar>(await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`)),
      ).toMatchObject({ error: null, busyCount: 3 });
      expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([]);

      // Response-level non-2xx status inside 207 Multi-Status must fail incomplete, preserve old busy, and clear readAt.
      reportEventsXml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/ev1.ics</d:href>
    <d:propstat>
      <d:prop>
        <cal:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:ok-1
DTSTART:20261103T140000Z
DTEND:20261103T150000Z
END:VEVENT
END:VCALENDAR</cal:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alice/work/broken.ics</d:href>
    <d:status>HTTP/1.1 500 Internal Server Error</d:status>
  </d:response>
</d:multistatus>`;
      const respErr = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(respErr).toMatchObject({ error: "calendar.outside_incomplete", busyCount: 3 });
      expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([ana.user.id]);

      // Propstat-level non-2xx status on calendar-data must also fail incomplete and preserve previous busy times.
      reportEventsXml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/forbidden.ics</d:href>
    <d:propstat>
      <d:prop><d:getetag>"e1"</d:getetag></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><cal:calendar-data/></d:prop>
      <d:status>HTTP/1.1 403 Forbidden</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
      const propErr = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(propErr).toMatchObject({ error: "calendar.outside_incomplete", busyCount: 3 });
      expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([ana.user.id]);

      // Missing optional getetag (404) alongside 200 calendar-data must still succeed.
      reportEventsXml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/no-etag.ics</d:href>
    <d:propstat>
      <d:prop>
        <cal:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:etagless-1
DTSTART:20261103T140000Z
DTEND:20261103T150000Z
END:VEVENT
END:VCALENDAR</cal:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><d:getetag/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
      const okMissingEtag = ok<OutsideCalendar>(
        await call(ana, "POST", `${w}/calendar/outside-calendars/${created.id}/refresh`),
      );
      expect(okMissingEtag).toMatchObject({ error: null, busyCount: 1 });
      expect(await unreadOutside(server.deps, workspaceId, [ana.user.id], until)).toEqual([]);
    } finally {
      reportEventsXml = makeWorkReportXml("Secret Dentist", "20261103T140000Z", "20261103T150000Z");
    }
  });

  test("regression: real guardedFetch IP pinning (allowPrivate = false) works for hostnames while still blocking foreign origins", async () => {
    const PUBLIC_IP = "93.184.215.14";
    const seen: { url: string; host: string | null; method: string; auth: string | null }[] = [];

    const withResponseUrl = (res: Response, url: string, redirected = false) => {
      Object.defineProperty(res, "url", { value: url });
      Object.defineProperty(res, "redirected", { value: redirected });
      return res;
    };

    const rawFetch = Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init.headers);
        const method = init.method ?? "GET";
        seen.push({
          url: urlStr,
          host: headers.get("host"),
          method,
          auth: headers.get("authorization"),
        });
        if (method === "PROPFIND") {
          return withResponseUrl(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/work/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
              { status: 207, headers: { "content-type": "application/xml" } },
            ),
            urlStr,
            false,
          );
        }
        return withResponseUrl(
          new Response(
            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/work/ev.ics</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:pinned-1
DTSTART:20261103T140000Z
DTEND:20261103T150000Z
END:VEVENT
END:VCALENDAR</c:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`,
            { status: 207, headers: { "content-type": "application/xml" } },
          ),
          urlStr,
          false,
        );
      },
      { preconnect: () => {} },
    ) as typeof fetch;

    const pinnedFetch = guardedFetch(rawFetch, false, async (host) => {
      expect(host).toBe("cal.example.test");
      return [PUBLIC_IP];
    });

    const deps = {
      config: { integrations: { allowPrivateNetworks: false, allowPlaintext: false } },
      fetchExternal: pinnedFetch,
    } as unknown as AppDeps;

    const busy = await fetchCalDavBusy(
      deps,
      {
        v: 1,
        kind: "caldav",
        url: "https://cal.example.test/dav/work/",
        username: "alice",
        password: "s3cr3t-pass!",
      },
      {
        range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
        timezone: "UTC",
        maxBytes: 2_000_000,
        timeoutMs: 15_000,
        busyMax: 2000,
      },
    );

    expect(busy).toEqual([
      { start: new Date("2026-11-03T14:00:00.000Z"), end: new Date("2026-11-03T15:00:00.000Z") },
    ]);
    // Verify guardedFetch really pinned the hostname to PUBLIC_IP and preserved Host + Authorization.
    expect(seen).toHaveLength(2);
    expect(
      seen.every((s) => s.url === `https://${PUBLIC_IP}/dav/work/` && s.host === "cal.example.test"),
    ).toBe(true);
    expect(seen.every((s) => s.auth === EXPECTED_AUTH)).toBe(true);

    // A fetchExternal that silently follows a redirect to a foreign origin is still rejected.
    const foreignRedirectFetch = Object.assign(
      async () =>
        withResponseUrl(new Response("<multistatus/>", { status: 207 }), "https://evil.example/dav/", true),
      { preconnect: () => {} },
    ) as typeof fetch;
    await expect(
      fetchCalDavBusy(
        { ...deps, fetchExternal: foreignRedirectFetch } as unknown as AppDeps,
        {
          v: 1,
          kind: "caldav",
          url: "https://cal.example.test/dav/work/",
          username: "alice",
          password: "pw",
        },
        {
          range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
          timezone: "UTC",
          maxBytes: 2_000_000,
          timeoutMs: 15_000,
          busyMax: 2000,
        },
      ),
    ).rejects.toMatchObject({ code: "calendar.outside_cross_origin" });

    // Even without `redirected = true`, a non-pinned foreign hostname in `res.url` is still rejected.
    const foreignHostFetch = Object.assign(
      async () =>
        withResponseUrl(
          new Response("<multistatus/>", { status: 207 }),
          "https://evil.example/dav/work/",
          false,
        ),
      { preconnect: () => {} },
    ) as typeof fetch;
    await expect(
      fetchCalDavBusy(
        { ...deps, fetchExternal: foreignHostFetch } as unknown as AppDeps,
        {
          v: 1,
          kind: "caldav",
          url: "https://cal.example.test/dav/work/",
          username: "alice",
          password: "pw",
        },
        {
          range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
          timezone: "UTC",
          maxBytes: 2_000_000,
          timeoutMs: 15_000,
          busyMax: 2000,
        },
      ),
    ).rejects.toMatchObject({ code: "calendar.outside_cross_origin" });

    // With `allowPrivateNetworks = true`, a hostname pinned to a private IP in `res.url` is accepted,
    // while an IP-literal URL whose response URL switches to a different IP is still rejected.
    const privatePinnedDeps = {
      config: { integrations: { allowPrivateNetworks: true, allowPlaintext: true } },
      fetchExternal: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const target = new URL(input instanceof Request ? input.url : String(input));
          const pinnedUrl = new URL(target.toString());
          pinnedUrl.hostname = "10.0.0.42";
          return rawFetch(pinnedUrl.toString(), init);
        },
        { preconnect: () => {} },
      ) as typeof fetch,
    } as unknown as AppDeps;
    expect(
      await fetchCalDavBusy(
        privatePinnedDeps,
        {
          v: 1,
          kind: "caldav",
          url: "http://cal.internal.test/dav/work/",
          username: "alice",
          password: "s3cr3t-pass!",
        },
        {
          range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
          timezone: "UTC",
          maxBytes: 2_000_000,
          timeoutMs: 15_000,
          busyMax: 2000,
        },
      ),
    ).toEqual([{ start: new Date("2026-11-03T14:00:00.000Z"), end: new Date("2026-11-03T15:00:00.000Z") }]);
    await expect(
      fetchCalDavBusy(
        privatePinnedDeps,
        {
          v: 1,
          kind: "caldav",
          url: "http://10.0.0.10/dav/work/",
          username: "alice",
          password: "s3cr3t-pass!",
        },
        {
          range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
          timezone: "UTC",
          maxBytes: 2_000_000,
          timeoutMs: 15_000,
          busyMax: 2000,
        },
      ),
    ).rejects.toMatchObject({ code: "calendar.outside_cross_origin" });

    // S6: Delayed DNS resolution past the sync deadline aborts before dialing raw fetch.
    let dialed = 0;
    const slowDnsFetch = guardedFetch(
      Object.assign(
        async () => {
          dialed++;
          return new Response("<multistatus/>", { status: 207 });
        },
        { preconnect: () => {} },
      ) as typeof fetch,
      false,
      async () => {
        await Bun.sleep(150);
        return [PUBLIC_IP];
      },
    );
    const t0 = Date.now();
    await expect(
      fetchCalDavBusy(
        { ...deps, fetchExternal: slowDnsFetch } as unknown as AppDeps,
        {
          v: 1,
          kind: "caldav",
          url: "https://cal.example.test/dav/work/",
          username: "alice",
          password: "pw",
        },
        {
          range: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-10T00:00:00Z") },
          timezone: "UTC",
          maxBytes: 2_000_000,
          timeoutMs: 25,
          busyMax: 2000,
        },
      ),
    ).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(120);
    await Bun.sleep(160);
    expect(dialed).toBe(0);
  });

  test("regression: S2 home resourcetype failure marks incomplete and S3 syncs all calendar-home-set hrefs", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "MultiHome");
    const addDav = async (name: string, path: string) =>
      ok<OutsideCalendar>(
        await call(ana, "POST", `${ws(workspaceId)}/calendar/outside-calendars`, {
          name,
          url: `${caldavUrl}${path}`,
          kind: "caldav",
          username: "alice",
          password: "s3cr3t-pass!",
        }),
        201,
      );

    // S2: Depth 1 home listing with HTTP 500 on child resourcetype must fail incomplete (not silent empty).
    expect(await addDav("Broken Home", "/dav/broken-home/")).toMatchObject({
      error: "calendar.outside_incomplete",
      busyCount: 0,
    });
    expect(
      await unreadOutside(server.deps, workspaceId, [ana.user.id], new Date(BASE + 7 * 86_400_000)),
    ).toEqual([ana.user.id]);

    // S3: Two same-origin calendar-home-set hrefs are both discovered and synced; foreign second href rejected.
    expect(await addDav("Multi Home", "/dav/multi-home/")).toMatchObject({ error: null, busyCount: 2 });
    trapRequests.length = 0;
    expect(await addDav("Multi Home Trap", "/dav/multi-home-trap/")).toMatchObject({
      error: "calendar.outside_cross_origin",
      busyCount: 0,
    });
    expect(trapRequests).toEqual([]);
  });

  test("regression: S2 empty discovery response preserves busy/marks unread; S8 discovers nested calendars with cycle and depth/collection bounds", async () => {
    const until = new Date(BASE + 7 * 86_400_000);
    const makeUser = async (label: string) => {
      const u = await signedIn(server, label, email(label.toLowerCase()));
      const { workspaceId } = await seedWorkspace(server, u, label);
      const addDav = async (name: string, path: string) =>
        ok<OutsideCalendar>(
          await call(u, "POST", `${ws(workspaceId)}/calendar/outside-calendars`, {
            name,
            url: `${caldavUrl}${path}`,
            kind: "caldav",
            username: "alice",
            password: "s3cr3t-pass!",
          }),
          201,
        );
      return { u, workspaceId, addDav };
    };

    // S2: Two homes sync 2 intervals, then malformed discovery entries in home one must fail incomplete, keep 2 busy, and mark unread.
    const s2 = await makeUser("S2MalformedHome");
    const mh = await s2.addDav("Two Homes", "/dav/multi-home/");
    expect(mh).toMatchObject({ error: null, busyCount: 2 });
    expect(await unreadOutside(server.deps, s2.workspaceId, [s2.u.user.id], until)).toEqual([]);
    const selfColPs = `<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    try {
      for (const badHome of [
        "",
        `<d:response><d:href>/dav/multi-home/one/cal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}</d:response><d:response/>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}</d:response><d:response xml:lang="en"/>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}<d:propstat xml:lang="en"/></d:response>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}<d:propstat><d:prop><c:supported-calendar-component-set/></d:prop><d:status><x/></d:status></d:propstat></d:response>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}<d:propstat><d:prop xml:lang="en"/><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`,
        `<d:response><d:href>/dav/multi-home/one/</d:href>${selfColPs}<d:propstat><d:prop><c:supported-calendar-component-set/></d:prop><d:status>404 Not Found</d:status></d:propstat></d:response>`,
      ]) {
        multiHomeOneOverride = null;
        expect(
          ok<OutsideCalendar>(
            await call(s2.u, "POST", `${ws(s2.workspaceId)}/calendar/outside-calendars/${mh.id}/refresh`),
          ),
        ).toMatchObject({ error: null, busyCount: 2 });
        expect(await unreadOutside(server.deps, s2.workspaceId, [s2.u.user.id], until)).toEqual([]);

        multiHomeOneOverride = badHome;
        const refreshed = ok<OutsideCalendar>(
          await call(s2.u, "POST", `${ws(s2.workspaceId)}/calendar/outside-calendars/${mh.id}/refresh`),
        );
        expect(refreshed).toMatchObject({ error: "calendar.outside_incomplete", busyCount: 2 });
        expect(await unreadOutside(server.deps, s2.workspaceId, [s2.u.user.id], until)).toEqual([
          s2.u.user.id,
        ]);
      }
      await expect(fetchDav("/dav/multi-home/")).rejects.toMatchObject({
        status: 502,
        code: "calendar.outside_incomplete",
      });
    } finally {
      multiHomeOneOverride = null;
    }

    // S8: Nested calendar under an ordinary collection and cyclic collection links both discover and sync cleanly.
    const nested = await makeUser("S8Nested");
    expect(await nested.addDav("Nested", "/dav/nested/")).toMatchObject({ error: null, busyCount: 1 });
    expect(await nested.addDav("Cycle", "/dav/cycle/")).toMatchObject({ error: null, busyCount: 1 });
    expect(await unreadOutside(server.deps, nested.workspaceId, [nested.u.user.id], until)).toEqual([]);

    // S8: Exceeding nested depth or collection-visit caps fails with outside_too_complex and marks unread.
    for (const [label, path] of [
      ["S8Deep", "/dav/deep/0/"],
      ["S8Wide", "/dav/wide/"],
    ] as const) {
      const capped = await makeUser(label);
      expect(await capped.addDav(label, path)).toMatchObject({
        error: "calendar.outside_too_complex",
        busyCount: 0,
      });
      expect(await unreadOutside(server.deps, capped.workspaceId, [capped.u.user.id], until)).toEqual([
        capped.u.user.id,
      ]);
    }

    // S8: Cross-origin nested subfolder href is rejected before connecting.
    const trap = await makeUser("S8Trap");
    trapRequests.length = 0;
    expect(await trap.addDav("Nested Trap", "/dav/nested-trap/")).toMatchObject({
      error: "calendar.outside_cross_origin",
      busyCount: 0,
    });
    expect(trapRequests).toEqual([]);

    // RFC 3986 §6.2.2.1 & §6.2.2.2: percent-escape hex case and unreserved chars normalize to match self-rows,
    // while reserved `%2F` is uppercased without being decoded to `/`.
    const pctExpected = [
      { start: new Date("2026-11-05T12:00:00.000Z"), end: new Date("2026-11-05T13:00:00.000Z") },
    ];
    expect(await fetchDav("/dav/pct/")).toEqual(pctExpected);
    expect(await fetchDav("/dav/pct-tilde/")).toEqual(pctExpected);
    expect(await fetchDav("/dav/pct-alpha/")).toEqual(pctExpected);
    expect(await fetchDav("/dav/pct-slash-ok/")).toEqual(pctExpected);
    await expect(fetchDav("/dav/pct-slash-bad/")).rejects.toMatchObject({
      status: 502,
      code: "calendar.outside_incomplete",
    });
  });
});
