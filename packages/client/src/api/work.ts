import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import * as s from "../schema.ts";
import { NotificationPage, RoutineWebhookSecret } from "./shapes.ts";

export interface CalendarEventBody {
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  timezone?: string;
  rule?: T.RecurrenceRule | null;
  participants?: T.ActorRef[];
  location?: string | null;
  description?: string | null;
}

export interface SeriesScope {
  scope?: "all" | "following" | "this";
  instanceStart?: string;
}

const Columns = s.field("columns", s.array(C.IssueColumn));
const Fields = s.field("fields", s.array(C.IssueField));
const Sessions = s.field("sessions", s.array(C.IssueSession));

export const work = {
  listRoutines: e("GET", "/api/v1/workspaces/:workspaceId/routines", s.field("routines", s.array(C.Routine))),
  createRoutine: e("POST", "/api/v1/workspaces/:workspaceId/routines", C.Routine).body<T.RoutineInput>(),
  updateRoutine: e(
    "PATCH",
    "/api/v1/workspaces/:workspaceId/routines/:routineId",
    C.Routine,
  ).body<T.RoutinePatch>(),
  saveRoutineDraft: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/draft",
    C.Routine,
  ).body<T.RoutineDraftBody>(),
  /** Discards or publishes the opened draft (`revision`); fails with 409 if superseded. */
  discardRoutineDraft: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/draft",
    C.Routine,
  ).query<{ revision: string }>(),
  publishRoutineDraft: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/publish",
    C.Routine,
  ).query<{ revision: string }>(),
  listRoutineVersions: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/versions",
    s.field("versions", s.array(C.RoutineVersion)),
  ),
  getRoutineVersion: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/versions/:n",
    C.RoutineVersion,
  ),
  /** Restores version `n` over the caller's `version`; fails with 409 if the current version moved. */
  restoreRoutineVersion: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/versions/:n/restore",
    C.Routine,
  ).query<{ version: number }>(),
  /** Dry-runs draft or published version (writes become "would do"); `key` is idempotent. */
  testRoutine: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/test",
    C.RoutineStarted,
  ).body<T.RoutineTestBody>(),
  /** Replays that run's payload against the published version; `key` is idempotent. */
  replayRoutineRun: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/runs/:runId/replay",
    C.RoutineStarted,
  ).body<{ key?: string }>(),
  setRoutineEnabled: e("PATCH", "/api/v1/workspaces/:workspaceId/routines/:routineId", C.Routine).body<{
    active: boolean;
  }>(),
  deleteRoutine: e("DELETE", "/api/v1/workspaces/:workspaceId/routines/:routineId", NOTHING),
  duplicateRoutine: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/duplicate",
    C.Routine,
  ).body<{
    name?: string;
  }>(),
  /** Client-chosen `key` deduplicates retries so double-clicks run once. */
  runRoutine: e("POST", "/api/v1/workspaces/:workspaceId/routines/:routineId/run", C.Routine).body<{
    key?: string;
  }>(),
  estimateRoutine: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/estimate",
    C.RoutineEstimate,
  ),
  skipRoutineRun: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/skips",
    s.object({ at: s.string, skipped: s.boolean }),
  ).body<T.RoutineSkipInput>(),
  listRoutineRuns: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/runs",
    s.field("runs", s.array(C.RoutineRun)),
  ),
  /** Secret is returned only in this response. */
  createRoutineWebhookSecret: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/:routineId/webhook-secret",
    RoutineWebhookSecret,
  ),
  parseRoutineSchedule: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/routines/parse-schedule",
    C.ScheduleParse,
  ).body<{ phrase: string; timezone: string }>(),
  parseRoutineRule: e("POST", "/api/v1/workspaces/:workspaceId/routines/parse-rule", C.RuleInfo).body<{
    phrase: string;
    timezone?: string;
  }>(),
  describeRoutineRule: e("POST", "/api/v1/workspaces/:workspaceId/routines/describe-rule", C.RuleInfo).body<{
    rule: T.RecurrenceRule;
  }>(),

  getCalendar: e("GET", "/api/v1/workspaces/:workspaceId/calendar", C.CalendarRange).query<{
    from: string;
    to: string;
  }>(),
  createCalendarEvent: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/events",
    C.CalendarEvent,
  ).body<CalendarEventBody>(),
  updateCalendarEvent: e(
    "PATCH",
    "/api/v1/workspaces/:workspaceId/calendar/events/:eventId",
    C.CalendarEvent,
  ).body<Partial<CalendarEventBody> & SeriesScope & { ifStart?: string; ifEnd?: string; ifSingle?: true }>(),
  deleteCalendarEvent: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/calendar/events/:eventId",
    NOTHING,
  ).query<SeriesScope>(),
  /** Confirms one proposed time (`option`, default first) and turns it into a calendar event. */
  confirmCalendarProposal: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/proposals/:proposalId/confirm",
    C.CalendarEvent,
  ).body<{ option?: number }>(),
  getCalendarProposal: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/calendar/proposals/:proposalId",
    C.CalendarProposal,
  ),
  listCalendarEventChanges: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/calendar/events/:eventId/changes",
    s.field("changes", s.array(C.CalendarEventChange)),
  ),
  getCalendarFeed: e("GET", "/api/v1/workspaces/:workspaceId/calendar/feed", C.CalendarFeed),
  /** Token URL is returned only in this response. */
  createCalendarFeed: e("POST", "/api/v1/workspaces/:workspaceId/calendar/feed", C.CalendarFeed),
  revokeCalendarFeed: e("DELETE", "/api/v1/workspaces/:workspaceId/calendar/feed", NOTHING),
  listOutsideCalendars: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/calendar/outside-calendars",
    s.field("calendars", s.array(C.OutsideCalendar)),
  ),
  addOutsideCalendar: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/outside-calendars",
    C.OutsideCalendar,
  ).body<T.OutsideCalendarInput>(),
  refreshOutsideCalendar: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/outside-calendars/:calendarId/refresh",
    C.OutsideCalendar,
  ),
  deleteOutsideCalendar: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/calendar/outside-calendars/:calendarId",
    NOTHING,
  ),
  getGoogleCalendar: e("GET", "/api/v1/workspaces/:workspaceId/calendar/google", C.GoogleCalendarStatus),
  connectGoogleCalendar: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/google/connect",
    s.object({ url: s.string }),
  ),
  syncGoogleCalendar: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/google/sync",
    C.GoogleCalendarStatus,
  ),
  disconnectGoogleCalendar: e("DELETE", "/api/v1/workspaces/:workspaceId/calendar/google", NOTHING),
  dismissCalendarProposal: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/calendar/proposals/:proposalId/dismiss",
    NOTHING,
  ),

  listIssues: e("GET", "/api/v1/workspaces/:workspaceId/issues", s.field("issues", s.array(C.Issue))).query<{
    q?: string;
    projectId?: string;
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
  }>(),
  getIssueBySeq: e("GET", "/api/v1/workspaces/:workspaceId/issues/seq/:issueSeq", C.Issue),
  createIssue: e("POST", "/api/v1/workspaces/:workspaceId/issues", C.Issue).body<T.IssueInput>(),
  updateIssue: e("PATCH", "/api/v1/workspaces/:workspaceId/issues/:issueId", C.Issue).body<T.IssuePatch>(),
  replaceIssueCriterion: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/criteria/:criterionId",
    C.Issue,
  ).body<{ done: boolean }>(),
  setIssueCriteria: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/criteria",
    C.Issue,
  ).body<T.IssueCriteriaInput>(),
  setCriterionEvidence: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/criteria/:criterionId/evidence",
    C.Issue,
  ).body<T.CriterionEvidenceInput>(),
  checkIssueCriteria: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/criteria/check",
    C.Issue,
  ).body<T.IssueAgentInput>(),
  triageIssue: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/triage",
    C.Issue,
  ).body<T.IssueAgentInput>(),
  draftIssueSpec: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issues/spec",
    s.field("spec", C.IssueSpec),
  ).body<T.IssueSpecInput>(),
  addIssueBlocker: e("POST", "/api/v1/workspaces/:workspaceId/issues/:issueId/blocked-by", C.Issue).body<{
    issueId: string;
  }>(),
  removeIssueBlocker: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/blocked-by/:blockerId",
    C.Issue,
  ),
  listIssueSessions: e("GET", "/api/v1/workspaces/:workspaceId/issues/:issueId/sessions", Sessions),
  listMyIssueSessions: e("GET", "/api/v1/workspaces/:workspaceId/issue-sessions", Sessions),
  listIssueFields: e("GET", "/api/v1/workspaces/:workspaceId/issue-fields", Fields),
  createIssueField: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issue-fields",
    Fields,
  ).body<T.IssueFieldInput>(),
  updateIssueField: e(
    "PATCH",
    "/api/v1/workspaces/:workspaceId/issue-fields/:fieldId",
    Fields,
  ).body<T.IssueFieldPatch>(),
  deleteIssueField: e("DELETE", "/api/v1/workspaces/:workspaceId/issue-fields/:fieldId", Fields),
  listIssueViews: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/issue-views",
    s.field("views", s.array(C.IssueView)),
  ).query<{ projectId?: string }>(),
  createIssueView: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issue-views",
    C.IssueView,
  ).body<T.IssueViewInput>(),
  updateIssueView: e(
    "PATCH",
    "/api/v1/workspaces/:workspaceId/issue-views/:viewId",
    C.IssueView,
  ).body<T.IssueViewPatch>(),
  deleteIssueView: e("DELETE", "/api/v1/workspaces/:workspaceId/issue-views/:viewId", NOTHING),
  getIssueActivity: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/activity",
    s.field("activity", s.array(C.IssueActivity)),
  ),
  createIssueComment: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/comments",
    C.IssueActivity,
  ).body<T.IssueCommentInput>(),
  removeCommentAttachment: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/issues/:issueId/activity/:activityId/attachments/:fileId",
    C.IssueActivity,
  ),
  askIssueAgent: e("POST", "/api/v1/workspaces/:workspaceId/issues/:issueId/ask-agent", C.Issue).body<{
    agentId: string;
    delegation?: T.DelegationLimit | null;
  }>(),
  listIssueColumns: e("GET", "/api/v1/workspaces/:workspaceId/issue-columns", Columns),
  createIssueColumn: e("POST", "/api/v1/workspaces/:workspaceId/issue-columns", Columns).body<{
    name: string;
    stage: T.IssueStage;
    afterId?: string;
  }>(),
  updateIssueColumn: e(
    "PATCH",
    "/api/v1/workspaces/:workspaceId/issue-columns/:issueColumnId",
    Columns,
  ).body<T.IssueColumnPatch>(),
  deleteIssueColumn: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/issue-columns/:issueColumnId",
    Columns,
  ).query<{ moveTo: string }>(),

  listNotifications: e("GET", "/api/v1/workspaces/:workspaceId/notifications", NotificationPage).query<{
    filter?: T.NotificationFilter;
    cursor?: string;
    limit?: number;
  }>(),
  listNotificationCounts: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/notifications/counts",
    C.NotificationCounts,
  ),
  markNotificationRead: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/:notificationId/read",
    C.AppNotification,
  ).body<{ read: boolean }>(),
  completeNotification: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/:notificationId/complete",
    C.AppNotification,
  ).body<{ done: boolean }>(),
  snoozeNotification: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/:notificationId/snooze",
    C.AppNotification,
  ).body<{ until: string | null }>(),
  saveNotification: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/:notificationId/save",
    C.AppNotification,
  ).body<{ saved: boolean }>(),
  /** Keeps the notification and resurfaces it at `at` (`null` clears the reminder). */
  remindNotification: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/:notificationId/remind",
    C.AppNotification,
  ).body<{ at: string | null }>(),
  markNotificationAllRead: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/notifications/read-all",
    s.object({ ids: s.array(s.string) }),
  ).body<{ filter?: T.NotificationFilter }>(),
  getNotificationSettings: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/notifications/settings",
    C.NotificationSettingsView,
  ),
  setNotificationSettings: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/notifications/settings",
    C.NotificationSettingsView,
  ).body<T.NotificationSettingsPatch>(),

  getPushKey: e("GET", "/api/v1/push/key", s.object({ publicKey: s.string })),
  createPushSubscription: e("POST", "/api/v1/push/subscriptions", s.object({ id: s.string })).body<{
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }>(),
  clearPushSubscriptions: e("DELETE", "/api/v1/push/subscriptions", s.object({ removed: s.number })).query<{
    endpoint: string;
  }>(),
};
