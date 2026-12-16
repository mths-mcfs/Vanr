// What each realtime event makes stale, as a table: event -> the cache keys to refetch. An event that
// changes nothing cached says why instead. High-frequency message events (`message.posted`,
// `message.updated`, `message.deleted`) surgically patch existing matching message pages in place
// while still invalidating derived lists (unread counts, pins, threads, filtered views). A test walks
// the server's event table and fails if an event is in neither place.
import type { QueryClient } from "@tanstack/react-query";
import type { Message } from "@vanr/contract";
import type { MethodName } from "../api/index.ts";
import type { VanrClient } from "../client.ts";
import type { BrowserEventName, EventPayload } from "../realtime/events.ts";
import type { AnyRealtimeEvent, EventScope } from "../realtime/socket.ts";
import { clientKey, KEY_ROOT, type KeyPrefix, prefixKey } from "./keys.ts";

export interface InvalidationContext {
  workspaceId: string;
  scope: EventScope;
}

export type InvalidationRule<E extends BrowserEventName> =
  | { keys: (payload: EventPayload<E>, ctx: InvalidationContext) => KeyPrefix[] }
  | { none: string };

/** A prefix inside the event's workspace; undefined values are dropped (they would match nothing). */
const ws =
  (ctx: InvalidationContext) =>
  (method: MethodName, extra: Record<string, string | null | undefined> = {}): KeyPrefix => {
    const args: Record<string, unknown> = { workspaceId: ctx.workspaceId };
    for (const [k, v] of Object.entries(extra)) if (typeof v === "string") args[k] = v;
    return { method, args };
  };

const channelOf = (ctx: InvalidationContext) =>
  ctx.scope.kind === "channel" ? ctx.scope.channelId : undefined;

const messagesIn = (ctx: InvalidationContext): KeyPrefix[] => {
  const channelId = channelOf(ctx);
  return channelId ? [ws(ctx)("listChannelMessages", { channelId })] : [ws(ctx)("listChannelMessages")];
};

const runEnded = (p: { agentId: string; runId?: string | undefined }, ctx: InvalidationContext) => {
  const k = ws(ctx);
  return [
    k("listActiveRuns"),
    k("listChannelActiveRuns"),
    k("listRuns"),
    k("getRun", { runId: p.runId }),
    k("getAgentInbox", { agentId: p.agentId }),
    k("getUsage"),
  ];
};

const STREAMED = "streamed run output: rendered as it arrives; nothing cached changes until the run ends";
const PRESENCE = "presence: shown live and gone after ttlMs";
const LIVE_VIEW = "live view: frames and status are drawn as they arrive and never cached";

export const INVALIDATION: { [E in BrowserEventName]: InvalidationRule<E> } = {
  "run.status_changed": {
    keys: (p, ctx) => [
      ws(ctx)("listActiveRuns"),
      ws(ctx)("listChannelActiveRuns", { channelId: p.channelId ?? channelOf(ctx) }),
      ws(ctx)("getAgentInbox", { agentId: p.agentId }),
    ],
  },
  "run.text_delta": { none: STREAMED },
  "run.thinking": { none: STREAMED },
  "run.commentary": { none: STREAMED },
  "run.tool_call": { none: STREAMED },
  "run.tool_result": { none: STREAMED },
  "run.tool_terminal": { none: STREAMED },
  "run.steered": { keys: (_p, ctx) => [ws(ctx)("listChannelActiveRuns", { channelId: channelOf(ctx) })] },
  "run.idle": { keys: (_p, ctx) => [ws(ctx)("listActiveRuns")] },
  "run.stopped": { keys: runEnded },
  "run.completed": { keys: runEnded },
  "run.agent_unavailable": { none: "a notice for the person; the agent and its runs are unchanged" },
  "agent.typing": { none: PRESENCE },
  "person.typing": { none: PRESENCE },
  "delegation.started": { keys: (_p, ctx) => [ws(ctx)("getTeam")] },
  "delegation.completed": { keys: (_p, ctx) => [ws(ctx)("getTeam")] },
  "budget.threshold_reached": {
    keys: (p, ctx) => [ws(ctx)("getAgent", { agentId: p.agentId }), ws(ctx)("getUsage")],
  },
  "budget.cap_reached": {
    keys: (p, ctx) => [
      ws(ctx)("getAgent", { agentId: p.agentId }),
      ws(ctx)("listAgents"),
      ws(ctx)("getUsage"),
    ],
  },
  "memory.recorded": {
    keys: (p, ctx) => [
      ws(ctx)("listAgentMemories", { agentId: p.agentId }),
      ws(ctx)("getMemoryMine"),
      ws(ctx)("getMemoryWorkspace"),
    ],
  },

  "message.posted": {
    keys: (p, ctx) => [
      ws(ctx)("listChannelMessages", { channelId: p.message.channelId }),
      ws(ctx)("listChannels"),
      ws(ctx)("getDms"),
      ...(p.message.threadId
        ? [ws(ctx)("getThread", { threadId: p.message.threadId }), ws(ctx)("listThreads")]
        : []),
    ],
  },
  "message.reactions_updated": {
    keys: (p, ctx) => [ws(ctx)("listMessageReactions", { messageId: p.messageId }), ...messagesIn(ctx)],
  },
  "message.routed": { keys: (_p, ctx) => messagesIn(ctx) },
  "message.claimed": { keys: (_p, ctx) => messagesIn(ctx) },
  "message.handled": { keys: (_p, ctx) => messagesIn(ctx) },
  "message.memories_updated": { keys: (_p, ctx) => messagesIn(ctx) },
  "message.actions_updated": { keys: (_p, ctx) => messagesIn(ctx) },
  "message.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listChannelMessages", { channelId: p.message.channelId }),
      ...(p.message.threadId ? [ws(ctx)("getThread", { threadId: p.message.threadId })] : []),
    ],
  },
  "message.deleted": {
    keys: (p, ctx) => [
      ...messagesIn(ctx),
      ws(ctx)("listChannelPinnedMessages", { channelId: p.channelId ?? channelOf(ctx) }),
      ...(p.threadId ? [ws(ctx)("getThread", { threadId: p.threadId }), ws(ctx)("listThreads")] : []),
    ],
  },
  "message.queued": { keys: (_p, ctx) => messagesIn(ctx) },
  "draft.created": { keys: (p, ctx) => [ws(ctx)("listChannelDrafts", { channelId: p.draft.channelId })] },
  "draft.updated": { keys: (p, ctx) => [ws(ctx)("listChannelDrafts", { channelId: p.channelId })] },
  "thread.info_changed": {
    keys: (p, ctx) => [
      ws(ctx)("getThread", { threadId: p.threadId }),
      ws(ctx)("listThreads"),
      ws(ctx)("listChannelThreads", { channelId: p.channelId ?? channelOf(ctx) }),
    ],
  },
  "channel.created": { keys: (_p, ctx) => [ws(ctx)("listChannels"), ws(ctx)("getDms")] },
  "channel.unread": { keys: (_p, ctx) => [ws(ctx)("listChannels"), ws(ctx)("getDms")] },
  "channel.budget": { keys: (_p, ctx) => [ws(ctx)("listChannels")] },

  // An approval is also an item of the decision queue (`action_approval`).
  "approval.requested": {
    keys: (p, ctx) => [
      ws(ctx)("listApprovals"),
      ws(ctx)("getAgentInbox", { agentId: p.agentId }),
      ws(ctx)("listDecisions"),
    ],
  },
  "approval.resolved": {
    keys: (p, ctx) => [
      ws(ctx)("listApprovals"),
      ws(ctx)("getApproval", { approvalId: p.approvalId }),
      ws(ctx)("getAgentInbox", { agentId: p.agentId }),
      ws(ctx)("listApprovalStats"),
      ws(ctx)("listDecisions"),
      ws(ctx)("getDecisionCoverage"),
    ],
  },
  "proposal.created": { keys: (_p, ctx) => [ws(ctx)("listProposals"), ws(ctx)("getAgentInbox")] },
  "proposal.decided": { keys: (_p, ctx) => [ws(ctx)("listProposals"), ws(ctx)("getAgentInbox")] },
  "question.raised": { keys: (_p, ctx) => messagesIn(ctx) },
  "question.closed": { keys: (_p, ctx) => messagesIn(ctx) },
  "secret_request.created": {
    keys: (p, ctx) => [ws(ctx)("listAgentSecrets", { agentId: p.agentId }), ...messagesIn(ctx)],
  },
  "secret_request.updated": {
    keys: (p, ctx) => [ws(ctx)("listAgentSecrets", { agentId: p.agentId }), ...messagesIn(ctx)],
  },
  "browser_intervention.updated": {
    keys: (p, ctx) => [
      ws(ctx)("getBrowserIntervention", { interventionId: p.intervention.id }),
      ws(ctx)("listAgentBrowserInterventions"),
    ],
  },
  "network.changed": {
    keys: (p, ctx) => [
      ws(ctx)("listAgentEnvironmentDomains", { agentId: p.agentId }),
      ws(ctx)("getAgentEnvironment", { agentId: p.agentId }),
    ],
  },
  "network.requested": {
    keys: (p, ctx) => [ws(ctx)("listAgentEnvironmentDomains", { agentId: p.agentId }), ...messagesIn(ctx)],
  },
  "network.updated": {
    keys: (p, ctx) => [ws(ctx)("listAgentEnvironmentDomains", { agentId: p.agentId }), ...messagesIn(ctx)],
  },
  "connector.scope": { keys: (_p, ctx) => [ws(ctx)("listConnectors"), ...messagesIn(ctx)] },
  "connector.task": { keys: (_p, ctx) => messagesIn(ctx) },

  "live_view.frame": { none: LIVE_VIEW },
  "live_view.dialog": { none: LIVE_VIEW },
  "live_view.dialog_waiting": { none: LIVE_VIEW },
  "live_view.status": { none: LIVE_VIEW },
  "live_view.ended": { none: LIVE_VIEW },
  "live_view.unavailable": { none: LIVE_VIEW },

  "runner.paired": { keys: (_p, ctx) => [ws(ctx)("listRunners"), ws(ctx)("listRunnerOutages")] },
  "runner.updated": { keys: (_p, ctx) => [ws(ctx)("listRunners")] },
  "runner.deleted": { keys: (_p, ctx) => [ws(ctx)("listRunners"), ws(ctx)("listRunnerOutages")] },
  "runner.revoked": { keys: (_p, ctx) => [ws(ctx)("listRunners"), ws(ctx)("listRunnerOutages")] },
  "runner.presence_changed": { keys: (_p, ctx) => [ws(ctx)("listRunners"), ws(ctx)("listRunnerOutages")] },
  "runner.pause_changed": { keys: (_p, ctx) => [ws(ctx)("listRunners")] },
  "runner.sandbox_changed": { keys: (_p, ctx) => [ws(ctx)("listRunners")] },
  "runner.access": { keys: (_p, ctx) => [ws(ctx)("listRunners")] },
  "runner.agents_moved": {
    keys: (_p, ctx) => [ws(ctx)("listRunners"), ws(ctx)("listAgents"), ws(ctx)("listRunnerOutages")],
  },
  "job.updated": {
    keys: (p, ctx) => [ws(ctx)("listThreadJobs"), ws(ctx)("getJobOutput", { jobId: p.job.id })],
  },
  "environment.updated": { keys: (p, ctx) => [ws(ctx)("getAgentEnvironment", { agentId: p.agentId })] },

  "assignment.updated": {
    keys: (p, ctx) => {
      const k = ws(ctx);
      const a = { assignmentId: p.assignmentId };
      return [
        k("listAssignments"),
        k("getAssignment", a),
        k("getAssignmentSummary", a),
        k("getAssignmentPlan", a),
        k("listAssignmentDecisions", a),
        k("listAssignmentSubmissions", a),
        k("listAssignmentReviews", a),
        k("listAssignmentCommands", a),
        k("getThreadAssignment", { threadId: p.threadId }),
      ];
    },
  },
  "assignment.trail_event": {
    keys: (p, ctx) => [ws(ctx)("listAssignmentEvents", { assignmentId: p.assignmentId })],
  },
  "debate.updated": {
    keys: (p, ctx) => [ws(ctx)("listDebates"), ws(ctx)("getDebate", { debateId: p.debateId })],
  },
  "debate.post_created": { keys: (p, ctx) => [ws(ctx)("getDebate", { debateId: p.debateId })] },
  "debate.turn_requested": { keys: (p, ctx) => [ws(ctx)("getDebate", { debateId: p.debateId })] },
  "debate.requested": { keys: (_p, ctx) => [ws(ctx)("listDebates")] },
  "debate.concluded": {
    keys: (p, ctx) => [
      ws(ctx)("listDebates"),
      ws(ctx)("getDebate", { debateId: p.debateId }),
      ws(ctx)("listDebateMetrics"),
    ],
  },
  "debate.suggestion_updated": { keys: (_p, ctx) => messagesIn(ctx) },
  "issue.created": {
    keys: (_p, ctx) => [
      ws(ctx)("listIssues"),
      ws(ctx)("listProjects"),
      ws(ctx)("getMyWork"),
      ws(ctx)("getCalendar"),
    ],
  },
  "issue.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listIssues"),
      ws(ctx)("listProjects"),
      ws(ctx)("getMyWork"),
      ws(ctx)("getCalendar"),
      ws(ctx)("getIssueBySeq"),
      ws(ctx)("getIssueActivity", { issueId: p.issueId }),
      ws(ctx)("listIssueChecklists", { issueId: p.issueId }),
      ws(ctx)("listIssueLinks", { issueId: p.issueId }),
      ws(ctx)("listIssueSessions", { issueId: p.issueId }),
      ws(ctx)("listMyIssueSessions"),
    ],
  },
  "issue_column.list_updated": {
    keys: (_p, ctx) => [
      ws(ctx)("listIssueColumns"),
      ws(ctx)("listIssues"),
      ws(ctx)("getMyWork"),
      ws(ctx)("getCalendar"),
    ],
  },
  "project.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listProjects"),
      ws(ctx)("getProject", { projectId: p.projectId }),
      ws(ctx)("listProjectStatuses", { projectId: p.projectId }),
      ws(ctx)("listProjectMembers", { projectId: p.projectId }),
      ws(ctx)("listWorkTags"),
      ws(ctx)("listWorkTemplates"),
      ws(ctx)("listIssueViews"),
      ws(ctx)("listIssues"),
      ws(ctx)("getIssueActivity"),
      ws(ctx)("getMyWork"),
      ws(ctx)("getCalendar"),
      ws(ctx)("listIssueChecklists"),
      ws(ctx)("listIssueLinks"),
      ws(ctx)("listIssueSessions"),
      ws(ctx)("listMyIssueSessions"),
      ws(ctx)("getIssueBySeq"),
      ws(ctx)("listFiles"),
      ws(ctx)("getFile"),
      ws(ctx)("listNotifications"),
      ws(ctx)("listNotificationCounts"),
    ],
  },
  "project.deleted": {
    keys: (p, ctx) => [
      ws(ctx)("listProjects"),
      ws(ctx)("getProject", { projectId: p.projectId }),
      ws(ctx)("listProjectStatuses", { projectId: p.projectId }),
      ws(ctx)("listProjectMembers", { projectId: p.projectId }),
      ws(ctx)("listWorkTags"),
      ws(ctx)("listWorkTemplates"),
      ws(ctx)("listIssueViews"),
      ws(ctx)("listIssues"),
      ws(ctx)("getIssueActivity"),
      ws(ctx)("getMyWork"),
      ws(ctx)("getCalendar"),
      ws(ctx)("listIssueChecklists"),
      ws(ctx)("listIssueLinks"),
      ws(ctx)("listIssueSessions"),
      ws(ctx)("listMyIssueSessions"),
      ws(ctx)("getIssueBySeq"),
      ws(ctx)("listFiles"),
      ws(ctx)("getFile"),
      ws(ctx)("listNotifications"),
      ws(ctx)("listNotificationCounts"),
    ],
  },
  "work_tag.list_updated": { keys: (_p, ctx) => [ws(ctx)("listWorkTags")] },
  "work_template.list_updated": { keys: (_p, ctx) => [ws(ctx)("listWorkTemplates")] },
  "calendar_event.saved": { keys: (_p, ctx) => [ws(ctx)("getCalendar")] },
  "calendar_event.removed": { keys: (_p, ctx) => [ws(ctx)("getCalendar")] },
  "calendar_proposal.list_updated": { keys: (_p, ctx) => [ws(ctx)("getCalendar")] },
  "calendar_proposal.updated": {
    keys: (p, ctx) => [ws(ctx)("getCalendar"), ws(ctx)("getCalendarProposal", { proposalId: p.proposalId })],
  },
  "routine.event": {
    keys: (p, ctx) => [ws(ctx)("listRoutines"), ws(ctx)("listRoutineRuns", { routineId: p.routineId })],
  },
  "notification.shown": { keys: (_p, ctx) => [ws(ctx)("listNotifications")] },
  "notification.hidden": { keys: (_p, ctx) => [ws(ctx)("listNotifications")] },
  "notification.counts_updated": { keys: (_p, ctx) => [ws(ctx)("listNotificationCounts")] },

  "file.created": {
    keys: (_p, ctx) => [ws(ctx)("listFiles"), ws(ctx)("getIssueActivity"), ws(ctx)("listIssueLinks")],
  },
  "file.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listFiles"),
      ws(ctx)("getFile", { fileId: p.fileId }),
      ws(ctx)("getFileText", { fileId: p.fileId }),
      ws(ctx)("listFileVersions", { fileId: p.fileId }),
      ws(ctx)("getIssueActivity"),
      ws(ctx)("listIssueLinks"),
    ],
  },
  "file.deleted": {
    keys: (p, ctx) => [
      ws(ctx)("listFiles"),
      ws(ctx)("getFileTrash"),
      ws(ctx)("getFile", { fileId: p.fileId }),
      ws(ctx)("listChannelMessages", { channelId: p.channelId ?? channelOf(ctx) }),
      ws(ctx)("getIssueActivity"),
      ws(ctx)("listIssueLinks"),
    ],
  },
  "base.created": { keys: (_p, ctx) => [ws(ctx)("listBases")] },
  "base.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listBases"),
      ws(ctx)("getBase", { baseId: p.baseId }),
      ws(ctx)("listIssueLinks"),
    ],
  },
  "base.deleted": {
    keys: (p, ctx) => [
      ws(ctx)("listBases"),
      ws(ctx)("getBase", { baseId: p.baseId }),
      ws(ctx)("listIssueLinks"),
    ],
  },
  "base.rows": {
    keys: (p, ctx) => [
      ws(ctx)("createBaseTableQuery", { tableId: p.tableId }),
      ws(ctx)("createBaseTableAggregate", { tableId: p.tableId }),
      ws(ctx)("getBaseRow"),
      ws(ctx)("getBase"),
      ws(ctx)("listBases"),
      ws(ctx)("listIssueLinks"),
    ],
  },
  "base.recalc": {
    keys: (p, ctx) => [
      ws(ctx)("getBase", { baseId: p.baseId }),
      ws(ctx)("createBaseTableQuery", { baseId: p.baseId }),
      ws(ctx)("createBaseTableAggregate", { baseId: p.baseId }),
    ],
  },
  "desk.bridge_updated": {
    // A rebind or a pause changes what an open conversation's header says about its sector and replies.
    keys: (_p, ctx) => [ws(ctx)("listDeskBridges"), ws(ctx)("getDeskConversation")],
  },
  "desk.conversation_updated": {
    keys: (p, ctx) => [
      ws(ctx)("listDeskConversations"),
      ws(ctx)("getDeskConversation", { conversationId: p.conversationId }),
      ws(ctx)("listDeskMessages", { conversationId: p.conversationId }),
    ],
  },
  "desk.message_created": {
    keys: (p, ctx) => [
      ws(ctx)("listDeskMessages", { conversationId: p.conversationId }),
      ws(ctx)("listDeskConversations"),
      ws(ctx)("getDeskConversation", { conversationId: p.conversationId }),
    ],
  },

  "sector.updated": {
    keys: (p, ctx) => {
      const k = ws(ctx);
      const sectorId = p.sectorId;
      return [
        k("listSectors"),
        k("getSector", { sectorId }),
        k("getSectorBudget", { sectorId }),
        k("listSectorMembers", { sectorId }),
        k("listSectorGrants", { sectorId }),
        // A paused or archived sector changes what its processes may do.
        k("listProcesses"),
        // Sector membership or status changes affect which projects, tasks, files, notifications, tags, templates, views, checklists, links, and sessions a reader can see.
        k("listProjects"),
        k("getProject"),
        k("listWorkTags"),
        k("listWorkTemplates"),
        k("listIssueViews"),
        k("listIssues"),
        k("getIssueBySeq"),
        k("getIssueActivity"),
        k("getMyWork"),
        k("getCalendar"),
        k("listIssueChecklists"),
        k("listIssueLinks"),
        k("listIssueSessions"),
        k("listMyIssueSessions"),
        k("listFiles"),
        k("getFile"),
        k("listNotifications"),
        k("listNotificationCounts"),
        // ...whether its desk conversations reply on their own, and what a bridge bound to it may reach.
        k("getDeskConversation"),
        k("getDeskSectorResources", { sectorId }),
      ];
    },
  },
  "process.updated": {
    keys: (p, ctx) => {
      const k = ws(ctx);
      const processId = p.processId;
      return [
        k("listProcesses"),
        k("getProcess", { processId }),
        k("listProcessVersions", { processId }),
        k("getProcessVersion", { processId }),
      ];
    },
  },
  "process.run_updated": {
    keys: (p, ctx) => {
      const k = ws(ctx);
      const { processId, runId } = p;
      return [
        k("listProcessRuns", { processId }),
        k("getProcessRun", { processId, runId }),
        k("listProcessRunSteps", { processId, runId }),
        // A run's waits and asks are items of the queue, and its spend is the sector's.
        k("listDecisions"),
        k("getSectorBudget", { sectorId: p.sectorId }),
      ];
    },
  },
  "decision.updated": {
    keys: (p, ctx) => [
      ws(ctx)("listDecisions"),
      ws(ctx)("getDecision", { decisionId: p.decisionId }),
      ws(ctx)("getDecisionCoverage"),
    ],
  },
  "knowledge.premise_challenged": {
    keys: (p, ctx) => [
      ws(ctx)("listWikiWatchers"),
      ws(ctx)("listDecisions"),
      ws(ctx)("getWikiPage", { pageId: p.pageId }),
    ],
  },
};

/** The prefixes an event makes stale (empty for the ones that change nothing cached). */
export function keysForEvent(event: AnyRealtimeEvent, workspaceId: string): KeyPrefix[] {
  const rule = INVALIDATION[event.type] as InvalidationRule<typeof event.type>;
  if ("none" in rule) return [];
  // `event` pairs its type with its payload; the table is indexed the same way.
  return (rule.keys as (p: unknown, ctx: InvalidationContext) => KeyPrefix[])(event.payload, {
    workspaceId,
    scope: event.scope,
  });
}

const SUPPORTED_MESSAGE_QUERY_KEYS = new Set(["before", "limit", "threadId"]);
const DEFAULT_MESSAGE_LIMIT = 100;

interface ParsedMessageKey {
  workspaceId: string;
  channelId: string;
  before?: string;
  limit: number;
  threadId?: string;
  hasExtraFilters: boolean;
}

function parseMessageQueryKey(
  key: readonly unknown[],
  expectedScope: number,
  expectedWorkspaceId: string,
  expectedChannelId?: string,
): ParsedMessageKey | null {
  if (key.length !== 4 || key[0] !== KEY_ROOT || key[1] !== expectedScope || key[2] !== "listChannelMessages")
    return null;
  const args = key[3];
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  if (record.workspaceId !== expectedWorkspaceId || typeof record.channelId !== "string") return null;
  if (expectedChannelId !== undefined && record.channelId !== expectedChannelId) return null;

  const rawQuery = record.query;
  if (
    rawQuery !== undefined &&
    (typeof rawQuery !== "object" || rawQuery === null || Array.isArray(rawQuery))
  ) {
    return {
      workspaceId: expectedWorkspaceId,
      channelId: record.channelId,
      limit: DEFAULT_MESSAGE_LIMIT,
      hasExtraFilters: true,
    };
  }
  const q = (rawQuery ?? {}) as Record<string, unknown>;
  let hasExtraFilters = false;
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && !SUPPORTED_MESSAGE_QUERY_KEYS.has(k)) {
      hasExtraFilters = true;
      break;
    }
  }
  const before = typeof q.before === "string" && q.before !== "" ? q.before : undefined;
  const rawLimit = typeof q.limit === "number" && Number.isFinite(q.limit) ? Math.floor(q.limit) : 0;
  const limit = rawLimit > 0 ? rawLimit : DEFAULT_MESSAGE_LIMIT;
  const threadId = typeof q.threadId === "string" && q.threadId !== "" ? q.threadId : undefined;
  return {
    workspaceId: expectedWorkspaceId,
    channelId: record.channelId,
    ...(before !== undefined ? { before } : {}),
    limit,
    ...(threadId !== undefined ? { threadId } : {}),
    hasExtraFilters,
  };
}

function compareIsoTimestamps(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    return aMs < bMs ? -1 : aMs > bMs ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

const byMessageTime = (a: Message, b: Message) => {
  const cmp = compareIsoTimestamps(a.createdAt, b.createdAt);
  return cmp !== 0 ? cmp : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

function insertChronological(list: readonly Message[], message: Message): Message[] {
  const last = list.at(-1);
  if (last === undefined || byMessageTime(last, message) <= 0) return [...list, message];
  const next = list.slice();
  let at = next.length;
  while (at > 0) {
    const prev = next[at - 1];
    if (prev === undefined || byMessageTime(prev, message) <= 0) break;
    at -= 1;
  }
  next.splice(at, 0, message);
  return next;
}

function sameList(a: readonly Message[], b: readonly Message[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type PatchResult =
  | { kind: "unchanged" }
  | { kind: "patched"; next: readonly Message[] }
  | { kind: "patched-and-fallback"; next: readonly Message[] }
  | { kind: "fallback" };

function hasExplicitSourceChannel(message: Message): boolean {
  const value = (message as { sourceChannelId?: unknown }).sourceChannelId;
  return typeof value === "string" && value !== "";
}

function isKnownMovedThread(
  qc: QueryClient,
  workspaceId: string,
  client: VanrClient,
  threadId: string,
): boolean {
  const prefix = prefixKey(client, { method: "getThread", args: { workspaceId, threadId } });
  for (const query of qc.getQueryCache().findAll({ queryKey: prefix })) {
    const data = query.state.data as { context?: { moved?: unknown } } | undefined;
    if (data?.context?.moved === true) return true;
  }
  return false;
}

function hasReceipts(receipts: Message["receipts"]): boolean {
  return (
    receipts.viewedBy.length > 0 ||
    receipts.claimedBy.length > 0 ||
    receipts.handled.length > 0 ||
    (receipts.blocked?.length ?? 0) > 0 ||
    (receipts.interruptedBy?.length ?? 0) > 0 ||
    (receipts.queuedBy?.length ?? 0) > 0 ||
    (receipts.referenced?.length ?? 0) > 0
  );
}

function hasRepublishSignals(message: Message): boolean {
  return (
    message.deletedAt != null ||
    message.editedAt !== null ||
    message.replyCount > 0 ||
    message.meta?.retracted !== undefined ||
    message.meta?.isThreadRoot === true ||
    (message.meta?.replyTo !== undefined && message.meta.replyTo.excerpt === "") ||
    (message.meta?.files?.some((file) => file.deleted === true) ?? false) ||
    message.actions.length > 0 ||
    message.reactions.length > 0 ||
    message.memories.length > 0 ||
    hasReceipts(message.receipts)
  );
}

function isAmbiguousMainFeedInsert(current: readonly Message[], message: Message): boolean {
  // An unseen message cannot be proved to belong in the main channel feed if it carries republish or
  // existing-thread signals (for example a moved thread root with `source_channel_id != null`
  // republished on retract, redo, delete, or quote scrub, or an older historical message).
  if (hasRepublishSignals(message)) return true;
  const last = current.at(-1);
  if (last !== undefined && compareIsoTimestamps(message.createdAt, last.createdAt) < 0) return true;
  return false;
}

function hasNewlyDeletedFileAttachment(existing: Message, incoming: Message): boolean {
  const incomingFiles = incoming.meta?.files;
  if (!incomingFiles || incomingFiles.length === 0) return false;
  const existingById = new Map((existing.meta?.files ?? []).map((file) => [file.id, file]));
  for (const file of incomingFiles) {
    if (file.deleted === true) {
      const prevFile = existingById.get(file.id);
      if (prevFile === undefined || prevFile.deleted !== true) return true;
    }
  }
  return false;
}

function unDeletesFileAttachment(existing: Message, incoming: Message): boolean {
  const existingFiles = existing.meta?.files;
  if (!existingFiles || existingFiles.length === 0) return false;
  const incomingById = new Map((incoming.meta?.files ?? []).map((file) => [file.id, file]));
  for (const file of existingFiles) {
    if (file.deleted === true) {
      const nextFile = incomingById.get(file.id);
      if (nextFile !== undefined && nextFile.deleted !== true) return true;
    }
  }
  return false;
}

function classifyEditOrder(existing: Message, incoming: Message): "apply" | "stale" | "tie" {
  // Deletions and entering retraction are authoritative even when `editedAt` is unchanged.
  if (incoming.deletedAt != null) return "apply";
  const wasRetracted = existing.meta?.retracted !== undefined;
  const isRetracted = incoming.meta?.retracted !== undefined;
  if (!wasRetracted && isRetracted) return "apply";
  // Leaving retraction could be a legitimate redo or a delayed original `message.posted` echo:
  // route to fallback reconciliation so a stale echo never resurrects retracted content.
  if (wasRetracted && !isRetracted) return "tie";
  // Never let a delayed echo resurrect a scrubbed quote excerpt or un-delete a file attachment flag.
  if (
    existing.meta?.replyTo?.excerpt === "" &&
    incoming.meta?.replyTo !== undefined &&
    incoming.meta.replyTo.excerpt !== ""
  ) {
    return "tie";
  }
  if (unDeletesFileAttachment(existing, incoming)) return "tie";
  if (existing.editedAt === null) return "apply";
  if (incoming.editedAt === null) return "stale";
  const cmp = compareIsoTimestamps(incoming.editedAt, existing.editedAt);
  if (cmp < 0) return "stale";
  if (cmp === 0 && incoming.body !== existing.body) return "tie";
  return "apply";
}

function hasScrubbedQuoteChange(existing: Message, incoming: Message): boolean {
  return (
    existing.meta?.replyTo !== undefined &&
    existing.meta.replyTo.excerpt !== "" &&
    incoming.meta?.replyTo?.excerpt === ""
  );
}

function mergeExistingMessage(existing: Message, incoming: Message): Message {
  // Shared channel events omit reader-specific fields (`usage` when `seesSpend` is false, `runId`
  // for closed draft runs) and `postMessage` echoes omit hydrated extras (`actions`, `reactions`,
  // `memories`, `receipts`). Apply confirmed event fields while preserving hydrated reader state
  // and never regressing a cached root's `replyCount` on concurrent edits/republishes.
  const isDeleted = incoming.deletedAt != null;
  const isRetracted = incoming.meta?.retracted !== undefined;
  return {
    ...incoming,
    replyCount: Math.max(existing.replyCount ?? 0, incoming.replyCount ?? 0),
    runId: incoming.runId ?? existing.runId,
    usage: incoming.usage ?? existing.usage,
    actions: incoming.actions.length > 0 ? incoming.actions : existing.actions,
    reactions: isDeleted
      ? incoming.reactions
      : incoming.reactions.length > 0
        ? incoming.reactions
        : existing.reactions,
    memories:
      isDeleted || isRetracted
        ? incoming.memories
        : incoming.memories.length > 0
          ? incoming.memories
          : existing.memories,
    receipts: hasReceipts(incoming.receipts) ? incoming.receipts : existing.receipts,
  };
}

function hasBoundaryTimestampTie(
  list: readonly Message[],
  next: readonly Message[],
  message: Message,
  limit: number,
): boolean {
  if (next.length <= limit) return false;
  const oldest = list[0];
  const newest = list.at(-1);
  if (oldest !== undefined && compareIsoTimestamps(message.createdAt, oldest.createdAt) === 0) return true;
  if (newest !== undefined && compareIsoTimestamps(message.createdAt, newest.createdAt) === 0) return true;
  const cut = next.length - limit;
  const lastEvicted = next[cut - 1];
  const firstKept = next[cut];
  return (
    lastEvicted !== undefined &&
    firstKept !== undefined &&
    compareIsoTimestamps(lastEvicted.createdAt, firstKept.createdAt) === 0
  );
}

function patchPosted(
  current: readonly Message[],
  message: Message,
  parsed: ParsedMessageKey,
  knownMovedThread: boolean,
): PatchResult {
  // Always replace an existing message in place (e.g. retractions or quote updates republished via
  // `message.posted`), preserving page order, historical cursor boundaries, and hydrated reader fields.
  const existingIndex = current.findIndex((m) => m.id === message.id);
  if (existingIndex >= 0) {
    const existing = current[existingIndex];
    if (existing !== undefined) {
      // Keep a deleted tombstone even if a late post echo arrives afterwards.
      if (existing.deletedAt && !message.deletedAt) return { kind: "unchanged" };
      const order = classifyEditOrder(existing, message);
      if (order === "stale") {
        return hasScrubbedQuoteChange(existing, message) || hasNewlyDeletedFileAttachment(existing, message)
          ? { kind: "fallback" }
          : { kind: "unchanged" };
      }
      if (order === "tie") return { kind: "fallback" };
      const next = current.slice();
      next[existingIndex] = mergeExistingMessage(existing, message);
      // Mask retractions and scrubbed quotes immediately, and reconcile with the server so a delayed
      // undo snapshot arriving after redo cannot permanently hide a redone post or its quote excerpt.
      const needsReconcile =
        (existing.meta?.retracted === undefined && message.meta?.retracted !== undefined) ||
        hasScrubbedQuoteChange(existing, message);
      return needsReconcile ? { kind: "patched-and-fallback", next } : { kind: "patched", next };
    }
  }

  // Never append new messages into historical cursor pages (`before` set): preserve pagination boundaries.
  if (parsed.before !== undefined) return { kind: "unchanged" };
  if (parsed.threadId === undefined) {
    // Channel main feed excludes thread replies, routine test openers, and explicitly moved thread roots.
    if (
      message.threadId !== null ||
      message.meta?.routine?.test === true ||
      hasExplicitSourceChannel(message)
    ) {
      return { kind: "unchanged" };
    }
    // Cached moved thread info can be stale after `return` clears `source_channel_id` on the server, so
    // route known-moved thread republishes to fallback reconciliation rather than dropping permanently.
    if (knownMovedThread || isAmbiguousMainFeedInsert(current, message)) return { kind: "fallback" };
  } else if (message.threadId !== parsed.threadId && message.id !== parsed.threadId) {
    return { kind: "unchanged" };
  }

  if (parsed.threadId !== undefined) {
    if (message.id === parsed.threadId) return { kind: "patched", next: [message, ...current] };
    const hasRoot = current[0]?.id === parsed.threadId;
    const root = hasRoot ? current[0] : undefined;
    const baseReplies = hasRoot ? current.slice(1) : current;
    let replies = insertChronological(baseReplies, message);
    if (hasBoundaryTimestampTie(baseReplies, replies, message, parsed.limit)) return { kind: "fallback" };
    if (replies.length > parsed.limit) replies = replies.slice(-parsed.limit);
    const out = root ? [root, ...replies] : replies;
    return sameList(current, out) ? { kind: "unchanged" } : { kind: "patched", next: out };
  }

  let next = insertChronological(current, message);
  if (hasBoundaryTimestampTie(current, next, message, parsed.limit)) return { kind: "fallback" };
  if (next.length > parsed.limit) next = next.slice(-parsed.limit);
  return sameList(current, next) ? { kind: "unchanged" } : { kind: "patched", next };
}

function patchUpdated(current: readonly Message[], message: Message): PatchResult {
  const index = current.findIndex((m) => m.id === message.id);
  if (index === -1) return { kind: "unchanged" };
  const existing = current[index];
  if (existing === undefined) return { kind: "unchanged" };
  if (existing.deletedAt && !message.deletedAt) return { kind: "unchanged" };
  const order = classifyEditOrder(existing, message);
  if (order === "stale") {
    return hasScrubbedQuoteChange(existing, message) || hasNewlyDeletedFileAttachment(existing, message)
      ? { kind: "fallback" }
      : { kind: "unchanged" };
  }
  if (order === "tie") return { kind: "fallback" };
  const next = current.slice();
  next[index] = mergeExistingMessage(existing, message);
  const needsReconcile =
    (existing.meta?.retracted === undefined && message.meta?.retracted !== undefined) ||
    hasScrubbedQuoteChange(existing, message);
  return needsReconcile ? { kind: "patched-and-fallback", next } : { kind: "patched", next };
}

function patchDeleted(current: readonly Message[], messageId: string): readonly Message[] {
  let changed = false;
  const next = current.map((m) => {
    if (m.id === messageId) {
      changed = true;
      return {
        ...m,
        body: "",
        agentMentionIds: [],
        deletedAt: m.deletedAt ?? new Date().toISOString(),
        meta: {},
        reactions: [],
      };
    }
    const quote = m.meta?.replyTo;
    if (quote !== undefined && quote.messageId === messageId && quote.excerpt !== "") {
      changed = true;
      return {
        ...m,
        meta: { ...m.meta, replyTo: { ...quote, excerpt: "" } },
      };
    }
    return m;
  });
  return changed ? next : current;
}

type PatchableMessageEvent = Extract<
  AnyRealtimeEvent,
  { type: "message.posted" | "message.updated" | "message.deleted" }
>;

function isPatchableMessageEvent(event: AnyRealtimeEvent): event is PatchableMessageEvent {
  return (
    event.type === "message.posted" || event.type === "message.updated" || event.type === "message.deleted"
  );
}

interface PatchOutcome {
  /** Non-standard or filtered message queries that need standard invalidation. */
  fallbackKeys: (readonly unknown[])[];
  /** Matching message queries with an in-flight fetch that could overwrite our patch with stale data. */
  inFlightKeys: (readonly unknown[])[];
}

function matchesMessageEvent(event: PatchableMessageEvent, parsed: ParsedMessageKey): boolean {
  if (event.type === "message.posted") {
    const message = event.payload.message;
    if (parsed.threadId === undefined) {
      return (
        message.threadId === null &&
        message.meta?.routine?.test !== true &&
        !hasExplicitSourceChannel(message)
      );
    }
    return message.threadId === parsed.threadId || message.id === parsed.threadId;
  }
  if (event.type === "message.updated") {
    const message = event.payload.message;
    if (parsed.threadId === undefined) return message.threadId === null;
    return message.threadId === parsed.threadId || message.id === parsed.threadId;
  }
  return true;
}

function shouldReconcileInFlight(event: PatchableMessageEvent, parsed: ParsedMessageKey): boolean {
  if (!matchesMessageEvent(event, parsed)) return false;
  // Brand-new `message.posted` events cannot affect historical cursor pages (`before` set),
  // whereas republishes, edits, and deletes can.
  if (parsed.before !== undefined && event.type === "message.posted") {
    return hasRepublishSignals(event.payload.message);
  }
  return true;
}

function setQueryDataPreservingInvalidation(
  qc: QueryClient,
  queryKey: readonly unknown[],
  data: readonly Message[],
) {
  qc.setQueryData(queryKey, data);
  void qc.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
}

function patchMaskingOnly(current: readonly Message[], event: PatchableMessageEvent): readonly Message[] {
  if (event.type === "message.deleted") {
    return patchDeleted(current, event.payload.messageId);
  }
  const incoming = event.payload.message;
  const index = current.findIndex((m) => m.id === incoming.id);
  if (index === -1) return current;
  const existing = current[index];
  if (existing === undefined) return current;
  if (existing.deletedAt && !incoming.deletedAt) return current;

  const isDeletion = incoming.deletedAt != null;
  const enteringRetraction = existing.meta?.retracted === undefined && incoming.meta?.retracted !== undefined;
  const scrubbingQuote = hasScrubbedQuoteChange(existing, incoming);
  if (!isDeletion && !enteringRetraction && !scrubbingQuote) return current;

  const next = current.slice();
  if (isDeletion || enteringRetraction) {
    next[index] = mergeExistingMessage(existing, incoming);
    return next;
  }
  const order = classifyEditOrder(existing, incoming);
  if (order === "apply") {
    next[index] = mergeExistingMessage(existing, incoming);
    return next;
  }
  if (existing.meta?.replyTo !== undefined) {
    next[index] = {
      ...existing,
      meta: { ...existing.meta, replyTo: { ...existing.meta.replyTo, excerpt: "" } },
    };
    return next;
  }
  return current;
}

/**
 * Surgically updates existing cached `listChannelMessages` pages for `message.posted`, `message.updated`,
 * and `message.deleted`. Returns keys of filtered/non-standard queries and in-flight queries that still
 * need reconciliation.
 */
export function patchMessageCacheForEvent(
  qc: QueryClient,
  event: PatchableMessageEvent,
  workspaceId: string,
  client: VanrClient,
): PatchOutcome {
  const scopeId = clientKey(client)[1];
  const channelId =
    event.type === "message.deleted"
      ? (event.payload.channelId ?? (event.scope.kind === "channel" ? event.scope.channelId : undefined))
      : event.payload.message.channelId;

  const prefix = prefixKey(client, {
    method: "listChannelMessages",
    args: channelId ? { workspaceId, channelId } : { workspaceId },
  });
  const queries = qc.getQueryCache().findAll({ queryKey: prefix });
  const fallbackKeys: (readonly unknown[])[] = [];
  const inFlightKeys: (readonly unknown[])[] = [];
  const movedThread =
    event.type === "message.posted" &&
    event.payload.message.threadId === null &&
    isKnownMovedThread(qc, workspaceId, client, event.payload.message.id);

  for (const query of queries) {
    const parsed = parseMessageQueryKey(query.queryKey, scopeId, workspaceId, channelId);
    const inFlight = query.state.fetchStatus === "fetching";
    if (parsed === null || parsed.hasExtraFilters) {
      if (inFlight) inFlightKeys.push(query.queryKey);
      else fallbackKeys.push(query.queryKey);
      continue;
    }
    if (query.state.isInvalidated) {
      // Preserve pending invalidation (e.g. reconnect/resync or back-to-back undo republishes),
      // while still masking deletions, retractions, and scrubbed quotes immediately on cached rows.
      let masked = false;
      if (Array.isArray(query.state.data)) {
        const current = query.state.data as readonly Message[];
        const next = patchMaskingOnly(current, event);
        if (next !== current) {
          setQueryDataPreservingInvalidation(qc, query.queryKey, next);
          masked = true;
        }
      }
      if (inFlight && (masked || shouldReconcileInFlight(event, parsed))) {
        inFlightKeys.push(query.queryKey);
      } else {
        fallbackKeys.push(query.queryKey);
      }
      continue;
    }
    if (query.state.status === "error") {
      // Failed queries (even with stale data) recover via fallback invalidation instead of staying stuck.
      if (inFlight && shouldReconcileInFlight(event, parsed)) {
        inFlightKeys.push(query.queryKey);
      } else {
        fallbackKeys.push(query.queryKey);
      }
      continue;
    }
    if (query.state.status !== "success") {
      if (inFlight && shouldReconcileInFlight(event, parsed)) {
        inFlightKeys.push(query.queryKey);
      }
      continue;
    }
    if (!Array.isArray(query.state.data)) {
      if (inFlight) inFlightKeys.push(query.queryKey);
      else fallbackKeys.push(query.queryKey);
      continue;
    }

    const current = query.state.data as readonly Message[];
    if (event.type === "message.posted") {
      const result = patchPosted(current, event.payload.message, parsed, movedThread);
      if (result.kind === "fallback") {
        if (inFlight) inFlightKeys.push(query.queryKey);
        else fallbackKeys.push(query.queryKey);
      } else if (result.kind === "patched-and-fallback") {
        qc.setQueryData(query.queryKey, result.next);
        if (inFlight) inFlightKeys.push(query.queryKey);
        else fallbackKeys.push(query.queryKey);
      } else if (result.kind === "patched") {
        qc.setQueryData(query.queryKey, result.next);
        // If a pre-event fetch is still in flight, replace it so its older snapshot cannot clobber the patch.
        if (inFlight) inFlightKeys.push(query.queryKey);
      } else if (inFlight && shouldReconcileInFlight(event, parsed)) {
        inFlightKeys.push(query.queryKey);
      }
      continue;
    }

    if (event.type === "message.updated") {
      const result = patchUpdated(current, event.payload.message);
      if (result.kind === "fallback") {
        if (inFlight) inFlightKeys.push(query.queryKey);
        else fallbackKeys.push(query.queryKey);
      } else if (result.kind === "patched-and-fallback") {
        qc.setQueryData(query.queryKey, result.next);
        if (inFlight) inFlightKeys.push(query.queryKey);
        else fallbackKeys.push(query.queryKey);
      } else if (result.kind === "patched") {
        qc.setQueryData(query.queryKey, result.next);
        // If a pre-event fetch is still in flight, replace it so its older snapshot cannot clobber the patch.
        if (inFlight) inFlightKeys.push(query.queryKey);
      } else if (inFlight && shouldReconcileInFlight(event, parsed)) {
        // Unseen or stale edited IDs must not mutate idle pages, but an in-flight fetch may have
        // already read the pre-event row on the server and must be replaced before it resolves.
        inFlightKeys.push(query.queryKey);
      }
      continue;
    }

    const next = patchDeleted(current, event.payload.messageId);

    if (next !== current) {
      qc.setQueryData(query.queryKey, next);
      // If a pre-event fetch is still in flight, replace it so its older snapshot cannot clobber the patch.
      if (inFlight) inFlightKeys.push(query.queryKey);
    } else if (inFlight && shouldReconcileInFlight(event, parsed)) {
      // Unseen deleted IDs must not mutate idle pages, but an in-flight fetch may have
      // already read the pre-event row on the server and must be replaced before it resolves.
      inFlightKeys.push(query.queryKey);
    }
  }

  return { fallbackKeys, inFlightKeys };
}

type ThreadInfoChangedEvent = Extract<AnyRealtimeEvent, { type: "thread.info_changed" }>;

function patchReplyCount(
  current: readonly Message[],
  threadId: string,
  replyCount: number,
): readonly Message[] {
  const index = current.findIndex((m) => m.id === threadId);
  if (index === -1) return current;
  const existing = current[index];
  if (existing === undefined || existing.replyCount === replyCount) return current;
  const next = current.slice();
  next[index] = { ...existing, replyCount };
  return next;
}

function patchThreadReplyCountForEvent(
  qc: QueryClient,
  event: ThreadInfoChangedEvent,
  workspaceId: string,
  client: VanrClient,
): { inFlightKeys: (readonly unknown[])[] } {
  const { threadId, replyCount } = event.payload;
  if (typeof replyCount !== "number" || !Number.isFinite(replyCount)) return { inFlightKeys: [] };
  const scopeId = clientKey(client)[1];
  const channelId =
    event.payload.channelId ?? (event.scope.kind === "channel" ? event.scope.channelId : undefined);
  const prefix = prefixKey(client, {
    method: "listChannelMessages",
    args: channelId ? { workspaceId, channelId } : { workspaceId },
  });
  const queries = qc.getQueryCache().findAll({ queryKey: prefix });
  const inFlightKeys: (readonly unknown[])[] = [];

  for (const query of queries) {
    const parsed = parseMessageQueryKey(query.queryKey, scopeId, workspaceId, channelId);
    if (parsed === null) continue;
    const inFlight = query.state.fetchStatus === "fetching";
    const matchesThread = parsed.threadId === undefined || parsed.threadId === threadId;
    // Never clear a pending invalidation (e.g. after reconnect/resync) with a partial replyCount write.
    if (query.state.isInvalidated) {
      if (inFlight && matchesThread) {
        inFlightKeys.push(query.queryKey);
      }
      continue;
    }
    if (query.state.status !== "success" || !Array.isArray(query.state.data)) {
      if (inFlight && matchesThread) {
        inFlightKeys.push(query.queryKey);
      }
      continue;
    }
    const current = query.state.data as readonly Message[];
    const next = patchReplyCount(current, threadId, replyCount);
    if (next !== current) {
      qc.setQueryData(query.queryKey, next);
      if (inFlight) inFlightKeys.push(query.queryKey);
    } else if (inFlight && matchesThread) {
      inFlightKeys.push(query.queryKey);
    }
  }

  return { inFlightKeys };
}

async function cancelUnreplaceableInFlight(qc: QueryClient, queryKey: readonly unknown[], exact: boolean) {
  // Cancel matching in-flight fetches that `refetchQueries(..., { cancelRefetch: true })` would not
  // replace: initial no-data fetches (`status === "pending"` / `data === undefined`), which TanStack
  // Query reuses, and inactive/disabled/static fetches that could resolve later and clear `isInvalidated`.
  // Active queries with cached data rely on `cancelRefetch: true` (silent cancel) so freshly masked
  // cache entries are never reverted back to `#revertState` while the replacement fetch runs.
  const toCancel = qc
    .getQueryCache()
    .findAll({ queryKey, ...(exact ? { exact: true } : {}) })
    .filter(
      (q) =>
        q.state.fetchStatus === "fetching" &&
        (q.state.data === undefined || !q.isActive() || q.isDisabled() || q.isStatic()),
    );
  await Promise.all(
    toCancel.map((q) => qc.cancelQueries({ queryKey: q.queryKey, exact: true }, { revert: true })),
  );
}

async function reconcileInFlight(qc: QueryClient, queryKey: readonly unknown[]) {
  await cancelUnreplaceableInFlight(qc, queryKey, true);
  await qc.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
  await qc.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: true });
}

async function invalidatePrefixReconcilingInFlight(qc: QueryClient, queryKey: readonly unknown[]) {
  await cancelUnreplaceableInFlight(qc, queryKey, false);
  await qc.invalidateQueries({ queryKey });
}

/** Refetches all channel-scoped and derived queries after a realtime channel resync signal. */
export async function invalidateForChannelResync(
  qc: QueryClient,
  workspaceId: string,
  channelId: string,
  client: VanrClient,
) {
  const prefixes: KeyPrefix[] = [
    { method: "listChannelMessages", args: { workspaceId, channelId } },
    { method: "listChannelPinnedMessages", args: { workspaceId, channelId } },
    { method: "listChannelThreads", args: { workspaceId, channelId } },
    { method: "listChannelActiveRuns", args: { workspaceId, channelId } },
    { method: "listChannelDrafts", args: { workspaceId, channelId } },
    { method: "getThread", args: { workspaceId } },
    { method: "listChannels", args: { workspaceId } },
    { method: "getDms", args: { workspaceId } },
    { method: "listThreads", args: { workspaceId } },
  ];
  await Promise.all(prefixes.map((p) => invalidatePrefixReconcilingInFlight(qc, prefixKey(client, p))));
}

export async function invalidateForEvent(
  qc: QueryClient,
  event: AnyRealtimeEvent,
  workspaceId: string,
  client: VanrClient,
) {
  if (isPatchableMessageEvent(event)) {
    const { fallbackKeys, inFlightKeys } = patchMessageCacheForEvent(qc, event, workspaceId, client);
    const derived = keysForEvent(event, workspaceId).filter((p) => p.method !== "listChannelMessages");
    await Promise.all([
      ...derived.map((p) => qc.invalidateQueries({ queryKey: prefixKey(client, p) })),
      ...fallbackKeys.map((queryKey) => qc.invalidateQueries({ queryKey, exact: true })),
      ...inFlightKeys.map((queryKey) => reconcileInFlight(qc, queryKey)),
    ]);
    return;
  }
  if (event.type === "thread.info_changed") {
    const { inFlightKeys } = patchThreadReplyCountForEvent(qc, event, workspaceId, client);
    await Promise.all([
      ...keysForEvent(event, workspaceId).map((p) =>
        qc.invalidateQueries({ queryKey: prefixKey(client, p) }),
      ),
      ...inFlightKeys.map((queryKey) => reconcileInFlight(qc, queryKey)),
    ]);
    return;
  }
  await Promise.all(
    keysForEvent(event, workspaceId).map((p) => {
      const queryKey = prefixKey(client, p);
      return p.method === "listChannelMessages" || p.method === "getDeskConversation"
        ? invalidatePrefixReconcilingInFlight(qc, queryKey)
        : qc.invalidateQueries({ queryKey });
    }),
  );
}
