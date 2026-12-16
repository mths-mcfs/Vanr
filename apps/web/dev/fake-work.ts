// Issues, the calendar and routines for the fake server: the board's columns, the issues with their
// criteria and timeline, handing one to an agent; events (daily and weekly series), agents' proposals;
// routines with their drafts, versions, test runs and replays, their runs, their webhook secret and a
// schedule read from plain words. The answers follow the server's rules: an issue of a private channel
// the caller isn't in is a missing one, only an agent the caller may talk to is handed work, and only an
// event's creator, its participants or an admin delete it, as only a routine's creator or an admin changes
// it. Never part of the production build.
import type * as T from "@vanr/contract";
import { nextRuns, occurrences } from "@vanr/engine/recurrence";
import { describeRule as describeRulePhrase, parseRulePhrase } from "@vanr/engine/recurrence-text";
import { parseMentions } from "@vanr/engine/text";
import type { FilesHost, FilesReply } from "./fake-files.ts";
import { FakeIssueExtras, type IssueKit, isClosed } from "./fake-issues.ts";

type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Host = FilesHost & {
  /** The workspace's agents, as the caller sees them (with `reachable`). */
  agents: (workspaceId: string, userId: string) => T.Agent[];
  /** The workspace's members, for validating project members and showing name/handle. */
  people: (workspaceId: string) => (T.Person & { workspaceId: string })[];
  /** Sends an audience-scoped realtime event to one user's sockets in the workspace. */
  emitToUser: (
    workspaceId: string,
    userId: string,
    event: { type: string } & Record<string, unknown>,
  ) => void;
  /** Whether the person reads the channel: one of the workspace, public or one they are in. */
  readsChannel: (userId: string, channelId: string, workspaceId: string) => boolean;
  /** Whether the agent is a member of `channelId` in `workspaceId`. */
  agentInChannel?: (agentId: string, channelId: string, workspaceId: string) => boolean;
  /** Whether the person can open a non-deleted Drive file in the workspace. */
  canSeeFile?: (userId: string, fileId: string, workspaceId: string) => boolean;
  /** Returns `{ projectId, channelId }` for a visible, non-deleted Drive file (null when invisible/missing). */
  getVisibleFile?: (
    userId: string,
    fileId: string,
    workspaceId: string,
  ) => { projectId: string | null; channelId: string | null } | null;
  /** Resolves an active, readable Wiki page for `scope` (null when deleted or inaccessible). */
  resolveWikiPage?: (scope: Scope, pageId: string) => T.IssuePageRef | null;
  /** Resolves an active, readable Base for `scope` (null when missing or inaccessible). */
  resolveBase?: (scope: Scope, baseId: string) => { id: string; title: string } | null;
  /** Resolves an active, readable Base row for `scope` (null when missing or inaccessible). */
  resolveBaseRow?: (
    scope: Scope,
    databaseId: string,
    rowId: string,
    tableId?: string,
  ) => { id: string; databaseId: string; tableId: string; title: string } | null;
  /** Whether a link target still exists in storage (regardless of trash/ACL) for orphan pruning. */
  linkTargetExists?: (link: T.IssueLink & { workspaceId: string }) => boolean;
  /** Every message, for a spec drafted from a conversation. */
  messages: () => T.Message[];
};
/** The calendar date of an instant in a zone, as YYYY-MM-DD. */
const localDate = (at: Date, zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

export type FakeIssue = T.Issue & { workspaceId: string };
type FakeColumn = T.IssueColumn & { workspaceId: string };
type FakeActivity = T.IssueActivity & { issueId: string };
export type FakeProject = Omit<T.Project, "openIssueCount" | "statuses"> & { workspaceId: string };
export type FakeProjectMember = Omit<T.ProjectMember, "name" | "handle"> & { workspaceId: string };
export type FakeWorkSector = {
  id: string;
  workspaceId: string;
  archivedAt: string | null;
  memberIds: string[];
  leadIds: string[];
};
/** An event as saved: a single one, or the first occurrence of a series with the ones it skips. */
export type FakeEvent = Omit<T.CalendarEvent, "instanceStart" | "seriesId"> & {
  workspaceId: string;
  exdates: string[];
  until: string | null;
};
export type FakeProposal = T.CalendarProposal & {
  workspaceId: string;
  status: "pending" | "confirmed" | "dismissed";
  /** The conversation its card was posted to: whoever reads it reads the proposal. */
  channelId?: string;
};
export type FakeRoutine = T.Routine & { workspaceId: string };
export type FakeRoutineRun = T.RoutineRun & { routineId: string };
export type FakeRoutineVersion = T.RoutineVersion & { routineId: string };

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const missing = () => fail(404, "not_found", "Issue not found");
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMMENT_FILES_MAX = 10;
const COMMENT_PAGE_REFS_MAX = 20;
const MAX_ISSUE_LINKS = 100;
const isIsoDate = (value: string) => {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const STAGES: T.IssueStage[] = ["todo", "in_progress", "reviewing", "done", "canceled"];
const PROJECT_TONE_SET = new Set<string>([
  "amber",
  "clay",
  "cobalt",
  "ink",
  "moss",
  "rose",
  "teal",
  "violet",
]);
const VIEW_TYPE_SET = new Set<string>(["list", "board", "calendar", "timeline"]);
const PRIORITY_SET = new Set<string>(["none", "low", "medium", "high", "urgent"]);
const STAGE_SET = new Set<string>(STAGES);
const MAX_TEMPLATE_TASKS = 50;
const MAX_TEMPLATE_TOTAL_ISSUES = 200;
const MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL = 500;
const DEFAULT_PROJECT_STATUSES: readonly {
  name: string;
  stage: T.IssueStage;
  color: T.ProjectTone;
}[] = [
  { name: "To do", stage: "todo", color: "ink" },
  { name: "In progress", stage: "in_progress", color: "cobalt" },
  { name: "In review", stage: "reviewing", color: "amber" },
  { name: "Done", stage: "done", color: "moss" },
  { name: "Canceled", stage: "canceled", color: "clay" },
];

type ParseOk<V> = { ok: true; value: V };
type ParseErr = { ok: false; reply: FilesReply };
type ParseResult<V> = ParseOk<V> | ParseErr;

function parseJsonBodyRecord(
  raw: unknown,
  allowedKeys: readonly string[],
): ParseResult<Record<string, unknown>> {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, reply: fail(400, "invalid_request", "Invalid body") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reply: fail(400, "invalid_request", "Invalid JSON body") };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reply: fail(400, "invalid_request", "Invalid body") };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.includes(key)) {
      return { ok: false, reply: fail(400, "invalid_request", `Unknown key "${key}" in body`) };
    }
  }
  return { ok: true, value: obj };
}

function parseTrimmedTemplateText(
  raw: unknown,
  min: number,
  max: number,
  label: string,
): ParseResult<string> {
  if (typeof raw !== "string") return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}`) };
  const trimmed = raw.trim();
  if (trimmed.length < min || trimmed.length > max) {
    return { ok: false, reply: fail(400, "invalid_request", `${label} must be ${min} to ${max} characters`) };
  }
  return { ok: true, value: trimmed };
}

function parseTemplateTaskDef(raw: unknown, label: string): ParseResult<T.WorkTemplateTask> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}`) };
  }
  const obj = raw as Record<string, unknown>;
  const allowed = ["title", "description", "priority", "labels", "statusName", "subtasks", "checklists"];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return { ok: false, reply: fail(400, "invalid_request", `Unknown key "${key}" in ${label}`) };
    }
  }
  const title = parseTrimmedTemplateText(obj.title, 1, 300, `${label}.title`);
  if (!title.ok) return title;
  const out: T.WorkTemplateTask = { title: title.value };
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string" || obj.description.length > 50_000) {
      return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.description`) };
    }
    out.description = obj.description;
  }
  if (obj.priority !== undefined) {
    if (typeof obj.priority !== "string" || !PRIORITY_SET.has(obj.priority)) {
      return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.priority`) };
    }
    out.priority = obj.priority as T.IssuePriority;
  }
  if (obj.labels !== undefined) {
    if (!Array.isArray(obj.labels) || obj.labels.length > 20) {
      return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.labels`) };
    }
    const labels: string[] = [];
    for (const [idx, l] of obj.labels.entries()) {
      const parsed = parseTrimmedTemplateText(l, 1, 40, `${label}.labels[${idx}]`);
      if (!parsed.ok) return parsed;
      labels.push(parsed.value);
    }
    out.labels = labels;
  }
  if (obj.statusName !== undefined) {
    const parsed = parseTrimmedTemplateText(obj.statusName, 1, 40, `${label}.statusName`);
    if (!parsed.ok) return parsed;
    out.statusName = parsed.value;
  }
  if (obj.subtasks !== undefined) {
    if (!Array.isArray(obj.subtasks) || obj.subtasks.length > 30) {
      return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.subtasks`) };
    }
    const subtasks: NonNullable<T.WorkTemplateTask["subtasks"]> = [];
    for (const [idx, sub] of obj.subtasks.entries()) {
      if (typeof sub !== "object" || sub === null || Array.isArray(sub)) {
        return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.subtasks[${idx}]`) };
      }
      const subObj = sub as Record<string, unknown>;
      for (const key of Object.keys(subObj)) {
        if (key !== "title" && key !== "description" && key !== "priority") {
          return {
            ok: false,
            reply: fail(400, "invalid_request", `Unknown key "${key}" in ${label}.subtasks[${idx}]`),
          };
        }
      }
      const subTitle = parseTrimmedTemplateText(subObj.title, 1, 300, `${label}.subtasks[${idx}].title`);
      if (!subTitle.ok) return subTitle;
      const entry: NonNullable<T.WorkTemplateTask["subtasks"]>[number] = { title: subTitle.value };
      if (subObj.description !== undefined) {
        if (typeof subObj.description !== "string" || subObj.description.length > 50_000) {
          return {
            ok: false,
            reply: fail(400, "invalid_request", `Invalid ${label}.subtasks[${idx}].description`),
          };
        }
        entry.description = subObj.description;
      }
      if (subObj.priority !== undefined) {
        if (typeof subObj.priority !== "string" || !PRIORITY_SET.has(subObj.priority)) {
          return {
            ok: false,
            reply: fail(400, "invalid_request", `Invalid ${label}.subtasks[${idx}].priority`),
          };
        }
        entry.priority = subObj.priority as T.IssuePriority;
      }
      subtasks.push(entry);
    }
    out.subtasks = subtasks;
  }
  if (obj.checklists !== undefined) {
    if (!Array.isArray(obj.checklists) || obj.checklists.length > 20) {
      return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.checklists`) };
    }
    const checklists: NonNullable<T.WorkTemplateTask["checklists"]> = [];
    for (const [idx, cl] of obj.checklists.entries()) {
      if (typeof cl !== "object" || cl === null || Array.isArray(cl)) {
        return { ok: false, reply: fail(400, "invalid_request", `Invalid ${label}.checklists[${idx}]`) };
      }
      const clObj = cl as Record<string, unknown>;
      for (const key of Object.keys(clObj)) {
        if (key !== "title" && key !== "items") {
          return {
            ok: false,
            reply: fail(400, "invalid_request", `Unknown key "${key}" in ${label}.checklists[${idx}]`),
          };
        }
      }
      const clTitle = parseTrimmedTemplateText(clObj.title, 1, 200, `${label}.checklists[${idx}].title`);
      if (!clTitle.ok) return clTitle;
      if (!Array.isArray(clObj.items) || clObj.items.length > 50) {
        return {
          ok: false,
          reply: fail(400, "invalid_request", `Invalid ${label}.checklists[${idx}].items`),
        };
      }
      const items: string[] = [];
      for (const [itemIdx, item] of clObj.items.entries()) {
        const parsed = parseTrimmedTemplateText(
          item,
          1,
          300,
          `${label}.checklists[${idx}].items[${itemIdx}]`,
        );
        if (!parsed.ok) return parsed;
        items.push(parsed.value);
      }
      checklists.push({ title: clTitle.value, items });
    }
    out.checklists = checklists;
  }
  return { ok: true, value: out };
}

/**
 * Validates and normalizes every internal field and limit of a template payload, mirroring
 * `apps/server/src/routes/work-productivity.ts` and `apps/server/src/work-templates.ts` (S9).
 */
function parseWorkTemplatePayload(
  kind: T.WorkTemplateKind,
  raw: unknown,
): ParseResult<T.WorkTemplatePayload> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reply: fail(400, "invalid_request", "Invalid payload") };
  }
  const obj = raw as Record<string, unknown>;
  const allowed = ["color", "icon", "defaultView", "statuses", "tasks", "task"];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return { ok: false, reply: fail(400, "invalid_request", `Unknown key "${key}" in payload`) };
    }
  }
  const out: T.WorkTemplatePayload = {};
  if (obj.color !== undefined) {
    if (obj.color !== null && (typeof obj.color !== "string" || !PROJECT_TONE_SET.has(obj.color))) {
      return { ok: false, reply: fail(400, "invalid_request", "Invalid payload.color") };
    }
    out.color = obj.color as T.ProjectTone | null;
  }
  if (obj.icon !== undefined) {
    if (obj.icon === null) out.icon = null;
    else {
      const icon = parseTrimmedTemplateText(obj.icon, 1, 64, "payload.icon");
      if (!icon.ok) return icon;
      out.icon = icon.value;
    }
  }
  if (obj.defaultView !== undefined) {
    if (typeof obj.defaultView !== "string" || !VIEW_TYPE_SET.has(obj.defaultView)) {
      return { ok: false, reply: fail(400, "invalid_request", "Invalid payload.defaultView") };
    }
    out.defaultView = obj.defaultView as T.ProjectViewType;
  }
  if (obj.statuses !== undefined) {
    if (!Array.isArray(obj.statuses) || obj.statuses.length > 25) {
      return { ok: false, reply: fail(400, "invalid_request", "Invalid payload.statuses") };
    }
    const statuses: NonNullable<T.WorkTemplatePayload["statuses"]> = [];
    for (const [idx, st] of obj.statuses.entries()) {
      if (typeof st !== "object" || st === null || Array.isArray(st)) {
        return { ok: false, reply: fail(400, "invalid_request", `Invalid payload.statuses[${idx}]`) };
      }
      const stObj = st as Record<string, unknown>;
      for (const key of Object.keys(stObj)) {
        if (key !== "name" && key !== "stage" && key !== "color") {
          return {
            ok: false,
            reply: fail(400, "invalid_request", `Unknown key "${key}" in payload.statuses[${idx}]`),
          };
        }
      }
      const stName = parseTrimmedTemplateText(stObj.name, 1, 40, `payload.statuses[${idx}].name`);
      if (!stName.ok) return stName;
      if (typeof stObj.stage !== "string" || !STAGE_SET.has(stObj.stage)) {
        return { ok: false, reply: fail(400, "invalid_request", `Invalid payload.statuses[${idx}].stage`) };
      }
      const entry: NonNullable<T.WorkTemplatePayload["statuses"]>[number] = {
        name: stName.value,
        stage: stObj.stage as T.IssueStage,
      };
      if (stObj.color !== undefined) {
        if (stObj.color !== null && (typeof stObj.color !== "string" || !PROJECT_TONE_SET.has(stObj.color))) {
          return { ok: false, reply: fail(400, "invalid_request", `Invalid payload.statuses[${idx}].color`) };
        }
        entry.color = stObj.color as T.ProjectTone | null;
      }
      statuses.push(entry);
    }
    out.statuses = statuses;
  }
  if (obj.tasks !== undefined) {
    if (!Array.isArray(obj.tasks) || obj.tasks.length > MAX_TEMPLATE_TASKS) {
      return {
        ok: false,
        reply: fail(400, "invalid_request", `At most ${MAX_TEMPLATE_TASKS} root tasks per template`),
      };
    }
    const tasks: T.WorkTemplateTask[] = [];
    for (const [idx, t] of obj.tasks.entries()) {
      const parsed = parseTemplateTaskDef(t, `payload.tasks[${idx}]`);
      if (!parsed.ok) return parsed;
      tasks.push(parsed.value);
    }
    out.tasks = tasks;
  }
  if (obj.task !== undefined) {
    const parsed = parseTemplateTaskDef(obj.task, "payload.task");
    if (!parsed.ok) return parsed;
    out.task = parsed.value;
  }

  if (kind === "task") {
    if (!out.task) {
      return { ok: false, reply: fail(400, "invalid_request", "A task template requires a task definition") };
    }
    if (out.tasks !== undefined || out.statuses !== undefined) {
      return {
        ok: false,
        reply: fail(400, "invalid_request", "A task template cannot define project tasks or statuses"),
      };
    }
  } else {
    if (out.task !== undefined) {
      return {
        ok: false,
        reply: fail(400, "invalid_request", "A project template uses tasks instead of task"),
      };
    }
    if (out.statuses && out.statuses.length > 0) {
      const covered = new Set(out.statuses.map((st) => st.stage));
      const missingStages = STAGES.filter((st) => !covered.has(st));
      if (missingStages.length > 0) {
        return {
          ok: false,
          reply: fail(
            400,
            "invalid_request",
            `Custom project statuses must include at least one status per stage (missing: ${missingStages.join(", ")})`,
          ),
        };
      }
    }
  }

  const list = out.tasks ?? (out.task ? [out.task] : []);
  let totalIssues = 0;
  let totalItems = 0;
  for (const t of list) {
    totalIssues += 1 + (t.subtasks?.length ?? 0);
    for (const cl of t.checklists ?? []) totalItems += cl.items.length;
  }
  if (totalIssues > MAX_TEMPLATE_TOTAL_ISSUES) {
    return {
      ok: false,
      reply: fail(
        400,
        "invalid_request",
        `At most ${MAX_TEMPLATE_TOTAL_ISSUES} tasks and subtasks per template`,
      ),
    };
  }
  if (totalItems > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL) {
    return {
      ok: false,
      reply: fail(
        400,
        "invalid_request",
        `At most ${MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL} checklist items per template`,
      ),
    };
  }
  return { ok: true, value: out };
}

export class FakeWork {
  columns: FakeColumn[] = [];
  sectors: FakeWorkSector[] = [];
  projects: FakeProject[] = [];
  projectMembers: FakeProjectMember[] = [];
  projectStatuses: FakeColumn[] = [];
  issues: FakeIssue[] = [];
  checklists: (T.IssueChecklist & { workspaceId: string })[] = [];
  links: (T.IssueLink & { workspaceId: string })[] = [];
  workTags: (T.WorkTag & { workspaceId: string })[] = [];
  workTemplates: (T.WorkTemplate & { workspaceId: string })[] = [];
  activity: FakeActivity[] = [];
  events: FakeEvent[] = [];
  proposals: FakeProposal[] = [];
  /** Busy time from people's other calendars, by person. */
  busy: { userId: string; start: string; end: string }[] = [];
  /** Each event's history, newest first. */
  changes: (T.CalendarEventChange & { workspaceId: string })[] = [];
  /** Skipped routine runs, as `routineId|at`. */
  skips = new Set<string>();
  feeds = new Map<string, string>();
  outside: (T.OutsideCalendar & { workspaceId: string; userId: string })[] = [];
  /** Whether the server has Google set up: the one setting every person shares. */
  googleConfigured = true;
  /** Each person's connection, by `workspaceId|userId`. */
  googleBy = new Map<string, T.GoogleCalendarStatus>();
  googleOf(scope: { workspaceId: string; user: { id: string } }): T.GoogleCalendarStatus {
    const key = `${scope.workspaceId}|${scope.user.id}`;
    const status = this.googleBy.get(key) ?? {
      configured: this.googleConfigured,
      email: null,
      error: null,
      imported: 0,
      push: false,
      sent: 0,
      syncedAt: null,
    };
    status.configured = this.googleConfigured;
    this.googleBy.set(key, status);
    return status;
  }
  routines: FakeRoutine[] = [];
  runs: FakeRoutineRun[] = [];
  versions: FakeRoutineVersion[] = [];
  /** The run-now keys already used. */
  runKeys = new Set<string>();
  /** Sessions, sub-issues, blocking, typed fields, saved views and the AI's answers. */
  readonly extras = new FakeIssueExtras();

  constructor(private readonly host: Host) {}

  clear(): void {
    this.columns = [];
    this.sectors = [];
    this.projects = [];
    this.projectMembers = [];
    this.projectStatuses = [];
    this.issues = [];
    this.checklists = [];
    this.links = [];
    this.workTags = [];
    this.workTemplates = [];
    this.activity = [];
    this.events = [];
    this.proposals = [];
    this.busy = [];
    this.changes = [];
    this.skips = new Set();
    this.feeds = new Map();
    this.outside = [];
    this.googleBy = new Map();
    this.routines = [];
    this.runs = [];
    this.versions = [];
    this.runKeys = new Set();
    this.extras.clear();
  }

  /** The board every workspace starts with: one column per stage, named after it. */
  private board(workspaceId: string): FakeColumn[] {
    let own = this.columns.filter((column) => column.workspaceId === workspaceId);
    if (own.length === 0) {
      own = STAGES.map((stage, position) => ({
        id: `col_${workspaceId}_${stage}`,
        workspaceId,
        name: "",
        position,
        stage,
        agentId: null,
      }));
      this.columns.push(...own);
    }
    return own.sort((a, b) => a.position - b.position);
  }

  seed(): void {
    this.clear();
    const ws = "workspace_birchwood";
    const cols = this.board(ws);
    const col = (stage: T.IssueStage) => cols.find((column) => column.stage === stage)?.id ?? "";
    const ana: T.ActorRef = { type: "person", id: "usr_ana" };
    const seededAt = "2026-11-02T09:00:00.000Z";
    this.sectors = [
      {
        id: "sec_print",
        workspaceId: ws,
        archivedAt: null,
        memberIds: ["usr_ana", "usr_jonas", "usr_iris"],
        leadIds: ["usr_ana"],
      },
    ];
    this.projects = [
      {
        id: "prj_catalogue",
        workspaceId: ws,
        sectorId: "sec_print",
        name: "Spring catalogue",
        description: "Print proofs, paper stock and press schedule.",
        color: "cobalt",
        icon: null,
        visibility: "workspace",
        position: 0,
        defaultView: "list",
        archivedAt: null,
        createdBy: "usr_ana",
        createdAt: seededAt,
        updatedAt: seededAt,
      },
      {
        id: "prj_roadmap",
        workspaceId: ws,
        sectorId: null,
        name: "Q4 roadmap",
        description: "Private leadership planning.",
        color: "violet",
        icon: null,
        visibility: "private",
        position: 1,
        defaultView: "board",
        archivedAt: null,
        createdBy: "usr_ana",
        createdAt: seededAt,
        updatedAt: seededAt,
      },
    ];
    this.projectMembers = [
      {
        workspaceId: ws,
        projectId: "prj_roadmap",
        userId: "usr_ana",
        role: "manager",
        createdAt: seededAt,
      },
    ];
    this.projectStatuses = this.projects.flatMap((project) =>
      DEFAULT_PROJECT_STATUSES.map((st, position) => ({
        id: `col_${project.id}_${st.stage}`,
        workspaceId: ws,
        projectId: project.id,
        name: st.name,
        stage: st.stage,
        color: st.color,
        position,
        agentId: null,
      })),
    );
    this.workTemplates = [
      {
        id: "wtpl_launch_project",
        workspaceId: ws,
        projectId: null,
        kind: "project",
        name: "Product launch",
        description: "Launch workflow with custom stages, starter tasks, subtasks, and checklist.",
        payload: {
          color: "teal",
          defaultView: "board",
          statuses: [
            { name: "Planning", stage: "todo", color: "ink" },
            { name: "Building", stage: "in_progress", color: "cobalt" },
            { name: "Review", stage: "reviewing", color: "amber" },
            { name: "Launched", stage: "done", color: "moss" },
            { name: "Dropped", stage: "canceled", color: "clay" },
          ],
          tasks: [
            {
              title: "Confirm launch scope",
              priority: "high",
              statusName: "Planning",
              labels: ["launch"],
              subtasks: [
                { title: "Review pricing", priority: "medium" },
                { title: "Sign off timeline", priority: "low" },
              ],
              checklists: [{ title: "Sign-off", items: ["Product review", "QA smoke test"] }],
            },
            {
              title: "Publish announcement",
              priority: "medium",
              statusName: "Review",
            },
          ],
        },
        createdBy: "usr_ana",
        createdAt: seededAt,
        updatedAt: seededAt,
      },
      {
        id: "wtpl_bug_triage",
        workspaceId: ws,
        projectId: null,
        kind: "task",
        name: "Bug triage",
        description: "Structured bug investigation with repro steps and verification checklist.",
        payload: {
          task: {
            title: "Investigate bug report",
            priority: "high",
            labels: ["bug"],
            subtasks: [
              { title: "Reproduce locally", priority: "high" },
              { title: "Add regression test", priority: "medium" },
            ],
            checklists: [{ title: "Verification", items: ["Confirm root cause", "Verify fix on staging"] }],
          },
        },
        createdBy: "usr_ana",
        createdAt: seededAt,
        updatedAt: seededAt,
      },
    ];
    this.add(ws, {
      title: "Reprint the spring catalogue",
      description: "The paper stock changed. Check the proofs before **Friday**.",
      criteria: [
        { id: "crit_proofs", text: "Proofs approved", done: true },
        { id: "crit_order", text: "Paper ordered", done: false },
      ],
      columnId: col("todo"),
      priority: "high",
      assignee: { type: "person", id: "usr_jonas" },
      createdBy: ana,
    });
    const notes = this.add(ws, {
      title: "Draft the release notes",
      columnId: col("in_progress"),
      assignee: ana,
      delegate: { type: "agent", id: "agt_scout" },
      createdBy: ana,
    });
    this.add(ws, {
      title: "Archive the old invoices",
      columnId: col("done"),
      createdBy: ana,
      priority: "low",
    });
    const first = this.issues.find((issue) => issue.number === 1);
    if (first !== undefined) first.dueDate = "2026-11-11";
    this.extras.sessions.push({
      id: "ises_notes",
      workspaceId: ws,
      activities: [
        {
          at: "2026-11-10T09:00:00.000Z",
          kind: "thought",
          runId: "run_notes",
          seq: 1,
          text: "Reading last month's changes.",
        },
      ],
      agentId: "agt_scout",
      brief: null,
      capUsd: null,
      channelId: "dm_agt_scout_usr_ana",
      costUsd: 0.04,
      createdAt: "2026-11-10T09:00:00.000Z",
      endedAt: null,
      issueId: notes.id,
      issueNumber: notes.number,
      issueTitle: notes.title,
      lastActivityAt: "2026-11-10T09:05:00.000Z",
      reason: null,
      requestedBy: "usr_ana",
      runId: "run_notes",
      state: "active",
      trigger: "assign",
      updatedAt: "2026-11-10T09:05:00.000Z",
    });
    this.events = [
      this.event(ws, {
        id: "evt_review",
        title: "Print run review",
        start: "2026-11-12T14:00:00.000Z",
        end: "2026-11-12T15:00:00.000Z",
        createdBy: ana,
        location: "Press room",
      }),
    ];
    this.proposals = [
      {
        id: "prp_sync",
        workspaceId: ws,
        agentId: "agt_scout",
        title: "Paper supplier call",
        start: "2026-11-13T15:00:00.000Z",
        end: "2026-11-13T15:30:00.000Z",
        note: "They answer before noon on Fridays.",
        options: [{ start: "2026-11-13T15:00:00.000Z", end: "2026-11-13T15:30:00.000Z" }],
        participants: [ana],
        status: "pending",
        chosen: null,
        decidedBy: null,
        eventId: null,
      },
    ];
    this.routines = [
      this.routine(ws, {
        id: "rtn_digest",
        name: "Morning digest",
        agentId: "agt_scout",
        createdBy: "usr_ana",
        prompt: "Sum up yesterday's print queue.",
        trigger: { kind: "schedule", rule: { freq: "daily", times: ["09:00"], timezone: "UTC" } },
        target: { kind: "dm" },
        active: true,
        nextFireAt: "2026-11-15T09:00:00.000Z",
        lastRun: { at: "2026-11-14T09:00:00.000Z", status: "ok" },
      }),
      this.routine(ws, {
        id: "rtn_invoices",
        name: "Invoice watcher",
        agentId: "agt_tally",
        createdBy: "usr_jonas",
        prompt: "File each invoice that arrives.",
        trigger: { kind: "webhook" },
        target: { kind: "channel", channelId: "ch_print" },
        active: false,
        webhookUrl: "https://vanr.test/api/v1/hooks/routines/rtn_invoices",
      }),
    ];
    this.runs = [
      {
        id: "rrun_1",
        routineId: "rtn_digest",
        at: "2026-11-14T09:00:00.000Z",
        attempt: 1,
        channelId: "ch_general",
        finishedAt: "2026-11-14T09:01:00.000Z",
        messageId: "msg_digest",
        notBefore: null,
        reason: null,
        runId: "run_digest",
        scheduledFor: "2026-11-14T09:00:00.000Z",
        startedAt: "2026-11-14T09:00:00.000Z",
        status: "ok",
        summary: "Three jobs printed, one waiting for paper.",
        summaryKey: null,
        summaryVars: null,
        threadId: "msg_digest",
        trigger: "schedule",
        version: 1,
        replayOf: null,
        wouldDo: null,
      },
    ];
    this.versions = this.routines.map((routine) => ({
      routineId: routine.id,
      n: 1,
      author: { type: "person", id: routine.createdBy },
      content: contentOf(routine),
      createdAt: routine.createdAt,
      restoredFrom: null,
    }));
  }

  event(
    workspaceId: string,
    fields: Partial<FakeEvent> & Pick<FakeEvent, "id" | "title" | "start" | "end" | "createdBy">,
  ): FakeEvent {
    return {
      workspaceId,
      allDay: false,
      description: null,
      endDate: null,
      location: null,
      participants: [],
      recurrence: null,
      rule: null,
      startDate: null,
      timezone: "UTC",
      exdates: [],
      until: null,
      ...fields,
    };
  }

  routine(
    workspaceId: string,
    fields: Partial<T.Routine> &
      Pick<T.Routine, "id" | "name" | "agentId" | "createdBy" | "prompt" | "trigger" | "target">,
  ): FakeRoutine {
    return {
      workspaceId,
      active: false,
      createdAt: this.host.now().toISOString(),
      lastRun: null,
      nextFireAt: null,
      pausedReason: null,
      policy: {
        missed: "once",
        missedWindowMin: 60,
        overlap: "skip",
        maxCostUsd: 2,
        maxSteps: 12,
        maxMinutes: 30,
        retries: 2,
        pauseAfterFailures: 3,
        alert: "dm",
        review: false,
      },
      recentFires: [],
      running: false,
      webhookHasSecret: false,
      webhookUrl: null,
      triggers: [fields.trigger],
      version: 1,
      draft: null,
      ...fields,
    };
  }

  /** The occurrences of an event that touch [from, to): a single one, or a daily or weekly series by day. */
  private occurrences(event: FakeEvent, from: Date, to: Date): T.CalendarEvent[] {
    const length = Date.parse(event.end) - Date.parse(event.start);
    const one = (start: Date): T.CalendarEvent => {
      const { workspaceId: _w, exdates: _x, until: _u, ...rest } = event;
      return {
        ...rest,
        start: start.toISOString(),
        end: new Date(start.getTime() + length).toISOString(),
        // Each occurrence of a whole-day series carries its own days: its local day where the rule lives, and as many
        // days as the first one spans (local days, whatever a clock change does to the hours).
        ...(event.allDay &&
          event.startDate !== null && {
            startDate: localDate(start, event.rule?.timezone || event.timezone),
            endDate: new Date(
              Date.parse(`${localDate(start, event.rule?.timezone || event.timezone)}T00:00:00Z`) +
                (Date.parse(`${event.endDate ?? event.startDate}T00:00:00Z`) -
                  Date.parse(`${event.startDate}T00:00:00Z`)),
            )
              .toISOString()
              .slice(0, 10),
          }),
        seriesId: event.rule === null ? null : event.id,
        instanceStart: event.rule === null ? null : start.toISOString(),
      };
    };
    if (event.rule === null) {
      return Date.parse(event.end) > from.getTime() && Date.parse(event.start) < to.getTime()
        ? [one(new Date(event.start))]
        : [];
    }
    // The engine's own expansion, as the server: the interval, the weekdays where the rule lives, the count.
    const { times: _times, ...rule } = event.rule;
    const starts = occurrences(
      {
        ...rule,
        timezone: rule.timezone || event.timezone,
        start: event.start,
        ...(event.until !== null && { until: new Date(Date.parse(event.until) - 1).toISOString() }),
      },
      { from: new Date(from.getTime() - length), to, limit: 500 },
    );
    return starts
      .filter((at) => !event.exdates.includes(at.toISOString()) && at.getTime() + length > from.getTime())
      .map(one);
  }

  /**
   * What a saved event answers: a series its first occurrence, which may come days or weeks after its start (a
   * weekday series from a Saturday, a monthly one); one with none left, the event as saved.
   */
  private firstOf(event: FakeEvent): T.CalendarEvent {
    const start = new Date(event.start);
    const [first] = this.occurrences(event, start, new Date(start.getTime() + 2 * 366 * 86_400_000));
    if (first !== undefined) return first;
    const { workspaceId: _w, exdates: _x, until: _u, ...rest } = event;
    return { ...rest, seriesId: null, instanceStart: null };
  }

  private seesEvent(scope: Scope, event: FakeEvent): boolean {
    const people = event.participants.filter((each) => each.type === "person");
    return (
      event.workspaceId === scope.workspaceId &&
      ((event.createdBy.type === "person" && event.createdBy.id === scope.user.id) ||
        people.length === 0 ||
        people.some((each) => each.id === scope.user.id))
    );
  }

  /** A new published version with this content, as the server's `saveRoutine`. */
  private publish(routine: FakeRoutine, content: T.RoutineContent, by: string, restoredFrom: number | null) {
    const n = this.versions.some((each) => each.routineId === routine.id) ? routine.version + 1 : 1;
    const [trigger = routine.trigger] = content.triggers;
    Object.assign(routine, content, { trigger, version: n });
    this.versions.push({
      routineId: routine.id,
      n,
      author: { type: "person", id: by },
      content,
      createdAt: this.host.now().toISOString(),
      restoredFrom,
    });
  }

  /** A run that already ended well: the fake has no agent working. */
  private addRun(
    routine: FakeRoutine,
    fields: Pick<T.RoutineRun, "trigger" | "summary"> & Partial<T.RoutineRun>,
  ): FakeRoutineRun {
    const at = this.host.now().toISOString();
    const run: FakeRoutineRun = {
      id: this.host.id("rrun"),
      routineId: routine.id,
      at,
      attempt: 1,
      channelId: "ch_general",
      finishedAt: at,
      messageId: null,
      notBefore: null,
      reason: null,
      runId: null,
      scheduledFor: null,
      startedAt: at,
      status: "ok",
      summaryKey: null,
      summaryVars: null,
      threadId: null,
      version: routine.version,
      replayOf: null,
      wouldDo: null,
      ...fields,
    };
    this.runs.unshift(run);
    if (run.trigger !== "test") routine.lastRun = { at, status: "ok" };
    return run;
  }

  private viewRoutine(routine: FakeRoutine): T.Routine {
    const { workspaceId: _, ...rest } = routine;
    return rest;
  }

  private add(
    workspaceId: string,
    fields: Partial<T.Issue> & Pick<T.Issue, "title" | "columnId" | "createdBy">,
  ) {
    const at = this.host.now().toISOString();
    const number =
      Math.max(0, ...this.issues.filter((i) => i.workspaceId === workspaceId).map((i) => i.number)) + 1;
    const top = Math.min(
      1024,
      ...this.issues.filter((i) => i.columnId === fields.columnId).map((i) => i.boardPosition),
    );
    const issue: FakeIssue = {
      id: this.host.id("iss"),
      workspaceId,
      number,
      assignee: null,
      archivedAt: null,
      blockedBy: [],
      blocks: [],
      boardPosition: top - 1024,
      channelId: null,
      completedAt: null,
      createdAt: at,
      criteria: [],
      debates: [],
      delegate: null,
      delegatedSectorId: null,
      delegation: null,
      description: "",
      dueDate: null,
      fields: {},
      files: [],
      labels: [],
      parent: null,
      priority: "none",
      projectId: null,
      pullRequests: [],
      session: null,
      sessionCapUsd: null,
      source: { kind: "manual" },
      startDate: null,
      status: "todo",
      subIssues: [],
      subtaskPosition: null,
      triage: null,
      updatedAt: at,
      work: null,
      ...fields,
    };
    issue.status = this.stageOf(issue.columnId);
    if (issue.status === "done" && (issue.completedAt ?? null) === null) issue.completedAt = at;
    this.issues.push(issue);
    this.log(issue, fields.createdBy, "created", "created the issue");
    return issue;
  }

  private stageOf(columnId: string): T.IssueStage {
    return (
      this.columns.find((column) => column.id === columnId)?.stage ??
      this.projectStatuses.find((column) => column.id === columnId)?.stage ??
      "todo"
    );
  }

  private log(
    issue: FakeIssue,
    author: T.ActorRef,
    event: string,
    said: string,
    vars?: Record<string, string>,
  ) {
    this.activity.push({
      id: this.host.id("iact"),
      issueId: issue.id,
      attachments: [],
      author,
      auto: false,
      createdAt: this.host.now().toISOString(),
      event,
      kind: "event",
      text: said,
      textKey: `issues.activity.${event}`,
      textVars: vars ?? null,
    });
  }

  private requireWritableSector(scope: Scope, sectorId: string): FilesReply | null {
    const sec = this.sectors.find((x) => x.workspaceId === scope.workspaceId && x.id === sectorId);
    const isAdmin = scope.role === "owner" || scope.role === "admin";
    if (!sec || (!isAdmin && !sec.memberIds.includes(scope.user.id))) {
      return fail(404, "not_found", "Sector not found");
    }
    if (sec.archivedAt !== null) {
      return fail(409, "sector.archived", "The sector is archived");
    }
    return null;
  }

  private projectAudience(project: FakeProject): "workspace" | string[] {
    if (project.visibility === "workspace") return "workspace";
    const wsPeople = this.host.people(project.workspaceId);
    const memberSet = new Set(wsPeople.map((p) => p.userId));
    const ids = new Set(
      wsPeople.filter((p) => p.role === "owner" || p.role === "admin").map((p) => p.userId),
    );
    if (project.visibility === "sector") {
      if (project.sectorId) {
        const sec = this.sectors.find(
          (x) => x.workspaceId === project.workspaceId && x.id === project.sectorId,
        );
        for (const uid of sec?.memberIds ?? []) {
          if (memberSet.has(uid)) ids.add(uid);
        }
      } else if (project.createdBy && memberSet.has(project.createdBy)) {
        ids.add(project.createdBy);
      }
    } else {
      for (const pm of this.projectMembers) {
        if (
          pm.workspaceId === project.workspaceId &&
          pm.projectId === project.id &&
          memberSet.has(pm.userId)
        ) {
          ids.add(pm.userId);
        }
      }
    }
    return [...ids].sort();
  }

  private emitProjectAudience(
    workspaceId: string,
    audience: "workspace" | string[],
    type: "project.updated" | "project.deleted",
    projectId: string,
  ): void {
    const event = { type, projectId };
    if (audience === "workspace") {
      this.host.emit(workspaceId, event);
      return;
    }
    for (const userId of audience) this.host.emitToUser(workspaceId, userId, event);
  }

  private emitProjectTransition(
    workspaceId: string,
    projectId: string,
    before: "workspace" | string[],
    after: "workspace" | string[],
  ): void {
    if (after === "workspace") {
      this.host.emit(workspaceId, { type: "project.updated", projectId });
      return;
    }
    const afterSet = new Set(after);
    const previous = before === "workspace" ? this.host.people(workspaceId).map((p) => p.userId) : before;
    for (const userId of previous) {
      if (!afterSet.has(userId)) {
        this.host.emitToUser(workspaceId, userId, { type: "project.deleted", projectId });
      }
    }
    for (const userId of after) {
      this.host.emitToUser(workspaceId, userId, { type: "project.updated", projectId });
    }
  }

  private projectRole(scope: Scope, project: FakeProject): "none" | "viewer" | "editor" | "manager" {
    if (project.workspaceId !== scope.workspaceId) return "none";
    if (scope.role === "owner" || scope.role === "admin") return "manager";
    const isCreator = project.createdBy !== null && project.createdBy === scope.user.id;
    const sec = project.sectorId
      ? this.sectors.find((x) => x.workspaceId === scope.workspaceId && x.id === project.sectorId)
      : undefined;
    if (project.visibility === "workspace") {
      return isCreator || sec?.leadIds.includes(scope.user.id) ? "manager" : "editor";
    }
    if (project.visibility === "sector") {
      if (!project.sectorId) return isCreator ? "manager" : "none";
      if (!sec?.memberIds.includes(scope.user.id)) return "none";
      return isCreator || sec.leadIds.includes(scope.user.id) ? "manager" : "editor";
    }
    const pm = this.projectMembers.find(
      (x) => x.workspaceId === scope.workspaceId && x.projectId === project.id && x.userId === scope.user.id,
    );
    return pm?.role ?? "none";
  }

  private statusesOfProject(workspaceId: string, projectId: string): T.ProjectStatus[] {
    return this.projectStatuses
      .filter((x) => x.workspaceId === workspaceId && x.projectId === projectId)
      .sort((a, b) => a.position - b.position)
      .map(({ workspaceId: _, ...st }) => st);
  }

  private saveProjectStatusOrder(ordered: FakeColumn[]): void {
    const sorted = [...ordered].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
    sorted.forEach((st, idx) => {
      st.position = idx;
    });
  }

  private viewProject(scope: Scope, project: FakeProject): T.Project {
    const { workspaceId: _, ...rest } = project;
    const openIssueCount = this.issues.filter(
      (issue) =>
        issue.projectId === project.id &&
        (issue.archivedAt ?? null) === null &&
        !isClosed(this.stageOf(issue.columnId)) &&
        this.sees(scope, issue),
    ).length;
    return {
      ...rest,
      openIssueCount,
      statuses: this.statusesOfProject(project.workspaceId, project.id),
    };
  }

  private viewProjectMember(pm: FakeProjectMember): T.ProjectMember {
    const person = this.host.people(pm.workspaceId).find((x) => x.userId === pm.userId);
    return {
      projectId: pm.projectId,
      userId: pm.userId,
      role: pm.role,
      createdAt: pm.createdAt,
      ...(person ? { name: person.name, handle: person.handle } : {}),
    };
  }

  private sees(scope: Scope, issue: FakeIssue): boolean {
    if (issue.workspaceId !== scope.workspaceId) return false;
    if (issue.projectId) {
      const project = this.projects.find(
        (p) => p.workspaceId === scope.workspaceId && p.id === issue.projectId,
      );
      if (!project || this.projectRole(scope, project) === "none") return false;
    }
    return (
      issue.channelId === null || this.host.readsChannel(scope.user.id, issue.channelId, scope.workspaceId)
    );
  }

  private boardFor(workspaceId: string, projectId: string | null): FakeColumn[] {
    if (projectId === null) return this.board(workspaceId);
    return this.projectStatuses
      .filter((col) => col.workspaceId === workspaceId && col.projectId === projectId)
      .sort((a, b) => a.position - b.position);
  }

  private projectAllowsAgent(project: FakeProject): boolean {
    return (
      project.visibility === "workspace" || (project.visibility === "sector" && project.sectorId !== null)
    );
  }

  /** Whether `scope` can view a project (for project-scoped Drive files). */
  canSeeProject(scope: Scope, projectId: string): boolean {
    const project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === projectId);
    return project !== undefined && this.projectRole(scope, project) !== "none";
  }

  /** Whether a project is restricted (`private` or `sector`) for search visibility parity. */
  isProjectRestricted(workspaceId: string, projectId: string): boolean {
    const project = this.projects.find((p) => p.workspaceId === workspaceId && p.id === projectId);
    return project === undefined || project.visibility !== "workspace";
  }

  /** Validates project upload/comment access (404 invisible, 403 viewer, null allowed). */
  checkProjectUpload(scope: Scope, projectId: string): FilesReply | null {
    const project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === projectId);
    if (!project) return fail(404, "not_found", "Project not found");
    const role = this.projectRole(scope, project);
    if (role === "none") return fail(404, "not_found", "Project not found");
    if (role === "viewer") return fail(403, "forbidden", "You don't have permission for this project action");
    return null;
  }

  /** Validates that an issue exists, is writable by `scope`, and currently matches `(projectId, channelId)`. */
  checkIssueUploadScope(
    scope: Scope,
    issueId: string,
    expected: { projectId: string | null; channelId: string | null },
  ): FilesReply | null {
    const issue = this.issues.find((each) => each.id === issueId && this.sees(scope, each));
    if (!issue) return missing();
    if (issue.projectId) {
      const denied = this.checkProjectUpload(scope, issue.projectId);
      if (denied) return denied;
    }
    if ((issue.projectId ?? null) !== expected.projectId || issue.channelId !== expected.channelId) {
      return fail(409, "issue.scope_changed", "This task changed project or channel; retry your upload");
    }
    return null;
  }

  private checkFileAttachment(
    scope: Scope,
    fileId: string,
    target: { projectId: string | null; channelId: string | null },
  ): FilesReply | null {
    if (this.host.getVisibleFile) {
      const file = this.host.getVisibleFile(scope.user.id, fileId, scope.workspaceId);
      if (!file) return fail(404, "not_found", "File not found");
      if (
        (file.projectId !== null && file.projectId !== target.projectId) ||
        (file.channelId !== null && file.channelId !== target.channelId)
      ) {
        return fail(
          400,
          "invalid_request",
          "This file belongs to a different project or channel than the task",
        );
      }
      return null;
    }
    if (this.host.canSeeFile && !this.host.canSeeFile(scope.user.id, fileId, scope.workspaceId)) {
      return fail(404, "not_found", "File not found");
    }
    return null;
  }

  private hydrateActivity(scope: Scope, entry: FakeActivity): T.IssueActivity {
    const { issueId: _, ...rest } = entry;
    const attachments = this.host.canSeeFile
      ? entry.attachments.filter((id) => this.host.canSeeFile?.(scope.user.id, id, scope.workspaceId))
      : entry.attachments;
    const pageRefs: T.IssuePageRef[] = [];
    if (entry.pageRefs && entry.pageRefs.length > 0) {
      for (const ref of entry.pageRefs) {
        const live = this.host.resolveWikiPage ? this.host.resolveWikiPage(scope, ref.pageId) : ref;
        if (live) pageRefs.push(live);
      }
    }
    return {
      ...rest,
      attachments,
      ...(pageRefs.length > 0 ? { pageRefs } : { pageRefs: undefined }),
    };
  }

  private parseHttpUrl(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2000) return null;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  private resolveLink(scope: Scope, link: T.IssueLink & { workspaceId: string }): T.IssueLink | null {
    const { workspaceId: _, ...rest } = link;
    if (link.targetKind === "wiki_page") {
      if (!link.targetId) return null;
      const page = this.host.resolveWikiPage?.(scope, link.targetId) ?? null;
      if (!page) return null;
      return {
        ...rest,
        targetId: page.pageId,
        targetMeta: page.slug ? { slug: page.slug } : null,
        label: link.label?.trim() || page.title,
        url: null,
      };
    }
    if (link.targetKind === "base") {
      if (!link.targetId) return null;
      const base = this.host.resolveBase?.(scope, link.targetId) ?? null;
      if (!base) return null;
      return {
        ...rest,
        targetId: base.id,
        targetMeta: null,
        label: link.label?.trim() || base.title,
        url: null,
      };
    }
    if (link.targetKind === "base_row") {
      const databaseId = link.targetMeta?.databaseId;
      if (!link.targetId || !databaseId) return null;
      const row =
        this.host.resolveBaseRow?.(scope, databaseId, link.targetId, link.targetMeta?.tableId) ?? null;
      if (!row) return null;
      return {
        ...rest,
        targetId: row.id,
        targetMeta: { databaseId: row.databaseId, tableId: row.tableId },
        label: link.label?.trim() || row.title || "Untitled",
        url: null,
      };
    }
    const safeUrl = link.url ? this.parseHttpUrl(link.url) : null;
    if (!safeUrl) return null;
    return { ...rest, targetId: null, targetMeta: null, url: safeUrl };
  }

  /** Whether an issue with `issueId` exists in `workspaceId` regardless of reader visibility (S21). */
  issueExists(workspaceId: string, issueId: string): boolean {
    return this.issues.some((each) => each.workspaceId === workspaceId && each.id === issueId);
  }

  /** Looks up an issue visible to `scope` with its project restriction and audience, for `FakeDebates`. */
  issueForDebate(
    scope: Scope,
    issueId: string,
  ):
    | {
        id: string;
        number: number;
        channelId: string | null;
        projectId: string | null;
        projectRestricted: boolean;
        projectAudience: "workspace" | string[];
      }
    | undefined {
    const issue = this.issues.find((each) => each.id === issueId && this.sees(scope, each));
    if (issue === undefined) return undefined;
    const project = issue.projectId
      ? this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === issue.projectId)
      : undefined;
    return {
      id: issue.id,
      number: issue.number,
      channelId: issue.channelId,
      projectId: issue.projectId ?? null,
      projectRestricted: project !== undefined && project.visibility !== "workspace",
      projectAudience: project !== undefined ? this.projectAudience(project) : "workspace",
    };
  }

  private emitIssueUpdated(issue: FakeIssue): void {
    const event = { type: "issue.updated", issueId: issue.id };
    const project = issue.projectId
      ? this.projects.find((p) => p.workspaceId === issue.workspaceId && p.id === issue.projectId)
      : undefined;
    const projAud = project ? this.projectAudience(project) : "workspace";
    if (projAud === "workspace" && issue.channelId === null) {
      this.host.emit(issue.workspaceId, event);
      return;
    }
    const projSet = projAud === "workspace" ? null : new Set(projAud);
    for (const person of this.host.people(issue.workspaceId)) {
      if (projSet !== null && !projSet.has(person.userId)) continue;
      if (
        issue.channelId !== null &&
        !this.host.readsChannel(person.userId, issue.channelId, issue.workspaceId)
      ) {
        continue;
      }
      this.host.emitToUser(issue.workspaceId, person.userId, event);
    }
  }

  private view(issue: FakeIssue, scope: Scope): T.Issue {
    const { workspaceId: _, ...rest } = this.extras.decorate(this.kit, issue, scope) as FakeIssue;
    const files = this.host.canSeeFile
      ? rest.files.filter((fileId) => this.host.canSeeFile?.(scope.user.id, fileId, scope.workspaceId))
      : rest.files;
    return { ...rest, files, status: this.stageOf(issue.columnId) };
  }

  private kit!: IssueKit<FakeIssue>;

  operations(): Record<
    string,
    (params: Record<string, unknown>, session: string | undefined, raw?: unknown) => FilesReply
  > {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>, raw?: unknown) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined, raw?: unknown) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params, raw);
      };
    const withProject = (
      need: "view" | "manage",
      handler: (scope: Scope, project: FakeProject, params: Record<string, unknown>) => FilesReply,
    ) =>
      within((scope, params) => {
        const project = this.projects.find(
          (p) => p.workspaceId === scope.workspaceId && p.id === params.projectId,
        );
        if (!project) return fail(404, "not_found", "Project not found");
        const role = this.projectRole(scope, project);
        if (role === "none") return fail(404, "not_found", "Project not found");
        if (need === "manage" && role !== "manager") return fail(403, "forbidden", "Forbidden");
        return handler(scope, project, params);
      });
    const checkProjectAction = (
      scope: Scope,
      projectId: string,
      need: "view" | "create_task" | "edit_task" | "manage" | "delegate",
    ): FakeProject | FilesReply => {
      const project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === projectId);
      if (!project) return fail(404, "not_found", "Project not found");
      const role = this.projectRole(scope, project);
      if (role === "none") return fail(404, "not_found", "Project not found");
      if (need === "manage" && role !== "manager") return fail(403, "forbidden", "Forbidden");
      if ((need === "create_task" || need === "edit_task" || need === "delegate") && role === "viewer") {
        return fail(403, "forbidden", "Forbidden");
      }
      if (need === "delegate" && !this.projectAllowsAgent(project)) {
        return fail(403, "forbidden", "Agents cannot be delegated tasks in a private project");
      }
      return project;
    };
    const checkIssueEdit = (scope: Scope, issue: FakeIssue): FilesReply | null => {
      if (!issue.projectId) return null;
      const project = this.projects.find(
        (p) => p.workspaceId === scope.workspaceId && p.id === issue.projectId,
      );
      if (!project || this.projectRole(scope, project) === "viewer") {
        return fail(403, "forbidden", "You don't have permission for this task action");
      }
      return null;
    };
    const checkDateRange = (startDate: string | null, dueDate: string | null): FilesReply | null => {
      if (startDate !== null && !isIsoDate(startDate))
        return fail(400, "invalid_request", "Invalid startDate");
      if (dueDate !== null && !isIsoDate(dueDate)) return fail(400, "invalid_request", "Invalid dueDate");
      if (startDate !== null && dueDate !== null && startDate > dueDate) {
        return fail(400, "issue.date_range", "startDate must be on or before dueDate");
      }
      return null;
    };
    const checkParentScope = (
      parent: FakeIssue,
      projectId: string | null,
      channelId: string | null,
    ): FilesReply | null => {
      if ((projectId ?? null) !== (parent.projectId ?? null)) {
        return fail(400, "issue.parent_scope", "Subtask must stay in its parent's project");
      }
      if ((channelId ?? null) !== (parent.channelId ?? null)) {
        return fail(400, "issue.parent_scope", "Subtask must stay within its parent's channel");
      }
      return null;
    };
    const viewChecklist = (c: T.IssueChecklist & { workspaceId: string }): T.IssueChecklist => {
      const { workspaceId: _, ...rest } = c;
      return {
        ...rest,
        items: [...c.items].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt)),
      };
    };

    const withIssue = (
      handler: (scope: Scope, issue: FakeIssue, params: Record<string, unknown>) => FilesReply,
    ) =>
      within((scope, params) => {
        const issue = this.issues.find((each) => each.id === params.issueId);
        return issue === undefined || !this.sees(scope, issue) ? missing() : handler(scope, issue, params);
      });
    const me = (scope: Scope): T.ActorRef => ({ type: "person", id: scope.user.id });
    const talks = (scope: Scope, agentId: string | null) =>
      this.host
        .agents(scope.workspaceId, scope.user.id)
        .find((agent) => agent.id === agentId && agent.reachable);

    const configures = (scope: Scope) => scope.role === "admin" || scope.role === "owner";
    this.kit = {
      now: () => this.host.now().toISOString(),
      id: (prefix) => this.host.id(prefix),
      issues: () => this.issues,
      sees: (scope, issue) => this.sees(scope, issue),
      view: (issue, scope) => this.view(issue, scope),
      log: (issue, author, event, said, vars) => this.log(issue, author, event, said, vars),
      talks,
      messages: () => this.host.messages(),
      readsChannel: (userId, channelId, workspaceId) =>
        this.host.readsChannel(userId, channelId, workspaceId),
      within,
      withIssue,
      canEdit: (scope, issue) => checkIssueEdit(scope, issue),
      projectRole: (scope, projectId) => {
        const project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === projectId);
        return project ? this.projectRole(scope, project) : "none";
      },
      emitProjectUpdated: (workspaceId, projectId) => {
        const project = this.projects.find((p) => p.workspaceId === workspaceId && p.id === projectId);
        if (project) {
          this.emitProjectAudience(workspaceId, this.projectAudience(project), "project.updated", project.id);
        }
      },
    };
    const extras = this.extras;
    /** An agent in the assignee's place still works, as the server reads it: it becomes the delegate. */
    const people = (params: Record<string, unknown>, issue?: FakeIssue) => {
      const assignee = params.assignee as T.ActorRef | null | undefined;
      const delegate = params.delegate as T.ActorRef | null | undefined;
      if (assignee?.type === "agent")
        return {
          assignee: issue?.assignee ?? null,
          delegate: delegate !== undefined ? delegate : assignee,
        };
      return {
        assignee: assignee === undefined ? (issue?.assignee ?? null) : assignee,
        delegate: delegate === undefined ? (issue?.delegate ?? null) : delegate,
      };
    };
    const limitOf = (value: unknown) => (value as T.DelegationLimit | null | undefined) ?? null;
    /** The server's `canSeeRoutine`: its creator, an admin, whoever reads its channel; Drive and debates for all. */
    const seesRoutine = (scope: Scope, routine: FakeRoutine) =>
      routine.createdBy === scope.user.id ||
      configures(scope) ||
      (routine.target.kind === "channel"
        ? this.host.readsChannel(scope.user.id, routine.target.channelId, scope.workspaceId)
        : routine.target.kind === "file" || routine.target.kind === "debate");
    /** Who may change an event: whoever added it, takes part in it, or sets the workspace up. */
    const editsEvent = (scope: Scope, event: { createdBy: T.ActorRef; participants: T.ActorRef[] }) =>
      (event.createdBy.type === "person" && event.createdBy.id === scope.user.id) ||
      event.participants.some((each) => each.type === "person" && each.id === scope.user.id) ||
      configures(scope);
    /**
     * As the server: who a proposal is for, or whoever reads the conversation its card is in (an admin, for one
     * without a card) reads it; anyone else gets a missing one. Who it is for, or such an admin, decides.
     */
    const readsProposal = (scope: Scope, proposal: FakeProposal) =>
      proposal.participants.some((each) => each.type === "person" && each.id === scope.user.id) ||
      (proposal.channelId !== undefined
        ? this.host.readsChannel(scope.user.id, proposal.channelId, scope.workspaceId)
        : configures(scope));
    const decides = (scope: Scope, proposal: FakeProposal) =>
      readsProposal(scope, proposal) &&
      (configures(scope) ||
        proposal.participants.some((each) => each.type === "person" && each.id === scope.user.id));
    const withRoutine = (
      handler: (scope: Scope, routine: FakeRoutine, params: Record<string, unknown>) => FilesReply,
      edit = false,
    ) =>
      within((scope, params) => {
        const routine = this.routines.find(
          (each) => each.id === params.routineId && each.workspaceId === scope.workspaceId,
        );
        if (routine === undefined || !seesRoutine(scope, routine))
          return fail(404, "not_found", "Routine not found");
        if (edit && routine.createdBy !== scope.user.id && !configures(scope)) {
          return fail(403, "forbidden", "Only who created the routine or an admin can change it");
        }
        return handler(scope, routine, params);
      });

    const calendar = {
      getCalendar: within((scope, params) => {
        const from = new Date(String(params.from));
        const to = new Date(String(params.to));
        const events = this.events
          .filter((event) => this.seesEvent(scope, event))
          .flatMap((event) => this.occurrences(event, from, to))
          .sort((a, b) => a.start.localeCompare(b.start));
        const fromDate = String(params.from).slice(0, 10);
        const toDate = String(params.to).slice(0, 10);
        const dueItems = this.issues
          .filter(
            (issue) =>
              this.sees(scope, issue) &&
              (issue.archivedAt ?? null) === null &&
              !isClosed(this.stageOf(issue.columnId)) &&
              issue.dueDate !== null &&
              issue.dueDate >= fromDate &&
              (issue.startDate ?? issue.dueDate) <= toDate,
          )
          .map((issue) => ({
            issueId: issue.id,
            number: issue.number,
            title: issue.title,
            date: issue.dueDate ?? "",
            startDate: issue.startDate ?? null,
            projectId: issue.projectId ?? null,
            priority: issue.priority,
            assignee: issue.assignee?.type === "person" ? issue.assignee : null,
            delegate: issue.delegate ?? null,
          }));
        const routines = this.routines
          .filter(
            (routine) =>
              routine.workspaceId === scope.workspaceId &&
              routine.active &&
              routine.nextFireAt !== null &&
              seesRoutine(scope, routine),
          )
          .filter(
            (routine) =>
              routine.nextFireAt !== null &&
              Date.parse(routine.nextFireAt) >= from.getTime() &&
              Date.parse(routine.nextFireAt) < to.getTime(),
          )
          .map((routine) => ({
            routineId: routine.id,
            name: routine.name,
            at: routine.nextFireAt ?? "",
            agentId: routine.agentId,
            target: routine.target,
            estimate: { calls: null, recent: null, upToUsd: routine.target.kind === "file" ? 0.4 : null },
            canSkip: routine.createdBy === scope.user.id || configures(scope),
            ...(this.skips.has(`${routine.id}|${routine.nextFireAt}`) && { skipped: true }),
          }));
        const eventRoutines = this.routines
          .filter(
            (routine) =>
              routine.workspaceId === scope.workspaceId && routine.active && seesRoutine(scope, routine),
          )
          .flatMap((routine) =>
            routine.triggers
              .filter((each) => each.kind === "email" || each.kind === "event" || each.kind === "webhook")
              .map((each) => ({
                routineId: routine.id,
                name: routine.name,
                agentId: routine.agentId,
                kind: each.kind,
              })),
          );
        const proposals = this.proposals
          .filter((proposal) => proposal.workspaceId === scope.workspaceId && proposal.status === "pending")
          .filter((proposal) =>
            proposal.participants.some((each) => each.type === "person" && each.id === scope.user.id),
          )
          .map(({ workspaceId: _w, ...rest }) => rest);
        const busy = this.busy
          .filter((each) => each.userId === scope.user.id)
          .filter((each) => Date.parse(each.start) < to.getTime() && Date.parse(each.end) > from.getTime())
          .map(({ start, end }) => ({ start, end }));
        return reply(200, { events, dueItems, routines, eventRoutines, proposals, busy, sessions: [] });
      }),
      createCalendarEvent: within((scope, params) => {
        const title = text(params.title)?.trim() ?? "";
        if (title === "" || title.length > 200)
          return fail(400, "invalid_request", "A title of 1 to 200 characters");
        if (Date.parse(String(params.end)) <= Date.parse(String(params.start))) {
          return fail(400, "calendar.end_before_start", "The event must end after it starts");
        }
        const rule = (params.rule as T.RecurrenceRule | null | undefined) ?? null;
        const event = this.event(scope.workspaceId, {
          id: this.host.id("evt"),
          title,
          start: new Date(String(params.start)).toISOString(),
          end: new Date(String(params.end)).toISOString(),
          allDay: params.allDay === true,
          // Whole days carry their first and last day (the last one inclusive) in the event's zone,
          // as the server answers them.
          ...(params.allDay === true && {
            startDate: localDate(new Date(String(params.start)), text(params.timezone) ?? "UTC"),
            endDate: localDate(new Date(Date.parse(String(params.end)) - 1), text(params.timezone) ?? "UTC"),
          }),
          rule,
          recurrence: rule?.freq ?? null,
          timezone: text(params.timezone) ?? "UTC",
          location: text(params.location) ?? null,
          description: text(params.description) ?? null,
          createdBy: { type: "person", id: scope.user.id },
        });
        this.events.push(event);
        return reply(201, this.firstOf(event));
      }),
      deleteCalendarEvent: within((scope, params) => {
        const event = this.events.find((each) => each.id === params.eventId && this.seesEvent(scope, each));
        if (event === undefined) return fail(404, "not_found", "Event not found");
        if (!editsEvent(scope, event))
          return fail(403, "forbidden", "Only who created the event can change it");
        const at = text(params.instanceStart);
        if (event.rule !== null && at !== undefined && params.scope === "this")
          event.exdates.push(new Date(at).toISOString());
        else if (event.rule !== null && at !== undefined && params.scope === "following")
          event.until = new Date(at).toISOString();
        else this.events = this.events.filter((each) => each !== event);
        return reply(204, null);
      }),
      confirmCalendarProposal: within((scope, params) => {
        const proposal = this.proposals.find(
          (each) => each.id === params.proposalId && each.workspaceId === scope.workspaceId,
        );
        if (proposal === undefined || !readsProposal(scope, proposal))
          return fail(404, "not_found", "Proposal not found");
        if (!decides(scope, proposal)) return fail(403, "forbidden", "Only a participant decides");
        if (proposal.status !== "pending")
          return fail(409, "calendar.proposal_closed", "This proposal was already answered");
        const option = typeof params.option === "number" ? params.option : 0;
        const picked = proposal.options[option] ?? (option === 0 ? proposal : undefined);
        if (picked === undefined) return fail(400, "calendar.proposal_option", "That time isn't offered");
        proposal.status = "confirmed";
        proposal.chosen = option;
        proposal.decidedBy = scope.user.id;
        const event = this.event(scope.workspaceId, {
          id: this.host.id("evt"),
          title: proposal.title,
          start: picked.start,
          end: picked.end,
          participants: proposal.participants,
          description: proposal.note,
          createdBy: { type: "agent", id: proposal.agentId },
        });
        this.events.push(event);
        proposal.eventId = event.id;
        return reply(201, this.occurrences(event, new Date(event.start), new Date(event.end))[0]);
      }),
      dismissCalendarProposal: within((scope, params) => {
        const proposal = this.proposals.find(
          (each) => each.id === params.proposalId && each.workspaceId === scope.workspaceId,
        );
        if (proposal === undefined || !readsProposal(scope, proposal))
          return fail(404, "not_found", "Proposal not found");
        if (!decides(scope, proposal)) return fail(403, "forbidden", "Only a participant decides");
        if (proposal.status !== "pending")
          return fail(409, "calendar.proposal_closed", "This proposal was already answered");
        proposal.status = "dismissed";
        proposal.decidedBy = scope.user.id;
        return reply(204, null);
      }),
      getCalendarProposal: within((scope, params) => {
        const proposal = this.proposals.find(
          (each) => each.id === params.proposalId && each.workspaceId === scope.workspaceId,
        );
        // Who it is for, or whoever reads the conversation its card is in: the others don't learn of it.
        if (proposal === undefined || !readsProposal(scope, proposal))
          return fail(404, "not_found", "Proposal not found");
        const { workspaceId: _w, channelId: _c, ...rest } = proposal;
        return reply(200, rest);
      }),
      updateCalendarEvent: within((scope, params) => {
        const found = this.events.find((each) => each.id === params.eventId && this.seesEvent(scope, each));
        if (found === undefined) return fail(404, "not_found", "Event not found");
        if (!editsEvent(scope, found))
          return fail(403, "forbidden", "Only who created the event can change it");
        // "Only this one" of a series: the occurrence leaves it and becomes a single event, which the change reaches.
        // It must still be one of the series (a resend after it left is a 404), and it leaves only once the change
        // is valid.
        if (params.ifSingle === true && found.rule !== null)
          return fail(409, "calendar.became_series", "The event became a series after you opened it");
        const instance = text(params.instanceStart);
        let event = found;
        let detached = false;
        if (found.rule !== null && params.scope === "this" && instance !== undefined) {
          const at = new Date(instance);
          const still = this.occurrences(found, at, new Date(at.getTime() + 1)).some(
            (each) => Date.parse(each.start) === at.getTime(),
          );
          if (!still) return fail(404, "not_found", "Occurrence not found");
          detached = true;
          const { workspaceId: _w, exdates: _x, until: _u, ...fields } = found;
          event = this.event(scope.workspaceId, {
            ...fields,
            id: this.host.id("evt"),
            start: at.toISOString(),
            end: new Date(at.getTime() + Date.parse(found.end) - Date.parse(found.start)).toISOString(),
            rule: null,
            recurrence: null,
          });
        }
        const ifStart = text(params.ifStart);
        const ifEnd = text(params.ifEnd);
        if (
          (ifStart !== undefined && Date.parse(ifStart) !== Date.parse(event.start)) ||
          (ifEnd !== undefined && Date.parse(ifEnd) !== Date.parse(event.end))
        )
          return fail(409, "calendar.changed_since", "Someone moved the event after you");
        const start = text(params.start) ?? event.start;
        const end = text(params.end) ?? event.end;
        if (Date.parse(end) <= Date.parse(start))
          return fail(400, "calendar.end_before_start", "The event must end after it starts");
        if (detached) {
          found.exdates.push(new Date(event.start).toISOString());
          this.events.push(event);
        }
        const before = { title: event.title, start: event.start, end: event.end };
        event.start = new Date(start).toISOString();
        event.end = new Date(end).toISOString();
        if (text(params.title) !== undefined) event.title = text(params.title) ?? event.title;
        if (params.location !== undefined) event.location = text(params.location) ?? null;
        if (params.description !== undefined) event.description = text(params.description) ?? null;
        if (typeof params.timezone === "string") event.timezone = params.timezone;
        if (typeof params.allDay === "boolean") event.allDay = params.allDay;
        event.startDate = event.allDay ? localDate(new Date(event.start), event.timezone) : null;
        event.endDate = event.allDay ? localDate(new Date(Date.parse(event.end) - 1), event.timezone) : null;
        if (params.rule !== undefined) {
          event.rule = (params.rule as T.RecurrenceRule | null) ?? null;
          event.recurrence = event.rule?.freq ?? null;
        }
        this.changes.unshift({
          id: this.host.id("ech"),
          workspaceId: scope.workspaceId,
          eventId: event.id,
          actionId: null,
          actor: { type: "person", id: scope.user.id },
          kind: "updated",
          before,
          after: { title: event.title, start: event.start, end: event.end },
          at: this.host.now().toISOString(),
          undone: false,
        });
        return reply(200, this.firstOf(event));
      }),
      listCalendarEventChanges: within((scope, params) => {
        const event = this.events.find((each) => each.id === params.eventId && this.seesEvent(scope, each));
        if (event === undefined) return fail(404, "not_found", "Event not found");
        return reply(200, {
          changes: this.changes
            .filter((each) => each.eventId === event.id)
            .map(({ workspaceId: _w, ...rest }) => rest),
        });
      }),
      getCalendarFeed: within((scope) => {
        const made = this.feeds.get(`${scope.workspaceId}|${scope.user.id}`);
        return reply(200, { active: made !== undefined, createdAt: made ?? null });
      }),
      createCalendarFeed: within((scope) => {
        const at = this.host.now().toISOString();
        this.feeds.set(`${scope.workspaceId}|${scope.user.id}`, at);
        return reply(201, {
          active: true,
          createdAt: at,
          url: `https://vanr.test/api/v1/calendar-feeds/ics_${this.host.id("tok")}.ics`,
        });
      }),
      revokeCalendarFeed: within((scope) => {
        this.feeds.delete(`${scope.workspaceId}|${scope.user.id}`);
        return reply(204, null);
      }),
      listOutsideCalendars: within((scope) =>
        reply(200, {
          calendars: this.outside
            .filter((each) => each.workspaceId === scope.workspaceId && each.userId === scope.user.id)
            .map(({ workspaceId: _w, userId: _u, ...rest }) => rest),
        }),
      ),
      addOutsideCalendar: within((scope, params) => {
        const kind: "caldav" | "ics" = params.kind === "caldav" ? "caldav" : "ics";
        const username = typeof params.username === "string" ? params.username : undefined;
        const password = typeof params.password === "string" ? params.password : undefined;
        if ((username !== undefined || password !== undefined) && kind !== "caldav") {
          return fail(400, "invalid_input", "Credentials are only supported for CalDAV calendars");
        }
        if (password !== undefined && !username) {
          return fail(400, "invalid_input", "Username is required when password is provided");
        }
        let url: URL;
        try {
          const raw = text(params.url) ?? "";
          url = new URL(kind === "ics" ? raw.replace(/^webcals?:/, "https:") : raw);
        } catch {
          return fail(400, "invalid_url", "That is not a valid address");
        }
        if (url.protocol !== "https:") return fail(400, "invalid_url", "Use an https:// address");
        if (url.hostname === "localhost" || url.hostname.startsWith("10."))
          return fail(400, "blocked_host", "That address is on a private network");
        const calendar = {
          id: this.host.id("ocal"),
          workspaceId: scope.workspaceId,
          userId: scope.user.id,
          name: text(params.name) ?? "",
          host: url.host,
          kind,
          busyCount: 0,
          error: null,
          fetchedAt: this.host.now().toISOString(),
        };
        this.outside.push(calendar);
        const { workspaceId: _w, userId: _u, ...rest } = calendar;
        return reply(201, rest);
      }),
      refreshOutsideCalendar: within((scope, params) => {
        const calendar = this.outside.find(
          (each) =>
            each.id === params.calendarId &&
            each.workspaceId === scope.workspaceId &&
            each.userId === scope.user.id,
        );
        if (calendar === undefined) return fail(404, "not_found", "Calendar not found");
        calendar.fetchedAt = this.host.now().toISOString();
        const { workspaceId: _w, userId: _u, ...rest } = calendar;
        return reply(200, rest);
      }),
      deleteOutsideCalendar: within((scope, params) => {
        const before = this.outside.length;
        this.outside = this.outside.filter(
          (each) =>
            !(
              each.id === params.calendarId &&
              each.workspaceId === scope.workspaceId &&
              each.userId === scope.user.id
            ),
        );
        return this.outside.length === before
          ? fail(404, "not_found", "Calendar not found")
          : reply(204, null);
      }),
      getGoogleCalendar: within((scope) => reply(200, this.googleOf(scope))),
      connectGoogleCalendar: within(() =>
        this.googleConfigured
          ? reply(200, { url: "https://accounts.google.com/o/oauth2/v2/auth?state=fake" })
          : fail(404, "calendar.google_unconfigured", "Google Calendar is not set up on this server"),
      ),
      syncGoogleCalendar: within((scope) => {
        const mine = this.googleOf(scope);
        if (mine.email === null) return fail(404, "not_found", "Google Calendar is not connected");
        mine.syncedAt = this.host.now().toISOString();
        return reply(200, mine);
      }),
      disconnectGoogleCalendar: within((scope) => {
        this.googleBy.delete(`${scope.workspaceId}|${scope.user.id}`);
        return reply(204, null);
      }),
    };

    const routines = {
      listRoutines: within((scope) =>
        reply(200, {
          routines: this.routines
            .filter((each) => each.workspaceId === scope.workspaceId && seesRoutine(scope, each))
            .map((each) => this.viewRoutine(each)),
        }),
      ),
      createRoutine: within((scope, params) => {
        // As the server: a sector's process runs with no agent, anything else with none gets the Principal Agent.
        const target = params.target as T.RoutineTarget;
        const principal = this.host
          .agents(scope.workspaceId, scope.user.id)
          .find((agent) => agent.isPrimary === true && agent.archivedAt === null)?.id;
        const agentId = text(params.agentId) ?? (target.kind === "process" ? null : (principal ?? ""));
        if (agentId !== null && talks(scope, agentId) === undefined)
          return fail(403, "forbidden", "You can't talk to this agent");
        const triggers = (params.triggers as T.RoutineTrigger[] | undefined) ?? [
          params.trigger as T.RoutineTrigger,
        ];
        const [trigger = { kind: "webhook" }] = triggers;
        const routine = this.routine(scope.workspaceId, {
          id: this.host.id("rtn"),
          name: text(params.name) ?? "Routine",
          agentId,
          createdBy: scope.user.id,
          prompt: text(params.prompt) ?? "",
          trigger,
          triggers,
          target,
          active: params.active === true,
          ...(params.policy !== undefined && { policy: params.policy as T.RoutinePolicy }),
          ...(triggers.some((each) => each.kind === "webhook") && {
            webhookUrl: `https://vanr.test/api/v1/hooks/routines/${agentId ?? "process"}`,
          }),
        });
        this.routines.push(routine);
        this.publish(routine, contentOf(routine), scope.user.id, null);
        return reply(201, this.viewRoutine(routine));
      }),
      // Published over the version the screen edited: another publication in between answers 409.
      updateRoutine: withRoutine((scope, routine, params) => {
        if (typeof params.active === "boolean") {
          routine.active = params.active;
          if (params.active) routine.pausedReason = null;
        }
        const edit = editOf(params);
        if (Object.keys(edit).length === 0) return reply(200, this.viewRoutine(routine));
        if (params.version !== undefined && params.version !== routine.version)
          return fail(409, "routine.changed", "The routine changed since it was opened");
        if (params.draftRevision !== undefined && routine.draft?.revision !== params.draftRevision)
          return fail(409, "routine.changed", "The draft changed since it was opened");
        this.publish(routine, { ...contentOf(routine), ...edit }, scope.user.id, null);
        if (params.draftRevision !== undefined) routine.draft = null;
        return reply(200, this.viewRoutine(routine));
      }, true),
      saveRoutineDraft: withRoutine((scope, routine, params) => {
        if (
          (params.version !== undefined && params.version !== routine.version) ||
          (params.draftRevision !== undefined && (routine.draft?.revision ?? null) !== params.draftRevision)
        )
          return fail(409, "routine.changed", "The routine changed since it was opened");
        routine.draft = {
          ...(routine.draft ?? contentOf(routine)),
          ...editOf(params),
          baseVersion:
            typeof params.version === "number"
              ? params.version
              : (routine.draft?.baseVersion ?? routine.version),
          revision: this.host.id("rdr"),
          updatedAt: this.host.now().toISOString(),
          updatedBy: scope.user.id,
        };
        return reply(200, this.viewRoutine(routine));
      }, true),
      discardRoutineDraft: withRoutine((_scope, routine, params) => {
        if ((routine.draft?.revision ?? null) !== (params.revision ?? null))
          return fail(409, "routine.changed", "The draft changed since it was opened");
        routine.draft = null;
        return reply(200, this.viewRoutine(routine));
      }, true),
      publishRoutineDraft: withRoutine((scope, routine, params) => {
        if ((routine.draft?.revision ?? null) !== (params.revision ?? null))
          return fail(409, "routine.changed", "The draft changed since it was opened");
        if (routine.draft === null) return fail(400, "routine.no_draft", "There is no draft to publish");
        if (routine.draft.baseVersion !== routine.version)
          return fail(409, "routine.changed", "The routine changed since the draft was saved");
        const {
          updatedAt: _at,
          updatedBy: _by,
          baseVersion: _base,
          revision: _rev,
          ...content
        } = routine.draft;
        this.publish(routine, content, scope.user.id, null);
        routine.draft = null;
        return reply(200, this.viewRoutine(routine));
      }, true),
      listRoutineVersions: withRoutine((_scope, routine) =>
        reply(200, {
          versions: this.versions
            .filter((each) => each.routineId === routine.id)
            .map(({ routineId: _, ...rest }) => rest)
            .slice(-100),
        }),
      ),
      getRoutineVersion: withRoutine((_scope, routine, params) => {
        const found = this.versions.find(
          (each) => each.routineId === routine.id && each.n === Number(params.n),
        );
        if (found === undefined) return fail(404, "not_found", "Version not found");
        const { routineId: _, ...rest } = found;
        return reply(200, rest);
      }),
      restoreRoutineVersion: withRoutine((scope, routine, params) => {
        const n = Number(params.n);
        if (Number(params.version) !== routine.version)
          return fail(409, "routine.changed", "The routine changed since it was opened");
        const old = this.versions.find((each) => each.routineId === routine.id && each.n === n);
        if (old?.content == null) return fail(404, "not_found", "Version not found");
        this.publish(routine, old.content, scope.user.id, n);
        return reply(200, this.viewRoutine(routine));
      }, true),
      // A test records what the writes would do and changes nothing; it lands in the creator's conversation.
      testRoutine: withRoutine((_scope, routine, params) => {
        const given = text(params.key);
        const key = given === undefined ? undefined : `test:${routine.id}:${given}`;
        if (key !== undefined && this.runKeys.has(key))
          return reply(200, { ...this.viewRoutine(routine), running: true, runId: null });
        if (key !== undefined) this.runKeys.add(key);
        const draft = params.draft !== false && routine.draft !== null;
        const run = this.addRun(routine, {
          trigger: "test",
          summary: draft ? "Tested the draft: nothing was changed." : "Tested: nothing was changed.",
          wouldDo: [
            {
              decision: "allow",
              effect: "K1",
              title: "Post a message in the conversation",
              tool: "send_message",
            },
          ],
        });
        return reply(200, { ...this.viewRoutine(routine), running: true, runId: run.id });
      }, true),
      replayRoutineRun: withRoutine((_scope, routine, params) => {
        const source = this.runs.find((each) => each.id === params.runId && each.routineId === routine.id);
        if (source === undefined) return fail(404, "not_found", "Run not found");
        if (source.trigger === "test")
          return fail(400, "routine.replay_test", "A test run can't be replayed");
        const run = this.addRun(routine, { trigger: "replay", replayOf: source.id, summary: "Replayed." });
        return reply(200, { ...this.viewRoutine(routine), running: true, runId: run.id });
      }, true),
      deleteRoutine: withRoutine((_scope, routine) => {
        this.routines = this.routines.filter((each) => each !== routine);
        return reply(204, null);
      }, true),
      duplicateRoutine: withRoutine((scope, routine) => {
        // A copy runs as whoever makes it: an agent they may talk to, a channel they can write in.
        if (talks(scope, routine.agentId) === undefined)
          return fail(403, "forbidden", "You can't talk to this agent");
        if (
          routine.target.kind === "channel" &&
          !this.host.readsChannel(scope.user.id, routine.target.channelId, scope.workspaceId)
        ) {
          return fail(404, "not_found", "Channel not found");
        }
        const copy = {
          ...routine,
          id: this.host.id("rtn"),
          name: `${routine.name} (copy)`,
          active: false,
          createdBy: scope.user.id,
          version: 1,
          draft: null,
        };
        this.routines.push(copy);
        this.publish(copy, contentOf(copy), scope.user.id, null);
        return reply(201, this.viewRoutine(copy));
      }),
      runRoutine: withRoutine((_scope, routine, params) => {
        // The same key twice on one routine (a double click, a resend) runs once, as on the server.
        const given = text(params.key);
        const key = given === undefined ? undefined : `${routine.id}:${given}`;
        if (key !== undefined) {
          if (this.runKeys.has(key)) return reply(200, { ...this.viewRoutine(routine), running: true });
          this.runKeys.add(key);
        }
        this.addRun(routine, { trigger: "manual", summary: "Done by hand." });
        return reply(200, this.viewRoutine(routine));
      }, true),
      skipRoutineRun: withRoutine((_scope, routine, params) => {
        const when = Date.parse(String(params.at));
        if (Number.isNaN(when)) return fail(400, "invalid_request", "A date and time");
        const at = new Date(when).toISOString();
        if (Date.parse(at) <= this.host.now().getTime())
          return fail(400, "routine.skip_past", "That time has already passed");
        if (routine.nextFireAt !== at)
          return fail(400, "routine.skip_not_run", "The routine does not run then");
        if (params.skip === true) this.skips.add(`${routine.id}|${at}`);
        else this.skips.delete(`${routine.id}|${at}`);
        return reply(200, { at, skipped: params.skip === true });
      }, true),
      estimateRoutine: withRoutine(() =>
        reply(200, { calls: null, upToUsd: 2, recent: { runs: 3, avgUsd: 0.12, maxUsd: 0.3 } }),
      ),
      listRoutineRuns: withRoutine((_scope, routine) =>
        reply(200, {
          runs: this.runs
            .filter((run) => run.routineId === routine.id)
            .map(({ routineId: _, ...rest }) => rest),
        }),
      ),
      createRoutineWebhookSecret: withRoutine((_scope, routine) => {
        routine.webhookHasSecret = true;
        return reply(200, { secret: `whsec_${this.host.id("s")}`, url: routine.webhookUrl ?? "" });
      }, true),
      parseRoutineRule: within((_scope, params) => {
        const parsed = parseRulePhrase(text(params.phrase) ?? "", text(params.timezone) ?? "UTC");
        return reply(200, {
          ok: parsed.ok,
          rule: parsed.ok ? parsed.rule : null,
          code: parsed.ok ? null : parsed.code,
          error: parsed.ok ? null : parsed.code,
          description: parsed.ok ? describeRulePhrase(parsed.rule, "en") : null,
          upcomingFireTimes: parsed.ok
            ? nextRuns(parsed.rule, this.host.now(), 4).map((at) => at.toISOString())
            : [],
        });
      }),
      parseRoutineSchedule: within((_scope, params) => {
        const phrase = (text(params.phrase) ?? "").toLowerCase();
        const match = /^every day at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(phrase.trim());
        if (match === null) {
          return reply(200, {
            ok: false,
            trigger: null,
            description: null,
            error: "rule.unknown",
            upcomingFireTimes: [],
          });
        }
        // A 12-hour time only with am or pm; otherwise the hour is taken as written (0 to 23).
        const raw = Number(match[1]);
        if ((match[3] === undefined ? raw > 23 : raw < 1 || raw > 12) || Number(match[2] ?? "0") > 59) {
          return reply(200, {
            ok: false,
            trigger: null,
            description: null,
            error: "rule.unknown",
            upcomingFireTimes: [],
          });
        }
        const hour = match[3] === undefined ? raw : (raw % 12) + (match[3] === "pm" ? 12 : 0);
        const time = `${String(hour).padStart(2, "0")}:${match[2] ?? "00"}`;
        const timezone = text(params.timezone) ?? "UTC";
        return reply(200, {
          ok: true,
          trigger: { kind: "schedule", rule: { freq: "daily", times: [time], timezone } },
          description: null,
          error: null,
          upcomingFireTimes: [
            new Date(Date.parse("2026-11-15T00:00:00.000Z") + hour * 3_600_000).toISOString(),
          ],
        });
      }),
    };

    return {
      ...calendar,
      ...routines,
      listIssueColumns: within((scope) =>
        reply(200, { columns: this.board(scope.workspaceId).map(({ workspaceId: _, ...c }) => c) }),
      ),
      listIssues: within((scope, params) => {
        this.board(scope.workspaceId);
        const q = text(params.q)?.trim().replace(/^#/, "").toLowerCase() ?? "";
        const projectId = text(params.projectId);
        const includeArchived =
          params.includeArchived === "true" ||
          params.includeArchived === "1" ||
          params.includeArchived === true;
        const limit =
          params.limit !== undefined ? Math.min(Math.max(Number(params.limit) || 1, 1), 1000) : 1000;
        const offset = params.offset !== undefined ? Math.max(Number(params.offset) || 0, 0) : 0;
        const found = this.issues
          .filter((issue) => this.sees(scope, issue))
          .filter((issue) => includeArchived || (issue.archivedAt ?? null) === null)
          .filter((issue) =>
            projectId === undefined
              ? true
              : projectId === "none"
                ? (issue.projectId ?? null) === null
                : issue.projectId === projectId,
          )
          .filter(
            (issue) =>
              q === "" ||
              issue.title.toLowerCase().includes(q) ||
              issue.description.toLowerCase().includes(q) ||
              String(issue.number).includes(q),
          )
          .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
        return reply(200, {
          issues: found.slice(offset, offset + limit).map((issue) => this.view(issue, scope)),
        });
      }),
      getIssueBySeq: within((scope, params) => {
        const issue = this.issues.find(
          (each) => String(each.number) === params.issueSeq && this.sees(scope, each),
        );
        return issue === undefined ? missing() : reply(200, this.view(issue, scope));
      }),
      createIssue: within((scope, params) => {
        const title = text(params.title)?.trim() ?? "";
        if (title === "" || title.length > 300)
          return fail(400, "invalid_request", "A title of 1 to 300 characters");
        const parentId = text(params.parentId) ?? null;
        let projectId = "projectId" in params ? (text(params.projectId) ?? null) : null;
        let channelId = text(params.channelId) ?? null;
        if (parentId !== null) {
          const refused = extras.checkParent(this.kit, scope, null, parentId);
          if (refused !== null) return refused;
          const parent = this.issues.find((each) => each.id === parentId && this.sees(scope, each));
          if (parent !== undefined) {
            if (!("projectId" in params) || params.projectId === undefined)
              projectId = parent.projectId ?? null;
            if (!("channelId" in params) || params.channelId === undefined) channelId = parent.channelId;
            const scopeErr = checkParentScope(parent, projectId, channelId);
            if (scopeErr !== null) return scopeErr;
          }
        }
        if (projectId !== null) {
          const proj = checkProjectAction(scope, projectId, "create_task");
          if ("status" in proj) return proj;
        }
        if (channelId !== null && !this.host.readsChannel(scope.user.id, channelId, scope.workspaceId)) {
          return fail(404, "not_found", "Channel not found");
        }
        const cols = this.boardFor(scope.workspaceId, projectId);
        const column =
          params.columnId !== undefined
            ? cols.find((each) => each.id === params.columnId)
            : (cols.find((each) => each.stage === "todo") ?? cols[0]);
        if (column === undefined) return fail(404, "not_found", "Column not found");
        const startDate = "startDate" in params ? (text(params.startDate) ?? null) : null;
        const dueDate = "dueDate" in params ? (text(params.dueDate) ?? null) : null;
        const dateErr = checkDateRange(startDate, dueDate);
        if (dateErr !== null) return dateErr;
        const delegatedSectorId =
          "delegatedSectorId" in params ? (text(params.delegatedSectorId) ?? null) : null;
        if (delegatedSectorId !== null) {
          const secErr = this.requireWritableSector(scope, delegatedSectorId);
          if (secErr !== null) return secErr;
        }
        const fileIds = Array.isArray(params.fileIds) ? [...new Set(params.fileIds.map(String))] : [];
        if (fileIds.length > 50) return fail(400, "invalid_request", "At most 50 files per issue");
        for (const fileId of fileIds) {
          const fileErr = this.checkFileAttachment(scope, fileId, { projectId, channelId });
          if (fileErr !== null) return fileErr;
        }
        const { assignee, delegate } = people(params);
        if (delegate !== null) {
          if (talks(scope, delegate.id) === undefined) {
            return fail(403, "forbidden", "You can't talk to this agent");
          }
          if (projectId !== null) {
            const proj = checkProjectAction(scope, projectId, "delegate");
            if ("status" in proj) return proj;
          }
          const refused = extras.startRefusal(this.kit, scope, column.stage, delegate.id);
          if (refused !== null) return refused;
        }
        const fields = (params.fields as Record<string, T.IssueFieldValue> | undefined) ?? {};
        for (const [id, value] of Object.entries(fields)) {
          const field = extras.fields.find(
            (each) => each.id === id && each.workspaceId === scope.workspaceId,
          );
          if (field === undefined) return fail(400, "issue.field_unknown", "No such field");
          if (value === null || !extras.takes(field, value))
            return fail(400, "issue.field_value", "The field doesn't take that value");
        }
        const criteria = Array.isArray(params.criteria) ? params.criteria.map(String) : [];
        const labels = Array.isArray(params.labels) ? params.labels.map(String) : [];
        const subtaskPosition = typeof params.subtaskPosition === "number" ? params.subtaskPosition : null;
        const issue = this.add(scope.workspaceId, {
          title,
          description: text(params.description) ?? "",
          criteria: criteria.map((each) => ({ id: this.host.id("crit"), text: each, done: false })),
          columnId: column.id,
          projectId,
          channelId,
          priority: (params.priority as T.IssuePriority | undefined) ?? "none",
          // Delegated with no assignee: whoever delegated becomes the assignee.
          assignee: assignee ?? (delegate !== null ? me(scope) : null),
          delegate,
          delegatedSectorId,
          delegation: delegate === null ? null : limitOf(params.delegation),
          startDate,
          dueDate,
          subtaskPosition,
          labels,
          files: fileIds,
          fields,
          sessionCapUsd: (params.sessionCapUsd as number | null | undefined) ?? null,
          createdBy: me(scope),
        });
        if (parentId !== null) extras.parents.set(issue.id, parentId);
        if (delegate !== null) extras.start(this.kit, scope, issue, delegate.id, "create", issue.delegation);
        return reply(201, this.view(issue, scope));
      }),
      updateIssue: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const by = me(scope);
        // Everything is checked before anything changes: a refused patch leaves the issue as it was.
        const next = people(params, issue);
        const currentProjectId = issue.projectId ?? null;
        const nextProjectId = "projectId" in params ? (text(params.projectId) ?? null) : currentProjectId;
        const projectChanged = nextProjectId !== currentProjectId;
        if (projectChanged) {
          const hasChildren = [...extras.parents.values()].some((p) => p === issue.id);
          if (hasChildren) {
            return fail(
              409,
              "issue.has_subtasks",
              "Move or detach subtasks before moving this task to another project",
            );
          }
          if (nextProjectId !== null) {
            const proj = checkProjectAction(scope, nextProjectId, "create_task");
            if ("status" in proj) return proj;
          }
        }
        const parentId = "parentId" in params ? (text(params.parentId) ?? null) : undefined;
        const effectiveParentId = parentId !== undefined ? parentId : (extras.parents.get(issue.id) ?? null);
        if (effectiveParentId !== null && (parentId !== undefined || projectChanged)) {
          const refused = extras.checkParent(this.kit, scope, issue.id, effectiveParentId);
          if (refused !== null) return refused;
          const parent = this.issues.find((each) => each.id === effectiveParentId && this.sees(scope, each));
          if (parent !== undefined) {
            const scopeErr = checkParentScope(parent, nextProjectId, issue.channelId);
            if (scopeErr !== null) return scopeErr;
          }
        }
        const nextStartDate =
          "startDate" in params ? (text(params.startDate) ?? null) : (issue.startDate ?? null);
        const nextDueDate = "dueDate" in params ? (text(params.dueDate) ?? null) : issue.dueDate;
        const dateErr = checkDateRange(nextStartDate, nextDueDate);
        if (dateErr !== null) return dateErr;
        if ("delegatedSectorId" in params && params.delegatedSectorId !== null) {
          const sectorId = text(params.delegatedSectorId);
          if (sectorId) {
            const secErr = this.requireWritableSector(scope, sectorId);
            if (secErr !== null) return secErr;
          }
        }
        const hasFileIds = "fileIds" in params && params.fileIds !== undefined;
        const hasAddFiles = "addFileIds" in params && params.addFileIds !== undefined;
        const hasRemoveFiles = "removeFileIds" in params && params.removeFileIds !== undefined;
        if (hasFileIds && (hasAddFiles || hasRemoveFiles)) {
          return fail(400, "invalid_request", "Cannot combine fileIds with addFileIds or removeFileIds");
        }
        let nextFiles: string[] | undefined;
        if (hasAddFiles || hasRemoveFiles) {
          const toAdd = Array.isArray(params.addFileIds) ? [...new Set(params.addFileIds.map(String))] : [];
          const toRemove = Array.isArray(params.removeFileIds)
            ? [...new Set(params.removeFileIds.map(String))]
            : [];
          for (const fileId of toAdd) {
            const fileErr = this.checkFileAttachment(scope, fileId, {
              projectId: nextProjectId,
              channelId: issue.channelId,
            });
            if (fileErr !== null) return fileErr;
          }
          const currentSet = new Set(issue.files);
          for (const fileId of toRemove) {
            if (
              currentSet.has(fileId) &&
              this.host.canSeeFile &&
              !this.host.canSeeFile(scope.user.id, fileId, scope.workspaceId)
            ) {
              return fail(404, "not_found", "File not found");
            }
          }
          const removeSet = new Set(toRemove);
          const merged: string[] = [];
          const seen = new Set<string>();
          for (const id of issue.files) {
            if (removeSet.has(id) || seen.has(id)) continue;
            seen.add(id);
            merged.push(id);
          }
          for (const id of toAdd) {
            if (seen.has(id)) continue;
            seen.add(id);
            merged.push(id);
          }
          if (merged.length > 50) return fail(400, "invalid_request", "At most 50 files per issue");
          nextFiles = merged;
        } else if (hasFileIds && Array.isArray(params.fileIds)) {
          nextFiles = [...new Set(params.fileIds.map(String))];
          if (nextFiles.length > 50) return fail(400, "invalid_request", "At most 50 files per issue");
          const existingSet = new Set(issue.files);
          for (const fileId of nextFiles) {
            if (existingSet.has(fileId)) {
              if (this.host.canSeeFile && !this.host.canSeeFile(scope.user.id, fileId, scope.workspaceId)) {
                return fail(404, "not_found", "File not found");
              }
            } else {
              const fileErr = this.checkFileAttachment(scope, fileId, {
                projectId: nextProjectId,
                channelId: issue.channelId,
              });
              if (fileErr !== null) return fileErr;
            }
          }
        }
        const prevStage = this.stageOf(issue.columnId);
        const targetCols = this.boardFor(scope.workspaceId, nextProjectId);
        let moveTo: string | null = null;
        let entered: FakeColumn | undefined;
        if (typeof params.columnId === "string") {
          entered = targetCols.find((column) => column.id === params.columnId);
          if (entered === undefined) return fail(404, "not_found", "Column not found");
          if (params.columnId !== issue.columnId) moveTo = params.columnId;
        } else if (projectChanged) {
          entered =
            targetCols.find((column) => column.stage === prevStage) ??
            targetCols.find((column) => column.stage === "todo") ??
            targetCols[0];
          if (entered === undefined) return fail(404, "not_found", "Column not found");
          if (entered.id !== issue.columnId) moveTo = entered.id;
        }
        const columnId = moveTo ?? issue.columnId;
        let nextBoardPosition = typeof params.boardPosition === "number" ? params.boardPosition : undefined;
        if ("after" in params) {
          const inCol = this.issues
            .filter(
              (each) =>
                each.workspaceId === scope.workspaceId && each.columnId === columnId && each.id !== issue.id,
            )
            .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
          if (params.after === null) {
            const first = inCol[0];
            nextBoardPosition = first ? first.boardPosition - 1024 : 0;
          } else {
            const anchorId = text(params.after);
            const anchor = inCol.find((each) => each.id === anchorId && this.sees(scope, each));
            if (anchor === undefined) return missing();
            const idx = inCol.indexOf(anchor);
            const afterNext = inCol[idx + 1];
            nextBoardPosition = afterNext
              ? (anchor.boardPosition + afterNext.boardPosition) / 2
              : anchor.boardPosition + 1024;
          }
        } else if (nextBoardPosition === undefined && moveTo !== null) {
          const inDest = this.issues.filter(
            (each) =>
              each.workspaceId === scope.workspaceId && each.columnId === columnId && each.id !== issue.id,
          );
          nextBoardPosition =
            inDest.length > 0 ? Math.min(...inDest.map((each) => each.boardPosition)) - 1024 : 0;
        }
        const targetProject =
          nextProjectId === null
            ? undefined
            : this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === nextProjectId);
        const targetForbidsAgent = targetProject !== undefined && !this.projectAllowsAgent(targetProject);
        if (next.delegate !== null && next.delegate.id !== issue.delegate?.id) {
          if (talks(scope, next.delegate.id) === undefined)
            return fail(403, "forbidden", "You can't talk to this agent");
        }
        if (typeof params.triage === "string" && issue.triage?.state !== "pending")
          return fail(409, "issue.triage_closed", "This suggestion was already decided");
        const fieldPatch: { field: (typeof extras.fields)[number]; value: T.IssueFieldValue | null }[] = [];
        if (params.fields !== undefined && typeof params.fields === "object" && params.fields !== null) {
          for (const [id, value] of Object.entries(
            params.fields as Record<string, T.IssueFieldValue | null>,
          )) {
            const field = extras.fields.find(
              (each) => each.id === id && each.workspaceId === scope.workspaceId,
            );
            if (field === undefined) return fail(400, "issue.field_unknown", "No such field");
            if (!extras.takes(field, value))
              return fail(400, "issue.field_value", "The field doesn't take that value");
            fieldPatch.push({ field, value });
          }
        }
        // The edit's own delegate (null included) wins over the column's agent.
        const asked =
          "delegate" in params || (params.assignee as T.ActorRef | null | undefined)?.type === "agent";
        // Only entering another open column hands the issue to its agent; reordering in place doesn't.
        const columnAgent =
          !asked && moveTo !== null && entered?.agentId && !isClosed(entered.stage)
            ? { type: "agent" as const, id: entered.agentId }
            : null;
        let delegate = columnAgent ?? next.delegate;
        if (targetForbidsAgent) {
          if (asked && delegate !== null) {
            return fail(403, "forbidden", "Agents cannot be delegated tasks in a private project");
          }
          delegate = null;
        }
        const delegating = delegate !== null && delegate.id !== issue.delegate?.id;
        // Naming the current agent again is a request too: a closed issue refuses it.
        if (delegate !== null && (delegating || asked)) {
          if (nextProjectId !== null) {
            const proj = checkProjectAction(scope, nextProjectId, "delegate");
            if ("status" in proj) return proj;
          }
          const refused = extras.startRefusal(this.kit, scope, this.stageOf(columnId), delegate.id);
          if (refused !== null) return refused;
        }

        const at = this.host.now().toISOString();
        if (typeof params.title === "string") issue.title = params.title;
        if (typeof params.description === "string") issue.description = params.description;
        if (projectChanged) issue.projectId = nextProjectId;
        if (moveTo !== null) {
          const from = this.stageOf(issue.columnId);
          issue.columnId = moveTo;
          const to = this.stageOf(issue.columnId);
          if (from !== to) this.log(issue, by, "status", `moved from ${from} to ${to}`, { from, to });
        }
        if (nextBoardPosition !== undefined) issue.boardPosition = nextBoardPosition;
        if (parentId !== undefined) {
          if (parentId !== null) extras.parents.set(issue.id, parentId);
          else extras.parents.delete(issue.id);
        }
        if (typeof params.triage === "string" && issue.triage !== null) {
          issue.triage = { ...issue.triage, state: params.triage === "accepted" ? "accepted" : "dismissed" };
          this.log(issue, by, `triage_${issue.triage.state}`, "decided the triage");
        }
        if (next.assignee?.id !== issue.assignee?.id) {
          issue.assignee = next.assignee;
          if (issue.assignee === null) this.log(issue, by, "unassigned", "removed the assignee");
          else this.log(issue, by, "assigned", "changed the assignee", { ...issue.assignee });
        }
        if ("delegation" in params) {
          issue.delegation = limitOf(params.delegation);
          this.log(issue, by, "delegation", "changed the delegation limit");
        }
        if ("delegatedSectorId" in params) {
          issue.delegatedSectorId = text(params.delegatedSectorId) ?? null;
        }
        if ("sessionCapUsd" in params) {
          issue.sessionCapUsd = (params.sessionCapUsd as number | null) ?? null;
          this.log(issue, by, "session_cap", "changed the cap", { value: String(issue.sessionCapUsd ?? "") });
        }
        for (const { field, value } of fieldPatch) {
          if (value === null) delete issue.fields[field.id];
          else issue.fields[field.id] = value;
          this.log(issue, by, "field", `changed ${field.name}`, { name: field.name });
        }
        if (delegate?.id !== issue.delegate?.id) {
          issue.delegate = delegate;
          extras.endSessions(issue.id, delegate?.id ?? null, at);
          if (delegate === null) this.log(issue, by, "undelegated", "took the issue back");
          else {
            this.log(issue, by, "delegated", "delegated the issue", { ...delegate });
            // Whoever delegates owns it, when nobody did.
            if (issue.assignee === null) issue.assignee = by;
            issue.status = this.stageOf(issue.columnId);
            extras.start(
              this.kit,
              scope,
              issue,
              delegate.id,
              columnAgent ? "column" : "assign",
              issue.delegation,
            );
          }
        } else if (asked && delegate !== null && !extras.hasOpen(issue.id, delegate.id)) {
          // Asking again for the agent already delegated starts its session when it has none open (the issue
          // may have just been reopened by this edit).
          issue.status = this.stageOf(issue.columnId);
          extras.start(this.kit, scope, issue, delegate.id, "assign", issue.delegation);
        }
        if (typeof params.priority === "string") {
          const from = issue.priority;
          issue.priority = params.priority as T.IssuePriority;
          this.log(issue, by, "priority", `set priority to ${issue.priority}`, { from, to: issue.priority });
        }
        if ("startDate" in params) issue.startDate = nextStartDate;
        if ("dueDate" in params) {
          issue.dueDate = nextDueDate;
          this.log(issue, by, "due", "changed the due date", { date: issue.dueDate ?? "" });
        }
        if ("subtaskPosition" in params) {
          issue.subtaskPosition = typeof params.subtaskPosition === "number" ? params.subtaskPosition : null;
        }
        if (Array.isArray(params.labels)) issue.labels = params.labels.map(String);
        if (nextFiles !== undefined) issue.files = nextFiles;
        if (typeof params.archived === "boolean") {
          issue.archivedAt = params.archived ? (issue.archivedAt ?? at) : null;
        }
        const nextStage = this.stageOf(issue.columnId);
        if (prevStage !== "done" && nextStage === "done") {
          issue.completedAt = issue.completedAt ?? at;
        } else if (prevStage === "done" && nextStage !== "done") {
          issue.completedAt = null;
        }
        issue.status = nextStage;
        issue.updatedAt = at;
        return reply(200, this.view(issue, scope));
      }),
      replaceIssueCriterion: withIssue((scope, issue, params) => {
        const criterion = issue.criteria.find((each) => each.id === params.criterionId);
        if (criterion === undefined) return fail(404, "not_found", "Criterion not found");
        criterion.done = params.done === true;
        this.log(issue, me(scope), criterion.done ? "criterion_done" : "criterion_undone", "", {
          text: criterion.text,
        });
        return reply(200, this.view(issue, scope));
      }),
      getIssueActivity: withIssue((scope, issue) =>
        reply(200, {
          activity: this.activity
            .filter((each) => each.issueId === issue.id)
            .map((each) => this.hydrateActivity(scope, each)),
        }),
      ),
      createIssueComment: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const said = text(params.text)?.trim() ?? "";
        if (said === "" || said.length > 20_000)
          return fail(400, "invalid_request", "A comment of 1 to 20000 characters");
        const rawAttached = Array.isArray(params.attachedFileIds) ? params.attachedFileIds : [];
        if (rawAttached.length > COMMENT_FILES_MAX) {
          return fail(400, "invalid_request", `At most ${COMMENT_FILES_MAX} attachments per comment`);
        }
        const rawPageRefs = Array.isArray(params.pageRefs) ? params.pageRefs : [];
        if (rawPageRefs.length > COMMENT_PAGE_REFS_MAX) {
          return fail(400, "invalid_request", `At most ${COMMENT_PAGE_REFS_MAX} page references per comment`);
        }
        const attachments = [...new Set(rawAttached.map(String))];
        for (const fileId of attachments) {
          const fileErr = this.checkFileAttachment(scope, fileId, {
            projectId: issue.projectId ?? null,
            channelId: issue.channelId,
          });
          if (fileErr !== null) return fileErr;
        }
        const pageRefs: T.IssuePageRef[] = [];
        if (rawPageRefs.length > 0) {
          const seen = new Set<string>();
          for (const rawRef of rawPageRefs as T.IssuePageRef[]) {
            if (!rawRef || typeof rawRef.pageId !== "string" || seen.has(rawRef.pageId)) continue;
            seen.add(rawRef.pageId);
            const live = this.host.resolveWikiPage ? this.host.resolveWikiPage(scope, rawRef.pageId) : rawRef;
            if (!live) return fail(404, "not_found", "Page not found");
            pageRefs.push(live);
          }
        }
        const entry: FakeActivity = {
          id: this.host.id("iact"),
          issueId: issue.id,
          attachments,
          author: me(scope),
          auto: false,
          createdAt: this.host.now().toISOString(),
          event: null,
          kind: "comment",
          ...(pageRefs.length > 0 ? { pageRefs } : {}),
          text: said,
          textKey: null,
          textVars: null,
        };
        this.activity.push(entry);
        const targetProject =
          issue.projectId != null
            ? this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === issue.projectId)
            : undefined;
        const allowsAgents = targetProject === undefined || this.projectAllowsAgent(targetProject);
        // Mirror routes/issues.ts + work-access.ts + issue-sessions.ts: only eligible `@agent` handles in
        // plain `said` start a mention session; `pageRefs`, private projects, closed issues, agents outside
        // the task's channel, and non-delegated agents in sector projects never start a session.
        if (allowsAgents && !isClosed(issue.status)) {
          const handles = parseMentions(said);
          if (handles.length > 0) {
            const visibleAgents = this.host.agents(scope.workspaceId, scope.user.id);
            const isSectorProject = targetProject?.visibility === "sector";
            for (const agent of visibleAgents) {
              if (agent.archivedAt !== null || !agent.reachable) continue;
              if (!handles.includes(agent.handle.toLowerCase())) continue;
              if (
                issue.channelId !== null &&
                this.host.agentInChannel &&
                !this.host.agentInChannel(agent.id, issue.channelId, scope.workspaceId)
              ) {
                continue;
              }
              if (isSectorProject && !(issue.delegate?.type === "agent" && issue.delegate.id === agent.id)) {
                continue;
              }
              extras.start(this.kit, scope, issue, agent.id, "mention", issue.delegation);
            }
          }
        }
        this.emitIssueUpdated(issue);
        return reply(201, this.hydrateActivity(scope, entry));
      }),
      removeCommentAttachment: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const entry = this.activity.find(
          (each) => each.issueId === issue.id && each.id === params.activityId && each.kind === "comment",
        );
        if (!entry) return fail(404, "not_found", "Comment not found");
        const fileId = text(params.fileId) ?? "";
        if (
          !entry.attachments.includes(fileId) ||
          (this.host.canSeeFile && !this.host.canSeeFile(scope.user.id, fileId, scope.workspaceId))
        ) {
          return fail(404, "not_found", "Attachment not found");
        }
        entry.attachments = entry.attachments.filter((id) => id !== fileId);
        this.emitIssueUpdated(issue);
        return reply(200, this.hydrateActivity(scope, entry));
      }),
      listIssueLinks: withIssue((scope, issue) =>
        reply(200, {
          links: this.links
            .filter((l) => l.workspaceId === scope.workspaceId && l.issueId === issue.id)
            .map((l) => this.resolveLink(scope, l))
            .filter((l): l is T.IssueLink => l !== null),
        }),
      ),
      createIssueLink: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const targetKind = text(params.targetKind) as T.IssueLinkKind | undefined;
        if (!targetKind || !["wiki_page", "base", "base_row", "url"].includes(targetKind)) {
          return fail(400, "invalid_request", "Invalid targetKind");
        }
        const label = text(params.label)?.trim() || null;
        const rawTargetId = text(params.targetId)?.trim() || null;
        const rawUrl = text(params.url)?.trim() || null;
        const rawMeta =
          typeof params.targetMeta === "object" && params.targetMeta !== null
            ? (params.targetMeta as T.IssueLinkMeta)
            : null;
        let targetId: string | null = null;
        let targetMeta: T.IssueLinkMeta | null = null;
        let url: string | null = null;
        if (targetKind === "url") {
          if (!rawUrl) return fail(400, "invalid_url", "URL is required");
          if (rawTargetId) return fail(400, "invalid_request", "URL links do not take targetId");
          const parsed = this.parseHttpUrl(rawUrl);
          if (!parsed) return fail(400, "invalid_url", "URL must use http:// or https://");
          url = parsed;
        } else if (targetKind === "wiki_page") {
          if (!rawTargetId || rawUrl) return fail(400, "invalid_request", "Invalid wiki_page link");
          const page = this.host.resolveWikiPage?.(scope, rawTargetId) ?? null;
          if (!page) return fail(404, "not_found", "Page not found");
          targetId = page.pageId;
          targetMeta = page.slug ? { slug: page.slug } : null;
        } else if (targetKind === "base") {
          if (!rawTargetId || rawUrl) return fail(400, "invalid_request", "Invalid base link");
          const base = this.host.resolveBase?.(scope, rawTargetId) ?? null;
          if (!base) return fail(404, "not_found", "Database not found");
          targetId = base.id;
        } else {
          const databaseId = rawMeta?.databaseId?.trim() || null;
          if (!rawTargetId || !databaseId || rawUrl) {
            return fail(400, "invalid_request", "base_row requires targetId and targetMeta.databaseId");
          }
          const row = this.host.resolveBaseRow?.(scope, databaseId, rawTargetId, rawMeta?.tableId) ?? null;
          if (!row) return fail(404, "not_found", "Row not found");
          targetId = row.id;
          targetMeta = { databaseId: row.databaseId, tableId: row.tableId };
        }
        const dup = this.links.find(
          (l) =>
            l.workspaceId === scope.workspaceId &&
            l.issueId === issue.id &&
            l.targetKind === targetKind &&
            (targetKind === "url"
              ? l.url === url
              : targetKind === "base_row"
                ? l.targetId === targetId && l.targetMeta?.databaseId === targetMeta?.databaseId
                : l.targetId === targetId),
        );
        if (dup) {
          const hydrated = this.resolveLink(scope, dup);
          if (hydrated) return reply(200, { link: hydrated });
        }
        let existingCount = this.links.filter(
          (l) => l.workspaceId === scope.workspaceId && l.issueId === issue.id,
        ).length;
        if (existingCount >= MAX_ISSUE_LINKS && this.host.linkTargetExists) {
          const exists = this.host.linkTargetExists;
          this.links = this.links.filter(
            (l) => !(l.workspaceId === scope.workspaceId && l.issueId === issue.id) || exists(l),
          );
          existingCount = this.links.filter(
            (l) => l.workspaceId === scope.workspaceId && l.issueId === issue.id,
          ).length;
        }
        if (existingCount >= MAX_ISSUE_LINKS) {
          return fail(409, "issue.too_many_links", `An issue can have at most ${MAX_ISSUE_LINKS} links`);
        }
        const created: T.IssueLink & { workspaceId: string } = {
          id: this.host.id("ilnk"),
          workspaceId: scope.workspaceId,
          issueId: issue.id,
          targetKind,
          targetId,
          targetMeta,
          label,
          url,
          createdBy: scope.user.id,
          createdAt: this.host.now().toISOString(),
        };
        this.links.push(created);
        this.emitIssueUpdated(issue);
        const hydrated = this.resolveLink(scope, created);
        if (!hydrated) return fail(404, "not_found", "Link target not found");
        return reply(201, { link: hydrated });
      }),
      deleteIssueLink: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const before = this.links.length;
        this.links = this.links.filter(
          (l) => !(l.workspaceId === scope.workspaceId && l.issueId === issue.id && l.id === params.linkId),
        );
        if (this.links.length === before) return fail(404, "not_found", "Link not found");
        this.emitIssueUpdated(issue);
        return reply(204, null);
      }),
      askIssueAgent: withIssue((scope, issue, params) => {
        if (issue.projectId) {
          const proj = checkProjectAction(scope, issue.projectId, "delegate");
          if ("status" in proj) return proj;
        }
        const agent = talks(scope, text(params.agentId) ?? "");
        if (agent === undefined) return fail(403, "forbidden", "You can't talk to this agent");
        const working = this.boardFor(scope.workspaceId, issue.projectId ?? null).find(
          (c) => c.stage === "in_progress",
        );
        const columnId =
          this.stageOf(issue.columnId) === "todo" && working !== undefined ? working.id : issue.columnId;
        // Checked before anything changes: a refused ask leaves the issue as it was.
        const refused = extras.startRefusal(this.kit, scope, this.stageOf(columnId), agent.id);
        if (refused !== null) return refused;
        issue.delegate = { type: "agent", id: agent.id };
        if (issue.assignee === null) issue.assignee = me(scope);
        issue.delegation = limitOf(params.delegation);
        issue.columnId = columnId;
        issue.status = this.stageOf(issue.columnId);
        this.log(issue, me(scope), "delegated", "delegated the issue", { type: "agent", id: agent.id });
        extras.start(this.kit, scope, issue, agent.id, "ask", issue.delegation);
        return reply(200, this.view(issue, scope));
      }),
      updateIssueColumn: within((scope, params) => {
        const column = this.board(scope.workspaceId).find((each) => each.id === params.issueColumnId);
        if (column === undefined) return fail(404, "not_found", "Column not found");
        if ("agentId" in params) {
          if (!configures(scope)) return fail(403, "forbidden", "Only an admin sets a column's agent");
          const agentId = text(params.agentId) ?? null;
          if (agentId !== null && talks(scope, agentId) === undefined)
            return fail(403, "forbidden", "You can't talk to this agent");
          column.agentId = agentId;
        }
        if (typeof params.name === "string") column.name = params.name;
        const columns = this.board(scope.workspaceId).map(({ workspaceId: _, ...c }) => c);
        this.host.emit(scope.workspaceId, { type: "issue_column.list_updated", columns });
        return reply(200, { columns });
      }),
      listProjects: within((scope, params) => {
        const includeArchived = params.includeArchived === "true" || params.includeArchived === "1";
        const sectorId = text(params.sectorId);
        const projects = this.projects
          .filter(
            (p) =>
              p.workspaceId === scope.workspaceId &&
              this.projectRole(scope, p) !== "none" &&
              (includeArchived || p.archivedAt === null) &&
              (sectorId === undefined || p.sectorId === sectorId),
          )
          .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
          .map((p) => this.viewProject(scope, p));
        return reply(200, { projects });
      }),
      createProject: within((scope, params) => {
        const name = text(params.name)?.trim() ?? "";
        if (!name) return fail(400, "invalid_request", "A project needs a name");
        const sectorId = text(params.sectorId) ?? null;
        const visibility =
          (text(params.visibility) as T.ProjectVisibility | undefined) ?? (sectorId ? "sector" : "workspace");
        if (visibility === "sector" && !sectorId) {
          return fail(400, "invalid_request", "A sector project requires a sectorId");
        }
        if (sectorId) {
          const refused = this.requireWritableSector(scope, sectorId);
          if (refused) return refused;
        }
        const at = this.host.now().toISOString();
        const wsProjects = this.projects.filter((p) => p.workspaceId === scope.workspaceId);
        const nextPos = wsProjects.length > 0 ? Math.max(...wsProjects.map((p) => p.position)) + 1 : 0;
        const project: FakeProject = {
          id: this.host.id("prj"),
          workspaceId: scope.workspaceId,
          sectorId,
          name,
          description: params.description === null ? null : (text(params.description) ?? null),
          color: (text(params.color) as T.ProjectTone | undefined) ?? "cobalt",
          icon: params.icon === null ? null : (text(params.icon) ?? null),
          visibility,
          position: typeof params.position === "number" ? params.position : nextPos,
          defaultView: (text(params.defaultView) as T.ProjectViewType | undefined) ?? "list",
          archivedAt: null,
          createdBy: scope.user.id,
          createdAt: at,
          updatedAt: at,
        };
        this.projects.push(project);
        if (visibility === "private") {
          this.projectMembers.push({
            workspaceId: scope.workspaceId,
            projectId: project.id,
            userId: scope.user.id,
            role: "manager",
            createdAt: at,
          });
        }
        for (const [position, st] of DEFAULT_PROJECT_STATUSES.entries()) {
          this.projectStatuses.push({
            id: this.host.id("col"),
            workspaceId: scope.workspaceId,
            projectId: project.id,
            name: st.name,
            stage: st.stage,
            color: st.color,
            position,
            agentId: null,
          });
        }
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        const statuses = this.statusesOfProject(scope.workspaceId, project.id);
        return reply(201, { project: this.viewProject(scope, project), statuses });
      }),
      getProject: withProject("view", (scope, project) =>
        reply(200, {
          project: this.viewProject(scope, project),
          statuses: this.statusesOfProject(scope.workspaceId, project.id),
        }),
      ),
      updateProject: withProject("manage", (scope, project, params) => {
        const nextSectorId =
          "sectorId" in params
            ? params.sectorId === null
              ? null
              : (text(params.sectorId) ?? null)
            : project.sectorId;
        const nextVisibility =
          (text(params.visibility) as T.ProjectVisibility | undefined) ?? project.visibility;
        if (nextVisibility === "sector" && !nextSectorId) {
          return fail(400, "invalid_request", "A sector project requires a sectorId");
        }
        if (
          nextSectorId !== null &&
          ("sectorId" in params || (nextVisibility === "sector" && project.visibility !== "sector"))
        ) {
          const refused = this.requireWritableSector(scope, nextSectorId);
          if (refused) return refused;
        }
        const beforeAudience = this.projectAudience(project);
        const prevVisibility = project.visibility;
        const at = this.host.now().toISOString();
        if (typeof params.name === "string") project.name = params.name.trim();
        if ("description" in params) {
          project.description = params.description === null ? null : (text(params.description) ?? null);
        }
        if (typeof params.color === "string") project.color = params.color as T.ProjectTone;
        if ("icon" in params) project.icon = params.icon === null ? null : (text(params.icon) ?? null);
        if ("sectorId" in params) project.sectorId = nextSectorId;
        if (typeof params.visibility === "string") project.visibility = nextVisibility;
        if (typeof params.position === "number") project.position = params.position;
        if (typeof params.defaultView === "string")
          project.defaultView = params.defaultView as T.ProjectViewType;
        if (typeof params.archived === "boolean") {
          project.archivedAt = params.archived ? (project.archivedAt ?? at) : null;
        }
        project.updatedAt = at;
        if (prevVisibility !== "private" && project.visibility === "private") {
          this.projectMembers = this.projectMembers.filter(
            (x) => !(x.workspaceId === scope.workspaceId && x.projectId === project.id),
          );
          this.projectMembers.push({
            workspaceId: scope.workspaceId,
            projectId: project.id,
            userId: scope.user.id,
            role: "manager",
            createdAt: at,
          });
          for (const st of this.projectStatuses) {
            if (st.workspaceId === scope.workspaceId && st.projectId === project.id) st.agentId = null;
          }
          for (const iss of this.issues) {
            if (iss.workspaceId === scope.workspaceId && iss.projectId === project.id) {
              if (iss.delegate !== null) iss.delegate = null;
              if (iss.assignee?.type === "agent") iss.assignee = null;
              extras.endSessions(iss.id, null, at);
            }
          }
        }
        this.emitProjectTransition(
          scope.workspaceId,
          project.id,
          beforeAudience,
          this.projectAudience(project),
        );
        return reply(200, {
          project: this.viewProject(scope, project),
          statuses: this.statusesOfProject(scope.workspaceId, project.id),
        });
      }),
      deleteProject: withProject("manage", (scope, project) => {
        if (this.issues.some((i) => i.workspaceId === scope.workspaceId && i.projectId === project.id)) {
          return fail(409, "project.has_items", "This project still has linked tasks");
        }
        const audience = this.projectAudience(project);
        this.projects = this.projects.filter((p) => p.id !== project.id);
        this.projectMembers = this.projectMembers.filter((m) => m.projectId !== project.id);
        this.projectStatuses = this.projectStatuses.filter((s) => s.projectId !== project.id);
        this.workTags = this.workTags.filter((t) => t.projectId !== project.id);
        this.workTemplates = this.workTemplates.filter((t) => t.projectId !== project.id);
        this.extras.views = this.extras.views.filter((v) => v.projectId !== project.id);
        this.emitProjectAudience(scope.workspaceId, audience, "project.deleted", project.id);
        return reply(204, null);
      }),
      listProjectMembers: withProject("view", (scope, project) =>
        reply(200, {
          members: this.projectMembers
            .filter((x) => x.workspaceId === scope.workspaceId && x.projectId === project.id)
            .map((x) => this.viewProjectMember(x)),
        }),
      ),
      addProjectMember: withProject("manage", (scope, project, params) => {
        if (project.visibility !== "private") {
          return fail(409, "project.not_private", "Only private projects manage explicit members");
        }
        const userId = text(params.userId) ?? "";
        if (!this.host.people(scope.workspaceId).some((p) => p.userId === userId)) {
          return fail(404, "not_found", "Member not found");
        }
        const memberRole = (text(params.role) as T.ProjectMemberRole | undefined) ?? "editor";
        const existing = this.projectMembers.find(
          (x) => x.workspaceId === scope.workspaceId && x.projectId === project.id && x.userId === userId,
        );
        if (existing?.role === "manager" && memberRole !== "manager") {
          const others = this.projectMembers.filter(
            (x) =>
              x.workspaceId === scope.workspaceId &&
              x.projectId === project.id &&
              x.role === "manager" &&
              x.userId !== userId,
          );
          if (others.length === 0) {
            return fail(409, "project.last_manager", "A private project needs at least one manager");
          }
        }
        if (existing) {
          existing.role = memberRole;
          this.emitProjectAudience(
            scope.workspaceId,
            this.projectAudience(project),
            "project.updated",
            project.id,
          );
          return reply(201, { member: this.viewProjectMember(existing) });
        }
        const created: FakeProjectMember = {
          workspaceId: scope.workspaceId,
          projectId: project.id,
          userId,
          role: memberRole,
          createdAt: this.host.now().toISOString(),
        };
        this.projectMembers.push(created);
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        return reply(201, { member: this.viewProjectMember(created) });
      }),
      updateProjectMember: withProject("manage", (scope, project, params) => {
        if (project.visibility !== "private") {
          return fail(409, "project.not_private", "Only private projects manage explicit members");
        }
        const userId = text(params.userId) ?? "";
        const memberRole = text(params.role) as T.ProjectMemberRole | undefined;
        if (!memberRole) return fail(400, "invalid_request", "Missing role");
        const existing = this.projectMembers.find(
          (x) => x.workspaceId === scope.workspaceId && x.projectId === project.id && x.userId === userId,
        );
        if (!existing) return fail(404, "not_found", "Member not found");
        if (existing.role === "manager" && memberRole !== "manager") {
          const others = this.projectMembers.filter(
            (x) =>
              x.workspaceId === scope.workspaceId &&
              x.projectId === project.id &&
              x.role === "manager" &&
              x.userId !== userId,
          );
          if (others.length === 0) {
            return fail(409, "project.last_manager", "A private project needs at least one manager");
          }
        }
        existing.role = memberRole;
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        return reply(200, { member: this.viewProjectMember(existing) });
      }),
      removeProjectMember: withProject("manage", (scope, project, params) => {
        if (project.visibility !== "private") {
          return fail(409, "project.not_private", "Only private projects manage explicit members");
        }
        const userId = text(params.userId) ?? "";
        const existing = this.projectMembers.find(
          (x) => x.workspaceId === scope.workspaceId && x.projectId === project.id && x.userId === userId,
        );
        if (!existing) return fail(404, "not_found", "Member not found");
        if (existing.role === "manager") {
          const others = this.projectMembers.filter(
            (x) =>
              x.workspaceId === scope.workspaceId &&
              x.projectId === project.id &&
              x.role === "manager" &&
              x.userId !== userId,
          );
          if (others.length === 0) {
            return fail(409, "project.last_manager", "A private project needs at least one manager");
          }
        }
        this.projectMembers = this.projectMembers.filter((x) => x !== existing);
        const afterAudience = this.projectAudience(project);
        if (afterAudience !== "workspace" && !afterAudience.includes(userId)) {
          this.host.emitToUser(scope.workspaceId, userId, { type: "project.deleted", projectId: project.id });
        }
        this.emitProjectAudience(scope.workspaceId, afterAudience, "project.updated", project.id);
        return reply(204, null);
      }),
      listProjectStatuses: withProject("view", (scope, project) =>
        reply(200, { statuses: this.statusesOfProject(scope.workspaceId, project.id) }),
      ),
      createProjectStatus: withProject("manage", (scope, project, params) => {
        const name = text(params.name)?.trim() ?? "";
        const stage = text(params.stage) as T.IssueStage | undefined;
        if (!name || !stage || !STAGES.includes(stage)) {
          return fail(400, "invalid_request", "Invalid status");
        }
        const cols = this.projectStatuses
          .filter((x) => x.workspaceId === scope.workspaceId && x.projectId === project.id)
          .sort((a, b) => a.position - b.position);
        const afterId = text(params.afterId);
        const after = afterId ? cols.find((x) => x.id === afterId) : undefined;
        if (afterId && (!after || after.stage !== stage)) {
          return fail(400, "issue.column_stage", "Put the status next to one of the same stage");
        }
        const created: FakeColumn = {
          id: this.host.id("col"),
          workspaceId: scope.workspaceId,
          projectId: project.id,
          name,
          stage,
          color: params.color === null ? null : ((text(params.color) as T.ProjectTone | undefined) ?? null),
          position: cols.length,
          agentId: null,
        };
        this.projectStatuses.push(created);
        const sameStage = cols.filter((x) => x.stage === stage);
        const anchor = after ?? sameStage[sameStage.length - 1];
        const ordered = [...cols];
        ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, created);
        this.saveProjectStatusOrder(ordered);
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        const statuses = this.statusesOfProject(scope.workspaceId, project.id);
        return reply(201, { status: statuses.find((x) => x.id === created.id), statuses });
      }),
      updateProjectStatus: withProject("manage", (scope, project, params) => {
        if ("agentId" in params) {
          if (!configures(scope)) return fail(403, "forbidden", "Only an admin sets the agent of a status");
          const agentId = params.agentId === null ? null : (text(params.agentId) ?? null);
          if (agentId !== null) {
            const allowsAgent =
              project.visibility === "workspace" ||
              (project.visibility === "sector" && project.sectorId !== null);
            if (!allowsAgent) {
              return fail(403, "forbidden", "Agents cannot be assigned to statuses in a private project");
            }
            const agent = this.host
              .agents(scope.workspaceId, scope.user.id)
              .find((each) => each.id === agentId && each.archivedAt === null);
            if (!agent) {
              return fail(404, "not_found", "Agent not found");
            }
            const inAudience =
              agent.audience.mode === "everyone" ||
              agent.ownerUserId === scope.user.id ||
              (agent.audience.mode === "people" && agent.audience.userIds.includes(scope.user.id));
            if (!agent.reachable || !inAudience) {
              return fail(403, "forbidden", "This agent only talks to its audience");
            }
          }
        }
        const cols = this.projectStatuses
          .filter((x) => x.workspaceId === scope.workspaceId && x.projectId === project.id)
          .sort((a, b) => a.position - b.position);
        const col = cols.find((x) => x.id === params.statusId);
        if (!col) return fail(404, "not_found", "Status not found");
        const nextStage = (text(params.stage) as T.IssueStage | undefined) ?? col.stage;
        const stageChanged = nextStage !== col.stage;
        if (stageChanged) {
          if (cols.filter((x) => x.stage === col.stage).length <= 1) {
            return fail(409, "issue.column_last_of_stage", "Each stage keeps at least one status");
          }
          const at = this.host.now().toISOString();
          for (const issue of this.issues) {
            if (issue.workspaceId !== scope.workspaceId || issue.columnId !== col.id) continue;
            if (col.stage !== "done" && nextStage === "done") {
              issue.completedAt = issue.completedAt ?? at;
            } else if (col.stage === "done" && nextStage !== "done") {
              issue.completedAt = null;
            }
          }
          col.stage = nextStage;
        }
        if (typeof params.name === "string") col.name = params.name.trim();
        if ("color" in params) {
          col.color =
            params.color === null ? null : ((text(params.color) as T.ProjectTone | undefined) ?? null);
        }
        if ("agentId" in params) {
          col.agentId = params.agentId === null ? null : (text(params.agentId) ?? null);
        }
        const index = typeof params.index === "number" ? params.index : undefined;
        if (stageChanged || index !== undefined) {
          const rest = cols.filter((x) => x.id !== col.id);
          if (stageChanged) {
            const sameStage = rest.filter((x) => x.stage === nextStage);
            const ordered = [...rest];
            if (index !== undefined) {
              const first = ordered.findIndex((x) => x.stage === nextStage);
              const count = sameStage.length + 1;
              if (first >= 0) {
                ordered.splice(Math.min(Math.max(index, first), first + count - 1), 0, col);
              } else {
                ordered.push(col);
              }
            } else {
              const anchor = sameStage[sameStage.length - 1];
              ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, col);
            }
            this.saveProjectStatusOrder(ordered);
          } else if (index !== undefined) {
            const first = cols.findIndex((x) => x.stage === col.stage);
            const count = cols.filter((x) => x.stage === col.stage).length;
            rest.splice(Math.min(Math.max(index, first), first + count - 1), 0, col);
            this.saveProjectStatusOrder(rest);
          }
        }
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        const statuses = this.statusesOfProject(scope.workspaceId, project.id);
        return reply(200, { status: statuses.find((x) => x.id === col.id), statuses });
      }),
      deleteProjectStatus: withProject("manage", (scope, project, params) => {
        const cols = this.projectStatuses
          .filter((x) => x.workspaceId === scope.workspaceId && x.projectId === project.id)
          .sort((a, b) => a.position - b.position);
        const col = cols.find((x) => x.id === params.statusId);
        if (!col) return fail(404, "not_found", "Status not found");
        if (cols.filter((x) => x.stage === col.stage).length <= 1) {
          return fail(409, "issue.column_last_of_stage", "Each stage keeps at least one status");
        }
        const linked = this.issues
          .filter((i) => i.workspaceId === scope.workspaceId && i.columnId === col.id)
          .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
        const moveTo = text(params.moveTo);
        const target = moveTo ? cols.find((x) => x.id === moveTo) : undefined;
        if (moveTo !== undefined && (!target || target.id === col.id)) {
          return fail(400, "issue.column_move_to", "Pick another status of this project");
        }
        if (linked.length > 0 && !target) {
          return fail(400, "issue.column_move_to", "Choose a target status for this column's tasks");
        }
        if (linked.length > 0 && target) {
          const at = this.host.now().toISOString();
          let top = Math.max(
            -1,
            ...this.issues
              .filter((i) => i.workspaceId === scope.workspaceId && i.columnId === target.id)
              .map((i) => i.boardPosition),
          );
          for (const issue of linked) {
            issue.columnId = target.id;
            issue.boardPosition = ++top;
            if (col.stage !== "done" && target.stage === "done") {
              issue.completedAt = issue.completedAt ?? at;
            } else if (col.stage === "done" && target.stage !== "done") {
              issue.completedAt = null;
            }
            issue.status = target.stage;
          }
        }
        this.projectStatuses = this.projectStatuses.filter((x) => x.id !== col.id);
        this.saveProjectStatusOrder(cols.filter((x) => x.id !== col.id));
        this.emitProjectAudience(
          scope.workspaceId,
          this.projectAudience(project),
          "project.updated",
          project.id,
        );
        return reply(200, { statuses: this.statusesOfProject(scope.workspaceId, project.id) });
      }),
      listIssueChecklists: withIssue((scope, issue) =>
        reply(200, {
          checklists: this.checklists
            .filter((c) => c.workspaceId === scope.workspaceId && c.issueId === issue.id)
            .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
            .map(viewChecklist),
        }),
      ),
      createIssueChecklist: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const title = text(params.title)?.trim() ?? "";
        if (!title || title.length > 200) return fail(400, "invalid_request", "A checklist needs a title");
        const existing = this.checklists.filter((c) => c.issueId === issue.id);
        const nextPos = existing.length > 0 ? Math.max(...existing.map((c) => c.position)) + 1 : 0;
        const at = this.host.now().toISOString();
        const created: T.IssueChecklist & { workspaceId: string } = {
          id: this.host.id("ichk"),
          workspaceId: scope.workspaceId,
          issueId: issue.id,
          title,
          position: typeof params.position === "number" ? params.position : nextPos,
          items: [],
          createdAt: at,
          updatedAt: at,
        };
        this.checklists.push(created);
        this.emitIssueUpdated(issue);
        return reply(201, { checklist: viewChecklist(created) });
      }),
      updateIssueChecklist: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const cl = this.checklists.find(
          (c) => c.workspaceId === scope.workspaceId && c.issueId === issue.id && c.id === params.checklistId,
        );
        if (!cl) return fail(404, "not_found", "Checklist not found");
        if (typeof params.title === "string") {
          const title = params.title.trim();
          if (!title || title.length > 200) return fail(400, "invalid_request", "A checklist needs a title");
          cl.title = title;
        }
        if (typeof params.position === "number") cl.position = params.position;
        cl.updatedAt = this.host.now().toISOString();
        this.emitIssueUpdated(issue);
        return reply(200, { checklist: viewChecklist(cl) });
      }),
      deleteIssueChecklist: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const before = this.checklists.length;
        this.checklists = this.checklists.filter(
          (c) =>
            !(c.workspaceId === scope.workspaceId && c.issueId === issue.id && c.id === params.checklistId),
        );
        if (this.checklists.length === before) return fail(404, "not_found", "Checklist not found");
        this.emitIssueUpdated(issue);
        return reply(204, null);
      }),
      createIssueChecklistItem: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const cl = this.checklists.find(
          (c) => c.workspaceId === scope.workspaceId && c.issueId === issue.id && c.id === params.checklistId,
        );
        if (!cl) return fail(404, "not_found", "Checklist not found");
        const title = text(params.title)?.trim() ?? "";
        if (!title || title.length > 300) return fail(400, "invalid_request", "An item needs a title");
        const assigneeId = "assigneeId" in params ? (text(params.assigneeId) ?? null) : null;
        if (
          assigneeId !== null &&
          !this.host.people(scope.workspaceId).some((p) => p.userId === assigneeId)
        ) {
          return fail(404, "not_found", "Member not found");
        }
        const dueDate = "dueDate" in params ? (text(params.dueDate) ?? null) : null;
        if (dueDate !== null && !isIsoDate(dueDate)) return fail(400, "invalid_request", "Invalid dueDate");
        const nextPos = cl.items.length > 0 ? Math.max(...cl.items.map((x) => x.position)) + 1 : 0;
        const at = this.host.now().toISOString();
        const item: T.IssueChecklistItem = {
          id: this.host.id("ichki"),
          checklistId: cl.id,
          title,
          done: params.done === true,
          assigneeId,
          dueDate,
          position: typeof params.position === "number" ? params.position : nextPos,
          createdAt: at,
          updatedAt: at,
        };
        cl.items.push(item);
        cl.updatedAt = at;
        this.emitIssueUpdated(issue);
        return reply(201, { item });
      }),
      updateIssueChecklistItem: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const cl = this.checklists.find(
          (c) => c.workspaceId === scope.workspaceId && c.issueId === issue.id && c.id === params.checklistId,
        );
        if (!cl) return fail(404, "not_found", "Checklist not found");
        const item = cl.items.find((x) => x.id === params.itemId);
        if (!item) return fail(404, "not_found", "Checklist item not found");
        if ("assigneeId" in params && params.assigneeId !== null) {
          const assigneeId = text(params.assigneeId);
          if (assigneeId && !this.host.people(scope.workspaceId).some((p) => p.userId === assigneeId)) {
            return fail(404, "not_found", "Member not found");
          }
        }
        if ("dueDate" in params && params.dueDate !== null) {
          const dueDate = text(params.dueDate);
          if (!dueDate || !isIsoDate(dueDate)) return fail(400, "invalid_request", "Invalid dueDate");
        }
        if (typeof params.title === "string") {
          const title = params.title.trim();
          if (!title || title.length > 300) return fail(400, "invalid_request", "An item needs a title");
          item.title = title;
        }
        if (typeof params.done === "boolean") item.done = params.done;
        if ("assigneeId" in params) item.assigneeId = text(params.assigneeId) ?? null;
        if ("dueDate" in params) item.dueDate = text(params.dueDate) ?? null;
        if (typeof params.position === "number") item.position = params.position;
        const at = this.host.now().toISOString();
        item.updatedAt = at;
        cl.updatedAt = at;
        this.emitIssueUpdated(issue);
        return reply(200, { item });
      }),
      deleteIssueChecklistItem: withIssue((scope, issue, params) => {
        const editErr = checkIssueEdit(scope, issue);
        if (editErr !== null) return editErr;
        const cl = this.checklists.find(
          (c) => c.workspaceId === scope.workspaceId && c.issueId === issue.id && c.id === params.checklistId,
        );
        if (!cl) return fail(404, "not_found", "Checklist not found");
        const before = cl.items.length;
        cl.items = cl.items.filter((x) => x.id !== params.itemId);
        if (cl.items.length === before) return fail(404, "not_found", "Checklist item not found");
        cl.updatedAt = this.host.now().toISOString();
        this.emitIssueUpdated(issue);
        return reply(204, null);
      }),
      listWorkTags: within((scope, params) => {
        const projectId = text(params.projectId);
        if (projectId !== undefined) {
          const proj = checkProjectAction(scope, projectId, "view");
          if ("status" in proj) return proj;
          return reply(200, {
            tags: this.workTags
              .filter(
                (t) =>
                  t.workspaceId === scope.workspaceId && (t.projectId === null || t.projectId === projectId),
              )
              .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
              .map(({ workspaceId: _, ...t }) => t),
          });
        }
        const visibleProjects = new Set(
          this.projects
            .filter((p) => p.workspaceId === scope.workspaceId && this.projectRole(scope, p) !== "none")
            .map((p) => p.id),
        );
        return reply(200, {
          tags: this.workTags
            .filter(
              (t) =>
                t.workspaceId === scope.workspaceId &&
                (t.projectId === null || visibleProjects.has(t.projectId)),
            )
            .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
            .map(({ workspaceId: _, ...t }) => t),
        });
      }),
      createWorkTag: within((scope, params) => {
        const name = text(params.name)?.trim() ?? "";
        if (!name || name.length > 40) return fail(400, "invalid_request", "A tag needs a name");
        const projectId = "projectId" in params ? (text(params.projectId) ?? null) : null;
        if (projectId !== null) {
          const proj = checkProjectAction(scope, projectId, "edit_task");
          if ("status" in proj) return proj;
        }
        const lower = name.toLowerCase();
        if (
          this.workTags.some(
            (t) =>
              t.workspaceId === scope.workspaceId &&
              t.projectId === projectId &&
              t.name.toLowerCase() === lower,
          )
        ) {
          return fail(409, "work_tag.duplicate", "A tag with that name already exists");
        }
        const created: T.WorkTag & { workspaceId: string } = {
          id: this.host.id("wtag"),
          workspaceId: scope.workspaceId,
          projectId,
          name,
          color: (text(params.color) as T.ProjectTone | undefined) ?? "cobalt",
          createdAt: this.host.now().toISOString(),
        };
        this.workTags.push(created);
        if (projectId !== null) {
          const project = this.projects.find(
            (p) => p.workspaceId === scope.workspaceId && p.id === projectId,
          );
          if (project) {
            this.emitProjectAudience(
              scope.workspaceId,
              this.projectAudience(project),
              "project.updated",
              project.id,
            );
          }
        } else {
          this.host.emit(scope.workspaceId, { type: "work_tag.list_updated" });
        }
        const { workspaceId: _, ...tag } = created;
        return reply(201, { tag });
      }),
      deleteWorkTag: within((scope, params) => {
        const tag = this.workTags.find((t) => t.workspaceId === scope.workspaceId && t.id === params.tagId);
        if (!tag) return fail(404, "not_found", "Tag not found");
        if (tag.projectId !== null) {
          const project = this.projects.find(
            (p) => p.workspaceId === scope.workspaceId && p.id === tag.projectId,
          );
          const role = project ? this.projectRole(scope, project) : "none";
          if (role === "none") return fail(404, "not_found", "Tag not found");
          if (role !== "manager") return fail(403, "forbidden", "Forbidden");
          this.workTags = this.workTags.filter((t) => t !== tag);
          if (project) {
            this.emitProjectAudience(
              scope.workspaceId,
              this.projectAudience(project),
              "project.updated",
              project.id,
            );
          }
          return reply(204, null);
        }
        if (!configures(scope)) return fail(403, "forbidden", "Only admins can delete workspace tags");
        this.workTags = this.workTags.filter((t) => t !== tag);
        this.host.emit(scope.workspaceId, { type: "work_tag.list_updated" });
        return reply(204, null);
      }),
      getMyWork: within((scope, params) => {
        const rawToday = text(params.today);
        if (rawToday !== undefined && !isIsoDate(rawToday)) {
          return fail(400, "invalid_request", "Invalid today date");
        }
        const person = this.host.people(scope.workspaceId).find((p) => p.userId === scope.user.id);
        const refToday = rawToday ?? localDate(this.host.now(), person?.timezone || "UTC");
        const open = this.issues
          .filter((issue) => {
            if (!this.sees(scope, issue)) return false;
            if ((issue.archivedAt ?? null) !== null) return false;
            if (isClosed(this.stageOf(issue.columnId))) return false;
            if (issue.assignee?.type !== "person" || issue.assignee.id !== scope.user.id) return false;
            if (issue.projectId) {
              const proj = this.projects.find(
                (p) => p.workspaceId === scope.workspaceId && p.id === issue.projectId,
              );
              if (!proj || proj.archivedAt !== null) return false;
            }
            return true;
          })
          .sort((a, b) => {
            const ad = a.dueDate ?? a.startDate ?? null;
            const bd = b.dueDate ?? b.startDate ?? null;
            if (ad !== null && bd !== null && ad !== bd) return ad.localeCompare(bd);
            if (ad !== null && bd === null) return -1;
            if (ad === null && bd !== null) return 1;
            return a.boardPosition - b.boardPosition || b.number - a.number;
          })
          .map((issue) => this.view(issue, scope));

        const overdue: T.Issue[] = [];
        const today: T.Issue[] = [];
        const upcoming: T.Issue[] = [];
        const noDate: T.Issue[] = [];
        for (const issue of open) {
          const due = issue.dueDate ?? null;
          const start = issue.startDate ?? null;
          if (due === null && start === null) noDate.push(issue);
          else if (due !== null) {
            if (due < refToday) overdue.push(issue);
            else if (due === refToday) today.push(issue);
            else upcoming.push(issue);
          } else if (start !== null) {
            if (start <= refToday) today.push(issue);
            else upcoming.push(issue);
          }
        }
        return reply(200, { overdue, today, upcoming, noDate });
      }),
      bulkUpdateIssues: within((scope, params) => {
        const rawIds = Array.isArray(params.issueIds) ? params.issueIds.map(String) : [];
        if (rawIds.length === 0 || rawIds.length > 100) {
          return fail(400, "invalid_request", "Provide 1 to 100 issueIds");
        }
        const uniqueIds = [...new Set(rawIds)];
        const hasProjectId = "projectId" in params && params.projectId !== undefined;
        const requestedProjectId = hasProjectId ? (text(params.projectId) ?? null) : undefined;
        const requestedColumnId = text(params.columnId);
        const hasAssigneeId = "assigneeId" in params && params.assigneeId !== undefined;
        const requestedAssigneeId = hasAssigneeId ? (text(params.assigneeId) ?? null) : undefined;
        const hasStartDate = "startDate" in params && params.startDate !== undefined;
        const requestedStartDate = hasStartDate ? (text(params.startDate) ?? null) : undefined;
        const hasDueDate = "dueDate" in params && params.dueDate !== undefined;
        const requestedDueDate = hasDueDate ? (text(params.dueDate) ?? null) : undefined;
        const labelsAdd = Array.isArray(params.labelsAdd) ? params.labelsAdd.map(String) : undefined;
        const labelsRemove = Array.isArray(params.labelsRemove) ? params.labelsRemove.map(String) : undefined;

        if (requestedAssigneeId !== undefined && requestedAssigneeId !== null) {
          if (!this.host.people(scope.workspaceId).some((p) => p.userId === requestedAssigneeId)) {
            return fail(404, "not_found", "Member not found");
          }
        }
        if (requestedProjectId !== undefined && requestedProjectId !== null) {
          const proj = checkProjectAction(scope, requestedProjectId, "edit_task");
          if ("status" in proj) return proj;
        }

        const planned: {
          issue: FakeIssue;
          nextProjectId: string | null;
          nextColumnId: string;
          nextStage: T.IssueStage;
          prevStage: T.IssueStage;
          nextStartDate: string | null;
          nextDueDate: string | null;
          nextLabels?: string[];
          autoAgentId: string | null;
          keepOpen: boolean;
          clearDelegate: boolean;
        }[] = [];

        for (const id of uniqueIds) {
          const issue = this.issues.find((x) => x.workspaceId === scope.workspaceId && x.id === id);
          if (!issue || !this.sees(scope, issue)) return missing();
          const editErr = checkIssueEdit(scope, issue);
          if (editErr !== null) return editErr;
          const currentProjectId = issue.projectId ?? null;
          const nextProjectId = requestedProjectId !== undefined ? requestedProjectId : currentProjectId;
          const projectChanged = nextProjectId !== currentProjectId;
          if (projectChanged) {
            const hasChildren = [...extras.parents.values()].some((p) => p === issue.id);
            if (hasChildren) {
              return fail(
                409,
                "issue.has_subtasks",
                "Detach or move sub-issues before changing this issue's project",
              );
            }
            const parentId = extras.parents.get(issue.id);
            if (parentId !== undefined) {
              const parent = this.issues.find((x) => x.id === parentId);
              if (parent) {
                const scopeErr = checkParentScope(parent, nextProjectId, issue.channelId);
                if (scopeErr !== null) return scopeErr;
              }
            }
          }
          const nextStartDate =
            requestedStartDate !== undefined ? requestedStartDate : (issue.startDate ?? null);
          const nextDueDate = requestedDueDate !== undefined ? requestedDueDate : issue.dueDate;
          const dateErr = checkDateRange(nextStartDate, nextDueDate);
          if (dateErr !== null) return dateErr;
          const prevStage = this.stageOf(issue.columnId);
          const targetCols = this.boardFor(scope.workspaceId, nextProjectId);
          let nextColumnId = issue.columnId;
          if (requestedColumnId !== undefined) {
            const found = targetCols.find((c) => c.id === requestedColumnId);
            if (!found) return fail(404, "not_found", "Column not found");
            nextColumnId = found.id;
          } else if (projectChanged) {
            const remapped =
              targetCols.find((c) => c.stage === prevStage) ??
              targetCols.find((c) => c.stage === "todo") ??
              targetCols[0];
            if (!remapped) return fail(404, "not_found", "Column not found");
            nextColumnId = remapped.id;
          }
          let nextLabels: string[] | undefined;
          if (labelsAdd !== undefined || labelsRemove !== undefined) {
            const removeSet = new Set(labelsRemove ?? []);
            const merged: string[] = [];
            const seen = new Set<string>();
            for (const l of issue.labels) {
              if (removeSet.has(l) || seen.has(l)) continue;
              seen.add(l);
              merged.push(l);
            }
            for (const l of labelsAdd ?? []) {
              if (seen.has(l)) continue;
              seen.add(l);
              merged.push(l);
            }
            if (merged.length > 20) return fail(400, "invalid_request", "At most 20 labels");
            nextLabels = merged;
          }
          const targetProj =
            nextProjectId !== null
              ? this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === nextProjectId)
              : undefined;
          const targetAllowsAgents = targetProj === undefined || this.projectAllowsAgent(targetProj);
          const targetCol = targetCols.find((c) => c.id === nextColumnId);
          const nextStage = this.stageOf(nextColumnId);
          const nextArchived =
            typeof params.archived === "boolean" ? params.archived : (issue.archivedAt ?? null) !== null;
          const autoAgentId =
            !nextArchived &&
            targetAllowsAgents &&
            nextColumnId !== issue.columnId &&
            targetCol?.agentId &&
            !isClosed(nextStage)
              ? targetCol.agentId
              : null;
          if (autoAgentId !== null) {
            if (nextProjectId !== null) {
              const delErr = checkProjectAction(scope, nextProjectId, "delegate");
              if ("status" in delErr) return delErr;
            }
            const refused = extras.startRefusal(this.kit, scope, nextStage, autoAgentId);
            if (refused !== null) return refused;
          }
          const clearDelegate = projectChanged && !targetAllowsAgents;
          planned.push({
            issue,
            nextProjectId,
            nextColumnId,
            nextStage,
            prevStage,
            nextStartDate,
            nextDueDate,
            nextLabels,
            autoAgentId,
            keepOpen: autoAgentId !== null && issue.delegate?.id === autoAgentId,
            clearDelegate,
          });
        }

        const by = me(scope);
        const at = this.host.now().toISOString();
        for (const item of planned) {
          const { issue } = item;
          if (item.nextColumnId !== issue.columnId) {
            const inDest = this.issues.filter(
              (x) =>
                x.workspaceId === scope.workspaceId && x.columnId === item.nextColumnId && x.id !== issue.id,
            );
            issue.boardPosition =
              inDest.length > 0 ? Math.min(...inDest.map((x) => x.boardPosition)) - 1024 : 0;
          }
          issue.projectId = item.nextProjectId;
          issue.columnId = item.nextColumnId;
          issue.status = item.nextStage;
          if (item.prevStage !== "done" && item.nextStage === "done") {
            issue.completedAt = issue.completedAt ?? at;
          } else if (item.prevStage === "done" && item.nextStage !== "done") {
            issue.completedAt = null;
          }
          if (typeof params.archived === "boolean") {
            issue.archivedAt = params.archived ? (issue.archivedAt ?? at) : null;
          }
          if (typeof params.priority === "string") issue.priority = params.priority as T.IssuePriority;
          if (requestedAssigneeId !== undefined) {
            issue.assignee =
              requestedAssigneeId === null ? null : { type: "person", id: requestedAssigneeId };
          }
          if (item.autoAgentId !== null) {
            issue.delegate = { type: "agent", id: item.autoAgentId };
            if (issue.assignee === null && requestedAssigneeId === undefined) {
              issue.assignee = by;
            }
            if (!item.keepOpen || !extras.hasOpen(issue.id, item.autoAgentId)) {
              extras.start(this.kit, scope, issue, item.autoAgentId, "column", issue.delegation);
            }
          } else if (item.clearDelegate) {
            issue.delegate = null;
            extras.endSessions(issue.id, null, at);
          }
          issue.startDate = item.nextStartDate;
          issue.dueDate = item.nextDueDate;
          if (item.nextLabels !== undefined) issue.labels = item.nextLabels;
          issue.updatedAt = at;
          this.emitIssueUpdated(issue);
        }
        return reply(200, { updatedIds: uniqueIds });
      }),
      listWorkTemplates: within((scope, params) => {
        const projectId = text(params.projectId);
        const kind = text(params.kind) as T.WorkTemplateKind | undefined;
        if (projectId !== undefined) {
          const proj = checkProjectAction(scope, projectId, "view");
          if ("status" in proj) return proj;
          return reply(200, {
            templates: this.workTemplates
              .filter(
                (t) =>
                  t.workspaceId === scope.workspaceId &&
                  (t.projectId === null || t.projectId === projectId) &&
                  (kind === undefined || t.kind === kind),
              )
              .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
              .map(({ workspaceId: _, ...tpl }) => tpl),
          });
        }
        const visibleProjects = new Set(
          this.projects
            .filter((p) => p.workspaceId === scope.workspaceId && this.projectRole(scope, p) !== "none")
            .map((p) => p.id),
        );
        return reply(200, {
          templates: this.workTemplates
            .filter(
              (t) =>
                t.workspaceId === scope.workspaceId &&
                (t.projectId === null || visibleProjects.has(t.projectId)) &&
                (kind === undefined || t.kind === kind),
            )
            .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
            .map(({ workspaceId: _, ...tpl }) => tpl),
        });
      }),
      createWorkTemplate: within((scope, _params, raw) => {
        const parsedBody = parseJsonBodyRecord(raw, ["kind", "name", "description", "projectId", "payload"]);
        if (!parsedBody.ok) return parsedBody.reply;
        const body = parsedBody.value;
        const kind = text(body.kind) as T.WorkTemplateKind | undefined;
        if (kind !== "project" && kind !== "task") return fail(400, "invalid_request", "Invalid kind");
        const parsedName = parseTrimmedTemplateText(body.name, 1, 120, "name");
        if (!parsedName.ok) return parsedName.reply;
        let description: string | null = null;
        if ("description" in body && body.description !== undefined && body.description !== null) {
          if (typeof body.description !== "string" || body.description.length > 4000) {
            return fail(400, "invalid_request", "Template description must be at most 4000 characters");
          }
          description = body.description;
        }
        let projectId: string | null = null;
        if ("projectId" in body && body.projectId !== undefined && body.projectId !== null) {
          if (typeof body.projectId !== "string" || body.projectId.length < 1 || body.projectId.length > 64) {
            return fail(400, "invalid_request", "Invalid projectId");
          }
          projectId = body.projectId;
        }
        const parsedPayload = parseWorkTemplatePayload(kind, body.payload);
        if (!parsedPayload.ok) return parsedPayload.reply;
        if (projectId !== null) {
          const proj = checkProjectAction(scope, projectId, "edit_task");
          if ("status" in proj) return proj;
        }
        const at = this.host.now().toISOString();
        const created: T.WorkTemplate & { workspaceId: string } = {
          id: this.host.id("wtpl"),
          workspaceId: scope.workspaceId,
          projectId,
          kind,
          name: parsedName.value,
          description,
          payload: parsedPayload.value,
          createdBy: scope.user.id,
          createdAt: at,
          updatedAt: at,
        };
        this.workTemplates.push(created);
        if (projectId !== null) {
          const project = this.projects.find(
            (p) => p.workspaceId === scope.workspaceId && p.id === projectId,
          );
          if (project) {
            this.emitProjectAudience(
              scope.workspaceId,
              this.projectAudience(project),
              "project.updated",
              project.id,
            );
          }
        } else {
          this.host.emit(scope.workspaceId, { type: "work_template.list_updated" });
        }
        const { workspaceId: _, ...template } = created;
        return reply(201, { template });
      }),
      updateWorkTemplate: within((scope, params, raw) => {
        const parsedBody = parseJsonBodyRecord(raw, ["name", "description", "payload"]);
        if (!parsedBody.ok) return parsedBody.reply;
        const body = parsedBody.value;
        const tpl = this.workTemplates.find(
          (t) => t.workspaceId === scope.workspaceId && t.id === params.templateId,
        );
        if (!tpl) return fail(404, "not_found", "Template not found");
        let project: FakeProject | undefined;
        if (tpl.projectId !== null) {
          project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === tpl.projectId);
          const role = project ? this.projectRole(scope, project) : "none";
          if (role === "none") return fail(404, "not_found", "Template not found");
          if (role !== "manager") return fail(403, "forbidden", "Forbidden");
        } else if (!configures(scope)) {
          return fail(403, "forbidden", "Only an admin can edit a workspace template");
        }
        // Validate the entire patch before mutating the stored template or emitting events (S9).
        let nextName: string | undefined;
        if ("name" in body && body.name !== undefined) {
          const parsedName = parseTrimmedTemplateText(body.name, 1, 120, "name");
          if (!parsedName.ok) return parsedName.reply;
          nextName = parsedName.value;
        }
        let hasDescription = false;
        let nextDescription: string | null = null;
        if ("description" in body && body.description !== undefined) {
          if (body.description !== null) {
            if (typeof body.description !== "string" || body.description.length > 4000) {
              return fail(400, "invalid_request", "Template description must be at most 4000 characters");
            }
            nextDescription = body.description;
          }
          hasDescription = true;
        }
        let nextPayload: T.WorkTemplatePayload | undefined;
        if ("payload" in body && body.payload !== undefined) {
          const parsedPayload = parseWorkTemplatePayload(tpl.kind, body.payload);
          if (!parsedPayload.ok) return parsedPayload.reply;
          nextPayload = parsedPayload.value;
        }
        if (nextName !== undefined) tpl.name = nextName;
        if (hasDescription) tpl.description = nextDescription;
        if (nextPayload !== undefined) tpl.payload = nextPayload;
        tpl.updatedAt = this.host.now().toISOString();
        if (project) {
          this.emitProjectAudience(
            scope.workspaceId,
            this.projectAudience(project),
            "project.updated",
            project.id,
          );
        } else {
          this.host.emit(scope.workspaceId, { type: "work_template.list_updated" });
        }
        const { workspaceId: _, ...template } = tpl;
        return reply(200, { template });
      }),
      deleteWorkTemplate: within((scope, params) => {
        const tpl = this.workTemplates.find(
          (t) => t.workspaceId === scope.workspaceId && t.id === params.templateId,
        );
        if (!tpl) return fail(404, "not_found", "Template not found");
        let project: FakeProject | undefined;
        if (tpl.projectId !== null) {
          project = this.projects.find((p) => p.workspaceId === scope.workspaceId && p.id === tpl.projectId);
          const role = project ? this.projectRole(scope, project) : "none";
          if (role === "none") return fail(404, "not_found", "Template not found");
          if (role !== "manager") return fail(403, "forbidden", "Forbidden");
        } else if (!configures(scope)) {
          return fail(403, "forbidden", "Only an admin can delete a workspace template");
        }
        this.workTemplates = this.workTemplates.filter((t) => t !== tpl);
        if (project) {
          this.emitProjectAudience(
            scope.workspaceId,
            this.projectAudience(project),
            "project.updated",
            project.id,
          );
        } else {
          this.host.emit(scope.workspaceId, { type: "work_template.list_updated" });
        }
        return reply(204, null);
      }),
      applyWorkTemplate: within((scope, params) => {
        const tpl = this.workTemplates.find(
          (t) => t.workspaceId === scope.workspaceId && t.id === params.templateId,
        );
        if (!tpl) return fail(404, "not_found", "Template not found");
        if (tpl.projectId !== null) {
          const src = this.projects.find(
            (p) => p.workspaceId === scope.workspaceId && p.id === tpl.projectId,
          );
          if (!src || this.projectRole(scope, src) === "none") {
            return fail(404, "not_found", "Template not found");
          }
        }
        const at = this.host.now().toISOString();
        const createdIssues: FakeIssue[] = [];
        const createFromDef = (
          taskDef: T.WorkTemplateTask,
          projectId: string | null,
          columnId: string,
          overrideTitle?: string,
        ) => {
          const root = this.add(scope.workspaceId, {
            title: overrideTitle ?? taskDef.title,
            description: taskDef.description ?? "",
            priority: taskDef.priority ?? "none",
            labels: taskDef.labels ?? [],
            projectId,
            columnId,
            createdBy: me(scope),
          });
          createdIssues.push(root);
          const cols = this.boardFor(scope.workspaceId, projectId);
          const subCol = cols.find((c) => c.stage === "todo") ?? cols[0];
          const subColId = subCol?.id ?? columnId;
          for (const [subIdx, sub] of (taskDef.subtasks ?? []).entries()) {
            const child = this.add(scope.workspaceId, {
              title: sub.title,
              description: sub.description ?? "",
              priority: sub.priority ?? "none",
              projectId,
              columnId: subColId,
              subtaskPosition: subIdx,
              createdBy: me(scope),
            });
            extras.parents.set(child.id, root.id);
            createdIssues.push(child);
          }
          for (const [clIdx, cl] of (taskDef.checklists ?? []).entries()) {
            const clId = this.host.id("ichk");
            this.checklists.push({
              id: clId,
              workspaceId: scope.workspaceId,
              issueId: root.id,
              title: cl.title,
              position: clIdx,
              items: cl.items.map((title, itemIdx) => ({
                id: this.host.id("ichki"),
                checklistId: clId,
                title,
                done: false,
                assigneeId: null,
                dueDate: null,
                position: itemIdx,
                createdAt: at,
                updatedAt: at,
              })),
              createdAt: at,
              updatedAt: at,
            });
          }
          return root;
        };

        if (tpl.kind === "project") {
          const name = text(params.name)?.trim() || tpl.name;
          if (!name || name.length > 120) {
            return fail(400, "bad_request", "Project name must be 1 to 120 characters");
          }
          const sectorId = "sectorId" in params ? (text(params.sectorId) ?? null) : null;
          const visibility: T.ProjectVisibility =
            (text(params.visibility) as T.ProjectVisibility | undefined) ??
            (sectorId ? "sector" : "workspace");
          if (visibility === "sector" && !sectorId) {
            return fail(400, "bad_request", "A sector project requires a sectorId");
          }
          if (sectorId !== null) {
            const secErr = this.requireWritableSector(scope, sectorId);
            if (secErr !== null) return secErr;
          }
          const wsProjects = this.projects.filter((x) => x.workspaceId === scope.workspaceId);
          const nextPos = wsProjects.length > 0 ? Math.max(...wsProjects.map((x) => x.position)) + 1 : 0;
          const createdProject: FakeProject = {
            id: this.host.id("prj"),
            workspaceId: scope.workspaceId,
            sectorId,
            name,
            description: tpl.description,
            color: tpl.payload.color ?? "cobalt",
            icon: tpl.payload.icon ?? null,
            visibility,
            position: nextPos,
            defaultView: tpl.payload.defaultView ?? "list",
            archivedAt: null,
            createdBy: scope.user.id,
            createdAt: at,
            updatedAt: at,
          };
          this.projects.push(createdProject);
          if (visibility === "private") {
            this.projectMembers.push({
              workspaceId: scope.workspaceId,
              projectId: createdProject.id,
              userId: scope.user.id,
              role: "manager",
              createdAt: at,
            });
          }
          const rawStatuses =
            tpl.payload.statuses && tpl.payload.statuses.length > 0
              ? [
                  ...tpl.payload.statuses,
                  ...DEFAULT_PROJECT_STATUSES.filter(
                    (def) => !tpl.payload.statuses?.some((st) => st.stage === def.stage),
                  ),
                ].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage))
              : DEFAULT_PROJECT_STATUSES;
          const statuses: FakeColumn[] = rawStatuses.map((st, position) => ({
            id: this.host.id("col"),
            workspaceId: scope.workspaceId,
            projectId: createdProject.id,
            name: st.name,
            stage: st.stage,
            color: st.color ?? null,
            position,
            agentId: null,
          }));
          this.projectStatuses.push(...statuses);
          const defaultCol = statuses.find((c) => c.stage === "todo") ?? statuses[0];
          if (!defaultCol) return fail(500, "internal", "No statuses seeded");
          for (const taskDef of tpl.payload.tasks ?? []) {
            const col = taskDef.statusName
              ? (statuses.find(
                  (c) => c.name.trim().toLowerCase() === taskDef.statusName?.trim().toLowerCase(),
                ) ?? defaultCol)
              : defaultCol;
            createFromDef(taskDef, createdProject.id, col.id);
          }
          this.emitProjectAudience(
            scope.workspaceId,
            this.projectAudience(createdProject),
            "project.updated",
            createdProject.id,
          );
          for (const iss of createdIssues) this.emitIssueUpdated(iss);
          return reply(201, { projectId: createdProject.id });
        }

        const taskDef = tpl.payload.task;
        if (!taskDef) return fail(400, "bad_request", "Task template has no task definition");
        const destProjectId =
          "projectId" in params && params.projectId !== undefined
            ? (text(params.projectId) ?? null)
            : tpl.projectId;
        if (destProjectId !== null) {
          const proj = checkProjectAction(scope, destProjectId, "create_task");
          if ("status" in proj) return proj;
        }
        const cols = this.boardFor(scope.workspaceId, destProjectId);
        const defaultCol = cols.find((c) => c.stage === "todo") ?? cols[0];
        let targetCol = defaultCol;
        const requestedColId = "columnId" in params ? (text(params.columnId) ?? null) : null;
        if (requestedColId !== null) {
          targetCol = cols.find((c) => c.id === requestedColId);
          if (!targetCol) return fail(404, "not_found", "Column not found");
        } else if (taskDef.statusName) {
          const needle = taskDef.statusName.trim().toLowerCase();
          targetCol = cols.find((c) => c.name.trim().toLowerCase() === needle) ?? defaultCol;
        }
        if (!targetCol) return fail(404, "not_found", "Column not found");
        const rootTitle = text(params.name)?.trim() || taskDef.title;
        const root = createFromDef(taskDef, destProjectId, targetCol.id, rootTitle);
        for (const iss of createdIssues) this.emitIssueUpdated(iss);
        return reply(201, { issueId: root.id });
      }),
      ...extras.operations(this.kit),
    };
  }
}

function contentOf(routine: T.Routine): T.RoutineContent {
  const { agentId, name, policy, prompt, target, triggers } = routine;
  return { agentId, name, policy, prompt, target, triggers };
}

/** The content fields a request sent, as the server reads an edit. */
function editOf(params: Record<string, unknown>): Partial<T.RoutineContent> {
  const triggers =
    (params.triggers as T.RoutineTrigger[] | undefined) ??
    (params.trigger === undefined ? undefined : [params.trigger as T.RoutineTrigger]);
  return {
    ...(typeof params.agentId === "string" && { agentId: params.agentId }),
    ...(typeof params.name === "string" && { name: params.name }),
    ...(params.policy !== undefined && { policy: params.policy as T.RoutinePolicy }),
    ...(typeof params.prompt === "string" && { prompt: params.prompt }),
    ...(params.target !== undefined && { target: params.target as T.RoutineTarget }),
    ...(triggers !== undefined && { triggers }),
  };
}
