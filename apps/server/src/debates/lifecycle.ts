import type { ActorRef, DebateCalibration, DebateRole, DebateSpeaker, DebateStyle } from "@vanr/contract";
import {
  answerKey,
  assignPseudonyms,
  calibrationTable,
  seededRng,
  shuffled,
  votesInMajority,
} from "@vanr/core/debate-protocol";
import { schema } from "@vanr/engine/db";
import { newId, randomId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agentBudgetScope, principalOf } from "../agents";
import type { AppDeps } from "../context";
import { canUseDurable } from "../durable";
import { reindex } from "../search-index";
import { dropOutside } from "./crud";
import {
  type DebateRow,
  MAX_ROUNDS,
  modelSeat,
  postRole,
  roundSpeakers,
  same,
  speakerKey,
  synthesisOf,
  type Tx,
} from "./types";
import { callPeople, debateById, publishDebate } from "./visibility";
import { scheduleAdvance } from "./workflow";

const { debates, debatePosts, agents } = schema;

export async function releaseSeats(
  deps: AppDeps,
  input: { workspaceId: string; userId: string; channelIds?: readonly string[] },
): Promise<void> {
  const rows = await deps.db
    .select()
    .from(debates)
    .where(
      and(
        eq(debates.workspaceId, input.workspaceId),
        eq(debates.status, "open"),
        input.channelIds ? inArray(debates.channelId, [...input.channelIds]) : undefined,
        sql`${debates.pendingSpeakers} @> ${JSON.stringify([{ type: "person", id: input.userId }])}::jsonb`,
      ),
    );
  for (const row of rows) if (await dropOutside(deps, row)) scheduleAdvance(deps, row.id);
}

interface NewDebate {
  id?: string;
  workspaceId: string;
  title: string;
  goal: string;
  agentIds: string[];
  sectorIds?: string[];
  leadAgentId?: string | null;
  userIds?: string[];
  speakers?: DebateSpeaker[];
  roundLimit?: number;
  format?: "decision" | "plan";
  deadline?: string;
  options?: string[];
  spendCapPercent?: number;
  style?: DebateStyle;
  roles?: { speaker: DebateSpeaker; role: DebateRole }[];
  calibration?: Record<string, DebateCalibration>;
  createdBy: ActorRef;
  requesterUserId: string | null;
  channelId?: string | null;
  origin: Record<string, unknown> | null;
  deferAdvance?: boolean;
}

export const CALIBRATION_DEBATES = 200;

export async function historyCalibration(
  deps: AppDeps,
  debate: { workspaceId: string; channelId: string | null },
  agentIds: readonly string[],
): Promise<Record<string, DebateCalibration>> {
  if (!agentIds.length) return {};
  const { channels } = schema;
  const publicChannels = deps.db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, debate.workspaceId),
        eq(channels.kind, "channel"),
        eq(channels.visibility, "public"),
      ),
    );
  const rows = await deps.db
    .select()
    .from(debates)
    .where(
      and(
        eq(debates.workspaceId, debate.workspaceId),
        eq(debates.status, "done"),
        isNull(debates.veto),
        sql`jsonb_array_length(${debates.options}) > 0`,
        sql`${debates.verdictState}->>'state' = 'accepted'`,
        or(
          isNull(debates.channelId),
          inArray(debates.channelId, publicChannels),
          debate.channelId ? eq(debates.channelId, debate.channelId) : undefined,
        ),
      ),
    )
    .orderBy(sql`${debates.updatedAt} desc`)
    .limit(CALIBRATION_DEBATES);
  if (!rows.length) return {};
  const posts = await deps.db
    .select()
    .from(debatePosts)
    .where(
      and(
        inArray(
          debatePosts.debateId,
          rows.map((r) => r.id),
        ),
        eq(debatePosts.kind, "turn"),
      ),
    );
  const history = new Map<string, { confidence: number | null; correct: boolean }[]>();
  for (const r of rows) {
    const decision = synthesisOf(r)?.structured.decision;
    if (!decision) continue;
    const right = answerKey(decision, r.options);
    const mine = posts.filter(
      (p) =>
        p.debateId === r.id &&
        p.author.type === "agent" &&
        agentIds.includes(p.author.id) &&
        p.claimData?.key &&
        votesInMajority(postRole(p, r)),
    );
    const last = Math.max(-1, ...mine.map((p) => p.round));
    for (const p of mine.filter((x) => x.round === last)) {
      const list = history.get(p.author.id) ?? [];
      list.push({ confidence: p.claimData?.confidence ?? null, correct: p.claimData?.key === right });
      history.set(p.author.id, list);
    }
  }
  return Object.fromEntries([...history.entries()].map(([id, h]) => [id, calibrationTable(h)]));
}

async function debateCap(
  deps: AppDeps,
  workspaceId: string,
  table: { agentIds: string[]; sectorIds: string[] },
  pct: number,
): Promise<number | null> {
  const agentRows = table.agentIds.length
    ? await deps.db
        .select()
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, table.agentIds)))
    : [];
  const sectorRows = table.sectorIds.length
    ? await deps.db
        .select({ cap: schema.sectors.budgetPerMonthUsd })
        .from(schema.sectors)
        .where(and(eq(schema.sectors.workspaceId, workspaceId), inArray(schema.sectors.id, table.sectorIds)))
    : [];
  const limits = [
    ...(await Promise.all(agentRows.map(async (a) => (await agentBudgetScope(deps.db, a)).limitUsd))),
    ...sectorRows.flatMap((s) => (s.cap === null ? [] : [s.cap])),
  ];
  if (!limits.length) return null;
  return Math.round(Math.min(...limits) * (pct / 100) * 1_000_000) / 1_000_000;
}

export const defaultRoundLimit = (deps: AppDeps) => (deps.config.debate.defaultMode === "vote" ? 0 : 1);

export async function openDebate(deps: AppDeps, input: NewDebate): Promise<DebateRow> {
  const agentIds = [...new Set(input.agentIds)];
  const seats: DebateSpeaker[] = [
    ...agentIds.map((id) => ({ type: "agent" as const, id })),
    ...(input.sectorIds ?? []).map((id) => ({ type: "sector" as const, id })),
  ];
  const speakers: DebateSpeaker[] = (input.speakers?.length ? input.speakers : seats).filter(
    (s, i, all) => all.findIndex((x) => same(x, s)) === i,
  );
  const speakerPeople = speakers.filter((s) => s.type === "person").map((s) => s.id);
  const speakerAgents = speakers.filter((s) => s.type === "agent").map((s) => s.id);
  const tableAgents = [...new Set([...agentIds, ...speakerAgents])];
  const sectorIds = [
    ...new Set([...(input.sectorIds ?? []), ...speakers.filter((s) => s.type === "sector").map((s) => s.id)]),
  ];
  const principal =
    sectorIds.length > 0 && agentIds.length === 0 && !input.leadAgentId
      ? await principalOf(deps.db, input.workspaceId)
      : null;
  const leadAgentId = input.leadAgentId ?? agentIds[0] ?? principal?.id ?? null;
  const roles: Record<string, DebateRole> = {};
  for (const { speaker, role } of input.roles ?? []) {
    if (role === "debater" || !speakers.some((s) => same(s, speaker))) continue;
    if (role === "checker" && !modelSeat(speaker)) continue;
    roles[speakerKey(speaker)] = role;
  }
  const style = input.style ?? "standard";
  const calibration =
    style === "calibrated"
      ? (input.calibration ??
        (await historyCalibration(
          deps,
          { workspaceId: input.workspaceId, channelId: input.channelId ?? null },
          tableAgents,
        )))
      : null;
  const at = deps.now();
  const spendCapPercent = input.spendCapPercent ?? deps.config.debate.spendCapPercent;
  const [row] = await deps.db
    .insert(debates)
    .values({
      id: input.id ?? newId("deb"),
      workspaceId: input.workspaceId,
      title: input.title,
      goal: input.goal,
      status: "open",
      phase: "debating",
      round: 0,
      roundLimit: Math.min(MAX_ROUNDS, Math.max(0, input.roundLimit ?? defaultRoundLimit(deps))),
      format: input.format ?? "decision",
      deadline: input.deadline ? new Date(input.deadline) : null,
      createdBy: input.createdBy,
      requesterUserId: input.requesterUserId,
      leadUserId: input.requesterUserId,
      agentIds,
      sectorIds,
      userIds: [...new Set([...(input.userIds ?? []), ...speakerPeople])],
      speakers,
      leadAgentId,
      pendingSpeakers: roundSpeakers({ speakers, roles }),
      style,
      roles,
      calibration,
      channelId: input.channelId ?? null,
      origin: input.origin,
      options: [...new Set((input.options ?? []).map((o) => o.trim()).filter(Boolean))],
      pseudonyms: assignPseudonyms([...tableAgents, ...sectorIds], seededRng(randomId())),
      spendCapPercent,
      spendCapUsd: await debateCap(
        deps,
        input.workspaceId,
        { agentIds: [...new Set([...tableAgents, ...(leadAgentId ? [leadAgentId] : [])])], sectorIds },
        spendCapPercent,
      ),
      durableStartIntentAt: canUseDurable(deps) ? at : null,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing({ target: debates.id })
    .returning();
  if (!row) {
    if (!input.id) throw new Error("debate insert failed");
    const existing = await debateById(deps.db, input.workspaceId, input.id);
    await reindex(deps, { kind: "debate", id: existing.id });
    if (!input.deferAdvance) scheduleAdvance(deps, existing.id);
    return existing;
  }
  await reindex(deps, { kind: "debate", id: row.id });
  await publishDebate(deps, row);
  if (
    input.requesterUserId &&
    !(input.createdBy.type === "person" && input.createdBy.id === input.requesterUserId)
  ) {
    deps.hub.toUser(row.workspaceId, input.requesterUserId, {
      type: "debate.requested",
      debateId: row.id,
      title: row.title,
    });
  }
  await callPeople(deps, row);
  if (!input.deferAdvance) scheduleAdvance(deps, row.id);
  return row;
}

export function recastPseudonyms(
  pseudonyms: Record<string, string>,
  agentIds: readonly string[],
  shown: Iterable<string>,
): Record<string, string> {
  const unique = [...new Set(agentIds)];
  const same = unique.length === Object.keys(pseudonyms).length && unique.every((id) => pseudonyms[id]);
  if (same) return pseudonyms;
  const used = new Set([...shown, ...Object.values(pseudonyms)]);
  const labels: string[] = [];
  for (let i = 0; labels.length < unique.length; i++) {
    const label =
      i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(65 + (i % 26))}${Math.floor(i / 26) + 1}`;
    if (!used.has(label)) labels.push(label);
  }
  const pool = shuffled(labels, seededRng(randomId()));
  return Object.fromEntries(unique.map((id, i) => [id, pool[i] as string]));
}

export async function freezePseudonyms(tx: Tx, row: Pick<DebateRow, "id" | "pseudonyms">): Promise<string[]> {
  const map = JSON.stringify(row.pseudonyms);
  await tx.execute(sql`
    update ${debatePosts}
    set meta = ${debatePosts.meta} || jsonb_build_object('pseudonym', ${map}::jsonb ->> (${debatePosts.author} ->> 'id'))
    where ${debatePosts.debateId} = ${row.id}
      and ${debatePosts.author} ->> 'type' in ('agent', 'sector')
      and not (${debatePosts.meta} ? 'pseudonym')
      and ${map}::jsonb ? (${debatePosts.author} ->> 'id')`);
  const shown = await tx
    .selectDistinct({ label: sql<string | null>`${debatePosts.meta} ->> 'pseudonym'` })
    .from(debatePosts)
    .where(eq(debatePosts.debateId, row.id));
  return shown.flatMap((r) => (r.label ? [r.label] : []));
}
