import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { lockWorkspaceKeyShare } from "../desk/access";
import { conflict, forbidden, notFound } from "../http";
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
const MAX_CLOSURE_ATTEMPTS = 3;
const PRESERVED_EVENT_KEYS = [
  "decisionId",
  "bridgeId",
  "sectorId",
  "destinationEpoch",
  "sourceEventId",
  "replyStatus",
  "replySkipReason",
  "resumeStatus",
  "resumeBlockReason",
  "skipReason",
  "messageId",
] as const;

class RetryClosureError extends Error {}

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
    where (
      ${payload}->>'contactHandle' = ref.value
      or ${payload}->>'contactEmail' = ref.value
      or ${payload}->>'contactPhone' = ref.value
      or ${payload}->>'customerEmail' = ref.value
      or ${payload}->>'customerPhone' = ref.value
      or ${payload}->>'senderId' = ref.value
      or ${payload}->>'from' = ref.value
      or ${payload}->>'email' = ref.value
      or ${payload}->>'phone' = ref.value
      or ${payload}->>'target' = ref.value
      or ${payload}->>'recipient' = ref.value
      or ${payload}->>'contactName' = ref.value
      or ${payload}->>'senderName' = ref.value
      or ${payload}->'contact'->>'handle' = ref.value
      or ${payload}->'contact'->>'email' = ref.value
      or ${payload}->'contact'->>'phone' = ref.value
      or ${payload}->'contact'->>'name' = ref.value
    )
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
  const deletedMessageDelivery = new Map<string, { deliveryStatus: string }>();
  if (conversationIds.length === 0) {
    return {
      blobKeys: [],
      deletedMessageDelivery,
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
    .returning({
      id: msgsTbl.id,
      attachmentsJson: msgsTbl.attachmentsJson,
      deliveryStatus: msgsTbl.deliveryStatus,
    });
  for (const msg of deletedMessages) {
    deletedMessageDelivery.set(msg.id, { deliveryStatus: msg.deliveryStatus });
  }
  const conversations = await tx
    .delete(convsTbl)
    .where(and(eq(convsTbl.workspaceId, workspaceId), inArray(convsTbl.id, conversationIds)))
    .returning({ id: convsTbl.id });

  return {
    blobKeys: attachmentBlobKeys(workspaceId, deletedMessages),
    deletedMessageDelivery,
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

async function redactDecisions(
  tx: Db,
  ctx: ErasureContext,
  refs: ErasedReferences,
): Promise<{ count: number; wikiPageIds: string[] }> {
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
  const wikiPageIds = new Set<string>();
  for (const row of rows) {
    const resWikiPageId = row.resolution?.wikiPageId;
    if (typeof resWikiPageId === "string" && resWikiPageId.length > 0) wikiPageIds.add(resWikiPageId);
    const payloadWikiPageId = row.payload.wikiPageId;
    if (typeof payloadWikiPageId === "string" && payloadWikiPageId.length > 0) {
      wikiPageIds.add(payloadWikiPageId);
    }
    const { bridgeId, sectorId } = row.payload;
    await tx
      .update(decisionItems)
      .set({
        status: sql`case when ${decisionItems.status} = 'pending' then 'canceled' else ${decisionItems.status} end`,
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
  return { count: rows.length, wikiPageIds: [...wikiPageIds] };
}

async function redactEvents(
  tx: Db,
  ctx: ErasureContext,
  refs: ErasedReferences,
  deletedMessageDelivery: ReadonlyMap<string, { deliveryStatus: string }>,
): Promise<number> {
  const rows = await tx
    .select({ id: domainEvents.id, payload: domainEvents.payload })
    .from(domainEvents)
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
    .orderBy(asc(domainEvents.id))
    .for("update");
  for (const row of rows) {
    const nextPayload: Record<string, unknown> = { ...redactedPayload(ctx) };
    for (const key of PRESERVED_EVENT_KEYS) {
      if (Object.hasOwn(row.payload, key) && row.payload[key] !== undefined) {
        nextPayload[key] = row.payload[key];
      }
    }
    const messageId = row.payload.messageId;
    if (typeof messageId === "string") {
      const delivery = deletedMessageDelivery.get(messageId);
      if (delivery) nextPayload.erasedDeliveryStatus = delivery.deliveryStatus;
    }
    await tx
      .update(domainEvents)
      .set({ payload: nextPayload })
      .where(and(eq(domainEvents.workspaceId, ctx.workspaceId), eq(domainEvents.id, row.id)));
  }
  return rows.length;
}

async function findDerivedWikiPages(
  tx: Db,
  workspaceId: string,
  ids: string[],
  decisionWikiPageIds: readonly string[],
): Promise<string[]> {
  const conds: SQL[] = [
    mentionsId(pagesTbl.props, ids),
    and(
      eq(pagesTbl.untrusted, true),
      or(mentionsId(pagesTbl.untrustedReason, ids), mentionsId(pagesTbl.body, ids)),
    ) as SQL,
    sql`exists (
      select 1 from ${pageRevisions}
      where ${pageRevisions.pageId} = ${pagesTbl.id}
        and (
          ${mentionsId(pageRevisions.promotionMeta, ids)}
          or ${mentionsId(pageRevisions.props, ids)}
          or ${mentionsId(pageRevisions.note, ids)}
        )
    )`,
  ];
  if (decisionWikiPageIds.length > 0) conds.push(inArray(pagesTbl.id, decisionWikiPageIds));
  const rows = await tx
    .select({ id: pagesTbl.id })
    .from(pagesTbl)
    .where(and(eq(pagesTbl.workspaceId, workspaceId), isNull(pagesTbl.deletedAt), or(...conds)));
  return rows.map((row) => row.id).sort();
}

async function eraseReferences(
  tx: Db,
  ctx: ErasureContext,
  conversationIds: string[],
  identities: { deleted: number; values: string[] },
  extraRefIds: readonly string[] = [],
): Promise<CommittedErasure> {
  const { blobKeys, deletedMessageDelivery, intentIds, counts } = await deleteConversations(
    tx,
    ctx.workspaceId,
    conversationIds,
  );
  const refs: ErasedReferences = {
    ids: [...new Set([ctx.targetId, ...extraRefIds, ...conversationIds, ...intentIds])],
    identityValues: identities.values,
  };
  const decisions = await redactDecisions(tx, ctx, refs);
  const summary = {
    scope: ctx.scope,
    targetId: ctx.targetId,
    ...counts,
    identitiesDeleted: identities.deleted,
    decisionsRedacted: decisions.count,
    eventsRedacted: await redactEvents(tx, ctx, refs, deletedMessageDelivery),
    flaggedWikiPageIds: await findDerivedWikiPages(tx, ctx.workspaceId, refs.ids, decisions.wikiPageIds),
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
      pendingBlobKeys: blobKeys,
      blobCleanupStatus: blobKeys.length > 0 ? "pending" : "completed",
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

async function removeBlobs(
  blobs: AppDeps["blobs"],
  keys: readonly string[],
): Promise<{ removed: number; failedKeys: string[] }> {
  let removed = 0;
  const failedKeys: string[] = [];
  for (const key of keys) {
    try {
      const existed = (await blobs.open(key)) !== null;
      await blobs.delete(key);
      if (existed) removed++;
    } catch (err) {
      failedKeys.push(key);
      log.warn("desk.lgpd_blob_delete_failed", { key, err });
    }
  }
  return { removed, failedKeys };
}

async function lockContactClosure(tx: Db, workspaceId: string, rootContactId: string): Promise<string[]> {
  const discovered = new Set<string>([rootContactId]);
  let frontier = [rootContactId];
  while (frontier.length > 0) {
    const children = await tx
      .select({ id: contactsTbl.id })
      .from(contactsTbl)
      .where(
        and(eq(contactsTbl.workspaceId, workspaceId), inArray(contactsTbl.mergedIntoContactId, frontier)),
      );
    frontier = [];
    for (const child of children) {
      if (discovered.has(child.id)) continue;
      discovered.add(child.id);
      frontier.push(child.id);
    }
  }
  const orderedIds = [...discovered].sort();
  const lockedContacts = await tx
    .select({
      id: contactsTbl.id,
      mergedIntoContactId: contactsTbl.mergedIntoContactId,
      erasedAt: contactsTbl.erasedAt,
    })
    .from(contactsTbl)
    .where(and(eq(contactsTbl.workspaceId, workspaceId), inArray(contactsTbl.id, orderedIds)))
    .orderBy(asc(contactsTbl.id))
    .for("update");
  const byId = new Map(lockedContacts.map((row) => [row.id, row]));
  const root = byId.get(rootContactId);
  if (!root || root.erasedAt !== null) throw notFound("Contact not found");
  if (root.mergedIntoContactId !== null) {
    throw conflict(
      "contact.erasure_merged_source",
      "Cannot erase a merged contact; erase the target contact instead",
      { mergedIntoContactId: root.mergedIntoContactId },
    );
  }
  for (const row of lockedContacts) {
    if (row.id === rootContactId) continue;
    let current: typeof row | undefined = row;
    const seen = new Set<string>();
    while (current && current.id !== rootContactId) {
      if (seen.has(current.id) || !current.mergedIntoContactId) {
        throw new RetryClosureError("Contact merge closure changed");
      }
      seen.add(current.id);
      current = byId.get(current.mergedIntoContactId);
    }
    if (!current || current.id !== rootContactId) {
      throw new RetryClosureError("Contact merge closure changed");
    }
  }
  const lockedIds = lockedContacts.map((row) => row.id);
  const [extra] = await tx
    .select({ id: contactsTbl.id })
    .from(contactsTbl)
    .where(
      and(
        eq(contactsTbl.workspaceId, workspaceId),
        inArray(contactsTbl.mergedIntoContactId, lockedIds),
        notInArray(contactsTbl.id, lockedIds),
      ),
    )
    .limit(1);
  if (extra) throw new RetryClosureError("New merged source appeared concurrently");
  return lockedIds;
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
  let committed: CommittedErasure | null = null;
  for (let attempt = 1; attempt <= MAX_CLOSURE_ATTEMPTS; attempt++) {
    try {
      committed = await deps.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        await lockConfigureMember(tx, me);
        return erase(tx, ctx);
      });
      break;
    } catch (err) {
      if (err instanceof RetryClosureError) {
        if (attempt < MAX_CLOSURE_ATTEMPTS) continue;
        throw conflict("contact.merge_state_changed", "Contact merge state changed concurrently");
      }
      throw err;
    }
  }
  if (!committed) throw new Error("Failed to commit erasure");
  const { report, blobKeys } = committed;
  const { removed, failedKeys } = await removeBlobs(deps.blobs, blobKeys);
  if (blobKeys.length > 0) {
    await deps.db
      .update(domainEvents)
      .set({
        payload: sql`${domainEvents.payload} || ${JSON.stringify({
          pendingBlobKeys: failedKeys,
          blobCleanupStatus: failedKeys.length === 0 ? "completed" : "pending_retry",
          attachmentsRemoved: removed,
        })}::text::jsonb`,
      })
      .where(and(eq(domainEvents.workspaceId, ctx.workspaceId), eq(domainEvents.id, report.auditEventId)));
  }
  return { ...report, attachmentsRemoved: removed };
}

export async function retryPendingLgpdBlobCleanups(
  deps: Pick<AppDeps, "db" | "blobs">,
  workspaceId: string,
): Promise<{ processedEvents: number; removedBlobs: number; remainingBlobs: number }> {
  const events = await deps.db
    .select({ id: domainEvents.id, payload: domainEvents.payload })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, ERASURE_EVENT),
        sql`${domainEvents.payload}->>'blobCleanupStatus' in ('pending', 'pending_retry')`,
      ),
    )
    .orderBy(asc(domainEvents.occurredAt), asc(domainEvents.id));
  let processedEvents = 0;
  let removedBlobs = 0;
  let remainingBlobs = 0;
  for (const event of events) {
    const rawKeys = event.payload.pendingBlobKeys;
    const keys = Array.isArray(rawKeys)
      ? rawKeys.filter((k): k is string => typeof k === "string" && k.length > 0)
      : [];
    const { removed, failedKeys } = await removeBlobs(deps.blobs, keys);
    const prevRemoved =
      typeof event.payload.attachmentsRemoved === "number" &&
      Number.isFinite(event.payload.attachmentsRemoved)
        ? event.payload.attachmentsRemoved
        : 0;
    await deps.db
      .update(domainEvents)
      .set({
        payload: sql`${domainEvents.payload} || ${JSON.stringify({
          pendingBlobKeys: failedKeys,
          blobCleanupStatus: failedKeys.length === 0 ? "completed" : "pending_retry",
          attachmentsRemoved: prevRemoved + removed,
        })}::text::jsonb`,
      })
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.id, event.id),
          sql`${domainEvents.payload}->>'blobCleanupStatus' in ('pending', 'pending_retry')`,
        ),
      );
    processedEvents++;
    removedBlobs += removed;
    remainingBlobs += failedKeys.length;
  }
  return { processedEvents, removedBlobs, remainingBlobs };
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
    const lockedIds = await lockContactClosure(tx, ctx.workspaceId, contactId);
    await tx
      .select({ id: mergesTbl.id })
      .from(mergesTbl)
      .where(
        and(
          eq(mergesTbl.workspaceId, ctx.workspaceId),
          or(inArray(mergesTbl.sourceContactId, lockedIds), inArray(mergesTbl.targetContactId, lockedIds)),
        ),
      )
      .orderBy(asc(mergesTbl.id))
      .for("update");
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
