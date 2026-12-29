import type { DebateDetail, DebateMajority, DebateRoundView } from "@vanr/contract";
import { majority, votesInMajority } from "@vanr/core/debate-protocol";
import type { BudgetScope } from "@vanr/core/usage";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { seesSpend } from "../agents";
import { canReadChannel, channelInWorkspace, isChannelMember, readableChannelsSql } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { notFound } from "../http";
import { type IssueViewer, visibleIssuesSql } from "../issues";
import { notify } from "../notify/notifications";
import {
  type DebatePostRow,
  type DebateRow,
  isAnonymous,
  modelSeat,
  originOf,
  pendingPeople,
  postLabel,
  postRole,
  synthesisOf,
  type Tx,
  toDebate,
  toDebatesFor,
  toPost,
  turnKey,
} from "./types";

const { debates, debatePosts, issues, projects, channelMemberships } = schema;

export async function debateById(db: Db, workspaceId: string, id: string): Promise<DebateRow> {
  const [row] = await db
    .select()
    .from(debates)
    .where(and(eq(debates.id, id), eq(debates.workspaceId, workspaceId)));
  if (!row) throw notFound("Debate not found");
  return row;
}

export function visibleDebates(viewer: { workspaceId: string; userId: string }): SQL {
  const readable = readableChannelsSql(viewer);
  return (
    and(
      eq(debates.workspaceId, viewer.workspaceId),
      or(isNull(debates.channelId), sql`${debates.channelId} in ${readable}`),
    ) ?? sql`false`
  );
}

export function revealedDebateIds(db: Db, viewer: { workspaceId: string; userId: string }) {
  return db
    .select({ id: debates.id })
    .from(debates)
    .where(and(visibleDebates(viewer), inArray(debates.status, ["done", "canceled"])));
}

export async function canSeeDebate(db: Db, row: DebateRow, userId: string): Promise<boolean> {
  if (!row.channelId) return true;
  return canReadChannel(db, { workspaceId: row.workspaceId, userId, channelId: row.channelId });
}

export async function agentCanSeeDebate(db: Db, row: DebateRow, agentId: string): Promise<boolean> {
  if (!row.channelId || row.agentIds.includes(agentId)) return true;
  const channel = await channelInWorkspace(db, row.workspaceId, row.channelId);
  if (!channel) return false;
  if (channel.kind === "channel" && channel.visibility === "public") return true;
  return isChannelMember(db, channel.id, { type: "agent", id: agentId });
}

export async function visibleDebateById(
  db: Db,
  viewer: { workspaceId: string; userId: string },
  id: string,
): Promise<DebateRow> {
  const row = await debateById(db, viewer.workspaceId, id);
  if (!(await canSeeDebate(db, row, viewer.userId))) throw notFound("Debate not found");
  return row;
}

export async function isPrivateDebate(db: Db, row: DebateRow): Promise<boolean> {
  return (await audience(db, row)) !== "workspace";
}

export async function audience(db: Db, row: DebateRow): Promise<"workspace" | string[]> {
  if (!row.channelId) return "workspace";
  const channel = await channelInWorkspace(db, row.workspaceId, row.channelId);
  if (channel?.kind === "channel" && channel.visibility === "public") return "workspace";
  const members = channel
    ? await db
        .select({ id: channelMemberships.memberId })
        .from(channelMemberships)
        .where(and(eq(channelMemberships.channelId, channel.id), eq(channelMemberships.memberType, "person")))
    : [];
  return members.map((m) => m.id);
}

export async function publish(
  deps: AppDeps,
  row: DebateRow,
  event: Parameters<AppDeps["hub"]["toWorkspace"]>[1],
) {
  const to = await audience(deps.db, row);
  if (to === "workspace") deps.hub.toWorkspace(row.workspaceId, event);
  else for (const userId of to) deps.hub.toUser(row.workspaceId, userId, event);
}

export async function postsOf(db: Db | Tx, debateId: string): Promise<DebatePostRow[]> {
  return db
    .select()
    .from(debatePosts)
    .where(and(eq(debatePosts.debateId, debateId), eq(debatePosts.hiddenUntilRoundEnd, false)))
    .orderBy(asc(debatePosts.createdAt), asc(debatePosts.id));
}

export const capScope = (row: DebateRow): BudgetScope[] =>
  row.spendCapUsd !== null && row.spendCapUsd !== undefined
    ? [{ kind: "debate", id: row.id, limitUsd: row.spendCapUsd, period: "total" }]
    : [];

export async function debateSpent(deps: AppDeps, row: DebateRow): Promise<number> {
  return deps.ledger.spent(
    { kind: "debate", id: row.id, limitUsd: row.spendCapUsd ?? 0, period: "total" },
    deps.now(),
  );
}

export function votesOf(posts: readonly DebatePostRow[], row: DebateRow, round: number) {
  return posts.flatMap((p) => {
    const claim = p.claimData;
    if (p.round !== round || !claim?.key) return [];
    const speaks =
      (p.kind === "turn" && modelSeat(p.author)) || (p.kind === "speaker" && p.author.type === "person");
    if (!speaks || !votesInMajority(postRole(p, row))) return [];
    return [
      {
        voter: p.author.id,
        member: modelSeat(p.author) ? (postLabel(p, row) ?? "?") : p.author.id,
        key: claim.key,
        answer: claim.answer,
        confidence: claim.confidence,
      },
    ];
  });
}

export const roundMajority = (
  posts: readonly DebatePostRow[],
  row: DebateRow,
  round: number,
): DebateMajority | null => {
  const votes = votesOf(posts, row, round);
  return votes.length ? majority(votes, row.options) : null;
};

export async function toDetail(
  deps: AppDeps,
  row: DebateRow,
  viewer: IssueViewer & Pick<WorkspaceMember, "role">,
): Promise<DebateDetail> {
  const { db } = deps;
  const posts = await postsOf(db, row.id);
  const rounds = new Map<number, string[]>();
  let synthesisPost: string | null = null;
  for (const p of posts) {
    if (p.kind === "synthesis") synthesisPost = p.id;
    else if (p.kind === "turn" || p.kind === "speaker" || p.kind === "out_of_budget") {
      rounds.set(p.round, [...(rounds.get(p.round) ?? []), p.id]);
    }
  }
  const linked = row.issueIds.length
    ? await db
        .select({ id: issues.id, number: issues.number, title: issues.title })
        .from(issues)
        .where(
          and(
            eq(issues.workspaceId, row.workspaceId),
            inArray(issues.id, row.issueIds),
            visibleIssuesSql(viewer),
          ),
        )
    : [];
  const [hidden] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(debatePosts)
    .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.hiddenUntilRoundEnd, true)));
  const track: DebateRoundView[] = [...rounds.entries()]
    .sort(([a], [b]) => a - b)
    .map(([round, ids]) => ({ round, posts: ids, majority: roundMajority(posts, row, round) }));
  const [base] = await toDebatesFor(db, [row], viewer);
  return {
    ...(base ?? toDebate(row)),
    posts: posts.map((p) => toPost(p, row)),
    track: { roundLimit: track, synthesis: synthesisPost },
    synthesis: synthesisOf(row),
    issues: linked.sort((a, b) => a.number - b.number),
    sealedCount: hidden?.n ?? 0,
    spentUsd: seesSpend(viewer) ? Math.round((await debateSpent(deps, row)) * 10_000) / 10_000 : null,
    peopleMajority: row.peopleVotes.length
      ? majority(
          row.peopleVotes.map((v) => ({ member: v.userId, key: v.key, answer: v.answer, confidence: null })),
          row.options,
        )
      : null,
    calibration: isAnonymous(row) ? null : (row.calibration ?? null),
  };
}

async function originIssueIsRestricted(db: Db, row: DebateRow): Promise<boolean> {
  const o = originOf(row);
  if (o?.kind !== "issue" || !o.issueId) return false;
  const [iss] = await db
    .select({ projectId: issues.projectId, channelId: issues.channelId })
    .from(issues)
    .where(and(eq(issues.workspaceId, row.workspaceId), eq(issues.id, o.issueId)));
  if (!iss) return true;
  if (iss.channelId !== null && iss.channelId !== row.channelId) return true;
  if (iss.projectId) {
    const [proj] = await db
      .select({ visibility: projects.visibility })
      .from(projects)
      .where(and(eq(projects.workspaceId, row.workspaceId), eq(projects.id, iss.projectId)));
    if (proj?.visibility !== "workspace") return true;
  }
  return false;
}

export async function publishDebate(deps: AppDeps, row: DebateRow) {
  const hideOriginIssueSeq = await originIssueIsRestricted(deps.db, row);
  await publish(deps, row, {
    type: "debate.updated",
    debateId: row.id,
    debate: toDebate(row, { hideOriginIssueSeq }),
  });
}

export async function publishPost(deps: AppDeps, row: DebateRow, post: DebatePostRow) {
  await publish(deps, row, { type: "debate.post_created", debateId: row.id, post: toPost(post, row) });
}

export async function callPeople(deps: AppDeps, row: DebateRow) {
  for (const id of pendingPeople(row)) {
    if (!(await readers(deps.db, row, [id])).has(id)) continue;
    await notify(deps, {
      workspaceId: row.workspaceId,
      userId: id,
      kind: "debate_turn",
      groupKey: turnKey(row.id),
      waiting: true,
      source: { debateId: row.id, label: row.title },
      latest: { title: row.title, round: row.round, rounds: row.roundLimit },
    });
    deps.hub.toUser(row.workspaceId, id, {
      type: "debate.turn_requested",
      debateId: row.id,
      title: row.title,
    });
  }
}

export async function readers(db: Db, row: DebateRow, people: readonly string[]): Promise<Set<string>> {
  if (!people.length) return new Set();
  const inWorkspace = await db
    .select({ id: schema.members.userId })
    .from(schema.members)
    .where(and(eq(schema.members.workspaceId, row.workspaceId), inArray(schema.members.userId, [...people])));
  const out = new Set<string>();
  for (const { id } of inWorkspace) if (await canSeeDebate(db, row, id)) out.add(id);
  return out;
}

export async function pendingOutside(db: Db, row: DebateRow): Promise<string[]> {
  const people = row.pendingSpeakers.filter((s) => s.type === "person").map((s) => s.id);
  const reading = await readers(db, row, people);
  return people.filter((id) => !reading.has(id));
}
