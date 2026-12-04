// Pure-TS MIT CalDAV read-only busy-time sync built on fast-xml-parser, Vanr's fetchExternal and busyFromIcs.
//
// Security boundaries:
// - Every request goes through Vanr's `deps.fetchExternal` (enforcing private-network SSRF protection and IP pinning).
// - Strict same-origin credential binding: Basic Authorization is bound to the initial validated origin (scheme, host,
//   port) across discovery, current-user-principal, calendar-home-set, calendar collections, HTTP redirects and REPORT.
//   If any discovery href or HTTP redirect resolves to a different origin, we abort immediately without ever connecting
//   to or forwarding credentials to that origin.
// - Total wall-clock timeout, cumulative byte cap across all XML responses, calendar count cap, busy interval cap and
//   shared ICS recurrence expansion budget match the incoming ICS limits.

import { isIP } from "node:net";
import { busyFromIcs, ICS_EXPAND_STEPS } from "@vanr/engine/ics";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import type { AppDeps } from "./context";
import { HttpError } from "./http";
import { isPrivateAddress, parseServerUrl, raceSignal } from "./integrations/net";
import { readCapped } from "./routes/routines";

const MAX_REDIRECTS = 5;
const MAX_DISCOVERED_CALENDARS = 20;
const MAX_DISCOVERY_DEPTH = 4;
const MAX_DISCOVERY_COLLECTIONS = 30;
const MAX_XML_ENTITY_EXPANSIONS = 10_000;

export interface OutsideIcsSource {
  v: 1;
  kind: "ics";
  url: string;
}

export interface OutsideCalDavSource {
  v: 1;
  kind: "caldav";
  url: string;
  username?: string;
  password?: string;
}

export type OutsideCalendarSource = OutsideIcsSource | OutsideCalDavSource;

const storedSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    v: z.literal(1),
    kind: z.literal("ics"),
    url: z.string().min(1),
  }),
  z.object({
    v: z.literal(1),
    kind: z.literal("caldav"),
    url: z.string().min(1),
    username: z.string().optional(),
    password: z.string().optional(),
  }),
]);

/**
 * Encodes an outside calendar source for the sealed `outside_calendars.url` column.
 * ICS calendars stay plain URL strings for full backward compatibility; CalDAV calendars use a versioned JSON object.
 */
export function encodeOutsideSource(source: OutsideCalendarSource): string {
  if (source.kind === "ics") return source.url;
  const payload: OutsideCalDavSource = {
    v: 1,
    kind: "caldav",
    url: source.url,
    ...(source.username !== undefined ? { username: source.username } : {}),
    ...(source.password !== undefined ? { password: source.password } : {}),
  };
  return JSON.stringify(payload);
}

/** Decodes either a legacy plain ICS URL string or a versioned JSON payload from the sealed `url` column. */
export function decodeOutsideSource(opened: string): OutsideCalendarSource {
  const trimmed = opened.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new HttpError(422, "calendar.outside_invalid_config", "Invalid outside calendar config");
    }
    const checked = storedSourceSchema.safeParse(parsed);
    if (!checked.success)
      throw new HttpError(422, "calendar.outside_invalid_config", "Invalid outside calendar config");
    return checked.data;
  }
  return { v: 1, kind: "ics", url: trimmed };
}

function createXmlParser(maxExpandedLength: number): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    trimValues: false,
    allowBooleanAttributes: true,
    htmlEntities: true,
    processEntities: {
      enabled: true,
      maxTotalExpansions: MAX_XML_ENTITY_EXPANSIONS,
      maxExpandedLength,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(node: unknown): string | null {
  if (typeof node === "string") return node;
  if (isRecord(node) && typeof node["#text"] === "string") return node["#text"];
  return null;
}

function incompleteDav(msg: string): HttpError {
  return new HttpError(502, "calendar.outside_incomplete", msg);
}

function pureTextOf(node: unknown): string | null {
  if (typeof node === "string") return node;
  if (!isRecord(node)) return null;
  for (const key of Object.keys(node)) {
    if (key !== "#text" && !key.startsWith("@_")) return null;
  }
  return typeof node["#text"] === "string" ? node["#text"] : null;
}

function parseDavStatus(node: unknown, required: boolean): { ok: boolean; status: string | null } {
  if (node === undefined) {
    if (required) throw incompleteDav("Missing status in CalDAV propstat");
    return { ok: true, status: null };
  }
  const raw = pureTextOf(node);
  if (raw === null) throw incompleteDav("Malformed status in CalDAV response");
  const trimmed = raw.trim();
  const match = /^HTTP\/\d(?:\.\d)?[ \t]+(\d{3})(?:[ \t]+[^\r\n]*)?$/i.exec(trimmed);
  if (!match) throw incompleteDav("Invalid status in CalDAV response");
  const code = Number(match[1]);
  if (code < 100 || code > 599) throw incompleteDav("Invalid status code in CalDAV response");
  return { ok: code >= 200 && code < 300, status: trimmed };
}

function parseDavProp(node: unknown): Record<string, unknown> | null {
  if (typeof node === "string") {
    if (!node.trim()) return null;
    throw incompleteDav("Malformed prop in CalDAV propstat");
  }
  if (!isRecord(node)) throw incompleteDav("Malformed prop in CalDAV propstat");
  if (node["#text"] !== undefined && (typeof node["#text"] !== "string" || node["#text"].trim() !== "")) {
    throw incompleteDav("Malformed prop in CalDAV propstat");
  }
  const hasChild = Object.keys(node).some((k) => k !== "#text" && !k.startsWith("@_"));
  return hasChild ? node : null;
}

interface DavPropStat {
  ok: boolean;
  status: string | null;
  prop: Record<string, unknown> | null;
}

interface DavResponse {
  href: string | null;
  ok: boolean;
  status: string | null;
  props: Record<string, unknown>[];
  propstats: DavPropStat[];
}

function parseMultiStatus(xml: string, maxBytes: number): DavResponse[] {
  if (XMLValidator.validate(xml) !== true) {
    throw new HttpError(422, "calendar.outside_not_caldav", "Invalid CalDAV XML response");
  }
  let doc: unknown;
  try {
    doc = createXmlParser(maxBytes).parse(xml);
  } catch {
    throw new HttpError(422, "calendar.outside_not_caldav", "Invalid CalDAV XML response");
  }
  if (!isRecord(doc) || !Object.hasOwn(doc, "multistatus")) {
    throw new HttpError(422, "calendar.outside_not_caldav", "Not a CalDAV multistatus response");
  }
  const ms = doc.multistatus;
  if (ms === null || ms === "" || (typeof ms === "string" && !ms.trim())) {
    return [];
  }
  if (!isRecord(ms)) {
    throw new HttpError(422, "calendar.outside_not_caldav", "Not a CalDAV multistatus response");
  }
  const responses: DavResponse[] = [];
  if (!Object.hasOwn(ms, "response")) return responses;
  const rawResponses = Array.isArray(ms.response) ? ms.response : [ms.response];
  for (const item of rawResponses) {
    if (!isRecord(item)) throw incompleteDav("Malformed CalDAV response entry");
    const hasPropstat = Object.hasOwn(item, "propstat");
    const hasStatus = Object.hasOwn(item, "status");
    if ((!hasPropstat && !hasStatus) || !Object.hasOwn(item, "href")) {
      throw incompleteDav("Malformed CalDAV response entry");
    }
    if (hasPropstat && Array.isArray(item.href)) {
      throw incompleteDav("Malformed href in CalDAV response");
    }
    let href: string | null = null;
    for (const h of Array.isArray(item.href) ? item.href : [item.href]) {
      const parsedHref = pureTextOf(h)?.trim();
      if (!parsedHref) throw incompleteDav("Malformed href in CalDAV response");
      if (href === null) href = parsedHref;
    }
    const { ok, status } = parseDavStatus(hasStatus ? item.status : undefined, false);
    const props: Record<string, unknown>[] = [];
    const propstats: DavPropStat[] = [];
    if (hasPropstat) {
      const rawPropstats = Array.isArray(item.propstat) ? item.propstat : [item.propstat];
      for (const ps of rawPropstats) {
        if (!isRecord(ps) || !Object.hasOwn(ps, "prop") || !Object.hasOwn(ps, "status")) {
          throw incompleteDav("Malformed CalDAV propstat entry");
        }
        const { ok: psOk, status: psStatus } = parseDavStatus(ps.status, true);
        const prop = parseDavProp(ps.prop);
        propstats.push({ ok: psOk, status: psStatus, prop });
        if (ok && psOk && prop) props.push(prop);
      }
    }
    responses.push({ href, ok, status, props, propstats });
  }
  return responses;
}

function findHrefs(propValue: unknown): string[] {
  if (!isRecord(propValue)) return [];
  const out: string[] = [];
  for (const h of asArray(propValue.href)) {
    const t = textOf(h)?.trim();
    if (t) out.push(t);
  }
  return out;
}

function findHref(propValue: unknown): string | null {
  return findHrefs(propValue)[0] ?? null;
}

function hasTag(obj: unknown, name: string): boolean {
  return isRecord(obj) && obj[name] !== undefined && obj[name] !== null;
}

function isCalendarCollection(resourcetype: unknown): boolean {
  if (!isRecord(resourcetype)) return false;
  if (!hasTag(resourcetype, "calendar")) return false;
  if (hasTag(resourcetype, "schedule-inbox") || hasTag(resourcetype, "schedule-outbox")) return false;
  return true;
}

function isOrdinaryCollection(resourcetype: unknown): boolean {
  if (!isRecord(resourcetype)) return false;
  if (!hasTag(resourcetype, "collection")) return false;
  return (
    !hasTag(resourcetype, "calendar") &&
    !hasTag(resourcetype, "schedule-inbox") &&
    !hasTag(resourcetype, "schedule-outbox") &&
    !hasTag(resourcetype, "principal") &&
    !hasTag(resourcetype, "addressbook")
  );
}

function normalizePercentEncoding(value: string): string {
  return value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => {
    const ch = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9\-._~]$/.test(ch) ? ch : `%${hex.toUpperCase()}`;
  });
}

function collectionKey(url: URL): string {
  const normalized = new URL(url.toString());
  normalized.hash = "";
  if (normalized.pathname.length > 1 && normalized.pathname.endsWith("/")) {
    normalized.pathname = normalized.pathname.slice(0, -1);
  }
  normalized.pathname = normalizePercentEncoding(normalized.pathname);
  normalized.search = normalizePercentEncoding(normalized.search);
  return normalized.toString();
}

function supportsVevent(compSet: unknown): boolean {
  if (!isRecord(compSet)) return true;
  const comps = asArray(compSet.comp);
  if (comps.length === 0) return true;
  return comps.some((c) => isRecord(c) && String(c["@_name"] ?? "").toUpperCase() === "VEVENT");
}

function caldavUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

const DISCOVERY_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:resourcetype/>
    <d:current-user-principal/>
    <c:calendar-home-set/>
    <c:supported-calendar-component-set/>
  </d:prop>
</d:propfind>`;

const HOME_SET_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <c:calendar-home-set/>
  </d:prop>
</d:propfind>`;

const CALENDARS_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:resourcetype/>
    <c:supported-calendar-component-set/>
  </d:prop>
</d:propfind>`;

function calendarQueryBody(range: { from: Date; to: Date }): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${caldavUtc(range.from)}" end="${caldavUtc(range.to)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

/**
 * Resolves a CalDAV href (from XML discovery or HTTP Location) against `base` and enforces:
 * - http(s) rules and no embedded URL credentials (`parseServerUrl`),
 * - exact same-origin match with `initialOrigin` (scheme + host + port).
 */
export function resolveSameOriginUrl(
  href: string,
  base: URL,
  initialOrigin: string,
  allowPrivate: boolean,
  allowPlaintext: boolean,
): URL {
  let resolved: URL;
  try {
    resolved = new URL(href.trim(), base);
  } catch {
    throw new HttpError(400, "invalid_url", "Invalid CalDAV URL");
  }
  const checked = parseServerUrl(resolved.toString(), allowPrivate, allowPlaintext);
  if (checked.origin !== initialOrigin) {
    throw new HttpError(
      400,
      "calendar.outside_cross_origin",
      "CalDAV server pointed to a different origin; credentials will not be forwarded",
    );
  }
  return checked;
}

export interface CalDavSyncOptions {
  range: { from: Date; to: Date };
  timezone: string;
  maxBytes: number;
  timeoutMs: number;
  busyMax: number;
}

/**
 * Performs read-only CalDAV discovery + REPORT calendar-query and returns busy intervals in `[from, to)`.
 * Enforces strict same-origin credential binding, SSRF/private-network checks, time cap, byte cap, and ICS limits.
 */
export async function fetchCalDavBusy(
  deps: AppDeps,
  source: OutsideCalDavSource,
  opts: CalDavSyncOptions,
): Promise<{ start: Date; end: Date }[]> {
  const allowPrivateNetworks = deps.config.integrations.allowPrivateNetworks;
  const allowPlaintext = allowPrivateNetworks;
  const initialUrl = parseServerUrl(source.url, allowPrivateNetworks, allowPlaintext);
  const initialOrigin = initialUrl.origin;

  const authHeader =
    source.username !== undefined
      ? `Basic ${Buffer.from(`${source.username}:${source.password ?? ""}`, "utf8").toString("base64")}`
      : null;

  const signal = AbortSignal.timeout(opts.timeoutMs);
  let remainingBytes = opts.maxBytes;

  async function davRequest(
    targetUrl: URL,
    method: "PROPFIND" | "REPORT",
    depth: "0" | "1",
    body: string,
  ): Promise<{ url: URL; xml: string }> {
    let current = resolveSameOriginUrl(
      targetUrl.toString(),
      targetUrl,
      initialOrigin,
      allowPrivateNetworks,
      allowPlaintext,
    );
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Defense in depth: never attach credentials unless target matches the exact validated initial origin.
      if (current.origin !== initialOrigin) {
        throw new HttpError(
          400,
          "calendar.outside_cross_origin",
          "CalDAV request origin mismatch; refusing to send credentials",
        );
      }
      const headers: Record<string, string> = {
        accept: "application/xml, text/xml;q=0.9",
        "content-type": "application/xml; charset=utf-8",
        depth,
      };
      if (authHeader !== null) headers.authorization = authHeader;

      if (signal.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const res = await raceSignal(
        deps.fetchExternal(current.toString(), {
          method,
          headers,
          body,
          redirect: "manual",
          signal,
        }),
        signal,
      );

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          throw new HttpError(502, "calendar.outside_status", `The calendar answered ${res.status}`);
        }
        current = resolveSameOriginUrl(
          location,
          current,
          initialOrigin,
          allowPrivateNetworks,
          allowPlaintext,
        );
        continue;
      }

      if (res.url) {
        const finalUrl = parseServerUrl(res.url, allowPrivateNetworks, allowPlaintext);
        if (res.redirected) {
          if (finalUrl.origin !== initialOrigin) {
            throw new HttpError(
              400,
              "calendar.outside_cross_origin",
              "CalDAV response redirected to a different origin",
            );
          }
        } else if (finalUrl.origin !== initialOrigin) {
          // A transport or egress guard (`guardedFetch` -> `pinned()` in integrations/net.ts) may rewrite
          // a hostname request to its resolved IP while keeping the exact same scheme, port, path, and
          // query. Allow only that pinned-IP rewrite (and only public IPs unless `allowPrivateNetworks` is
          // enabled); reject any other origin mismatch or IP-to-different-IP switch.
          const currentHost = current.hostname.replace(/^\[|\]$/g, "");
          const finalHost = finalUrl.hostname.replace(/^\[|\]$/g, "");
          const isPinnedIp =
            isIP(currentHost) === 0 &&
            isIP(finalHost) !== 0 &&
            (allowPrivateNetworks || !isPrivateAddress(finalHost)) &&
            finalUrl.protocol === current.protocol &&
            finalUrl.port === current.port &&
            finalUrl.pathname === current.pathname &&
            finalUrl.search === current.search;
          if (!isPinnedIp) {
            throw new HttpError(
              400,
              "calendar.outside_cross_origin",
              "CalDAV response resolved to a different origin",
            );
          }
        }
      }

      if (!res.ok) {
        throw new HttpError(502, "calendar.outside_status", `The calendar answered ${res.status}`);
      }

      const text = await readCapped(res.body, remainingBytes);
      if (text === null) {
        throw new HttpError(413, "calendar.outside_too_large", "The calendar is too large");
      }
      remainingBytes -= Buffer.byteLength(text, "utf8");
      return { url: current, xml: text };
    }
    throw new HttpError(400, "unreachable", "Too many redirects");
  }

  async function discoverCalendars(entry: URL, triedWellKnown = false): Promise<URL[]> {
    const initial = await davRequest(entry, "PROPFIND", "0", DISCOVERY_PROPFIND);
    const responses = parseMultiStatus(initial.xml, opts.maxBytes);

    let principalHref: string | null = null;
    const homeSetUrls: URL[] = [];
    const seenHomes = new Set<string>();
    const addHomes = (propValue: unknown, base: URL) => {
      for (const href of findHrefs(propValue)) {
        const resolved = resolveSameOriginUrl(
          href,
          base,
          initialOrigin,
          allowPrivateNetworks,
          allowPlaintext,
        );
        const key = resolved.toString();
        if (seenHomes.has(key)) continue;
        seenHomes.add(key);
        homeSetUrls.push(resolved);
      }
    };
    for (const r of responses) {
      for (const prop of r.props) {
        if (isCalendarCollection(prop.resourcetype)) {
          if (!supportsVevent(prop["supported-calendar-component-set"])) return [];
          return [initial.url];
        }
        addHomes(prop["calendar-home-set"], initial.url);
        if (!principalHref) principalHref = findHref(prop["current-user-principal"]);
      }
    }

    if (homeSetUrls.length === 0 && principalHref) {
      const principalUrl = resolveSameOriginUrl(
        principalHref,
        initial.url,
        initialOrigin,
        allowPrivateNetworks,
        allowPlaintext,
      );
      const principalRes = await davRequest(principalUrl, "PROPFIND", "0", HOME_SET_PROPFIND);
      const principalDocs = parseMultiStatus(principalRes.xml, opts.maxBytes);
      for (const r of principalDocs) {
        for (const prop of r.props) {
          addHomes(prop["calendar-home-set"], principalRes.url);
        }
      }
    }

    if (homeSetUrls.length === 0) {
      if (!triedWellKnown && entry.pathname !== "/.well-known/caldav") {
        const wellKnown = new URL("/.well-known/caldav", initialOrigin);
        return discoverCalendars(wellKnown, true);
      }
      throw new HttpError(422, "calendar.outside_not_caldav", "No CalDAV calendar home found");
    }

    const incomplete = (msg: string) => new HttpError(502, "calendar.outside_incomplete", msg);
    const visitedCollections = new Set<string>();
    const seenCalendars = new Set<string>();
    const calendars: URL[] = [];
    const queue: { url: URL; depth: number }[] = [];
    const enqueueCollection = (url: URL, depth: number) => {
      const key = collectionKey(url);
      if (visitedCollections.has(key)) return;
      if (depth > MAX_DISCOVERY_DEPTH)
        throw new HttpError(422, "calendar.outside_too_complex", "CalDAV calendar hierarchy is too deep");
      if (queue.length >= MAX_DISCOVERY_COLLECTIONS)
        throw new HttpError(422, "calendar.outside_too_complex", "Too many CalDAV collections");
      visitedCollections.add(key);
      queue.push({ url, depth });
    };
    for (const homeSetUrl of homeSetUrls) enqueueCollection(homeSetUrl, 0);

    for (let head = 0; head < queue.length; head++) {
      const current = queue[head];
      if (!current) continue;
      const listRes = await davRequest(current.url, "PROPFIND", "1", CALENDARS_PROPFIND);
      const currentKey = collectionKey(current.url);
      const resolvedKey = collectionKey(listRes.url);
      visitedCollections.add(resolvedKey);
      let sawSelf = false;
      for (const r of parseMultiStatus(listRes.xml, opts.maxBytes)) {
        if (!r.ok) throw incomplete(`The calendar answered ${r.status ?? "error"}`);
        for (const ps of r.propstats) {
          if (
            !ps.ok &&
            (!ps.prop ||
              Object.hasOwn(ps.prop, "resourcetype") ||
              !Object.hasOwn(ps.prop, "supported-calendar-component-set"))
          )
            throw incomplete(`Failed to read resourcetype (${ps.status ?? "error"})`);
        }
        let sawResourceType = false;
        let isCal = false;
        let isSubCol = false;
        let veventOk = true;
        for (const prop of r.props) {
          if (Object.hasOwn(prop, "resourcetype")) {
            sawResourceType = true;
            if (isCalendarCollection(prop.resourcetype)) isCal = true;
            else if (isOrdinaryCollection(prop.resourcetype)) isSubCol = true;
          }
          if (
            Object.hasOwn(prop, "supported-calendar-component-set") &&
            !supportsVevent(prop["supported-calendar-component-set"])
          )
            veventOk = false;
        }
        if (!sawResourceType) throw incomplete("Missing resourcetype in CalDAV home");
        if (!r.href) throw incomplete("Missing href in CalDAV collection listing");
        const rowUrl = resolveSameOriginUrl(
          r.href,
          listRes.url,
          initialOrigin,
          allowPrivateNetworks,
          allowPlaintext,
        );
        const rowKey = collectionKey(rowUrl);
        if (rowKey === currentKey || rowKey === resolvedKey) sawSelf = true;
        if (isCal) {
          if (!veventOk) continue;
          if (seenCalendars.has(rowKey)) continue;
          seenCalendars.add(rowKey);
          if (calendars.length >= MAX_DISCOVERED_CALENDARS)
            throw new HttpError(422, "calendar.outside_too_complex", "Too many CalDAV calendars");
          calendars.push(rowUrl);
          continue;
        }
        if (!isSubCol) continue;
        enqueueCollection(rowUrl, current.depth + 1);
      }
      if (!sawSelf) {
        throw incomplete("CalDAV collection listing did not account for the queried collection");
      }
    }
    return calendars;
  }

  const calendars = await discoverCalendars(initialUrl);
  const queryXml = calendarQueryBody(opts.range);
  const budget = { steps: ICS_EXPAND_STEPS };
  const busy: { start: Date; end: Date }[] = [];
  const reportIncomplete = (msg: string) => new HttpError(502, "calendar.outside_incomplete", msg);

  for (const calUrl of calendars) {
    const reportRes = await davRequest(calUrl, "REPORT", "1", queryXml);
    for (const r of parseMultiStatus(reportRes.xml, opts.maxBytes)) {
      if (!r.ok) throw reportIncomplete(`The calendar answered ${r.status ?? "error"}`);
      for (const ps of r.propstats) {
        if (
          !ps.ok &&
          (!ps.prop || Object.hasOwn(ps.prop, "calendar-data") || !Object.hasOwn(ps.prop, "getetag"))
        )
          throw reportIncomplete(`The calendar answered ${ps.status ?? "error"}`);
      }
      let sawCalendarData = false;
      for (const prop of r.props) {
        if (!Object.hasOwn(prop, "calendar-data")) continue;
        const ics = textOf(prop["calendar-data"])?.trim();
        if (!ics) throw reportIncomplete("Empty calendar-data in CalDAV REPORT");
        sawCalendarData = true;
        if (!/BEGIN:VCALENDAR/i.test(ics) || !/END:VCALENDAR\s*$/i.test(ics))
          throw new HttpError(422, "calendar.outside_not_ics", "Not an iCalendar object");
        const part = busyFromIcs(ics, opts.range, {
          timezone: opts.timezone,
          limit: opts.busyMax - busy.length + 1,
          budget,
        });
        for (const interval of part) busy.push(interval);
        if (busy.length > opts.busyMax)
          throw new HttpError(422, "calendar.outside_too_complex", "The calendar has too many busy times");
      }
      if (!sawCalendarData) throw reportIncomplete("Missing calendar-data in CalDAV REPORT");
    }
  }

  busy.sort((a, b) => a.start.getTime() - b.start.getTime());
  return busy;
}
