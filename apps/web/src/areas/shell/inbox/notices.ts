import type { AppNotification, NotificationKind } from "@vanr/contract";
import type { ParamsOf, RouteId } from "../../../routes.ts";

export type Destination = { [Id in RouteId]: { route: Id; params: ParamsOf<Id> } }[RouteId];

const KIND_ORDER = {
  approval: 1,
  question_for_you: 2,
  browser_intervention: 3,
  desk_delivery_failed: 4,
  desk_provider_incident: 5,
  desk_handoff: 6,
  desk_gap: 7,
  debate_turn: 8,
  debate_synthesis: 9,
  assignment_finished: 10,
  assignment_stopped: 11,
  dm: 12,
  mention: 13,
  thread_followup: 14,
  issue_ownership: 15,
  issue_discussion: 16,
  issue_progress: 17,
  calendar_proposal: 18,
  calendar_change: 19,
  routine_alert: 20,
  routine_report: 21,
  desk_provider_recovered: 22,
  runner_connected: 23,
  reaction: 24,
} as const satisfies Record<NotificationKind, number>;

export const NOTIFICATION_KINDS_ORDERED = (Object.keys(KIND_ORDER) as NotificationKind[]).sort(
  (a, b) => KIND_ORDER[a] - KIND_ORDER[b],
);

export function destinationOf(notice: AppNotification, workspaceId: string): Destination | undefined {
  const source = notice.source;
  const actor = notice.actors[0];
  if (source.conversationId !== undefined) {
    return { route: "deskConversation", params: { workspaceId, conversationId: source.conversationId } };
  }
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

export type NoticeDay = { day: "today" } | { day: "yesterday" } | { day: "date"; start: number };

function startOfDay(at: number): Date {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day;
}

function dayStart(at: number, days: number): number {
  const day = startOfDay(at);
  day.setDate(day.getDate() + days);
  return day.getTime();
}

export function noticeDayOf(iso: string, now: number): NoticeDay {
  const at = Date.parse(iso);
  if (at >= dayStart(now, 0)) return { day: "today" };
  if (at >= dayStart(now, -1)) return { day: "yesterday" };
  return { day: "date", start: startOfDay(at).getTime() };
}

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

export function joinPages(...pages: readonly (readonly AppNotification[])[]): AppNotification[] {
  const seen = new Set<string>();
  return pages.flat().filter((notice) => {
    if (seen.has(notice.id)) return false;
    seen.add(notice.id);
    return true;
  });
}
