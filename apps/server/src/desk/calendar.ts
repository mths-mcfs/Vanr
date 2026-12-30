import type { CalendarLookupResult, CalendarQuery } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { and, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { BUSY_LIMIT, busyOf, expand } from "../calendar/calendar";
import { googleBusyOf } from "../calendar/google";
import { unreadOutside } from "../calendar/ics";
import type { AppDeps } from "../context";
import { freeSlotsInWindows, localBusinessWindows, MAX_DESK_CALENDAR_SLOTS } from "./context";

const { calendarEntries, members, outsideCalendars, sectorMembers, workspaces } = schema;

type BridgeRow = typeof schema.externalBridges.$inferSelect;

const DEFAULT_SLOT_MINUTES = 30;
const CALENDAR_EVENTS_LIMIT = 500;

export async function checkDeskCalendarAvailability(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "deskConfig">,
  snap: { workspaceId: string; sectorId: string },
  query: CalendarQuery,
  signal: AbortSignal,
): Promise<CalendarLookupResult> {
  const ids = bridge.deskConfig.calendarAvailability?.calendarIds ?? [];
  if (!ids.length) {
    return { status: "unavailable", slots: [], reason: "no_calendars_granted" };
  }
  const cals = await deps.db
    .select({ id: outsideCalendars.id, userId: outsideCalendars.userId })
    .from(outsideCalendars)
    .innerJoin(
      members,
      and(eq(members.workspaceId, outsideCalendars.workspaceId), eq(members.userId, outsideCalendars.userId)),
    )
    .innerJoin(
      sectorMembers,
      and(
        eq(sectorMembers.workspaceId, outsideCalendars.workspaceId),
        eq(sectorMembers.userId, outsideCalendars.userId),
        eq(sectorMembers.sectorId, snap.sectorId),
      ),
    )
    .where(and(eq(outsideCalendars.workspaceId, snap.workspaceId), inArray(outsideCalendars.id, ids)));
  if (!cals.length) {
    return { status: "unavailable", slots: [], reason: "calendar_access_revoked" };
  }
  signal.throwIfAborted();
  const [ws] = await deps.db
    .select({ timezone: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.id, snap.workspaceId));
  const { timezone, windows } = localBusinessWindows(
    query.from,
    query.to,
    deps.now(),
    bridge.deskConfig,
    ws?.timezone,
  );
  const firstWindow = windows[0];
  const lastWindow = windows.at(-1);
  if (!firstWindow || !lastWindow) {
    return { status: "not_found", slots: [], timezone };
  }
  const from = firstWindow.start;
  const to = lastWindow.end;
  const owners = [...new Set(cals.map((c) => c.userId))];
  if ((await unreadOutside(deps, snap.workspaceId, owners, to)).length) {
    return { status: "unavailable", slots: [], timezone, reason: "calendar_unread" };
  }
  const outsideBusy = await busyOf(deps.db, snap.workspaceId, owners, from, to, BUSY_LIMIT + 1);
  if (outsideBusy.length > BUSY_LIMIT) {
    return { status: "unavailable", slots: [], timezone, reason: "calendar_busy_overflow" };
  }
  const googleBusy = await googleBusyOf(deps.db, snap.workspaceId, owners, from, to, BUSY_LIMIT + 1);
  if (googleBusy.length > BUSY_LIMIT) {
    return { status: "unavailable", slots: [], timezone, reason: "calendar_busy_overflow" };
  }
  const busy: { start: Date; end: Date }[] = [...outsideBusy, ...googleBusy];
  for (const userId of owners) {
    signal.throwIfAborted();
    const person = JSON.stringify({ type: "person", id: userId });
    const rows = await deps.db
      .select()
      .from(calendarEntries)
      .where(
        and(
          eq(calendarEntries.workspaceId, snap.workspaceId),
          or(
            sql`${calendarEntries.createdBy} @> ${person}::jsonb`,
            sql`${calendarEntries.participants} @> ${`[${person}]`}::jsonb`,
            sql`not (${calendarEntries.participants} @> '[{"type":"person"}]'::jsonb)`,
          ),
          lt(calendarEntries.start, to),
          or(sql`${calendarEntries.rule} is not null`, gte(calendarEntries.end, from)),
        ),
      )
      .limit(CALENDAR_EVENTS_LIMIT + 1);
    if (rows.length > CALENDAR_EVENTS_LIMIT) {
      return { status: "unavailable", slots: [], timezone, reason: "calendar_events_overflow" };
    }
    for (const row of rows) {
      for (const ev of expand(row, from, to)) {
        busy.push({ start: new Date(ev.start), end: new Date(ev.end) });
      }
    }
  }
  const rawSlots = freeSlotsInWindows(
    busy,
    windows,
    (query.durationMinutes ?? DEFAULT_SLOT_MINUTES) * 60_000,
    MAX_DESK_CALENDAR_SLOTS + 1,
    timezone,
  );
  if (!rawSlots.length) {
    return { status: "not_found", slots: [], timezone };
  }
  if (rawSlots.length > MAX_DESK_CALENDAR_SLOTS) {
    return { status: "truncated", slots: rawSlots.slice(0, MAX_DESK_CALENDAR_SLOTS), timezone };
  }
  return { status: "ok", slots: rawSlots, timezone };
}
