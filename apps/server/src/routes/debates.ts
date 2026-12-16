// Debates: open, list the ones the person sees, read, post, skip the turn, conclude, cancel, resume, the people at
// the table, issues from the synthesis, the verdict, the blind review, the metrics and the debate suggestions the
// agents leave in a chat.
//
// Who sees a debate is debates.ts's rule: the list filters with `visibleDebates` (SQL) and a read goes through
// `visibleDebateById` (`canSeeDebate`); for everyone else the debate doesn't exist (404). While a debate is open its
// agents speak under pseudonyms: every answer here goes out through `toDebate`, `toPost` and `toDetail`, which mask
// the author (and the run) of an agent's post, and no error says who wrote what.
import { createHash } from "node:crypto";
import type {
  AcceptedDebateSuggestion,
  ActorRef,
  CreateDebateBody,
  Debate,
  DebateApproveDestinationBody,
  DebateBlindReview,
  DebateClaim,
  DebateDestination,
  DebateDestinationDraft,
  DebateDetail,
  DebateEndReason,
  DebateEstimate,
  DebateIssuesBody,
  DebateIssuesResult,
  DebateMetrics,
  DebateParticipantsBody,
  DebatePost,
  DebatePostBody,
  DebateReviewPickBody,
  DebateRole,
  DebateSpeaker,
  DebateSuggestion,
  DebateSuggestionOverrides,
  DebateTakeRoleBody,
  DebateVerdict,
  DebateVerdictBody,
  DebateVetoBody,
  DebateVoteBody,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import {
  ANSWER_MAX,
  answerKey,
  DESTINATION_BODY_MAX,
  DESTINATION_TITLE_MAX,
} from "@vanr/engine/debate-protocol";
import { approvalMatches } from "@vanr/engine/effects";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { principalOf, requirePlacesAgent, seesSpend } from "../agents";
import { canReadChannel, isPublicChannel, readableChannel } from "../channels";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import {
  answerRound,
  changeDebate,
  commentOn,
  type DebatePostRow,
  type DebateRow,
  debateById,
  destinationHash,
  freezePseudonyms,
  isAnonymous,
  isPrivateDebate,
  leaveRound,
  MAX_ROUNDS,
  modelSeat,
  newDestination,
  openDebate,
  recastPseudonyms,
  roleOf,
  saveDebate,
  scheduleAdvance,
  speakerKey,
  stopDebate,
  toDebatesFor,
  toDetail,
  toPost,
  turnKey,
  visibleDebateById,
  visibleDebates,
} from "../debates";
import { debateEstimate, speakerAgents, speakerSectors } from "../estimates";
import { badRequest, conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { createIssue, issueSeenBy, visibleIssuesSql } from "../issues";
import { type MessageRow, messageInWorkspace } from "../messages";
import { closeNotifications } from "../notifications";
import { readsSector } from "../routines";
import { requirePlanOwners } from "../runners/plans";
import { createPage } from "../wiki";
import { canDelegateToAgent, projectAudienceUserIds, requireProjectAccess } from "../work-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const {
  debates,
  debatePosts,
  agents,
  members,
  messages,
  runs,
  issues,
  sectors,
  projects,
  channelMemberships,
} = schema;
const person = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });
const ids = z.array(z.string().min(1).max(64)).max(20);
/** Sectors at one debate's table. */
export const DEBATE_SECTORS_MAX = 8;
const seatSchema = z.object({ type: z.enum(["agent", "person", "sector"]), id: z.string().min(1) });

/**
 * The debate's agents. Whoever seats one edits it or talks to it (`requirePlacesAgent`), and a personal-plan agent
 * only joins the debate asked by whoever paired its runner.
 */
async function checkAgents(
  deps: AppDeps,
  me: WorkspaceMember,
  agentIds: string[],
  initiatedBy: string | null,
) {
  if (agentIds.length === 0) return;
  const rows = await deps.db
    .select()
    .from(agents)
    .where(
      and(eq(agents.workspaceId, me.workspaceId), inArray(agents.id, agentIds), isNull(agents.archivedAt)),
    );
  if (rows.length !== new Set(agentIds).size) throw notFound("Agent not found");
  for (const row of rows) await requirePlacesAgent(deps.db, me, row);
  await requirePlanOwners(deps.db, rows, initiatedBy);
}

/**
 * The sectors seated at a debate: each one of the workspace, live, and one the person reads (an admin, or one of its
 * members). Any other answers 404, the same as one that doesn't exist, before any 400 of the body: the debate
 * spends from each seated sector's month, and a refusal must not tell a foreign sector apart from a missing one.
 */
async function checkSectors(deps: AppDeps, me: WorkspaceMember, sectorIds: readonly string[]) {
  const unique = [...new Set(sectorIds)];
  if (unique.length === 0) return;
  const rows = await deps.db
    .select({ id: sectors.id, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), inArray(sectors.id, unique)));
  for (const id of unique) {
    const row = rows.find((r) => r.id === id);
    if (!row || row.archivedAt || !(await readsSector(deps.db, me.workspaceId, me.userId, id)))
      throw notFound("Sector not found");
  }
}

/** The people called to the table: the workspace's, and able to read the debate's channel when it has one. */
async function checkPeople(deps: AppDeps, workspaceId: string, userIds: string[], channelId: string | null) {
  if (userIds.length === 0) return;
  const rows = await deps.db
    .select({ id: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, userIds)));
  if (rows.length !== new Set(userIds).size) throw notFound("Member not found");
  if (!channelId) return;
  for (const userId of new Set(userIds))
    if (!(await canReadChannel(deps.db, { workspaceId, userId, channelId })))
      throw badRequest("That person can't read this debate's channel", { field: "userIds" });
}

/** Who runs the debate: whoever opened or asked for it, whoever leads it, or an admin. */
function isHost(row: DebateRow, me: WorkspaceMember) {
  const createdByMe = row.createdBy.type === "person" && row.createdBy.id === me.userId;
  return (
    createdByMe ||
    row.requesterUserId === me.userId ||
    row.leadUserId === me.userId ||
    can(me.role, "configure")
  );
}

function requireHost(row: DebateRow, me: WorkspaceMember) {
  if (!isHost(row, me)) throw forbidden("Only who opened the debate or an admin can do that");
}

/** Who puts a person at the table, themselves included (#173, card A4, pending: recommendation (a)). */
const seatsPeople = (row: DebateRow, me: WorkspaceMember) => isHost(row, me);

const isClosed = (row: Pick<DebateRow, "status">) => row.status === "done" || row.status === "canceled";
const closedError = () => conflict("debate.closed", "This debate is closed");
const turnChanged = () => conflict("debate.turn_changed", "The turn changed; reload the debate");

/** The person holds a speaker slot and hasn't answered in this round yet (the rounds run in parallel). */
function isMyTurn(row: DebateRow, userId: string) {
  return (
    row.status === "open" &&
    row.phase !== "concluding" &&
    row.pendingSpeakers.some((s) => s.type === "person" && s.id === userId)
  );
}

/** The person's claim in the round: it shows beside the agents', but not in the majority (that is the agents'). */
async function personClaim(
  deps: AppDeps,
  row: DebateRow,
  userId: string,
  answer: string,
  confidence?: number,
): Promise<DebateClaim> {
  const key = answerKey(answer, row.options);
  const [before] = await deps.db
    .select({ claimData: debatePosts.claimData })
    .from(debatePosts)
    .where(
      and(
        eq(debatePosts.debateId, row.id),
        eq(debatePosts.round, row.round - 1),
        eq(debatePosts.kind, "speaker"),
        sql`${debatePosts.author}->>'id' = ${userId}`,
      ),
    );
  return {
    answer,
    key,
    confidence: confidence ?? null,
    reason: "",
    evidence: [],
    changed: !!before?.claimData && before.claimData.key !== key,
  };
}

const debateOf = (c: Ctx, me: WorkspaceMember) =>
  visibleDebateById(c.get("deps").db, me, param(c, "debateId"));

/**
 * Changes the debate under its lock (debates.ts, `changeDebate`): `decide` reads the locked row and either returns
 * what to write, throws the rejection, or returns null for "nothing to change". The debate as it is after it.
 */
async function changeLocked(
  deps: AppDeps,
  row: DebateRow,
  decide: Parameters<typeof changeDebate>[2],
): Promise<DebateRow> {
  const saved = await changeDebate(deps, row.id, decide);
  return saved ?? debateById(deps.db, row.workspaceId, row.id);
}

const createBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(4000),
    agentIds: ids.max(8),
    sectorIds: ids.max(DEBATE_SECTORS_MAX).optional(),
    userIds: ids.optional(),
    rounds: z.number().int().min(0).max(MAX_ROUNDS).optional(),
    format: z.enum(["decision", "plan"]).optional(),
    deadline: z.iso.datetime({ offset: true }).optional(),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(8).optional(),
    spendCapPercent: z.number().min(0.1).max(100).optional(),
    speakers: z.array(seatSchema).max(20).optional(),
    sourceIssueId: z.string().optional(),
    channelId: z.string().optional(),
    style: z.enum(["standard", "calibrated"]).optional(),
    roles: z
      .array(
        z.object({
          speaker: seatSchema,
          role: z.enum(["debater", "devil", "checker"]),
        }),
      )
      .max(20)
      .optional(),
  })
  .strict() satisfies z.ZodType<CreateDebateBody>;

/** Some agent or sector at the table votes: a table of devil's advocates and checkers has no majority. */
function requireDebater(speakers: readonly DebateSpeaker[], roles: Readonly<Record<string, DebateRole>>) {
  const seats = speakers.filter(modelSeat);
  if (seats.length && !seats.some((s) => (roles[speakerKey(s)] ?? "debater") === "debater"))
    throw new HttpError(400, "debate.no_debaters", "Keep at least one agent or sector as a debater");
}

/** The table the body asks for, in speaking order: its `speakers`, or the agents then the sectors. */
const tableOf = (input: z.infer<typeof createBody>): DebateSpeaker[] =>
  input.speakers?.length
    ? input.speakers
    : [
        ...input.agentIds.map((id) => ({ type: "agent" as const, id })),
        ...(input.sectorIds ?? []).map((id) => ({ type: "sector" as const, id })),
      ];

function checkRoles(input: z.infer<typeof createBody>) {
  const speakers = tableOf(input);
  // An agent may only read the debate (`agentIds` without a speaker slot), as before sectors sat at debates.
  if (!input.agentIds.length && !input.sectorIds?.length && !speakers.some(modelSeat))
    throw new HttpError(400, "debate.no_seats", "Seat at least one agent or sector");
  const roles: Record<string, DebateRole> = {};
  for (const { speaker, role } of input.roles ?? []) {
    if (!speakers.some((s) => s.type === speaker.type && s.id === speaker.id))
      throw new HttpError(400, "debate.role_not_speaking", "Give roles only to speakers at the table");
    if (role === "checker" && speaker.type !== "agent")
      throw new HttpError(400, "debate.checker_agent", "Only an agent can be the checker");
    if (speakerKey(speaker) in roles)
      throw new HttpError(400, "debate.role_repeated", "Give each speaker one role");
    roles[speakerKey(speaker)] = role;
  }
  requireDebater(speakers, roles);
}

const voteBody = z
  .object({ answer: z.string().trim().min(1).max(ANSWER_MAX).nullable() })
  .strict() satisfies z.ZodType<DebateVoteBody>;
const roleBody = z
  .object({ role: z.enum(["debater", "devil"]).nullable() })
  .strict() satisfies z.ZodType<DebateTakeRoleBody>;
const vetoBody = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict() satisfies z.ZodType<DebateVetoBody>;
const destinationBody = z
  .object({
    kind: z.enum(["wiki", "issue"]),
    title: z.string().trim().min(1).max(DESTINATION_TITLE_MAX),
    body: z.string().trim().min(1).max(DESTINATION_BODY_MAX),
  })
  .strict() satisfies z.ZodType<DebateDestinationDraft>;
const approveBody = z
  .object({
    payloadHash: z.string().min(1).max(200),
    title: z.string().trim().min(1).max(DESTINATION_TITLE_MAX).optional(),
    body: z.string().trim().min(1).max(DESTINATION_BODY_MAX).optional(),
  })
  .strict() satisfies z.ZodType<DebateApproveDestinationBody>;

const DESTINATIONS_MAX = 10;

function destinationOf(row: DebateRow, id: string): DebateDestination {
  const destination = row.destinations.find((d) => d.id === id);
  if (!destination) throw notFound("Destination not found");
  return destination;
}

async function requireDestinationAllowed(deps: AppDeps, row: DebateRow) {
  if (row.status !== "done") throw conflict("debate.not_done", "The debate has no verdict yet");
  if (row.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
  if (await isPrivateDebate(deps.db, row))
    throw forbidden(
      "A private channel's debate can't become a wiki page or an issue, which the whole workspace reads",
    );
  const origin = issueOrigin.safeParse(row.origin);
  if (origin.success) {
    const [iss] = await deps.db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.workspaceId, row.workspaceId), eq(issues.id, origin.data.issueId)));
    if (iss?.projectId) {
      const [proj] = await deps.db
        .select({ visibility: projects.visibility })
        .from(projects)
        .where(and(eq(projects.workspaceId, row.workspaceId), eq(projects.id, iss.projectId)));
      if (proj && proj.visibility !== "workspace") {
        throw forbidden(
          "A restricted project's debate can't become a workspace-wide wiki page or destination",
        );
      }
    }
  }
}

const replaced = (list: readonly DebateDestination[], next: DebateDestination) =>
  list.map((d) => (d.id === next.id ? next : d));

const canVeto = (row: DebateRow, me: WorkspaceMember) =>
  row.speakers.some((s) => s.type === "person" && s.id === me.userId) || isHost(row, me);

const postBody = z
  .object({
    body: z.string().trim().min(1).max(20_000),
    answer: z.string().trim().min(1).max(ANSWER_MAX).optional(),
    confidence: z.number().min(0).max(1).optional(),
    wantsExtraRound: z.boolean().optional(),
    replyTo: z.string().optional(),
  })
  .strict() satisfies z.ZodType<DebatePostBody>;

const participantsBody = z
  .object({
    agentsToAdd: ids.optional(),
    agentsToRemove: ids.optional(),
    peopleToAdd: ids.optional(),
    peopleToRemove: ids.optional(),
    addSpeakerUserIds: ids.optional(),
    removeSpeakerUserIds: ids.optional(),
  })
  .strict() satisfies z.ZodType<DebateParticipantsBody>;

const issuesBody = z
  .object({
    items: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(300),
          owner: z.string().max(100).optional(),
          step: z.string().max(500).optional(),
          description: z.string().max(20_000).optional(),
        }),
      )
      .min(1)
      .max(30),
  })
  .strict() satisfies z.ZodType<DebateIssuesBody>;

const verdictBody = z
  .object({ action: z.enum(["accept", "revert"]) })
  .strict() satisfies z.ZodType<DebateVerdictBody>;
const pickBody = z
  .object({ pick: z.enum(["a", "b", "tie"]) })
  .strict() satisfies z.ZodType<DebateReviewPickBody>;
const overridesBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    goal: z.string().trim().min(1).max(4000).optional(),
    agentIds: ids.min(1).max(8).optional(),
    rounds: z.number().int().min(0).max(MAX_ROUNDS).optional(),
  })
  .strict() satisfies z.ZodType<DebateSuggestionOverrides>;

/** The issue a debate came from, read from its saved origin (outside data for this code). */
const issueOrigin = z.object({ issueId: z.string() });

/** The suggestion an agent left in a message's meta, read through its schema (the saved row is outside data). */
const suggestionMeta = z.object({
  title: z.string(),
  goal: z.string().optional(),
  agentIds: z.array(z.string()),
  state: z.enum(["accepted", "dismissed", "pending"]).optional(),
  debateId: z.string().nullable().optional(),
});

function suggestionOf(row: MessageRow): DebateSuggestion {
  const parsed = suggestionMeta.safeParse(row.meta.debateSuggestion);
  if (!parsed.success) throw notFound("Suggestion not found");
  const s = parsed.data;
  return {
    messageId: row.id,
    title: s.title,
    goal: s.goal ?? s.title,
    agentIds: s.agentIds,
    state: s.state ?? "pending",
    debateId: s.debateId ?? null,
    proposerAgentId: row.authorId,
  };
}

async function suggestionMessage(c: Ctx, me: WorkspaceMember) {
  const { db } = c.get("deps");
  const row = await messageInWorkspace(db, me.workspaceId, param(c, "messageId"));
  if (!row) throw notFound("Message not found");
  await readableChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId });
  const suggestion = suggestionOf(row);
  if (suggestion.state !== "pending")
    throw conflict("debate.suggestion_closed", "This suggestion was already answered");
  return { row, suggestion };
}

/**
 * Closes the suggestion before acting, in a conditional swap (it leaves "pending" only once): two clicks on
 * "Open" at the same time (two tabs, two people) would open two debates.
 */
async function claimSuggestion(deps: AppDeps, messageId: string, state: "accepted" | "dismissed") {
  const [claimed] = await deps.db
    .update(messages)
    .set({
      meta: sql`jsonb_set(${messages.meta}, '{debateSuggestion,state}', ${JSON.stringify(state)}::jsonb)`,
    })
    .where(
      and(
        eq(messages.id, messageId),
        sql`coalesce(${messages.meta}->'debateSuggestion'->>'state', 'pending') = 'pending'`,
      ),
    )
    .returning({ id: messages.id });
  if (!claimed) throw conflict("debate.suggestion_closed", "This suggestion was already answered");
}

async function releaseSuggestion(deps: AppDeps, messageId: string) {
  await deps.db
    .update(messages)
    .set({ meta: sql`jsonb_set(${messages.meta}, '{debateSuggestion,state}', '"pending"'::jsonb)` })
    .where(eq(messages.id, messageId));
}

/** Writes the answered suggestion into the message (only its own keys) and tells the channel. */
/** The id of the debate a suggestion opens: derived from its message, so it is the same on every accept. */
const suggestionDebateId = (messageId: string) =>
  `deb_${createHash("sha256").update(`debate-suggestion:${messageId}`).digest("hex").slice(0, 16)}`;

async function settleSuggestion(
  deps: AppDeps,
  row: MessageRow,
  suggestion: DebateSuggestion,
  extra: { debate?: { debateId: string; title: string } } = {},
) {
  const patch = {
    title: suggestion.title,
    goal: suggestion.goal,
    agentIds: suggestion.agentIds,
    state: suggestion.state,
    debateId: suggestion.debateId,
  };
  const set = extra.debate
    ? sql`jsonb_set(${messages.meta}, '{debateSuggestion}', coalesce(${messages.meta}->'debateSuggestion', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb) || ${JSON.stringify({ debate: extra.debate })}::jsonb`
    : sql`jsonb_set(${messages.meta}, '{debateSuggestion}', coalesce(${messages.meta}->'debateSuggestion', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`;
  await deps.db.update(messages).set({ meta: set }).where(eq(messages.id, row.id));
  deps.hub.toChannel(row.channelId, { type: "debate.suggestion_updated", messageId: row.id, suggestion });
}

export function registerDebates(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/debates`, async (c) => {
    const me = requireMember(c);
    const db = c.get("deps").db;
    const rows = await db
      .select()
      .from(debates)
      .where(visibleDebates(me))
      .orderBy(desc(debates.updatedAt))
      .limit(500);
    return c.json<{ debates: Debate[] }>({ debates: await toDebatesFor(db, rows, me) });
  });

  // The ceiling of what opening a debate can cost, for the dialog to show before opening.
  app.get(`${WORKSPACE}/debates/estimate`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const q = readQuery(
      c,
      z.object({
        agentIds: z
          .string()
          .max(20 * 65)
          .default(""),
        sectorIds: z
          .string()
          .max(DEBATE_SECTORS_MAX * 65)
          .default(""),
        rounds: z.coerce.number().int().min(0).max(MAX_ROUNDS).default(3),
        format: z.enum(["decision", "plan"]).optional(),
      }),
    );
    const agentIds = q.agentIds.split(",").filter(Boolean).slice(0, 20);
    const sectorIds = q.sectorIds.split(",").filter(Boolean).slice(0, DEBATE_SECTORS_MAX);
    // Only sectors the person could seat count: the estimate never tells a foreign sector's model.
    await checkSectors(deps, me, sectorIds);
    const speakers = await speakerAgents(deps.db, me.workspaceId, agentIds);
    const seated = await speakerSectors(deps.db, me.workspaceId, sectorIds);
    const lead = seated.length && !speakers.length ? await principalOf(deps.db, me.workspaceId) : null;
    const estimate = debateEstimate(speakers, { roundLimit: q.rounds, format: q.format }, deps.now(), {
      sectors: seated,
      lead,
    });
    // The cap is an amount: it follows view_usage, as every other spend.
    return c.json<DebateEstimate>({
      calls: estimate.calls,
      upToUsd: seesSpend(me) ? estimate.upToUsd : null,
    });
  });

  // What the debate promises (a decision), over the debates the person sees.
  app.get(`${WORKSPACE}/debates/metrics`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { days } = readQuery(c, z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }));
    const since = new Date(deps.now().getTime() - days * DAY_MS);
    const rows = await deps.db
      .select()
      .from(debates)
      .where(and(visibleDebates(me), eq(debates.status, "done"), sql`${debates.updatedAt} >= ${since}`))
      .limit(2000);
    return c.json<DebateMetrics>(await debateMetrics(deps, rows, days, seesSpend(me)));
  });

  app.get(`${WORKSPACE}/debates/:debateId`, async (c) => {
    const me = requireMember(c);
    return c.json<DebateDetail>(await toDetail(c.get("deps"), await debateOf(c, me), me));
  });

  app.post(`${WORKSPACE}/debates`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(c, createBody);
    const speakers = input.speakers ?? [];
    // Every sector named is checked (404) before any rule of the body (400).
    const named = input.sectorIds ?? [];
    const sectorIds = [
      ...new Set([...named, ...speakers.filter((s) => s.type === "sector").map((s) => s.id)]),
    ];
    await checkSectors(deps, me, sectorIds);
    if (new Set(named).size !== named.length)
      throw new HttpError(400, "debate.sector_repeated", "Seat each sector once", { field: "sectorIds" });
    // The cap holds however the sectors come in (`sectorIds`, speaker slots or both).
    if (sectorIds.length > DEBATE_SECTORS_MAX)
      throw new HttpError(400, "debate.too_many_sectors", `Seat at most ${DEBATE_SECTORS_MAX} sectors`, {
        field: "speakers",
      });
    checkRoles(input);
    // A cross-sector debate is summed up by the workspace's Principal Agent.
    const principal = sectorIds.length ? await principalOf(deps.db, me.workspaceId) : null;
    if (sectorIds.length && !principal) throw notFound("The workspace has no Principal Agent");
    await checkAgents(
      deps,
      me,
      [...input.agentIds, ...speakers.filter((s) => s.type === "agent").map((s) => s.id)],
      me.userId,
    );
    if (input.channelId)
      await readableChannel(deps.db, {
        workspaceId: me.workspaceId,
        userId: me.userId,
        channelId: input.channelId,
      });
    if (input.deadline && new Date(input.deadline) <= deps.now())
      throw new HttpError(400, "debate.deadline_past", "The deadline must be in the future");
    const sourceIssue = input.sourceIssueId ? await issueSeenBy(deps.db, me, input.sourceIssueId) : null;
    // An issue of a private channel or a DM is debated in that channel, never somewhere wider.
    const issueChannel =
      sourceIssue?.channelId && !(await isPublicChannel(deps.db, me.workspaceId, sourceIssue.channelId))
        ? sourceIssue.channelId
        : null;
    if (issueChannel && input.channelId && input.channelId !== issueChannel)
      throw new HttpError(400, "debate.issue_channel", "Debate this issue in the channel it belongs to");
    const channelId = issueChannel ?? input.channelId ?? null;
    // An issue of a restricted project (`sector`/`private`) cannot start a workspace-wide or wider-audience debate.
    if (sourceIssue?.projectId) {
      const [proj] = await deps.db
        .select()
        .from(projects)
        .where(and(eq(projects.workspaceId, me.workspaceId), eq(projects.id, sourceIssue.projectId)));
      if (proj && proj.visibility !== "workspace") {
        if (!channelId || (await isPublicChannel(deps.db, me.workspaceId, channelId))) {
          throw new HttpError(
            403,
            "debate.issue_scope",
            "Tasks in a restricted project cannot start a workspace-wide or public debate",
          );
        }
        const projAud = await projectAudienceUserIds(deps.db, me.workspaceId, proj);
        const allowed = new Set(projAud === "workspace" ? [] : projAud);
        const chPeople = await deps.db
          .select({ userId: channelMemberships.memberId })
          .from(channelMemberships)
          .innerJoin(
            members,
            and(eq(members.workspaceId, me.workspaceId), eq(members.userId, channelMemberships.memberId)),
          )
          .where(
            and(eq(channelMemberships.channelId, channelId), eq(channelMemberships.memberType, "person")),
          );
        if (chPeople.some((p) => !allowed.has(p.userId))) {
          throw new HttpError(
            403,
            "debate.issue_scope",
            "This channel includes members who cannot access the task's project",
          );
        }
      }
    }
    await checkPeople(
      deps,
      me.workspaceId,
      [...(input.userIds ?? []), ...speakers.filter((s) => s.type === "person").map((s) => s.id)],
      channelId,
    );
    const row = await openDebate(deps, {
      workspaceId: me.workspaceId,
      title: input.title,
      goal: input.goal,
      agentIds: input.agentIds,
      sectorIds,
      ...(principal && input.agentIds.length === 0 ? { leadAgentId: principal.id } : {}),
      userIds: input.userIds,
      speakers: input.speakers,
      roundLimit: input.rounds,
      format: input.format,
      deadline: input.deadline,
      options: input.options,
      spendCapPercent: input.spendCapPercent,
      style: input.style,
      roles: input.roles,
      createdBy: person(me),
      requesterUserId: me.userId,
      channelId,
      origin: sourceIssue
        ? { kind: "issue", issueId: sourceIssue.id, issueSeq: sourceIssue.number }
        : { kind: "manual" },
    });
    if (sourceIssue) await saveDebate(deps, row, { issueIds: [sourceIssue.id] });
    return c.json<DebateDetail>(
      await toDetail(deps, await debateById(deps.db, me.workspaceId, row.id), me),
      201,
    );
  });

  // The round runs in parallel: whoever holds a speaker slot and hasn't answered in this round gives their position
  // (hidden until the round closes); otherwise it is a comment (it doesn't change the queue).
  app.post(`${WORKSPACE}/debates/:debateId/posts`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const input = await readJson(c, postBody);
    if (isClosed(row)) throw closedError();
    if (input.replyTo) {
      // A hidden post answers as one that doesn't exist: nobody learns it is there before the round closes.
      const [target] = await deps.db
        .select({ id: debatePosts.id })
        .from(debatePosts)
        .where(
          and(
            eq(debatePosts.id, input.replyTo),
            eq(debatePosts.debateId, row.id),
            eq(debatePosts.hiddenUntilRoundEnd, false),
          ),
        );
      if (!target) throw notFound("Post not found");
    }
    const myTurn = isMyTurn(row, me.userId);
    // Only a person at the table, on their turn, asks for another round; a comment from outside doesn't move it.
    if (input.wantsExtraRound && !myTurn)
      throw conflict(
        "debate.out_of_turn",
        "Only a person at the table on their turn can ask for another round",
      );
    if (!myTurn) {
      const commented = await commentOn(deps, row.id, person(me), {
        body: input.body,
        replyTo: input.replyTo ?? null,
      });
      if (!commented) throw closedError();
      return c.json<DebatePost>(toPost(commented.post, commented.debate), 201);
    }
    // The position, leaving the queue and the request for one more round (on the last one, up to the maximum) go in
    // together (answerRound): the round doesn't close without them.
    const extend = input.wantsExtraRound && row.round >= row.roundLimit && row.roundLimit < MAX_ROUNDS;
    const answered = await answerRound(
      deps,
      row,
      person(me),
      {
        kind: "speaker",
        body: input.body,
        replyTo: input.replyTo ?? null,
        wantsExtraRound: input.wantsExtraRound ?? false,
        claimData: input.answer
          ? await personClaim(deps, row, me.userId, input.answer, input.confidence)
          : null,
        meta: { role: roleOf(row, person(me)) },
      },
      extend ? { roundLimit: row.roundLimit + 1 } : {},
    );
    if (!answered) throw turnChanged();
    // The answer is saved: the debate moves on even if closing the notice fails (the step's own notice for
    // this person is only created after the close, never closed by it).
    try {
      await closeNotifications(deps, me.workspaceId, turnKey(row.id), me.userId);
    } finally {
      scheduleAdvance(deps, row.id);
    }
    return c.json<DebatePost>(toPost(answered.post, answered.debate), 201);
  });

  app.post(`${WORKSPACE}/debates/:debateId/skip`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    if (!isMyTurn(row, me.userId)) throw conflict("debate.out_of_turn", "It isn't your round to answer");
    const saved = await leaveRound(deps, row, person(me));
    if (!saved) throw turnChanged();
    try {
      await closeNotifications(deps, me.workspaceId, turnKey(row.id), me.userId);
    } finally {
      scheduleAdvance(deps, row.id);
    }
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  // Ends the debate now and goes to the synthesis.
  app.post(`${WORKSPACE}/debates/:debateId/conclude`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    if (isClosed(row)) throw closedError();
    const saved = await stopDebate(deps, row, "concluded");
    if (!saved) throw closedError();
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.post(`${WORKSPACE}/debates/:debateId/cancel`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const saved = await changeDebate(deps, row.id, (fresh) =>
      isClosed(fresh) ? null : { status: "canceled", phase: null, pendingSpeakers: [] },
    );
    if (!saved) throw closedError();
    await closeNotifications(deps, me.workspaceId, turnKey(row.id));
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  // Stalled (an agent failed): tries again from whoever stalled it.
  app.post(`${WORKSPACE}/debates/:debateId/resume`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const saved = await changeDebate(deps, row.id, (fresh) =>
      fresh.status === "stalled"
        ? {
            status: "open",
            stallInfo: null,
            phase: fresh.pendingSpeakers.length ? "debating" : "concluding",
          }
        : null,
    );
    if (!saved) throw conflict("debate.not_stalled", "This debate is not stalled");
    scheduleAdvance(deps, row.id);
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.put(`${WORKSPACE}/debates/:debateId/participants`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const input = await readJson(c, participantsBody);
    const agentsToAdd = input.agentsToAdd ?? [];
    const speakersToAdd = input.addSpeakerUserIds ?? [];
    await checkAgents(deps, me, agentsToAdd, row.requesterUserId);
    await checkPeople(deps, me.workspaceId, [...(input.peopleToAdd ?? []), ...speakersToAdd], row.channelId);
    const removeAgents = new Set(input.agentsToRemove ?? []);
    const removeUsers = new Set(input.peopleToRemove ?? []);
    const unseat = new Set([...(input.removeSpeakerUserIds ?? []), ...removeUsers]);
    const gone = (s: DebateSpeaker) =>
      s.type === "agent" ? removeAgents.has(s.id) : s.type === "person" && unseat.has(s.id);
    const saved = await changeLocked(deps, row, async (fresh, tx) => {
      const agentIds = [
        ...new Set([...fresh.agentIds.filter((id) => !removeAgents.has(id)), ...agentsToAdd]),
      ];
      if (agentIds.length === 0 && fresh.sectorIds.length === 0)
        throw new HttpError(400, "debate.no_agents", "Keep at least one agent");
      const userIds = [
        ...new Set([
          ...fresh.userIds.filter((id) => !removeUsers.has(id)),
          ...(input.peopleToAdd ?? []),
          ...speakersToAdd,
        ]),
      ];
      // Any agent leaving changes the role list against the old and new letters, which names a pseudonym (#173, E10).
      // A sector's role counts as an agent's: its letter is recast with the agents'.
      const heldRole = fresh.speakers.some((s) => modelSeat(s) && fresh.roles[speakerKey(s)]);
      if (removeAgents.size > 0 && heldRole && isAnonymous(fresh))
        throw conflict(
          "debate.role_held",
          "No agent leaves the table while one holds a role and the debate is anonymous",
        );
      const speakers = fresh.speakers.filter((s) => !gone(s));
      for (const id of agentsToAdd)
        if (!speakers.some((s) => s.type === "agent" && s.id === id)) speakers.push({ type: "agent", id });
      // Whoever takes a speaker slot goes in at the end of the order.
      for (const id of speakersToAdd)
        if (!speakers.some((s) => s.type === "person" && s.id === id)) speakers.push({ type: "person", id });
      const roles = Object.fromEntries(
        Object.entries(fresh.roles).filter(([key]) => speakers.some((s) => speakerKey(s) === key)),
      );
      requireDebater(speakers, roles);
      return {
        roles,
        agentIds,
        userIds,
        speakers,
        pendingSpeakers: fresh.pendingSpeakers.filter((s) => !gone(s)),
        // Every agent and sector at the table has a pseudonym, as when it opened: the readers and the speakers.
        pseudonyms: recastPseudonyms(
          fresh.pseudonyms,
          [...agentIds, ...speakers.filter((s) => s.type === "agent").map((s) => s.id), ...fresh.sectorIds],
          await freezePseudonyms(tx, fresh),
        ),
        // A cross-sector debate keeps its lead (the Principal Agent), who doesn't sit at the table.
        leadAgentId:
          fresh.leadAgentId && (agentIds.includes(fresh.leadAgentId) || fresh.sectorIds.length > 0)
            ? fresh.leadAgentId
            : (agentIds[0] ?? null),
        // The step decides again whether someone is still missing (an agent thinks, a person answers, synthesis).
        ...(fresh.phase === "human_turn" ? { phase: "debating" as const } : {}),
      };
    });
    // Whoever left the table loses the turn's notice with it.
    try {
      for (const id of unseat) await closeNotifications(deps, me.workspaceId, turnKey(row.id), id);
    } finally {
      if (saved.status === "open") scheduleAdvance(deps, row.id);
    }
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  // Items of the synthesis become issues (sub-issues of the source issue, when the debate came from one).
  app.post(`${WORKSPACE}/debates/:debateId/issues`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    if (row.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
    const { items } = await readJson(c, issuesBody);
    const { parentId, projectId, channelId } = await resolveDebateIssueScope(deps.db, me, row);
    const workspaceAgents = await deps.db
      .select({ id: agents.id, name: agents.name, handle: agents.handle })
      .from(agents)
      .where(and(eq(agents.workspaceId, me.workspaceId), isNull(agents.archivedAt)));
    const created: DebateIssuesResult["issues"] = [];
    for (const item of items) {
      const owner = item.owner?.trim().replace(/^@/, "").toLowerCase();
      const matchedAgent = owner
        ? workspaceAgents.find((a) => a.handle === owner || a.name.toLowerCase() === owner)
        : undefined;
      const agent =
        matchedAgent &&
        (await canDelegateToAgent(
          deps.db,
          { workspaceId: me.workspaceId, projectId, channelId: channelId ?? null },
          matchedAgent.id,
          me.userId,
        ))
          ? matchedAgent
          : undefined;
      // A step is its title, as the debate page reads it: one this debate already made is linked, never made again.
      // Only one the host reads: a hidden one is not named back to them.
      const [made] = await deps.db
        .select({ id: issues.id, number: issues.number, title: issues.title })
        .from(issues)
        .where(
          and(
            eq(issues.workspaceId, me.workspaceId),
            eq(issues.title, item.title),
            sql`${issues.source}->>'kind' = 'debate' and ${issues.source}->>'id' = ${row.id}`,
            visibleIssuesSql({ workspaceId: me.workspaceId, userId: me.userId }),
          ),
        )
        .limit(1);
      const issue =
        made ??
        (await createIssue(deps, {
          workspaceId: me.workspaceId,
          title: item.title,
          description: [item.description, item.step].filter(Boolean).join("\n\n"),
          // The named agent is the delegate; no session starts here.
          delegate: agent ? { type: "agent", id: agent.id } : null,
          parentId,
          projectId,
          channelId,
          source: { kind: "debate", id: row.id },
          author: person(me),
          viewer: me,
        }));
      // Linked at once: a request that fails on a later item leaves this one on the debate.
      await changeDebate(deps, row.id, (fresh) =>
        fresh.issueIds.includes(issue.id) ? null : { issueIds: [...fresh.issueIds, issue.id] },
      );
      created.push({ id: issue.id, number: issue.number, title: issue.title });
    }
    return c.json<DebateIssuesResult>({ numbers: created.map((i) => i.number), issues: created }, 201);
  });

  app.post(`${WORKSPACE}/debates/:debateId/vote`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const { answer } = await readJson(c, voteBody);
    const key = answer ? answerKey(answer, row.options) : "";
    if (answer && !key) throw new HttpError(400, "debate.empty_answer", "Write an answer");
    const saved = await changeLocked(deps, row, (fresh) => {
      if (fresh.status === "canceled") throw closedError();
      if (answer && !fresh.speakers.some((s) => s.type === "person" && s.id === me.userId))
        throw forbidden("Only who sits at the table votes");
      const others = fresh.peopleVotes.filter((v) => v.userId !== me.userId);
      const mine = answer ? [{ userId: me.userId, key, answer, at: deps.now().toISOString() }] : [];
      return { peopleVotes: [...others, ...mine] };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.post(`${WORKSPACE}/debates/:debateId/role`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const { role } = await readJson(c, roleBody);
    const seat = person(me);
    const mine = (s: DebateSpeaker) => s.type === "person" && s.id === me.userId;
    const saved = await changeLocked(deps, row, async (fresh, tx) => {
      if (fresh.status !== "open" || fresh.phase === "concluding")
        throw conflict("debate.closed", "The debate is not open");
      const seated = fresh.speakers.some(mine);
      if (!seated && role !== null && !seatsPeople(fresh, me))
        throw forbidden("Only who runs the debate seats people");
      const [answered] = seated
        ? []
        : await tx
            .select({ id: debatePosts.id })
            .from(debatePosts)
            .where(
              and(
                eq(debatePosts.debateId, fresh.id),
                eq(debatePosts.round, fresh.round),
                eq(debatePosts.kind, "speaker"),
                sql`${debatePosts.author}->>'type' = 'person'`,
                sql`${debatePosts.author}->>'id' = ${me.userId}`,
              ),
            )
            .limit(1);
      const { [speakerKey(seat)]: _old, ...others } = fresh.roles;
      if (role === null) {
        if (!seated) return null;
        return {
          speakers: fresh.speakers.filter((s) => !mine(s)),
          pendingSpeakers: fresh.pendingSpeakers.filter((s) => !mine(s)),
          roles: others,
        };
      }
      return {
        speakers: seated ? fresh.speakers : [...fresh.speakers, seat],
        pendingSpeakers:
          seated || answered || fresh.pendingSpeakers.length === 0
            ? fresh.pendingSpeakers
            : [...fresh.pendingSpeakers, seat],
        userIds: fresh.userIds.includes(me.userId) ? fresh.userIds : [...fresh.userIds, me.userId],
        roles: role === "debater" ? others : { ...others, [speakerKey(seat)]: role },
        ...(fresh.phase === "human_turn" ? { phase: "debating" as const } : {}),
      };
    });
    try {
      if (role === null) await closeNotifications(deps, me.workspaceId, turnKey(row.id), me.userId);
    } finally {
      scheduleAdvance(deps, row.id);
    }
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.post(`${WORKSPACE}/debates/:debateId/veto`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const { reason } = await readJson(c, vetoBody);
    const saved = await changeLocked(deps, row, (fresh) => {
      if (!canVeto(fresh, me)) throw forbidden("Only who sits at the table or runs the debate can veto");
      if (fresh.status !== "done") throw conflict("debate.not_done", "The debate has no verdict yet");
      if (fresh.veto) throw conflict("debate.already_vetoed", "The verdict was already vetoed");
      const at = deps.now().toISOString();
      return {
        veto: { by: me.userId, reason, at },
        destinations: fresh.destinations.map((d) =>
          d.status === "proposed"
            ? { ...d, status: "refused" as const, decidedBy: me.userId, decidedAt: at }
            : d,
        ),
      };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.post(`${WORKSPACE}/debates/:debateId/destinations`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const input = await readJson(c, destinationBody);
    await requireDestinationAllowed(deps, row);
    const saved = await changeLocked(deps, row, (fresh) => {
      if (fresh.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
      if (fresh.destinations.length >= DESTINATIONS_MAX)
        throw new HttpError(
          400,
          "debate.too_many_destinations",
          "This debate already has too many destinations",
        );
      return { destinations: [...fresh.destinations, newDestination(input, person(me))] };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me), 201);
  });

  app.post(`${WORKSPACE}/debates/:debateId/destinations/:destinationId/approve`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const input = await readJson(c, approveBody);
    const seen = destinationOf(row, param(c, "destinationId"));
    await requireDestinationAllowed(deps, row);
    const at = deps.now().toISOString();
    const marked = await changeLocked(deps, row, (fresh) => {
      const d = destinationOf(fresh, seen.id);
      if (fresh.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
      if (fresh.verdictState?.state !== "accepted")
        throw conflict("debate.verdict_not_accepted", "Accept the verdict before creating anything from it");
      if (d.status !== "proposed")
        throw conflict("debate.destination_decided", "This destination was already decided");
      if (
        !approvalMatches(input.payloadHash, `debate_destination:${d.kind}`, { title: d.title, body: d.body })
      )
        throw conflict("debate.destination_changed", "The destination changed; review it again");
      const final = { kind: d.kind, title: input.title ?? d.title, body: input.body ?? d.body };
      const applied: DebateDestination = {
        ...d,
        ...final,
        status: "applied",
        payloadHash: destinationHash(final),
        decidedBy: me.userId,
        decidedAt: at,
      };
      return { destinations: replaced(fresh.destinations, applied) };
    });
    const done = destinationOf(marked, seen.id);
    let targetId: string;
    try {
      targetId = await createDestination(deps, me, row, done);
    } catch (err) {
      await changeDebate(deps, row.id, (fresh) => {
        const d = fresh.destinations.find((x) => x.id === seen.id);
        if (d?.status !== "applied" || d.targetId) return null;
        const back: DebateDestination = fresh.veto
          ? { ...seen, status: "refused", decidedBy: fresh.veto.by, decidedAt: fresh.veto.at }
          : seen;
        return { destinations: replaced(fresh.destinations, back) };
      });
      throw err;
    }
    const saved = await changeLocked(deps, row, (fresh) => {
      const d = fresh.destinations.find((x) => x.id === seen.id);
      if (!d) return null;
      return {
        destinations: replaced(fresh.destinations, { ...d, targetId }),
        ...(done.kind === "issue" && !fresh.issueIds.includes(targetId)
          ? { issueIds: [...fresh.issueIds, targetId] }
          : {}),
      };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  app.post(`${WORKSPACE}/debates/:debateId/destinations/:destinationId/refuse`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const seen = destinationOf(row, param(c, "destinationId"));
    const saved = await changeLocked(deps, row, (fresh) => {
      const d = destinationOf(fresh, seen.id);
      if (d.status !== "proposed")
        throw conflict("debate.destination_decided", "This destination was already decided");
      return {
        destinations: replaced(fresh.destinations, {
          ...d,
          status: "refused",
          decidedBy: me.userId,
          decidedAt: deps.now().toISOString(),
        }),
      };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  // The verdict: whoever runs the debate accepts it, or reverts it later.
  app.post(`${WORKSPACE}/debates/:debateId/verdict`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    requireHost(row, me);
    const { action } = await readJson(c, verdictBody);
    const at = deps.now().toISOString();
    const saved = await changeLocked(deps, row, (fresh) => {
      if (fresh.status !== "done") throw conflict("debate.not_done", "The debate has no verdict yet");
      if (action === "accept" && fresh.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
      const current = fresh.verdictState ?? null;
      let verdict: DebateVerdict | null = current;
      if (action === "accept" && current?.state !== "accepted")
        verdict = { state: "accepted", acceptedAt: at, endorsedBy: me.userId };
      if (action === "revert") {
        if (!current) throw conflict("debate.verdict_not_accepted", "Accept the verdict before reverting it");
        if (current.state === "accepted")
          verdict = { ...current, state: "reverted", revertedAt: at, revertedBy: me.userId };
      }
      return verdict === current ? null : { verdictState: verdict };
    });
    return c.json<DebateDetail>(await toDetail(deps, saved, me));
  });

  // The blind read: the synthesis against a single agent's answer (the lead's round 0), in an order drawn once per
  // person. The person picks without knowing which is which.
  app.get(`${WORKSPACE}/debates/:debateId/review`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const pair = await reviewPair(deps, row);
    let mine = row.blindReviews.find((r) => r.userId === me.userId);
    if (!mine) {
      const entry = {
        userId: me.userId,
        debateFirst: Math.random() < 0.5,
        pick: null,
        at: deps.now().toISOString(),
      };
      // One entry per person, even with two requests at once (the order can't change later).
      const [saved] = await deps.db
        .update(debates)
        .set({ blindReviews: sql`${debates.blindReviews} || ${JSON.stringify([entry])}::jsonb` })
        .where(
          and(
            eq(debates.id, row.id),
            sql`not ${debates.blindReviews} @> ${JSON.stringify([{ userId: me.userId }])}::jsonb`,
          ),
        )
        .returning();
      const fresh = saved ?? (await debateById(deps.db, me.workspaceId, row.id));
      mine = fresh.blindReviews.find((r) => r.userId === me.userId) ?? entry;
    }
    return c.json<DebateBlindReview>(reviewView(pair, mine));
  });

  app.post(`${WORKSPACE}/debates/:debateId/review`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await debateOf(c, me);
    const { pick } = await readJson(c, pickBody);
    const pair = await reviewPair(deps, row);
    const mine = row.blindReviews.find((r) => r.userId === me.userId);
    if (!mine) throw conflict("debate.review_not_started", "Open the blind review first");
    const choice = pick === "tie" ? "tie" : (pick === "a") === mine.debateFirst ? "debate" : "single";
    const updated = { ...mine, pick: choice, at: deps.now().toISOString() } as const;
    // Only this person's entry changes in the database: writing back the list read before would lose the pick of
    // whoever picked at the same time.
    const patch = JSON.stringify({ pick: updated.pick, at: updated.at });
    await deps.db
      .update(debates)
      .set({
        blindReviews: sql`(select coalesce(jsonb_agg(case when e->>'userId' = ${me.userId} then e || ${patch}::jsonb else e end order by i), '[]'::jsonb) from jsonb_array_elements(${debates.blindReviews}) with ordinality as x(e, i))`,
      })
      .where(eq(debates.id, row.id));
    return c.json<DebateBlindReview>(reviewView(pair, updated));
  });

  app.post(`${WORKSPACE}/debate-suggestions/:messageId/accept`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { row, suggestion } = await suggestionMessage(c, me);
    const overrides = await readJson(c, overridesBody);
    const agentIds = overrides.agentIds ?? suggestion.agentIds;
    await checkAgents(deps, me, agentIds, me.userId);
    await claimSuggestion(deps, row.id, "accepted");
    let debate: DebateRow;
    try {
      debate = await openDebate(deps, {
        // One debate per suggestion: an accept retried after a failure past the insert finds the same debate.
        id: suggestionDebateId(row.id),
        workspaceId: me.workspaceId,
        title: overrides.title ?? suggestion.title,
        goal: overrides.goal ?? suggestion.goal,
        agentIds,
        roundLimit: overrides.rounds,
        createdBy: { type: "agent", id: suggestion.proposerAgentId },
        requesterUserId: me.userId,
        channelId: row.channelId,
        origin: { kind: "suggestion", channelId: row.channelId, agentId: suggestion.proposerAgentId },
      });
    } catch (err) {
      await releaseSuggestion(deps, row.id);
      throw err;
    }
    // What the debate opened with, the overrides included.
    const accepted: DebateSuggestion = {
      ...suggestion,
      state: "accepted",
      debateId: debate.id,
      title: debate.title,
      goal: debate.goal,
      agentIds: debate.agentIds,
    };
    await settleSuggestion(deps, row, accepted, { debate: { debateId: debate.id, title: debate.title } });
    return c.json<AcceptedDebateSuggestion>(
      { debate: await toDetail(deps, debate, me), suggestion: accepted },
      201,
    );
  });

  app.post(`${WORKSPACE}/debate-suggestions/:messageId/dismiss`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { row, suggestion } = await suggestionMessage(c, me);
    await claimSuggestion(deps, row.id, "dismissed");
    const dismissed: DebateSuggestion = { ...suggestion, state: "dismissed" };
    await settleSuggestion(deps, row, dismissed);
    return c.json<{ suggestion: DebateSuggestion }>({ suggestion: dismissed });
  });
}

async function resolveDebateIssueScope(
  db: AppDeps["db"],
  me: WorkspaceMember,
  row: DebateRow,
): Promise<{ parentId: string | null; projectId: string | null; channelId: string | undefined }> {
  const origin = issueOrigin.safeParse(row.origin);
  const originId = origin.success ? origin.data.issueId : null;
  if (!originId) {
    return { parentId: null, projectId: null, channelId: row.channelId ?? undefined };
  }
  const parent = await issueSeenBy(db, me, originId).catch(() => null);
  if (!parent) {
    const [exists] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.id, originId)));
    if (exists) throw forbidden("You don't have access to the source task's scope");
    return { parentId: null, projectId: null, channelId: row.channelId ?? undefined };
  }
  const projectId = parent.projectId ?? null;
  if (projectId !== null) {
    await requireProjectAccess(db, me, projectId, "create_task");
  }
  const channelId = row.channelId ?? parent.channelId ?? undefined;
  const keepParent = parent.channelId === null || (channelId ?? null) === parent.channelId;
  return { parentId: keepParent ? parent.id : null, projectId, channelId };
}

async function createDestination(
  deps: AppDeps,
  me: WorkspaceMember,
  row: DebateRow,
  d: DebateDestination,
): Promise<string> {
  if (d.kind === "wiki") {
    const page = await createPage(deps, {
      workspaceId: me.workspaceId,
      title: d.title,
      folder: "Debates",
      body: d.body,
      author: person(me),
      note: `Debate ${row.id}`,
    });
    return page.slug;
  }
  const { parentId, projectId, channelId } = await resolveDebateIssueScope(deps.db, me, row);
  const issue = await createIssue(deps, {
    workspaceId: me.workspaceId,
    title: d.title,
    description: d.body,
    parentId,
    projectId,
    channelId,
    source: { kind: "debate", id: row.id },
    author: person(me),
    viewer: me,
  });
  return issue.id;
}

const DAY_MS = 86_400_000;

/** The synthesis (decision and summary) and a single agent's answer (round 0 of the synthesis' lead). */
async function reviewPair(deps: AppDeps, row: DebateRow): Promise<{ debate: string; single: string }> {
  if (row.status !== "done") throw conflict("debate.not_done", "The debate has no verdict yet");
  const structured = z
    .object({ structured: z.object({ summary: z.string().optional(), decision: z.string().optional() }) })
    .safeParse(row.synthesis);
  const synth = structured.success ? structured.data.structured : null;
  const debate = [synth?.decision, synth?.summary].filter((x) => x?.trim()).join("\n\n");
  const lead = row.leadAgentId ?? row.agentIds[0];
  const opening = await deps.db
    .select()
    .from(debatePosts)
    .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.round, 0), eq(debatePosts.kind, "turn")))
    .orderBy(asc(debatePosts.createdAt));
  const debaters = opening.filter((p) => p.meta.role !== "devil");
  const first = debaters.find((p) => p.author?.id === lead) ?? debaters[0];
  const single = first ? singleAnswer(first) : "";
  if (!debate || !single) throw conflict("debate.review_unavailable", "This debate has nothing to compare");
  return { debate, single };
}

const singleAnswer = (p: DebatePostRow) =>
  [p.claimData?.answer, p.body].filter((x) => x?.trim()).join("\n\n");

function reviewView(
  pair: { debate: string; single: string },
  mine: { debateFirst: boolean; pick: "debate" | "single" | "tie" | null },
): DebateBlindReview {
  const pick =
    mine.pick === null
      ? null
      : mine.pick === "tie"
        ? "tie"
        : (mine.pick === "debate") === mine.debateFirst
          ? "a"
          : "b";
  return mine.debateFirst
    ? { a: pair.debate, b: pair.single, pick }
    : { a: pair.single, b: pair.debate, pick };
}

const END_REASONS = ["budget", "concluded", "deadline", "max_rounds", "no_change", "unanimous"] as const;
const endReason = z.enum(END_REASONS);

/** The debates' numbers; their mean cost only for whoever has view_usage (`seesSpend`). */
async function debateMetrics(
  deps: AppDeps,
  rows: DebateRow[],
  days: number,
  sees: boolean,
): Promise<DebateMetrics> {
  const debateIds = rows.map((r) => r.id);
  const changes = debateIds.length
    ? await deps.db
        .select({
          debateId: debatePosts.debateId,
          challenged: sql<boolean>`bool_or(${debatePosts.round} > 0)`,
          changed: sql<boolean>`coalesce(bool_or((${debatePosts.claimData}->>'changed')::boolean), false)`,
        })
        .from(debatePosts)
        .where(and(inArray(debatePosts.debateId, debateIds), eq(debatePosts.kind, "turn")))
        .groupBy(debatePosts.debateId)
    : [];
  const [cost] =
    sees && debateIds.length
      ? await deps.db
          .select({ total: sql<number>`coalesce(sum(${runs.costUsd}), 0)::float8` })
          .from(runs)
          .where(inArray(runs.debateId, debateIds))
      : [{ total: 0 }];
  const challenged = changes.filter((c) => c.challenged);
  const changedDebates = challenged.filter((c) => c.changed).length;
  const endReasons: Partial<Record<DebateEndReason, number>> = {};
  for (const r of rows) {
    const reason = endReason.safeParse(r.endReason);
    if (reason.success) endReasons[reason.data] = (endReasons[reason.data] ?? 0) + 1;
  }
  const blindReviews = { debate: 0, single: 0, tie: 0 };
  for (const r of rows) for (const v of r.blindReviews) if (v.pick) blindReviews[v.pick]++;
  const accepted = rows.filter((r) => r.verdictState).length;
  const reverted30 = rows.filter(
    (r) =>
      r.verdictState?.state === "reverted" &&
      r.verdictState.revertedAt &&
      Date.parse(r.verdictState.revertedAt) - Date.parse(r.verdictState.acceptedAt) <= 30 * DAY_MS,
  ).length;
  return {
    days,
    settled: rows.length,
    accepted,
    reverted30,
    changedDebates,
    challenged: challenged.length,
    endReasons,
    blindReviews,
    meanCostUsd: !sees
      ? null
      : rows.length
        ? Math.round(((cost?.total ?? 0) / rows.length) * 1_000_000) / 1_000_000
        : 0,
    // Many debates with a challenge and almost no change of position: the debate is theater.
    theater: challenged.length >= 10 && changedDebates / challenged.length < 0.1,
  };
}
