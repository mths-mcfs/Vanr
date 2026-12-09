// The inbox's rules that need no screen: where a notice leads, how the list is grouped by day, and
// the times "snooze" and "remind me" offer. Kept apart so they are tested without rendering.
import type { AppNotification } from "@vanr/contract";
import type { ParamsOf, RouteId } from "../../../routes.ts";

/** The address a notice opens, or undefined when it has none (it then stays in the inbox). */
export type Destination = { [Id in RouteId]: { route: Id; params: ParamsOf<Id> } }[RouteId];

export function destinationOf(notice: AppNotification, workspaceId: string): Destination | undefined {
  const source = notice.source;
  const actor = notice.actors[0];
  // An approval is one item of the decision queue, answered there with everything else that waits.
  if (notice.kind === "approval" || source.approvalId !== undefined) {
    return { route: "decisions", params: { workspaceId } };
  }
  if (source.debateId !== undefined)
    return { route: "debate", params: { workspaceId, debateId: source.debateId } };
  if (source.issueSeq !== undefined) {
    return { route: "issue", params: { workspaceId, issueSeq: String(source.issueSeq) } };
  }
  if (source.assignmentId !== undefined) {
    return { route: "assignment", params: { workspaceId, assignmentId: source.assignmentId } };
  }
  if (source.routineId !== undefined) return { route: "routines", params: { workspaceId } };
  if (source.calendarEventId !== undefined || source.calendarProposalId !== undefined)
    return { route: "calendar", params: { workspaceId } };
  // The agent's direct messages are threads of the Principal Agent's own place.
  if (notice.kind === "dm" && actor?.type === "agent") {
    return source.threadId === undefined
      ? { route: "principal", params: { workspaceId } }
      : { route: "principalThread", params: { workspaceId, threadId: source.threadId } };
  }
  if (notice.kind === "dm" && actor !== undefined) {
    return { route: "dmPerson", params: { workspaceId, userId: actor.id } };
  }
  if (source.threadId !== undefined)
    return { route: "thread", params: { workspaceId, threadId: source.threadId } };
  if (source.channelId !== undefined) {
    return { route: "channel", params: { workspaceId, channelId: source.channelId } };
  }
  // Without a conversation, what an agent asked for is taken up with the Principal Agent, in its own place.
  if (actor?.type === "agent") return { route: "principal", params: { workspaceId } };
  return undefined;
}

/** The calendar day a notice falls in: today, yesterday, or an earlier day by its local midnight. */
export type NoticeDay = { day: "today" } | { day: "yesterday" } | { day: "date"; start: number };

/** Local midnight of the day `at` falls on. */
function startOfDay(at: number): Date {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day;
}

/** Local midnight `days` calendar days from the day `at` falls on (a 23- or 25-hour day counts as one). */
function dayStart(at: number, days: number): number {
  const day = startOfDay(at);
  day.setDate(day.getDate() + days);
  return day.getTime();
}

/** The day a notice falls in, by when it last changed, in the browser's time zone. */
export function noticeDayOf(iso: string, now: number): NoticeDay {
  const at = Date.parse(iso);
  if (at >= dayStart(now, 0)) return { day: "today" };
  if (at >= dayStart(now, -1)) return { day: "yesterday" };
  return { day: "date", start: startOfDay(at).getTime() };
}

/** Notices split by day, in the order given (newest first), one section per calendar day. */
export function byDay<T extends { updatedAt: string }>(
  notices: readonly T[],
  now: number,
): { key: string; day: NoticeDay; notices: T[] }[] {
  const sections: { key: string; day: NoticeDay; notices: T[] }[] = [];
  for (const notice of notices) {
    const day = noticeDayOf(notice.updatedAt, now);
    const key = day.day === "date" ? String(day.start) : day.day;
    const last = sections.at(-1);
    if (last?.key === key) last.notices.push(notice);
    else sections.push({ key, day, notices: [notice] });
  }
  return sections;
}

export type LaterOption = "hour" | "tomorrow" | "monday";

/** The three times offered: in an hour, tomorrow at 9:00 and next Monday at 9:00, local time. */
export function laterOptions(now: number): readonly { key: LaterOption; at: Date }[] {
  const tomorrow = startOfDay(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9);
  const monday = startOfDay(now);
  const today = monday.getDay();
  monday.setDate(monday.getDate() + ((8 - today) % 7 || 7));
  monday.setHours(9);
  return [
    { key: "hour", at: new Date(now + 3_600_000) },
    { key: "tomorrow", at: tomorrow },
    { key: "monday", at: monday },
  ];
}

/** Pages joined in order; a notice that moved between pages, or came twice, appears once. */
export function joinPages(...pages: readonly (readonly AppNotification[])[]): AppNotification[] {
  const seen = new Set<string>();
  return pages.flat().filter((notice) => {
    if (seen.has(notice.id)) return false;
    seen.add(notice.id);
    return true;
  });
}
