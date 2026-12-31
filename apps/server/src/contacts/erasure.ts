import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, ne, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { lockWorkspaceKeyShare } from "../desk/access";
import { forbidden, notFound } from "../http";
import { deskAttachmentBlobKey } from "../integrations/desk-inbound-media-helpers";
import { log } from "../logger";

const {
  decisionItems,
  deskContactIdentities: identitiesTbl,
  deskContactMerges: mergesTbl,
  deskContacts: contactsTbl,
  deskFacts,
  deskIntents,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalConversations: convsTbl,
  externalMessages: msgsTbl,
  knowledgePages: pagesTbl,
  members,
  pageRevisions,
} = schema;

const MARKER = "[erased:lgpd]";
const ERASURE_EVENT = "desk.lgpd_erasure_completed";
const MIN_IDENTITY_LENGTH = 3;

type ErasureDeps = Pick<AppDeps, "db" | "blobs" | "now">;
type ErasureScope = "conversation" | "contact";

export interface DeskLgpdErasureReport {
  scope: ErasureScope;
  targetId: string;
  conversationsDeleted: number;
  messagesDeleted: number;
  attachmentsRemoved: number;
  factsDeleted: number;
  turnsDeleted: number;
  turnAttemptsDeleted: number;
  intentsDeleted: number;
  identitiesDeleted: number;
  decisionsRedacted: number;
  eventsRedacted: number;
  flaggedWikiPageIds: string[];
  auditEventId: string;
}

interface ErasureContext {
  workspaceId: string;
  userId: string;
  scope: ErasureScope;
  targetId: string;
  now: Date;
}

interface ErasedReferences {
  ids: string[];
  identityValues: string[];
}

interface CommittedErasure {
  report: Omit<DeskLgpdErasureReport, "attachmentsRemoved">;
  blobKeys: string[];
}

const textArray = (values: readonly string[]): SQL =>
  sql`jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb)`;

const mentionsId = (column: SQLWrapper, ids: readonly string[]): SQL =>
  sql`exists (
    select 1 from ${textArray(ids)} as ref(value)
    where strpos(${column}::text, ref.value) > 0
      and ${column}::text ~ (regexp_replace(ref.value, '([.^$*+?()[{\\|])', E'\\\\\\1', 'g') || '([^A-Za-z0-9_-]|$)')
  )`;

const holdsIdentity = (payload: SQLWrapper, values: readonly string[]): SQL =>
  sql`exists (
    select 1 from ${textArray(values)} as ref(value)
    where jsonb_path_exists(${payload}, '$.** ? (@ == $value)', jsonb_build_object('value', ref.value))
  )`;

async function lockConfigureMember(tx: Db, me: WorkspaceMember): Promise<void> {
  await lockWorkspaceKeyShare(tx, me.workspaceId);
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)))
    .for("share");
  if (!member || !can(member.role, "configure")) throw forbidden();
}

function attachmentBlobKeys(
  workspaceId: string,
  messages: readonly Pick<typeof msgsTbl.$inferSelect, "id" | "attachmentsJson">[],
): string[] {
  const keys = new Set<string>();
  for (const message of messages) {
    for (const [index, attachment] of message.attachmentsJson.entries()) {
      if (!attachment.storedBlobToken && attachment.mediaStatus !== "ready") continue;
      try {
        keys.add(deskAttachmentBlobKey(workspaceId, message.id, index, attachment));
      } catch (err) {
        log.warn("desk.lgpd_blob_key_invalid", { messageId: message.id, index, err });
      }
    }
  }
  return [...keys];
}

async function deleteConversations(tx: Db, workspaceId: string, conversationIds: string[]) {
  if (conversationIds.length === 0) {
    return {
      blobKeys: [],
      intentIds: [],
      counts: {
        conversationsDeleted: 0,
        messagesDeleted: 0,
        factsDeleted: 0,
        turnsDeleted: 0,
        turnAttemptsDeleted: 0,
        intentsDeleted: 0,
      },
    };
  }
  const messages = await tx
    .select({ id: msgsTbl.id, attachmentsJson: msgsTbl.attachmentsJson })
    .from(msgsTbl)
    .where(and(eq(msgsTbl.workspaceId, workspaceId), inArray(msgsTbl.conversationId, conversationIds)));
  const turns = await tx
    .select({ id: deskTurns.id })
    .from(deskTurns)
    .where(and(eq(deskTurns.workspaceId, workspaceId), inArray(deskTurns.conversationId, conversationIds)));
  const turnIds = turns.map((turn) => turn.id);

  const facts = await tx
    .delete(deskFacts)
    .where(and(eq(deskFacts.workspaceId, workspaceId), inArray(deskFacts.conversationId, conversationIds)))
    .returning({ id: deskFacts.id });
  const attempts = await tx
    .delete(deskTurnAttempts)
    .where(and(eq(deskTurnAttempts.workspaceId, workspaceId), inArray(deskTurnAttempts.turnId, turnIds)))
    .returning({ id: deskTurnAttempts.id });
  const deletedTurns = await tx
    .delete(deskTurns)
    .where(and(eq(deskTurns.workspaceId, workspaceId), inArray(deskTurns.conversationId, conversationIds)))
    .returning({ id: deskTurns.id });
  const intents = await tx
    .delete(deskIntents)
    .where(
      and(eq(deskIntents.workspaceId, workspaceId), inArray(deskIntents.conversationId, conversationIds)),
    )
    .returning({ id: deskIntents.id });
  const deletedMessages = await tx
    .delete(msgsTbl)
    .where(and(eq(msgsTbl.workspaceId, workspaceId), inArray(msgsTbl.conversationId, conversationIds)))
    .returning({ id: msgsTbl.id });
  const conversations = await tx
    .delete(convsTbl)
    .where(and(eq(convsTbl.workspaceId, workspaceId), inArray(convsTbl.id, conversationIds)))
    .returning({ id: convsTbl.id });

  return {
    blobKeys: attachmentBlobKeys(workspaceId, messages),
    intentIds: intents.map((intent) => intent.id),
    counts: {
      conversationsDeleted: conversations.length,
      messagesDeleted: deletedMessages.length,
      factsDeleted: facts.length,
      turnsDeleted: deletedTurns.length,
      turnAttemptsDeleted: attempts.length,
      intentsDeleted: intents.length,
    },
  };
}

function redactResolution(resolution: T.DecisionResolution | null): T.DecisionResolution | null {
  if (!resolution) return null;
  const { choice, note, deskActions, precedentId, wikiPageId, wikiPromotion } = resolution;
  return {
    choice: choice === "approve" || choice === "reject" ? choice : MARKER,
    note: note === null ? null : MARKER,
    ...(precedentId ? { precedentId } : {}),
    ...(wikiPageId ? { wikiPageId } : {}),
    ...(wikiPromotion ? { wikiPromotion } : {}),
    ...(deskActions
      ? {
          deskActions: {
            replyCustomer: deskActions.replyCustomer ? { text: MARKER } : null,
            ...(deskActions.knowledgeAction ? { knowledgeAction: deskActions.knowledgeAction } : {}),
            resumeAi: deskActions.resumeAi === true,
            ...(deskActions.overrideOperatorPause === true ? { overrideOperatorPause: true } : {}),
          },
        }
      : {}),
  };
}

const redactedPayload = (ctx: ErasureContext) => ({
  redacted: true,
  marker: MARKER,
  redactedAt: ctx.now.toISOString(),
  scope: ctx.scope,
  targetId: ctx.targetId,
});

async function redactDecisions(tx: Db, ctx: ErasureContext, refs: ErasedReferences): Promise<number> {
  const rows = await tx
    .select({
      id: decisionItems.id,
      payload: decisionItems.payload,
      resolution: decisionItems.resolution,
    })
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, ctx.workspaceId),
        or(
          inArray(decisionItems.subjectId, refs.ids),
          mentionsId(decisionItems.dedupeKey, refs.ids),
          mentionsId(decisionItems.payload, refs.ids),
          and(
            eq(decisionItems.subjectKind, "desk_conversation"),
            holdsIdentity(decisionItems.payload, refs.identityValues),
          ),
        ),
      ),
    )
    .orderBy(asc(decisionItems.id))
    .for("update");
  for (const row of rows) {
    const { bridgeId, sectorId } = row.payload;
    await tx
      .update(decisionItems)
      .set({
        title: MARKER,
        summary: MARKER,
        payload: {
          ...redactedPayload(ctx),
          ...(bridgeId ? { bridgeId } : {}),
          ...(sectorId ? { sectorId } : {}),
        },
        resolution: redactResolution(row.resolution),
        updatedAt: ctx.now,
      })
      .where(and(eq(decisionItems.workspaceId, ctx.workspaceId), eq(decisionItems.id, row.id)));
  }
  return rows.length;
}

async function redactEvents(tx: Db, ctx: ErasureContext, refs: ErasedReferences): Promise<number> {
  const rows = await tx
    .update(domainEvents)
    .set({ payload: redactedPayload(ctx) })
    .where(
      and(
        eq(domainEvents.workspaceId, ctx.workspaceId),
        ne(domainEvents.type, ERASURE_EVENT),
        or(
          inArray(domainEvents.subjectId, refs.ids),
          mentionsId(domainEvents.payload, refs.ids),
          and(
            sql`${domainEvents.type} like 'desk.%'`,
            holdsIdentity(domainEvents.payload, refs.identityValues),
          ),
        ),
      ),
    )
    .returning({ id: domainEvents.id });
  return rows.length;
}

async function findDerivedWikiPages(tx: Db, workspaceId: string, ids: string[]): Promise<string[]> {
  const rows = await tx
    .select({ id: pagesTbl.id })
    .from(pagesTbl)
    .where(
      and(
        eq(pagesTbl.workspaceId, workspaceId),
        isNull(pagesTbl.deletedAt),
        or(
          mentionsId(pagesTbl.props, ids),
          and(
            eq(pagesTbl.untrusted, true),
            or(mentionsId(pagesTbl.untrustedReason, ids), mentionsId(pagesTbl.body, ids)),
          ),
          sql`exists (
            select 1 from ${pageRevisions}
            where ${pageRevisions.pageId} = ${pagesTbl.id}
              and (
                ${mentionsId(pageRevisions.promotionMeta, ids)}
                or ${mentionsId(pageRevisions.props, ids)}
                or ${mentionsId(pageRevisions.note, ids)}
              )
          )`,
        ),
      ),
    );
  return rows.map((row) => row.id).sort();
}

async function eraseReferences(
  tx: Db,
  ctx: ErasureContext,
  conversationIds: string[],
  identities: { deleted: number; values: string[] },
  extraRefIds: readonly string[] = [],
): Promise<CommittedErasure> {
  const { blobKeys, intentIds, counts } = await deleteConversations(tx, ctx.workspaceId, conversationIds);
  const refs: ErasedReferences = {
    ids: [...new Set([ctx.targetId, ...extraRefIds, ...conversationIds, ...intentIds])],
    identityValues: identities.values,
  };
  const summary = {
    scope: ctx.scope,
    targetId: ctx.targetId,
    ...counts,
    identitiesDeleted: identities.deleted,
    decisionsRedacted: await redactDecisions(tx, ctx, refs),
    eventsRedacted: await redactEvents(tx, ctx, refs),
    flaggedWikiPageIds: await findDerivedWikiPages(tx, ctx.workspaceId, refs.ids),
  };
  const auditEventId = newId("evt");
  await tx.insert(domainEvents).values({
    id: auditEventId,
    workspaceId: ctx.workspaceId,
    sectorId: null,
    type: ERASURE_EVENT,
    subjectKind: ctx.scope === "contact" ? "desk_contact" : "desk_conversation",
    subjectId: ctx.targetId,
    actor: { type: "person", id: ctx.userId },
    untrusted: false,
    source: "desk:lgpd",
    payload: {
      ...summary,
      erasedAt: ctx.now.toISOString(),
      erasedByUserId: ctx.userId,
      attachmentsScheduledForRemoval: blobKeys.length,
    },
    occurredAt: ctx.now,
  });
  return { report: { ...summary, auditEventId }, blobKeys };
}

async function eraseContactRecord(
  tx: Db,
  ctx: ErasureContext,
  contactIds: readonly string[],
): Promise<{ deleted: number; values: string[] }> {
  const identities = await tx
    .delete(identitiesTbl)
    .where(and(eq(identitiesTbl.workspaceId, ctx.workspaceId), inArray(identitiesTbl.contactId, contactIds)))
    .returning({ value: identitiesTbl.identityValue, raw: identitiesTbl.rawValue });
  await tx
    .update(mergesTbl)
    .set({
      status: sql`case when ${mergesTbl.status} = 'suggested' then 'dismissed' else ${mergesTbl.status} end`,
      reason: MARKER,
      matchKey: null,
      updatedAt: ctx.now,
    })
    .where(
      and(
        eq(mergesTbl.workspaceId, ctx.workspaceId),
        or(inArray(mergesTbl.sourceContactId, contactIds), inArray(mergesTbl.targetContactId, contactIds)),
      ),
    );
  await tx
    .update(contactsTbl)
    .set({ displayName: null, notes: null, baseRowId: null, erasedAt: ctx.now, updatedAt: ctx.now })
    .where(and(eq(contactsTbl.workspaceId, ctx.workspaceId), inArray(contactsTbl.id, contactIds)));
  const values = identities.flatMap(({ value, raw }) => [value, raw]);
  return {
    deleted: identities.length,
    values: [...new Set(values)].filter((value) => value.length >= MIN_IDENTITY_LENGTH),
  };
}

async function removeBlobs(blobs: AppDeps["blobs"], keys: readonly string[]): Promise<number> {
  let removed = 0;
  for (const key of keys) {
    try {
      const existed = (await blobs.open(key)) !== null;
      await blobs.delete(key);
      if (existed) removed++;
    } catch (err) {
      log.warn("desk.lgpd_blob_delete_failed", { key, err });
    }
  }
  return removed;
}

async function runErasure(
  deps: ErasureDeps,
  me: WorkspaceMember,
  scope: ErasureScope,
  targetId: string,
  erase: (tx: Db, ctx: ErasureContext) => Promise<CommittedErasure>,
): Promise<DeskLgpdErasureReport> {
  if (!can(me.role, "configure")) throw forbidden();
  const ctx: ErasureContext = {
    workspaceId: me.workspaceId,
    userId: me.userId,
    scope,
    targetId,
    now: deps.now(),
  };
  const { report, blobKeys } = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockConfigureMember(tx, me);
    return erase(tx, ctx);
  });
  return { ...report, attachmentsRemoved: await removeBlobs(deps.blobs, blobKeys) };
}

export async function eraseDeskConversation(
  deps: ErasureDeps,
  me: WorkspaceMember,
  conversationId: string,
): Promise<DeskLgpdErasureReport> {
  return runErasure(deps, me, "conversation", conversationId, async (tx, ctx) => {
    const [conversation] = await tx
      .select({ id: convsTbl.id })
      .from(convsTbl)
      .where(and(eq(convsTbl.workspaceId, ctx.workspaceId), eq(convsTbl.id, conversationId)))
      .for("update");
    if (!conversation) throw notFound("Conversation not found");
    return eraseReferences(tx, ctx, [conversation.id], { deleted: 0, values: [] });
  });
}

export async function eraseDeskContact(
  deps: ErasureDeps,
  me: WorkspaceMember,
  contactId: string,
): Promise<DeskLgpdErasureReport> {
  return runErasure(deps, me, "contact", contactId, async (tx, ctx) => {
    const mergedSources = await tx
      .select({ id: contactsTbl.id })
      .from(contactsTbl)
      .where(
        and(eq(contactsTbl.workspaceId, ctx.workspaceId), eq(contactsTbl.mergedIntoContactId, contactId)),
      );
    const allContactIds = [...new Set([contactId, ...mergedSources.map((row) => row.id)])].sort();
    const lockedContacts = await tx
      .select({ id: contactsTbl.id, erasedAt: contactsTbl.erasedAt })
      .from(contactsTbl)
      .where(and(eq(contactsTbl.workspaceId, ctx.workspaceId), inArray(contactsTbl.id, allContactIds)))
      .orderBy(asc(contactsTbl.id))
      .for("update");
    const target = lockedContacts.find((row) => row.id === contactId);
    if (!target || target.erasedAt !== null) throw notFound("Contact not found");
    const lockedIds = lockedContacts.map((row) => row.id);
    const conversations = await tx
      .select({ id: convsTbl.id })
      .from(convsTbl)
      .where(and(eq(convsTbl.workspaceId, ctx.workspaceId), inArray(convsTbl.contactId, lockedIds)))
      .orderBy(asc(convsTbl.id))
      .for("update");
    const identities = await eraseContactRecord(tx, ctx, lockedIds);
    return eraseReferences(
      tx,
      ctx,
      conversations.map((conversation) => conversation.id),
      identities,
      lockedIds,
    );
  });
}
