// Workspace work: issues with a board, routines, calendar and notifications.

import type {
  IssueFilter,
  IssueLinkKind,
  IssueLinkMeta,
  IssuePageRef,
  IssueViewSort,
  ProjectMemberRole,
  ProjectTone,
  ProjectViewType,
  ProjectVisibility,
  RecurrenceRule,
  WorkTemplateKind,
  WorkTemplatePayload,
} from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { createdAt, ts, updatedAt } from "./columns";
import type { Actor } from "./content";
import { sectors } from "./sectors";
import { members, workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

// ---- Projects & Issues ----

const PROJECT_TONE_ENUM = ["teal", "cobalt", "amber", "rose", "violet", "moss", "clay", "ink"] as const;

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id"),
    name: text("name").notNull(),
    description: text("description"),
    color: text("color", { enum: PROJECT_TONE_ENUM }).$type<ProjectTone>().notNull().default("cobalt"),
    icon: text("icon"),
    visibility: text("visibility", { enum: ["workspace", "sector", "private"] })
      .$type<ProjectVisibility>()
      .notNull()
      .default("workspace"),
    position: doublePrecision("position").notNull().default(0),
    defaultView: text("default_view", { enum: ["list", "board", "calendar", "timeline"] })
      .$type<ProjectViewType>()
      .notNull()
      .default("list"),
    archivedAt: ts("archived_at"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("projects_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "projects_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("restrict"),
    index("projects_workspace_position_idx").on(t.workspaceId, t.position),
    index("projects_workspace_sector_idx").on(t.workspaceId, t.sectorId),
    check(
      "projects_color_chk",
      sql`${t.color} in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink')`,
    ),
    check("projects_visibility_chk", sql`${t.visibility} in ('workspace', 'sector', 'private')`),
    check("projects_default_view_chk", sql`${t.defaultView} in ('list', 'board', 'calendar', 'timeline')`),
  ],
);

export const projectMembers = pgTable(
  "project_members",
  {
    workspaceId: workspace(),
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["manager", "editor", "viewer"] })
      .$type<ProjectMemberRole>()
      .notNull()
      .default("editor"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    foreignKey({
      name: "project_members_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "project_members_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [members.workspaceId, members.userId],
    }).onDelete("cascade"),
    index("project_members_user_idx").on(t.workspaceId, t.userId),
    check("project_members_role_chk", sql`${t.role} in ('manager', 'editor', 'viewer')`),
  ],
);

export const boardColumns = pgTable(
  "board_columns",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    projectId: text("project_id"),
    name: text("name").notNull(),
    stage: text("stage", { enum: ["todo", "in_progress", "reviewing", "done", "canceled"] }).notNull(),
    color: text("color", { enum: PROJECT_TONE_ENUM }).$type<ProjectTone>(),
    position: integer("position").notNull(),
    /** The column's agent: an issue that enters it is delegated to the agent and its session starts. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
  },
  (t) => [
    unique("board_columns_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "board_columns_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    index("board_columns_workspace_idx").on(t.workspaceId, t.position),
    index("board_columns_project_idx").on(t.projectId, t.position),
    check(
      "board_columns_color_chk",
      sql`${t.color} is null or ${t.color} in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink')`,
    ),
  ],
);

/** A typed field of the workspace's issues; each issue's value is in `issues.fields`. */
export const issueFields = pgTable(
  "issue_fields",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    name: text("name").notNull(),
    kind: text("kind", {
      enum: ["text", "number", "date", "select", "checkbox", "url", "person"],
    }).notNull(),
    /** The options of a `select` (the stored value is the option's id, so a rename keeps what was picked). */
    options: jsonb("options")
      .$type<{ id: string; label: string; retired?: boolean }[]>()
      .notNull()
      .default([]),
    position: integer("position").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("issue_fields_workspace_idx").on(t.workspaceId, t.position)],
);

/** A saved view of the issues: a named AND/OR filter, kept for its author or shared with the workspace. */
export const issueViews = pgTable(
  "issue_views",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    projectId: text("project_id"),
    name: text("name").notNull(),
    filter: jsonb("filter").$type<IssueFilter>().notNull(),
    viewType: text("view_type", { enum: ["list", "board", "calendar", "timeline"] })
      .$type<ProjectViewType>()
      .default("list"),
    groupBy: text("group_by"),
    sortBy: jsonb("sort_by").$type<IssueViewSort[]>(),
    columns: jsonb("columns").$type<string[]>(),
    shared: boolean("shared").notNull().default(false),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "issue_views_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    index("issue_views_workspace_idx").on(t.workspaceId, t.createdAt),
    index("issue_views_project_idx").on(t.projectId),
    check(
      "issue_views_view_type_chk",
      sql`${t.viewType} is null or ${t.viewType} in ('list', 'board', 'calendar', 'timeline')`,
    ),
  ],
);

export const issues = pgTable(
  "issues",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    /** Short number within the workspace (#12); unique per workspace. */
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    criteria: jsonb("criteria")
      .$type<
        {
          id: string;
          text: string;
          done: boolean;
          evidence?: { kind: "link" | "test" | "image"; text: string; fileId?: string | null }[];
          check?: { passes: boolean; reason: string; at: string; agentId: string } | null;
        }[]
      >()
      .notNull()
      .default([]),
    columnId: text("column_id").notNull(),
    boardPosition: doublePrecision("board_position").notNull().default(0),
    priority: text("priority", { enum: ["none", "low", "medium", "high", "urgent"] })
      .notNull()
      .default("none"),
    /** Always a person: who answers for the result, including what the agent did. */
    assignee: jsonb("assignee").$type<Actor>(),
    /** The agent that works on the issue, apart from the assignee. */
    delegate: jsonb("delegate").$type<Actor>(),
    /** The delegation limit: objective, scope, allowed actions, constraints, when to escalate. */
    delegation: jsonb("delegation").$type<Record<string, string>>(),
    /** Spending cap of each agent session on this issue (US$); null = only the agent's monthly budget. */
    sessionCapUsd: doublePrecision("session_cap_usd"),
    /** Goes up on every write of the delegate: a session opens only for the delegation written last. */
    delegationRev: integer("delegation_rev").notNull().default(0),
    /** Values of the typed fields: field id → value (text, number, date, option, yes/no, link, person). */
    fields: jsonb("fields").$type<Record<string, string | number | boolean>>().notNull().default({}),
    /** The triage's suggestion (priority, labels, assignee, delegate, column) and its reason. */
    triage: jsonb("triage").$type<{
      state: "pending" | "accepted" | "dismissed";
      agentId: string;
      at: string;
      reason: string;
      suggestion: {
        priority?: "none" | "low" | "medium" | "high" | "urgent";
        labels?: string[];
        assignee?: string | null;
        delegate?: string | null;
        columnId?: string;
      };
    }>(),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    projectId: text("project_id"),
    startDate: text("start_date"),
    dueDate: text("due_date"),
    completedAt: ts("completed_at"),
    archivedAt: ts("archived_at"),
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    source: jsonb("source").$type<{ kind: string; id?: string }>(),
    channelId: text("channel_id"),
    parentId: text("parent_id"),
    subtaskPosition: doublePrecision("subtask_position"),
    delegatedSectorId: text("delegated_sector_id"),
    pullRequests: jsonb("pull_requests").$type<string[]>().notNull().default([]),
    fileIds: jsonb("file_ids").$type<string[]>().notNull().default([]),
    /** Legacy summary of the agent's work, never written: the state lives in `issue_sessions`. */
    work: jsonb("work").$type<{
      state: string;
      reason: string | null;
      runId: string | null;
      messageId?: string | null;
    }>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("issues_number_uq").on(t.workspaceId, t.number),
    unique("issues_workspace_id_id_uq").on(t.workspaceId, t.id),
    index("issues_column_idx").on(t.columnId),
    index("issues_project_archived_idx").on(t.projectId, t.archivedAt),
    index("issues_parent_subtask_idx").on(t.workspaceId, t.parentId, t.subtaskPosition),
    foreignKey({
      name: "issues_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "issues_delegated_sector_tenant_fk",
      columns: [t.workspaceId, t.delegatedSectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("restrict"),
  ],
);

export const issueTimeline = pgTable(
  "issue_timeline",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["comment", "event"] }).notNull(),
    event: text("event"),
    textKey: text("text_key"),
    textVars: jsonb("text_vars").$type<Record<string, string | number>>(),
    text: text("text").notNull(),
    author: jsonb("author").$type<Actor>().notNull(),
    auto: boolean("auto").notNull().default(false),
    attachments: jsonb("attachments").$type<string[]>().notNull().default([]),
    pageRefs: jsonb("page_refs").$type<IssuePageRef[]>().notNull().default([]),
    createdAt: createdAt(),
    /** Write order: events from the same edit land in the same millisecond. */
    seq: serial("seq").notNull(),
  },
  (t) => [index("issue_timeline_issue_idx").on(t.issueId, t.seq)],
);

/**
 * The agent's session tied to an issue: born when the issue is delegated (create, edit, column, mention, ask,
 * the agent's own tool) and moving with the run that serves the request. `stale` is worked out when read (an
 * open session with no activity for too long).
 */
export const issueSessions = pgTable(
  "issue_sessions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    state: text("state", {
      enum: ["pending", "active", "awaiting_input", "complete", "error", "canceled"],
    }).notNull(),
    /** What opened it: create, assign, column, mention, ask, agent. */
    trigger: text("trigger", { enum: ["create", "assign", "column", "mention", "ask", "agent"] }).notNull(),
    /** The person who delegated (null when the agent took the issue itself). */
    requestedBy: text("requested_by"),
    /** The conversation the agent works in: the delegator's DM (or the channel of the agent's run). */
    channelId: text("channel_id"),
    /** The request's message: the run that serves it is this session's. */
    messageId: text("message_id"),
    runId: text("run_id"),
    reason: text("reason"),
    /** The delegation limit in force when the session started. */
    brief: jsonb("brief").$type<Record<string, string>>(),
    /** The session's spending cap (copied from the issue when it starts); without it only the agent's month. */
    capUsd: doublePrecision("cap_usd"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    index("issue_sessions_issue_idx").on(t.issueId, t.createdAt),
    index("issue_sessions_run_idx").on(t.runId),
    index("issue_sessions_message_idx").on(t.messageId),
    index("issue_sessions_requester_idx").on(t.workspaceId, t.requestedBy),
  ],
);

/** "Blocked by": `blockedId` only moves after `blockerId`. No cycle (checked when written). */
export const issueBlocks = pgTable(
  "issue_blocks",
  {
    workspaceId: workspace(),
    blockerId: text("blocker_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    blockedId: text("blocked_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("issue_blocks_pair_uq").on(t.blockerId, t.blockedId),
    index("issue_blocks_blocked_idx").on(t.blockedId),
  ],
);

export const issueChecklists = pgTable(
  "issue_checklists",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    issueId: text("issue_id").notNull(),
    title: text("title").notNull(),
    position: doublePrecision("position").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("issue_checklists_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "issue_checklists_issue_tenant_fk",
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete("cascade"),
    index("issue_checklists_issue_idx").on(t.issueId, t.position),
  ],
);

export const issueChecklistItems = pgTable(
  "issue_checklist_items",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    checklistId: text("checklist_id").notNull(),
    title: text("title").notNull(),
    done: boolean("done").notNull().default(false),
    assigneeId: text("assignee_id"),
    dueDate: text("due_date"),
    position: doublePrecision("position").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "issue_checklist_items_checklist_tenant_fk",
      columns: [t.workspaceId, t.checklistId],
      foreignColumns: [issueChecklists.workspaceId, issueChecklists.id],
    }).onDelete("cascade"),
    index("issue_checklist_items_checklist_idx").on(t.checklistId, t.position),
  ],
);

export const issueLinks = pgTable(
  "issue_links",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    issueId: text("issue_id").notNull(),
    targetKind: text("target_kind", { enum: ["wiki_page", "base_row", "base", "url"] })
      .$type<IssueLinkKind>()
      .notNull(),
    targetId: text("target_id"),
    targetMeta: jsonb("target_meta").$type<IssueLinkMeta>(),
    label: text("label"),
    url: text("url"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "issue_links_issue_tenant_fk",
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete("cascade"),
    index("issue_links_issue_idx").on(t.issueId),
    index("issue_links_target_idx").on(t.workspaceId, t.targetKind, t.targetId),
    check("issue_links_target_kind_chk", sql`${t.targetKind} in ('wiki_page', 'base_row', 'base', 'url')`),
  ],
);

export const workTags = pgTable(
  "work_tags",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    projectId: text("project_id"),
    name: text("name").notNull(),
    nameLower: text("name_lower").notNull(),
    color: text("color", { enum: PROJECT_TONE_ENUM }).$type<ProjectTone>().notNull().default("cobalt"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "work_tags_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    uniqueIndex("work_tags_workspace_name_uq").on(t.workspaceId, t.nameLower).where(sql`project_id is null`),
    uniqueIndex("work_tags_project_name_uq").on(t.projectId, t.nameLower).where(sql`project_id is not null`),
    index("work_tags_workspace_idx").on(t.workspaceId),
    check(
      "work_tags_color_chk",
      sql`${t.color} in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink')`,
    ),
  ],
);

export const workTemplates = pgTable(
  "work_templates",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    projectId: text("project_id"),
    kind: text("kind", { enum: ["project", "task"] })
      .$type<WorkTemplateKind>()
      .notNull(),
    name: text("name").notNull(),
    description: text("description"),
    payload: jsonb("payload").$type<WorkTemplatePayload>().notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "work_templates_project_tenant_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    index("work_templates_workspace_kind_idx").on(t.workspaceId, t.kind),
    index("work_templates_project_idx").on(t.projectId).where(sql`project_id is not null`),
    check("work_templates_kind_chk", sql`${t.kind} in ('project', 'task')`),
  ],
);

// ---- Routines ----

export const routines = pgTable(
  "routines",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    name: text("name").notNull(),
    prompt: text("prompt").notNull(),
    /** Null only for a sector's process routine: the process runs without an agent. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    target: jsonb("target").$type<Record<string, unknown>>().notNull(),
    /** The first trigger (the one the list shows). The others are in `extraTriggers`. */
    trigger: jsonb("trigger").$type<Record<string, unknown>>().notNull(),
    /** The other triggers: at most one schedule, one email and one webhook in all; events, any number. */
    extraTriggers: jsonb("extra_triggers").$type<Record<string, unknown>[]>().notNull().default([]),
    active: boolean("active").notNull().default(true),
    nextFireAt: ts("next_fire_at"),
    /** While running, when it started (prevents two executions at once). */
    runningSince: ts("running_since"),
    /**
     * Until when the current execution may run (the time cap as of its start). Past that plus a grace
     * period, the lock counts as free: changing the cap mid-run does not release the running one's lock.
     */
    runningUntil: ts("running_until"),
    /** Public webhook id in the path. Not a credential: the signature is the proof. */
    hookId: text("webhook_token"),
    /** Webhook `whsec_` secret, encrypted (`seal`). Shown only once, by the route that generates it. */
    webhookSecret: text("webhook_secret"),
    /** Email trigger: how far the folder has been read ({uidValidity, lastUid}) and which account and folder. */
    cursor: jsonb("cursor").$type<{
      uidValidity: number | null;
      lastUid: number;
      folder?: string;
      accountId?: string;
    }>(),
    /**
     * Missed run, overlap, cap, retry and pause policy (`RoutinePolicy`; anything missing comes from the
     * default).
     */
    policy: jsonb("policy").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Start of the series when the rule has no `start`: creation or the last trigger change. Without it,
     * `count` and the hourly step would restart on every fire and the series would never end.
     */
    scheduleFrom: ts("schedule_from"),
    /** Why the routine turned itself off (`failures`: N failures in a row). Turning it on again clears it. */
    pausedReason: text("paused_reason"),
    /** The published version (`routine_versions.n`): the one that runs. */
    version: integer("version").notNull().default(1),
    /** An edit not published yet: a test run can run it; publishing makes it a new version. */
    draft: jsonb("draft").$type<Record<string, unknown>>(),
    /** Sector the routine runs for: its pause stops the routine. */
    sectorId: text("sector_id"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("routines_workspace_idx").on(t.workspaceId),
    index("routines_due_idx").on(t.nextFireAt).where(sql`active`),
    uniqueIndex("routines_hook_uq").on(t.hookId),
    index("routines_sector_idx").on(t.workspaceId, t.sectorId).where(sql`sector_id is not null`),
    // An agentless routine has nothing but its sector: the sector can't be deleted from under it.
    foreignKey({
      name: "routines_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("restrict"),
    check(
      "routines_actor_chk",
      sql`${t.agentId} is not null or (${t.sectorId} is not null and ${t.target}->>'kind' = 'process')`,
    ),
  ],
);

export const routineExecutions = pgTable(
  "routine_executions",
  {
    id: text("id").primaryKey(),
    routineId: text("routine_id")
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    /** When it was recorded (the fire). */
    at: ts("at").notNull(),
    /**
     * `pending`: recorded, not its turn yet; `queued`: waiting for the previous one to finish or for the
     * retry time (`notBefore`); `running`: running. The rest are final.
     */
    status: text("status", {
      enum: ["pending", "queued", "running", "ok", "silent", "failed", "skipped"],
    }).notNull(),
    /** What fired it: schedule, once, event, webhook, email, manual, retry. */
    trigger: text("trigger"),
    /** Scheduled time (schedule and "once"): unique per routine. */
    scheduledFor: ts("scheduled_for"),
    /** Dedupe key of the fire (event id, `webhook-id`, email UID, client key). */
    dedupeKey: text("dedupe_key"),
    /** Reason for the skip or the failure (`missed`, `overlap`, `budget`, `step_limit`, `interrupted`...). */
    reason: text("reason"),
    notBefore: ts("not_before"),
    startedAt: ts("started_at"),
    /** Time cap in effect when it started: recovery only closes it as `interrupted` after that. */
    deadlineAt: ts("deadline_at"),
    finishedAt: ts("finished_at"),
    attempt: integer("attempt").notNull().default(1),
    /** First attempt of the retry chain (the effects' idempotency key derives from it). */
    retryOf: text("retry_of"),
    /** This failure already has a retry scheduled (it does not count toward "N failures in a row"). */
    retried: boolean("retried").notNull().default(false),
    /** Fire context (text and outside origin), so the retry runs with the same payload. */
    payload: jsonb("payload").$type<{ text: string; untrusted?: string; channelId?: string }>(),
    summary: text("summary"),
    summaryKey: text("summary_key"),
    summaryVars: jsonb("summary_vars").$type<Record<string, string | number>>(),
    /** The session: channel and thread the agent worked in, the message and the run. */
    channelId: text("channel_id"),
    threadId: text("thread_id"),
    messageId: text("message_id"),
    runId: text("run_id"),
    /** The routine's version the execution started with (an edit in the middle doesn't change it). */
    version: integer("version"),
    /** Replay: the execution the payload came from. */
    replayOf: text("replay_of"),
    /** A test run: the writes the execution would do, each with the gate's decision. */
    wouldDo: jsonb("would_do").$type<{ tool: string; title: string; effect: string; decision: string }[]>(),
    /** Set durably before cancelling an old-version DBOS workflow so a crash before starting the replacement fork resumes it. */
    durableHandoffAt: ts("durable_handoff_at"),
  },
  (t) => [
    index("routine_executions_routine_idx").on(t.routineId, t.at),
    uniqueIndex("routine_executions_slot_uq")
      .on(t.routineId, t.scheduledFor)
      .where(sql`scheduled_for is not null`),
    uniqueIndex("routine_executions_dedupe_uq")
      .on(t.routineId, t.dedupeKey)
      .where(sql`dedupe_key is not null`),
    // "Queue one": at most one execution waiting for the previous one (retries are not counted).
    uniqueIndex("routine_executions_queued_uq")
      .on(t.routineId)
      .where(sql`status = 'queued' and trigger is distinct from 'retry'`),
    index("routine_executions_queue_idx").on(t.notBefore).where(sql`status = 'queued'`),
    index("routine_executions_durable_handoff_idx")
      .on(t.durableHandoffAt)
      .where(sql`durable_handoff_at is not null`),
  ],
);

/**
 * The published versions of a routine: the whole content of each publication (name, request, agent, target,
 * triggers and rules) and who published it. Restoring publishes a new version with the old one's content.
 */
export const routineVersions = pgTable(
  "routine_versions",
  {
    id: text("id").primaryKey(),
    routineId: text("routine_id")
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    n: integer("n").notNull(),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    author: jsonb("author").$type<Actor>().notNull(),
    restoredFrom: integer("restored_from"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("routine_versions_n_uq").on(t.routineId, t.n)],
);

/**
 * External effect done by a run with an idempotency key (routine with retry): the key is the original
 * execution's plus the hash of the tool and payload. A second attempt with the same effect does not redo
 * it; it gets the stored result (or "maybe already done" if the first one died midway).
 */
export const effectKeys = pgTable(
  "effect_keys",
  {
    key: text("key").primaryKey(),
    workspaceId: workspace(),
    tool: text("tool").notNull(),
    runId: text("run_id"),
    status: text("status", { enum: ["pending", "done", "failed"] }).notNull(),
    output: jsonb("output").$type<{ content: string; isError: boolean }>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("effect_keys_debate_concluded_pending_idx")
      .on(t.key)
      .where(sql`tool = 'debate.concluded' and status = 'pending'`),
  ],
);

// ---- Calendar ----

export const calendarEntries = pgTable(
  "calendar_entries",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    title: text("title").notNull(),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
    allDay: boolean("all_day").notNull().default(false),
    timezone: text("timezone").notNull().default("UTC"),
    rule: jsonb("rule").$type<RecurrenceRule>(),
    /** Occurrences removed from the series (ISO start of each one). */
    exdates: jsonb("exdates").$type<string[]>().notNull().default([]),
    /** Source series when the series was split ("this and following"). */
    seriesId: text("series_id"),
    participants: jsonb("participants").$type<Actor[]>().notNull().default([]),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    location: text("location"),
    description: text("description"),
    /**
     * An event from someone's Google Calendar that was shared here: the one here rules for good, even unshared later
     * or once its Google original is gone.
     */
    ruledHere: boolean("ruled_here").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("calendar_entries_workspace_idx").on(t.workspaceId, t.start)],
);

export const calendarProposals = pgTable(
  "calendar_proposals",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
    participants: jsonb("participants").$type<Actor[]>().notNull().default([]),
    note: text("note"),
    status: text("status", { enum: ["pending", "confirmed", "dismissed"] })
      .notNull()
      .default("pending"),
    eventId: text("event_id"),
    /**
     * The times offered, 1 to 3, in the agent's order. `start` and `end` hold the interval that covers them all (for
     * the range query); the chosen one becomes the event.
     */
    options: jsonb("options").$type<{ start: string; end: string }[]>().notNull().default([]),
    /** Index of the chosen time, and who chose it or dismissed the proposal. */
    chosen: integer("chosen"),
    decidedBy: text("decided_by"),
    /** Conversation where the card was posted: whoever reads it sees the proposal; a participant picks there. */
    channelId: text("channel_id"),
    messageId: text("message_id"),
    createdAt: createdAt(),
  },
  (t) => [index("calendar_proposals_workspace_idx").on(t.workspaceId, t.start)],
);

/**
 * Who changed each calendar entry: before and after each change, with its author (person or agent). An agent's
 * change carries the id of its undoable action (`reversible_actions`); undoing it brings `before` back.
 */
export const calendarEntryChanges = pgTable(
  "calendar_entry_changes",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    entryId: text("entry_id").notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    kind: text("kind", { enum: ["created", "updated", "deleted", "undone"] }).notNull(),
    before: jsonb("before").$type<Record<string, unknown>>(),
    after: jsonb("after").$type<Record<string, unknown>>(),
    actionId: text("action_id"),
    at: ts("at").notNull(),
  },
  (t) => [index("calendar_entry_changes_entry_idx").on(t.entryId, t.at)],
);

/** A person's outgoing ICS feed: the token leaves only once, at creation; only its hash is kept. Revoking ends it. */
export const calendarIcsFeeds = pgTable(
  "calendar_ics_feeds",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    uniqueIndex("calendar_ics_feeds_token_uq").on(t.tokenHash),
    // One live address per person: a second creation at the same time fails instead of leaving two.
    uniqueIndex("calendar_ics_feeds_live_uq").on(t.workspaceId, t.userId).where(sql`revoked_at is null`),
  ],
);

/** An outside calendar (a secret ICS address, sealed): only its busy times come in, without title or place. */
export const outsideCalendars = pgTable(
  "outside_calendars",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    /** Address sealed with `seal`: the secret link of a Google or Apple calendar gives the whole calendar. */
    url: text("url").notNull(),
    /** The address's host, so the screen shows it without revealing the secret path. */
    host: text("host").notNull(),
    fetchedAt: ts("fetched_at"),
    /**
     * The last read that reached its end: the busy times kept are from then. Cleared by a read that found events it
     * couldn't keep, until the next complete one.
     */
    readAt: ts("read_at"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("outside_calendars_user_idx").on(t.workspaceId, t.userId)],
);

export const outsideBusyTimes = pgTable(
  "outside_busy_times",
  {
    calendarId: text("calendar_id")
      .notNull()
      .references(() => outsideCalendars.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
  },
  (t) => [index("outside_busy_times_user_idx").on(t.workspaceId, t.userId, t.start)],
);

/**
 * A person's Google Calendar, synced both ways. Tokens are sealed (`seal`). `syncToken` marks the last incremental
 * read; the push channel (`channel*`) expires and is renewed before it does; `syncingUntil` is the lease of whoever
 * syncs now, and `dirty` says a notice (or a change here) arrived during the sync, which then runs again at its end.
 */
export const googleCalendarConnections = pgTable(
  "google_calendar_connections",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    accessToken: text("access_token").notNull(),
    refreshToken: text("refresh_token").notNull(),
    tokenExpiresAt: ts("token_expires_at").notNull(),
    syncToken: text("sync_token"),
    channelId: text("channel_id"),
    channelResourceId: text("channel_resource_id"),
    /** Hash of the channel's token: Google's notice carries the token, and only the channel's owner knows it. */
    channelTokenHash: text("channel_token_hash"),
    channelExpiresAt: ts("channel_expires_at"),
    syncedAt: ts("synced_at"),
    /** When a round last started, failing or not: the sweep takes the longest waiting first. */
    attemptedAt: ts("attempted_at"),
    /** Where a read stopped at the page cap: the next round goes on from there. */
    pageToken: text("page_token"),
    /** A full read under way since then: what it sees gets this mark, and what didn't get it leaves at its end. */
    fullScanAt: ts("full_scan_at"),
    /** Events from Google up to this time came in; the window moving past it reads the days it adds. */
    importedUntil: ts("imported_until"),
    /** The days the window gained, read up to here; with `backfillToken`, where that read stopped at the cap. */
    backfillTo: ts("backfill_to"),
    backfillToken: text("backfill_token"),
    syncingUntil: ts("syncing_until"),
    dirty: boolean("dirty").notNull().default(false),
    /** Last error (`reconnect` when Google refused the refresh token). */
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("google_calendar_connections_user_uq").on(t.workspaceId, t.userId),
    uniqueIndex("google_calendar_connections_channel_uq").on(t.channelId),
  ],
);

/**
 * A pair between an entry here (or one occurrence of a series, `occurrence` holding its start) and the event on
 * Google. `origin`: `here` was sent from here; `google` came from there and became an entry here. `hash` is the
 * content from the last time both sides matched: a difference says who changed.
 */
export const googleCalendarPairs = pgTable(
  "google_calendar_pairs",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => googleCalendarConnections.id, { onDelete: "cascade" }),
    entryId: text("entry_id").notNull(),
    occurrence: text("occurrence").notNull().default(""),
    googleId: text("google_id").notNull(),
    origin: text("origin", { enum: ["here", "google"] }).notNull(),
    hash: text("hash").notNull(),
    /** The occurrence's start: what leaves the window behind stays on Google as it was. */
    start: ts("start").notNull(),
    /** The full read that last saw the copy on Google (its `fullScanAt`). */
    seenAt: ts("seen_at"),
    /**
     * On an import shared in Vanr (A39): Vanr never writes to its Google original again, not even to delete it.
     */
    frozen: boolean("frozen").notNull().default(false),
    /** On an import: marked Free in Google, so the time search doesn't count it as busy (E32). */
    free: boolean("free").notNull().default(false),
  },
  (t) => [
    uniqueIndex("google_calendar_pairs_entry_uq").on(t.connectionId, t.entryId, t.occurrence),
    uniqueIndex("google_calendar_pairs_google_uq").on(t.connectionId, t.googleId),
  ],
);

/**
 * Copies sent from here that leave the person's Google Calendar (an unlink, or another account replacing the link):
 * kept until Google confirms the removal. One Google refused then goes when the person links that account again.
 */
export const googleCalendarCleanups = pgTable(
  "google_calendar_cleanups",
  {
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    /** The Google account that holds the copy: only a link to that account can remove it. */
    email: text("email").notNull(),
    googleId: text("google_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("google_calendar_cleanups_uq").on(t.workspaceId, t.userId, t.email, t.googleId)],
);

/**
 * The busy times of a person's Google Calendar as last read, for the time search only: an event there counts as
 * busy even when no event here shows it (a copy from another workspace, or an import a teammate deleted here).
 */
export const googleCalendarBusyTimes = pgTable(
  "google_calendar_busy_times",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => googleCalendarConnections.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    googleId: text("google_id").notNull(),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
    /** The full read that last saw the event (its `fullScanAt`). */
    seenAt: ts("seen_at"),
  },
  (t) => [
    uniqueIndex("google_calendar_busy_times_uq").on(t.connectionId, t.googleId),
    index("google_calendar_busy_times_user_idx").on(t.workspaceId, t.userId, t.start),
  ],
);

// ---- Notifications ----

export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    /** Groups notices from the same source (e.g. reactions to the same message) into a single row. */
    groupKey: text("group_key").notNull(),
    waiting: boolean("waiting").notNull().default(false),
    readAt: ts("read_at"),
    doneAt: ts("done_at"),
    mutedUntil: ts("muted_until"),
    /** Saved: excluded from the 3-month retention. */
    savedAt: ts("saved_at"),
    /** Tab (`action_needed` or `fyi`), already applying the person's rules. */
    tab: text("tab", { enum: ["action_needed", "fyi"] })
      .notNull()
      .default("fyi"),
    /** Breaks through quiet hours: open approval request, direct question or failure. */
    critical: boolean("critical").notNull().default(false),
    /** Reason shown on the row. */
    reason: text("reason").notNull().default(""),
    /** The person's rule that chose the tab (null: default). */
    ruleId: text("rule_id"),
    /** Priority requested by the notifier (to recompute the tab when the rules change). */
    priority: text("priority", { enum: ["critical", "action_needed", "fyi"] }),
    /** Reminder: goes back to the top at this time without disappearing before. */
    remindAt: ts("remind_at"),
    count: integer("count").notNull().default(1),
    actors: jsonb("actors").$type<Actor[]>().notNull().default([]),
    source: jsonb("source").$type<Record<string, unknown>>().notNull().default({}),
    latest: jsonb("latest").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("notifications_group_uq").on(t.workspaceId, t.userId, t.groupKey),
    index("notifications_user_idx").on(t.workspaceId, t.userId, t.updatedAt),
    index("notifications_waiting_idx").on(t.id).where(sql`${t.waiting}`),
    index("notifications_remind_idx").on(t.remindAt).where(sql`${t.remindAt} is not null`),
    index("notifications_muted_idx").on(t.mutedUntil).where(sql`muted_until is not null and done_at is null`),
  ],
);

/** The person's notification preferences in that workspace (NotificationSettings, validated by the route). */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("notification_settings_uq").on(t.workspaceId, t.userId)],
);

/** Web Push subscription of one browser. Applies to all of the person's workspaces. */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    failures: integer("failures").notNull().default(0),
    lastSuccessAt: ts("last_success_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("push_subscriptions_uq").on(t.userId, t.endpoint)],
);

/**
 * Out-of-app delivery queue (push and email). One row per notification and channel while pending; the tick
 * takes the due rows with `FOR UPDATE SKIP LOCKED`, checks again that they still apply, and sends.
 */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    notificationId: text("notification_id")
      .notNull()
      .references(() => notifications.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["push", "email"] }).notNull(),
    /** `reminder`: a reminder the person asked for (the push goes out even under "fyi"). */
    cause: text("cause", { enum: ["event", "reminder"] })
      .notNull()
      .default("event"),
    status: text("status", { enum: ["pending", "sending", "sent", "skipped", "failed"] })
      .notNull()
      .default("pending"),
    dueAt: ts("due_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lockedAt: ts("locked_at"),
    sentAt: ts("sent_at"),
    /**
     * When this row's email first went to the provider. Its idempotency key lives 24 hours from then,
     * so a retry past that window could send it twice. null = never sent to the provider yet.
     */
    firstAttemptAt: ts("first_attempt_at"),
    /** Why it did not go out (skipped/failed): read, resolved, preference, no subscription, error. */
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("notification_deliveries_open_uq")
      .on(t.notificationId, t.channel)
      .where(sql`${t.status} in ('pending', 'sending')`),
    index("notification_deliveries_due_idx").on(t.dueAt).where(sql`${t.status} = 'pending'`),
  ],
);
