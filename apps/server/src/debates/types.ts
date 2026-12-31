import type {
  ActorRef,
  Debate,
  DebateDestination,
  DebateDestinationDraft,
  DebateEndReason,
  DebatePost,
  DebateRole,
  DebateSpeaker,
  DebateSynthesis,
} from "@vanr/contract";
import { payloadHash } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { type IssueViewer, visibleIssuesSql } from "../issues";

const { debates, debatePosts, issues } = schema;
export type DebateRow = typeof debates.$inferSelect;
export type DebatePostRow = typeof debatePosts.$inferSelect;
export type DebateSet = Partial<typeof debates.$inferInsert>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const END_REASONS = ["budget", "concluded", "deadline", "max_rounds", "no_change", "unanimous"] as const;
const endReasonSchema = z.enum(END_REASONS);
export const endReasonOf = (row: Pick<DebateRow, "endReason">): DebateEndReason | null => {
  const parsed = endReasonSchema.safeParse(row.endReason);
  return parsed.success ? parsed.data : null;
};
const originSchema = z.object({
  kind: z.enum(["issue", "manual", "routine", "suggestion"]),
  issueId: z.string().optional(),
  issueSeq: z.number().optional(),
  channelId: z.string().optional(),
  agentId: z.string().optional(),
});
export const originOf = (row: Pick<DebateRow, "origin">) => {
  const parsed = originSchema.safeParse(row.origin);
  return parsed.success ? parsed.data : null;
};
const majoritySchema = z.object({
  groups: z.array(
    z.object({
      answer: z.string(),
      count: z.number(),
      key: z.string(),
      meanConfidence: z.number().nullable(),
      members: z.array(z.string()),
    }),
  ),
  tie: z.boolean(),
  total: z.number(),
  unanimous: z.boolean(),
  winner: z.string().nullable(),
  winnerKey: z.string().nullable(),
});
const synthesisSchema = z.object({
  baseline: majoritySchema.nullable().optional(),
  endReason: endReasonSchema.nullable().optional(),
  fallback: z.literal("budget").nullable().optional(),
  final: majoritySchema.nullable().optional(),
  format: z.enum(["decision", "plan"]),
  revision: z.number(),
  structured: z.object({
    agreements: z.array(z.string()).optional(),
    decision: z.string().optional(),
    disagreements: z
      .array(
        z.object({
          point: z.string(),
          sides: z.array(z.object({ mustProve: z.string(), position: z.string() })),
        }),
      )
      .optional(),
    destinations: z
      .array(z.object({ body: z.string(), kind: z.enum(["issue", "wiki"]), title: z.string() }))
      .optional(),
    dissent: z.array(z.string()).optional(),
    items: z
      .array(z.object({ owner: z.string().optional(), step: z.string().optional(), title: z.string() }))
      .optional(),
    summary: z.string(),
  }),
}) satisfies z.ZodType<DebateSynthesis>;
export const synthesisOf = (row: Pick<DebateRow, "synthesis">): DebateSynthesis | null => {
  const parsed = synthesisSchema.safeParse(row.synthesis);
  return parsed.success ? parsed.data : null;
};
export const MAX_ROUNDS = 10;
export const same = (a: DebateSpeaker, b: DebateSpeaker) => a.type === b.type && a.id === b.id;

export const modelSeat = (s: DebateSpeaker) => s.type === "agent" || s.type === "sector";

export const isAnonymous = (row: Pick<DebateRow, "status">) =>
  row.status === "open" || row.status === "stalled";

export const speakerKey = (s: DebateSpeaker) => `${s.type}:${s.id}`;

export const roleOf = (row: Pick<DebateRow, "roles">, s: DebateSpeaker): DebateRole =>
  row.roles[speakerKey(s)] ?? "debater";

export const roundSpeakers = (row: Pick<DebateRow, "roles" | "speakers">) =>
  row.speakers.filter((s) => roleOf(row, s) !== "checker");

export const checkerIds = (row: Pick<DebateRow, "roles" | "speakers">) =>
  row.speakers.filter((s) => s.type === "agent" && roleOf(row, s) === "checker").map((s) => s.id);

export const postRole = (post: DebatePostRow, row: Pick<DebateRow, "roles">): DebateRole => {
  const saved = post.meta.role;
  return saved === "devil" || saved === "checker" || saved === "debater" ? saved : roleOf(row, post.author);
};

function roleEntries(row: DebateRow): Debate["roles"] {
  const anonymous = isAnonymous(row);
  const out: Debate["roles"] = [];
  for (const speaker of row.speakers) {
    const role = roleOf(row, speaker);
    if (role === "debater") continue;
    const pseudonym = modelSeat(speaker) ? (row.pseudonyms[speaker.id] ?? null) : null;
    out.push({ speaker: anonymous && modelSeat(speaker) ? null : speaker, pseudonym, role });
  }
  return anonymous ? out.sort((a, b) => (a.pseudonym ?? "~").localeCompare(b.pseudonym ?? "~")) : out;
}

export const pendingPeople = (row: DebateRow) =>
  row.status === "open" && row.phase !== "concluding"
    ? row.pendingSpeakers.filter((s) => s.type === "person").map((s) => s.id)
    : [];

export const modelSeatIds = (speakers: readonly DebateSpeaker[]) =>
  speakers.filter(modelSeat).map((s) => s.id);

function engagedAgents(row: DebateRow): string[] {
  if (row.status !== "open") return [];
  if (row.phase === "concluding") return [leadOf(row)].filter((x): x is string => !!x);
  if (row.phase !== "debating") return [];
  return modelSeatIds(isAnonymous(row) ? row.speakers : row.pendingSpeakers);
}

function stallOf(row: DebateRow): Debate["stallInfo"] {
  const stall = row.stallInfo;
  if (!stall) return null;
  const { round, reason } = stall;
  const agentId = !stall.agentId || row.sectorIds.includes(stall.agentId) ? null : stall.agentId;
  if (!isAnonymous(row)) return { agentId, pseudonym: row.pseudonyms[stall.agentId] ?? null, round, reason };
  if (stall.synthesis) return { agentId, pseudonym: null, round, reason };
  return { agentId: null, pseudonym: null, round, reason };
}

export function toDebate(row: DebateRow, opts: { hideOriginIssueSeq?: boolean } = {}): Debate {
  const origin = originOf(row);
  const waiting = pendingPeople(row);
  return {
    id: row.id,
    title: row.title,
    goal: row.goal,
    status: row.status,
    phase: row.phase ?? null,
    round: row.round,
    roundLimit: row.roundLimit,
    format: row.format,
    deadline: row.deadline?.toISOString() ?? null,
    createdBy: row.createdBy,
    requesterUserId: row.requesterUserId,
    leadUserId: row.leadUserId,
    agentIds: row.agentIds,
    sectorIds: row.sectorIds,
    userIds: row.userIds,
    speakers: row.speakers,
    leadAgentId: row.leadAgentId,
    engagedAgentIds: engagedAgents(row),
    stallInfo: stallOf(row),
    awaitedUserId: waiting[0] ?? null,
    waitingUserIds: waiting,
    channelId: row.channelId,
    origin: origin
      ? {
          kind: origin.kind,
          ...(!opts.hideOriginIssueSeq && origin.issueSeq !== undefined ? { issueSeq: origin.issueSeq } : {}),
          ...(origin.channelId ? { channelId: origin.channelId } : {}),
          ...(origin.agentId ? { agentId: origin.agentId } : {}),
        }
      : null,
    options: row.options,
    anonymous: isAnonymous(row),
    pseudonyms: isAnonymous(row) ? null : row.pseudonyms,
    spendCapPercent: row.spendCapPercent ?? null,
    spendCapUsd: row.spendCapUsd ?? null,
    endReason: endReasonOf(row),
    verdictState: row.verdictState ?? null,
    veto: row.veto ?? null,
    style: row.style,
    roles: roleEntries(row),
    peopleVotes: row.peopleVotes,
    destinations: row.destinations,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function toDebatesFor(db: Db, rows: DebateRow[], viewer: IssueViewer): Promise<Debate[]> {
  if (rows.length === 0) return [];
  const originIssueIds = [
    ...new Set(
      rows.flatMap((r) => {
        const o = originOf(r);
        return o?.kind === "issue" && o.issueId ? [o.issueId] : [];
      }),
    ),
  ];
  const visibleOrigins = new Set(
    originIssueIds.length > 0
      ? (
          await db
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.workspaceId, viewer.workspaceId),
                inArray(issues.id, originIssueIds),
                visibleIssuesSql(viewer),
              ),
            )
        ).map((x) => x.id)
      : [],
  );
  return rows.map((row) => {
    const o = originOf(row);
    const hideOriginIssueSeq = o?.kind === "issue" && !!o.issueId && !visibleOrigins.has(o.issueId);
    return toDebate(row, { hideOriginIssueSeq });
  });
}

export const frozenLabel = (post: DebatePostRow) =>
  typeof post.meta.pseudonym === "string" ? post.meta.pseudonym : null;

export const postLabel = (post: DebatePostRow, debate: Pick<DebateRow, "pseudonyms">) =>
  frozenLabel(post) ?? debate.pseudonyms[post.author.id] ?? null;

export function toPost(row: DebatePostRow, debate: Pick<DebateRow, "status" | "pseudonyms">): DebatePost {
  const seatAuthor = modelSeat(row.author);
  const pseudonym = seatAuthor ? postLabel(row, debate) : null;
  const masked = seatAuthor && row.kind !== "synthesis" && isAnonymous(debate);
  return {
    id: row.id,
    author: masked ? null : row.author,
    pseudonym,
    kind: row.kind,
    round: row.round,
    createdAt: row.createdAt.toISOString(),
    body: row.body,
    claimData: row.claimData ?? null,
    replyTo: row.replyTo,
    wantsExtraRound: row.wantsExtraRound,
    runId: masked ? null : row.runId,
    meta: row.meta,
  };
}

export const leadOf = (row: DebateRow) => row.leadAgentId ?? row.agentIds[0] ?? null;
export function newDestination(d: DebateDestinationDraft, proposedBy: ActorRef): DebateDestination {
  return {
    id: newId("ddest"),
    kind: d.kind,
    title: d.title,
    body: d.body,
    status: "proposed",
    proposedBy,
    payloadHash: destinationHash(d),
  };
}

export const destinationHash = (d: DebateDestinationDraft) =>
  payloadHash(`debate_destination:${d.kind}`, { title: d.title, body: d.body });

export const turnKey = (debateId: string) => `debate_turn:${debateId}`;

export function stakeholders(row: DebateRow): string[] {
  return [...new Set([row.requesterUserId, row.leadUserId].filter((x): x is string => !!x))];
}
