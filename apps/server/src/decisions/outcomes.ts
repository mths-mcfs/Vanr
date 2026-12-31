import type { DecisionItem, DecisionOutcomeRecord, DecisionOutcomeStatus } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { WorkspaceMember } from "../context";
import { canAccessDeskConversationById } from "../desk/access";
import { readablePagesSql } from "../wiki/access";
import { getDecision } from "./query";
import { seesSector } from "./service";

const { domainEvents: events, externalMessages: msgs, knowledgePages: pages, memories, processRuns } = schema;

const PRECEDENT_DETAIL_MAX = 160;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);

function mapDelivery(v: string): DecisionOutcomeStatus {
  if (v === "sent" || v === "delivered" || v === "read" || v === "succeeded") return "succeeded";
  if (v === "failed" || v === "revoked") return "failed";
  if (v === "canceled" || v === "cancelled") return "canceled";
  return v === "ambiguous" ? "ambiguous" : "pending";
}

const mapWiki = (v: string | null | undefined): DecisionOutcomeStatus =>
  v === "failed" ? "failed" : v === "conflicts" || v === "over_budget" ? "pending" : "succeeded";

const mapProcess = (v: string): DecisionOutcomeStatus =>
  v === "succeeded" || v === "failed" || v === "canceled" ? v : "pending";

function formatPrecedent(path: string | null, text: string): string {
  const joined = (path ? `${path}: ${text}` : text).replace(/\s+/g, " ").trim();
  return joined.length > PRECEDENT_DETAIL_MAX ? `${joined.slice(0, PRECEDENT_DETAIL_MAX - 1)}…` : joined;
}

type Stamp = { id: string; createdAt: Date; updatedAt: Date };
type Recorder = (
  effectKind: string,
  status: DecisionOutcomeStatus,
  targetKind?: string | null,
  targetId?: string | null,
  detail?: string | null,
  stamp?: Stamp,
) => DecisionOutcomeRecord;

const recorder =
  (decisionItemId: string, baseTime: string): Recorder =>
  (effectKind, status, targetKind = null, targetId = null, detail = null, stamp) => ({
    id: `outcome:${decisionItemId}:${effectKind}${stamp ? `:${stamp.id}` : ""}`,
    decisionItemId,
    effectKind,
    targetKind,
    targetId,
    status,
    detail,
    createdAt: stamp ? stamp.createdAt.toISOString() : baseTime,
    recordedAt: stamp ? stamp.updatedAt.toISOString() : baseTime,
  });

function relayPayloadStatus(p: Record<string, unknown>): {
  status: DecisionOutcomeStatus;
  detail: string | null;
} {
  if (p.replyStatus === "skipped")
    return { status: "failed", detail: str(p.replySkipReason) ?? "reply_skipped" };
  const raw = str(p.status) ?? str(p.deliveryStatus);
  if (raw)
    return {
      status: mapDelivery(raw),
      detail: str(p.detail) ?? str(p.error) ?? str(p.replySkipReason) ?? raw,
    };
  if (p.replyStatus === "enqueued") return { status: "pending", detail: "enqueued" };
  if (p.resumeStatus === "resumed") return { status: "succeeded", detail: "ai_resumed" };
  if (p.resumeStatus === "blocked")
    return { status: "canceled", detail: str(p.resumeBlockReason) ?? "resume_blocked" };
  return { status: "succeeded", detail: null };
}

async function resolveDeskOutcome(
  db: Db,
  me: WorkspaceMember,
  item: DecisionItem,
  rec: Recorder,
): Promise<DecisionOutcomeRecord | null> {
  const [resolved] = await db
    .select({ status: events.status })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, me.workspaceId),
        eq(events.type, "desk.decision_resolved"),
        eq(events.dedupeKey, `desk_decision_resolved:${item.id}`),
      ),
    )
    .limit(1);
  const [relay] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.workspaceId, me.workspaceId),
        eq(events.type, "desk.decision_relay_applied"),
        or(eq(events.subjectId, item.id), sql`${events.payload}->>'decisionId' = ${item.id}`),
      ),
    )
    .orderBy(desc(events.occurredAt), desc(events.createdAt), desc(events.id))
    .limit(1);

  const hasReply = Boolean(item.resolution?.deskActions?.replyCustomer?.text?.trim());
  const hasResume = item.resolution?.deskActions?.resumeAi === true;
  if (!relay && !hasReply && !hasResume) return null;

  const fallbackConvId = item.subjectKind === "desk_conversation" ? item.subjectId : null;
  const conversationId = str(relay?.payload.conversationId) ?? fallbackConvId;
  const allowed = conversationId
    ? await canAccessDeskConversationById(db, me.workspaceId, me.userId, conversationId)
    : false;
  const targetKind = allowed ? "desk_conversation" : null;
  const targetId = allowed ? conversationId : null;

  if (!relay) {
    const resumeOnly = !hasReply && hasResume;
    const effectKind = resumeOnly ? "desk_resume" : "desk_reply";
    if (resolved?.status === "delivered" || resolved?.status === "dead") {
      const detail = allowed ? (resumeOnly ? "resume_blocked" : "reply_skipped") : null;
      return rec(effectKind, "failed", targetKind, targetId, detail);
    }
    return {
      ...rec(effectKind, "pending", targetKind, targetId),
      id: `outcome:${item.id}:${effectKind}:pending`,
    };
  }

  const messageId = str(relay.payload.messageId);
  const resumeOnly =
    (relay.payload.replyStatus === undefined || relay.payload.replyStatus === "none") &&
    !messageId &&
    !hasReply &&
    relay.payload.resumeStatus !== undefined &&
    relay.payload.resumeStatus !== "none";
  const effectKind = resumeOnly ? "desk_resume" : "desk_reply";
  const [msg] = messageId
    ? await db
        .select({ status: msgs.deliveryStatus, error: msgs.deliveryError })
        .from(msgs)
        .where(and(eq(msgs.workspaceId, me.workspaceId), eq(msgs.id, messageId)))
        .limit(1)
    : [];
  const { status, detail } = msg
    ? { status: mapDelivery(msg.status), detail: msg.error ?? msg.status }
    : relayPayloadStatus(relay.payload);
  if (!allowed) return rec(effectKind, status);
  return rec(effectKind, status, targetKind, targetId, detail, {
    id: relay.id,
    createdAt: relay.createdAt,
    updatedAt: relay.deliveredAt ?? relay.occurredAt,
  });
}

export async function listDecisionOutcomes(
  db: Db,
  me: WorkspaceMember,
  decisionId: string,
): Promise<DecisionOutcomeRecord[]> {
  const item = await getDecision(db, me, decisionId);
  const rec = recorder(item.id, item.resolvedAt ?? item.updatedAt);
  const out: DecisionOutcomeRecord[] = [];

  const wikiPageId = str(item.resolution?.wikiPageId);
  if (wikiPageId) {
    const status = mapWiki(item.resolution?.wikiPromotion);
    const [page] = await db
      .select({
        id: pages.id,
        title: pages.title,
        docStatus: pages.docStatus,
        createdAt: pages.createdAt,
        updatedAt: pages.updatedAt,
      })
      .from(pages)
      .where(
        and(
          eq(pages.workspaceId, me.workspaceId),
          eq(pages.id, wikiPageId),
          isNull(pages.deletedAt),
          readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId }),
        ),
      )
      .limit(1);
    const live = page?.docStatus === "official" ? "succeeded" : status;
    out.push(
      page
        ? rec("wiki_write", live, "wiki_page", page.id, `${page.title} (${page.docStatus})`, page)
        : rec("wiki_write", status),
    );
  }

  const precedentId = str(item.resolution?.precedentId);
  if (precedentId) {
    const [mem] = await db
      .select({
        id: memories.id,
        sectorId: memories.sectorId,
        path: memories.path,
        text: memories.text,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
      })
      .from(memories)
      .where(and(eq(memories.workspaceId, me.workspaceId), eq(memories.id, precedentId)))
      .limit(1);
    const visible = mem ? mem.sectorId === null || (await seesSector(db, me, mem.sectorId)) : false;
    out.push(
      mem && visible
        ? rec("precedent_write", "succeeded", "precedent", mem.id, formatPrecedent(mem.path, mem.text), mem)
        : rec("precedent_write", mem ? "succeeded" : "failed", "precedent"),
    );
  }

  const deskOutcome = await resolveDeskOutcome(db, me, item, rec);
  if (deskOutcome) out.push(deskOutcome);

  if (item.processRunId !== null) {
    const [run] = await db
      .select({
        id: processRuns.id,
        processId: processRuns.processId,
        status: processRuns.status,
        error: processRuns.error,
        errorCode: processRuns.errorCode,
        createdAt: processRuns.createdAt,
        updatedAt: processRuns.updatedAt,
        finishedAt: processRuns.finishedAt,
      })
      .from(processRuns)
      .where(and(eq(processRuns.workspaceId, me.workspaceId), eq(processRuns.id, item.processRunId)))
      .limit(1);
    if (run) {
      const err = run.errorCode ?? run.error;
      const detail = run.status === "failed" && err ? `${run.processId} (${err})` : run.processId;
      out.push(
        rec("process_resume", mapProcess(run.status), "process_run", run.id, detail, {
          id: run.id,
          createdAt: run.createdAt,
          updatedAt: run.finishedAt ?? run.updatedAt,
        }),
      );
    }
  }

  return out;
}
