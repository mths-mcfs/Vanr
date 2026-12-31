import { can, type DecisionItem, type DecisionResolution } from "@vanr/contract";
import type { DivergenceSynthesis } from "@vanr/core/debate-protocol";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { type DecisionRow, fromCrossSectorDebate } from "../decisions/projectors";
import { withoutUnreadPages } from "../decisions/query";
import { badRequest, conflict, forbidden, notFound } from "../http";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import { afterSave, changeDebate, lockDebate } from "./crud";
import type { DebateRow, DebateSet, Tx } from "./types";

const { channelMemberships, channels, debates, decisionItems, members, sectorMembers } = schema;
const ACCEPT_CHOICES = new Set(["accept_synthesis", "approve"]);
const REJECT_CHOICES = new Set(["uphold_objection", "reject"]);
type AfterFn = () => Promise<void>;
const alreadyDecided = () => conflict("decision.already_resolved", "Already decided");
const notDone = () => conflict("debate.not_done", "The debate has no verdict yet");
const pendingFirst = sql`case when ${decisionItems.status} = 'pending' then 0 else 1 end`;
const decWhere = (ws: string, debateId: string) =>
  and(
    eq(decisionItems.workspaceId, ws),
    eq(decisionItems.kind, "cross_sector_debate"),
    eq(decisionItems.subjectKind, "debate"),
    eq(decisionItems.subjectId, debateId),
  );
const closeDec = (
  tx: Tx,
  row: { id: string; workspaceId: string },
  fields: Partial<typeof decisionItems.$inferInsert>,
) =>
  tx
    .update(decisionItems)
    .set(fields)
    .where(and(eq(decisionItems.id, row.id), eq(decisionItems.workspaceId, row.workspaceId)))
    .returning();
const saveDebate = async (tx: Tx, id: string, set: DebateSet, at: Date) => {
  const [row] = await tx
    .update(debates)
    .set({ ...set, updatedAt: at })
    .where(eq(debates.id, id))
    .returning();
  if (!row) throw notFound("Debate not found");
  return row;
};

export const isDebateHost = (
  d: Pick<DebateRow, "createdBy" | "requesterUserId" | "leadUserId">,
  me: Pick<WorkspaceMember, "userId" | "role">,
) =>
  (d.createdBy.type === "person" && d.createdBy.id === me.userId) ||
  d.requesterUserId === me.userId ||
  d.leadUserId === me.userId ||
  can(me.role, "configure");

export async function canRatifyDebate(
  tx: Tx,
  me: WorkspaceMember,
  d: Pick<DebateRow, "workspaceId" | "sectorIds" | "createdBy" | "requesterUserId" | "leadUserId">,
): Promise<boolean> {
  if (d.sectorIds.length === 0) return isDebateHost(d, me);
  if (can(me.role, "configure")) return true;
  if (d.sectorIds.length !== 1 || !d.sectorIds[0]) return false;
  const where = and(
    eq(sectorMembers.workspaceId, d.workspaceId),
    eq(sectorMembers.sectorId, d.sectorIds[0]),
    eq(sectorMembers.userId, me.userId),
  );
  const [m] = await tx.select({ role: sectorMembers.role }).from(sectorMembers).where(where).for("share");
  return m?.role === "lead";
}

export async function enqueueDebateRatification(
  tx: Tx,
  debate: DebateRow,
  structured: DivergenceSynthesis,
): Promise<{ decisionId: string; sectorId: string | null } | null> {
  const base = fromCrossSectorDebate({
    subjectKind: "debate",
    workspaceId: debate.workspaceId,
    sectorId: debate.sectorIds.length === 1 ? (debate.sectorIds[0] ?? null) : null,
    debateId: debate.id,
    question: debate.title,
    synthesis: [structured.decision, structured.summary].filter(Boolean).join("\n\n").trim(),
    objection: structured.dissent?.join("; ") ?? "",
    sectors: debate.sectorIds,
  });
  const ch = debate.channelId ? { channelId: debate.channelId } : {};
  const payload = { ...base.payload, requiresHumanRatification: true, ...ch };
  const [row] = await tx
    .insert(decisionItems)
    .values({ id: newId("dec"), ...base, payload })
    .onConflictDoNothing()
    .returning({ id: decisionItems.id, sectorId: decisionItems.sectorId });
  return row ? { decisionId: row.id, sectorId: row.sectorId } : null;
}

export async function syncVetoToDecision(
  tx: Tx,
  d: DebateRow,
  by: string,
  note: string,
  at: Date,
): Promise<{ decisionId: string; sectorId: string | null } | null> {
  const [dec] = await tx
    .select({
      id: decisionItems.id,
      workspaceId: decisionItems.workspaceId,
      sectorId: decisionItems.sectorId,
      status: decisionItems.status,
    })
    .from(decisionItems)
    .where(decWhere(d.workspaceId, d.id))
    .orderBy(pendingFirst, desc(decisionItems.createdAt))
    .limit(1)
    .for("update");
  if (!dec) return null;
  if (dec.status !== "pending") throw alreadyDecided();
  const resolution = { choice: "uphold_objection", note };
  await closeDec(tx, dec, { status: "resolved", resolution, resolvedBy: by, resolvedAt: at, updatedAt: at });
  return { decisionId: dec.id, sectorId: dec.sectorId };
}

export type RatifyInput =
  | { source: "debate"; debateId: string; action: "accept" | "revert" }
  | {
      source: "decision";
      debateId: string;
      decisionId: string;
      outcome: "resolved" | "dismissed";
      choice: string;
      note: string | null;
      expectedUpdatedAt?: string;
      assertLocked?: (locked: DecisionRow, approval: null) => void;
      lockWorkspace?: (tx: Tx) => Promise<void>;
      writeExtras?: (tx: Tx, row: DecisionRow, res: DecisionResolution, at: Date) => Promise<AfterFn[]>;
    };

export async function liveDebateMember(
  tx: Tx,
  me: WorkspaceMember,
  locked: Pick<DebateRow, "workspaceId" | "channelId">,
): Promise<WorkspaceMember> {
  if (locked.workspaceId !== me.workspaceId) throw notFound("Debate not found");
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)))
    .for("share");
  if (!member) throw notFound("Debate not found");
  if (locked.channelId) {
    const [ch] = await tx
      .select({ kind: channels.kind, visibility: channels.visibility })
      .from(channels)
      .where(and(eq(channels.id, locked.channelId), eq(channels.workspaceId, locked.workspaceId)))
      .for("share");
    if (!ch) throw notFound("Debate not found");
    if (!(ch.kind === "channel" && ch.visibility === "public")) {
      const [cm] = await tx
        .select({ memberId: channelMemberships.memberId })
        .from(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, locked.channelId),
            eq(channelMemberships.memberType, "person"),
            eq(channelMemberships.memberId, me.userId),
          ),
        )
        .for("share");
      if (!cm) throw notFound("Debate not found");
    }
  }
  return { ...me, role: member.role };
}

const canVetoDebate = (row: DebateRow, me: WorkspaceMember) =>
  row.speakers.some((s) => s.type === "person" && s.id === me.userId) || isDebateHost(row, me);

export async function vetoDebate(
  deps: AppDeps,
  me: WorkspaceMember,
  debateId: string,
  reason: string,
): Promise<DebateRow> {
  let closed: { decisionId: string; sectorId: string | null } | null = null;
  const saved = await changeDebate(deps, debateId, async (fresh, tx) => {
    const liveMe = await liveDebateMember(tx, me, fresh);
    if (!canVetoDebate(fresh, liveMe))
      throw forbidden("Only who sits at the table or runs the debate can veto");
    if (fresh.status !== "done") throw notDone();
    if (fresh.veto) throw conflict("debate.already_vetoed", "The verdict was already vetoed");
    const now = deps.now();
    const at = now.toISOString();
    closed = await syncVetoToDecision(tx, fresh, liveMe.userId, reason, now);
    return {
      veto: { by: liveMe.userId, reason, at },
      destinations: fresh.destinations.map((d) =>
        d.status === "proposed"
          ? { ...d, status: "refused" as const, decidedBy: liveMe.userId, decidedAt: at }
          : d,
      ),
    };
  });
  if (!saved) throw notFound("Debate not found");
  if (closed) {
    const hit = closed as { decisionId: string; sectorId: string | null };
    await decisionChanged(deps, me.workspaceId, hit).catch((err) =>
      log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: hit.decisionId, err }),
    );
  }
  return saved;
}

export async function ratifyDebateVerdict(
  deps: AppDeps,
  me: WorkspaceMember,
  input: RatifyInput,
): Promise<{ debate: DebateRow; decision: DecisionItem | null; after: AfterFn[] }> {
  const { db } = deps;
  const at = deps.now();
  const atIso = at.toISOString();
  const isDec = input.source === "decision";
  const committed = await db.transaction(async (tx) => {
    if (isDec && input.lockWorkspace) await input.lockWorkspace(tx);
    const locked = await lockDebate(tx, input.debateId);
    if (!locked) throw notFound("Debate not found");
    const liveMe = await liveDebateMember(tx, me, locked);
    if (!(await canRatifyDebate(tx, liveMe, locked)))
      throw forbidden(
        locked.sectorIds.length === 0
          ? "Only who opened the debate or an admin can do that"
          : "Only the sector's leads and workspace admins decide this",
      );
    const scope = isDec
      ? and(eq(decisionItems.id, input.decisionId), eq(decisionItems.workspaceId, me.workspaceId))
      : decWhere(me.workspaceId, locked.id);
    const [dec] = await tx
      .select()
      .from(decisionItems)
      .where(scope)
      .orderBy(pendingFirst, desc(decisionItems.createdAt))
      .limit(1)
      .for("update");
    if (locked.status !== "done") throw notDone();
    if (!isDec && input.action === "revert") {
      if (dec)
        throw conflict(
          "decision.already_resolved",
          "A ratified cross-sector debate verdict cannot be reverted",
        );
      const cur = locked.verdictState;
      if (!cur) throw conflict("debate.verdict_not_accepted", "Accept the verdict before reverting it");
      const vs = { ...cur, state: "reverted" as const, revertedAt: atIso, revertedBy: me.userId };
      const set = cur.state === "accepted" ? { verdictState: vs } : null;
      return {
        debate: set ? await saveDebate(tx, locked.id, set, at) : locked,
        set,
        decision: null,
        liveMe,
        after: [] as AfterFn[],
      };
    }
    const mismatched =
      dec?.kind !== "cross_sector_debate" || dec.subjectKind !== "debate" || dec.subjectId !== locked.id;
    if (isDec && mismatched) throw notFound("Decision not found");
    const accept = !isDec || (input.outcome === "resolved" && ACCEPT_CHOICES.has(input.choice));
    const reject = isDec && (input.outcome === "dismissed" || REJECT_CHOICES.has(input.choice));
    if (!accept && !reject) throw badRequest("Invalid choice for cross-sector debate", { field: "choice" });
    if (isDec && dec?.status !== "pending") throw alreadyDecided();
    if (isDec && dec) {
      if (input.expectedUpdatedAt !== undefined && dec.updatedAt.toISOString() !== input.expectedUpdatedAt)
        throw conflict("decision.stale", "The item changed since you loaded it");
      input.assertLocked?.(dec, null);
    }
    if (locked.veto) throw conflict("debate.vetoed", "The verdict was vetoed");
    if (locked.verdictState?.state === "accepted")
      throw isDec
        ? alreadyDecided()
        : conflict("debate.verdict_already_decided", "The verdict was already accepted");
    if (!isDec && dec && dec.status !== "pending") throw alreadyDecided();
    const fallbackNote =
      isDec && input.outcome === "dismissed" ? "Dismissed in decisions" : "Objection upheld";
    const reason = isDec ? input.note?.trim() || fallbackNote : "";
    const refused = locked.destinations.map((d) =>
      d.status === "proposed"
        ? { ...d, status: "refused" as const, decidedBy: me.userId, decidedAt: atIso }
        : d,
    );
    const set: DebateSet = accept
      ? { verdictState: { state: "accepted", acceptedAt: atIso, endorsedBy: me.userId } }
      : { veto: { by: me.userId, reason, at: atIso }, destinations: refused };
    const debate = await saveDebate(tx, locked.id, set, at);
    const res: DecisionResolution = isDec
      ? { choice: input.choice, note: input.note }
      : { choice: "accept_synthesis", note: null };
    const after = isDec && input.writeExtras && dec ? await input.writeExtras(tx, dec, res, at) : [];
    const fields = {
      status: isDec ? input.outcome : ("resolved" as const),
      resolution: res,
      resolvedBy: me.userId,
      resolvedAt: at,
      updatedAt: at,
    };
    const [decision] = dec ? await closeDec(tx, dec, fields) : [];
    if (isDec && !decision) throw notFound("Decision not found");
    return { debate, set, decision: decision ?? null, liveMe, after };
  });
  if (committed.set) await afterSave(deps, committed.debate, committed.set);
  if (!isDec && committed.decision) {
    const decisionId = committed.decision.id;
    await decisionChanged(deps, me.workspaceId, {
      decisionId,
      sectorId: committed.decision.sectorId,
    }).catch((err) => log.warn("realtime.signal_failed", { type: "decision.updated", decisionId, err }));
  }
  if (!isDec || !committed.decision)
    return { debate: committed.debate, decision: null, after: committed.after };
  const items = await withoutUnreadPages(db, committed.liveMe, [
    { row: committed.decision, approval: null, seesWork: true },
  ]);
  if (!items[0]) throw notFound("Decision not found");
  return { debate: committed.debate, decision: items[0], after: committed.after };
}
