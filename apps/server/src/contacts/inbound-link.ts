import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { lockWorkspaceKeyShare } from "../desk/access";
import { conflict } from "../http";
import { deriveInboundIdentity } from "./types";

const {
  deskContactIdentities: identitiesTbl,
  deskContacts: contactsTbl,
  externalConversations: convsTbl,
} = schema;

type IdentityRow = typeof identitiesTbl.$inferSelect;

const MAX_MERGE_HOPS = 10;
const MAX_LINK_ATTEMPTS = 3;

class RetryInboundLinkError extends Error {}
class AbortInboundLinkError extends Error {}

type ProvisionalWrite =
  | { kind: "created_contact"; contactId: string }
  | { kind: "reassigned_identity"; contactId: string; identityId: string; previousContactId: string };

const eligibleConversationCond = (input: InboundContactLinkInput) =>
  and(
    eq(convsTbl.workspaceId, input.workspaceId),
    eq(convsTbl.id, input.conversationId),
    or(
      isNull(convsTbl.contactId),
      sql`exists (select 1 from ${contactsTbl} "merged_src" where "merged_src"."workspace_id" = ${input.workspaceId} and "merged_src"."id" = ${convsTbl.contactId} and "merged_src"."merged_into_contact_id" is not null)`,
    ),
  );

export interface InboundContactLinkInput {
  workspaceId: string;
  bridgeId: string;
  platform: T.DeskPlatform;
  conversationId: string;
  externalKey: string;
  contactHandle: string;
  contactName?: string | null;
  senderAuthenticated?: boolean;
  now: Date;
}

async function followContactChain(tx: Db, workspaceId: string, startContactId: string) {
  const visited = new Set<string>();
  const path: string[] = [];
  let currentId = startContactId;
  for (let hop = 0; hop <= MAX_MERGE_HOPS; hop++) {
    if (visited.has(currentId)) return { contactId: currentId, erased: false, stale: true };
    visited.add(currentId);
    const [row] = await tx
      .select({
        id: contactsTbl.id,
        mergedInto: contactsTbl.mergedIntoContactId,
        erasedAt: contactsTbl.erasedAt,
      })
      .from(contactsTbl)
      .where(and(eq(contactsTbl.workspaceId, workspaceId), eq(contactsTbl.id, currentId)))
      .limit(1);
    if (!row) return { contactId: currentId, erased: true, stale: false };
    path.push(row.id);
    if (!row.mergedInto) break;
    if (hop === MAX_MERGE_HOPS) return { contactId: row.id, erased: false, stale: true };
    currentId = row.mergedInto;
  }
  const locked = await tx
    .select({
      id: contactsTbl.id,
      mergedInto: contactsTbl.mergedIntoContactId,
      erasedAt: contactsTbl.erasedAt,
    })
    .from(contactsTbl)
    .where(and(eq(contactsTbl.workspaceId, workspaceId), inArray(contactsTbl.id, [...new Set(path)].sort())))
    .orderBy(asc(contactsTbl.id))
    .for("share");
  const byId = new Map(locked.map((r) => [r.id, r]));
  let verifiedId = startContactId;
  for (let hop = 0; hop <= MAX_MERGE_HOPS; hop++) {
    const row = byId.get(verifiedId);
    if (!row) return { contactId: verifiedId, erased: true, stale: false };
    if (row.mergedInto) {
      if (!byId.has(row.mergedInto)) return { contactId: verifiedId, erased: false, stale: true };
      verifiedId = row.mergedInto;
      continue;
    }
    return { contactId: row.id, erased: row.erasedAt !== null, stale: false };
  }
  return { contactId: verifiedId, erased: false, stale: true };
}

async function resolveExistingIdentity(
  tx: Db,
  input: InboundContactLinkInput,
  existing: Pick<IdentityRow, "id" | "contactId">,
  allowRetry: boolean,
): Promise<{ contactId: string; identityId: string; provisional: ProvisionalWrite | null }> {
  const chain = await followContactChain(tx, input.workspaceId, existing.contactId);
  if (chain.stale) {
    if (allowRetry) throw new RetryInboundLinkError("Contact merge chain changed");
    throw conflict("contact.merge_state_changed", "Contact merge chain changed concurrently");
  }
  const [rechecked] = await tx
    .select({ contactId: identitiesTbl.contactId })
    .from(identitiesTbl)
    .where(and(eq(identitiesTbl.workspaceId, input.workspaceId), eq(identitiesTbl.id, existing.id)))
    .for("share");
  if (!rechecked || rechecked.contactId !== existing.contactId) {
    if (allowRetry) throw new RetryInboundLinkError("Contact identity changed");
    throw conflict("contact.merge_state_changed", "Contact identity changed concurrently");
  }
  if (!chain.erased) return { contactId: chain.contactId, identityId: existing.id, provisional: null };
  const freshId = newId("dct");
  await tx.insert(contactsTbl).values({
    id: freshId,
    workspaceId: input.workspaceId,
    displayName: input.contactName?.trim() || null,
    createdAt: input.now,
    updatedAt: input.now,
  });
  const [reassigned] = await tx
    .update(identitiesTbl)
    .set({ contactId: freshId, updatedAt: input.now })
    .where(
      and(
        eq(identitiesTbl.workspaceId, input.workspaceId),
        eq(identitiesTbl.id, existing.id),
        eq(identitiesTbl.contactId, existing.contactId),
      ),
    )
    .returning({ id: identitiesTbl.id });
  if (!reassigned) {
    await tx
      .delete(contactsTbl)
      .where(and(eq(contactsTbl.workspaceId, input.workspaceId), eq(contactsTbl.id, freshId)));
    if (allowRetry) throw new RetryInboundLinkError("Contact identity changed");
    throw conflict("contact.merge_state_changed", "Contact identity changed concurrently");
  }
  return {
    contactId: freshId,
    identityId: existing.id,
    provisional: {
      kind: "reassigned_identity",
      contactId: freshId,
      identityId: existing.id,
      previousContactId: existing.contactId,
    },
  };
}

async function resolveOrLinkInboundAttempt(
  tx: Db,
  input: InboundContactLinkInput,
  allowRetry: boolean,
): Promise<{ contactId: string; identityId: string } | null> {
  const derived = deriveInboundIdentity(input);
  if (!derived) return null;
  const [eligible] = await tx
    .select({ id: convsTbl.id })
    .from(convsTbl)
    .where(eligibleConversationCond(input))
    .limit(1);
  if (!eligible) return null;
  const findIdentity = async () =>
    (
      await tx
        .select({ id: identitiesTbl.id, contactId: identitiesTbl.contactId })
        .from(identitiesTbl)
        .where(
          and(
            eq(identitiesTbl.workspaceId, input.workspaceId),
            eq(identitiesTbl.platform, input.platform),
            eq(identitiesTbl.identityKind, derived.kind),
            eq(identitiesTbl.identityValue, derived.identityValue),
          ),
        )
        .limit(1)
    )[0] ?? null;

  const existing = await findIdentity();
  let resolved: { contactId: string; identityId: string; provisional: ProvisionalWrite | null };
  if (existing) {
    resolved = await resolveExistingIdentity(tx, input, existing, allowRetry);
  } else {
    const candidateId = newId("dct");
    await tx.insert(contactsTbl).values({
      id: candidateId,
      workspaceId: input.workspaceId,
      displayName: input.contactName?.trim() || null,
      createdAt: input.now,
      updatedAt: input.now,
    });
    const [inserted] = await tx
      .insert(identitiesTbl)
      .values({
        id: newId("dci"),
        workspaceId: input.workspaceId,
        contactId: candidateId,
        platform: input.platform,
        identityKind: derived.kind,
        identityValue: derived.identityValue,
        rawValue: derived.rawValue,
        verified: derived.verified,
        bridgeId: input.bridgeId,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing({
        target: [
          identitiesTbl.workspaceId,
          identitiesTbl.platform,
          identitiesTbl.identityKind,
          identitiesTbl.identityValue,
        ],
      })
      .returning({ id: identitiesTbl.id });
    if (inserted) {
      resolved = {
        contactId: candidateId,
        identityId: inserted.id,
        provisional: { kind: "created_contact", contactId: candidateId },
      };
    } else {
      await tx
        .delete(contactsTbl)
        .where(and(eq(contactsTbl.workspaceId, input.workspaceId), eq(contactsTbl.id, candidateId)));
      const winner = await findIdentity();
      if (!winner) {
        if (allowRetry) throw new RetryInboundLinkError("Winning identity disappeared");
        throw conflict("contact.merge_state_changed", "Contact identity changed concurrently");
      }
      resolved = await resolveExistingIdentity(tx, input, winner, allowRetry);
    }
  }

  const updated = await tx
    .update(convsTbl)
    .set({ contactId: resolved.contactId })
    .where(eligibleConversationCond(input))
    .returning({ id: convsTbl.id });
  if (updated.length === 0) {
    const provisional = resolved.provisional;
    if (provisional) {
      if (allowRetry) throw new AbortInboundLinkError("Conversation no longer eligible");
      if (provisional.kind === "reassigned_identity") {
        await tx
          .update(identitiesTbl)
          .set({ contactId: provisional.previousContactId, updatedAt: input.now })
          .where(
            and(
              eq(identitiesTbl.workspaceId, input.workspaceId),
              eq(identitiesTbl.id, provisional.identityId),
              eq(identitiesTbl.contactId, provisional.contactId),
            ),
          );
      }
      await tx
        .delete(contactsTbl)
        .where(
          and(eq(contactsTbl.workspaceId, input.workspaceId), eq(contactsTbl.id, provisional.contactId)),
        );
    }
    return null;
  }
  return { contactId: resolved.contactId, identityId: resolved.identityId };
}

export function resolveOrLinkInboundContactInTx(tx: Db, input: InboundContactLinkInput) {
  return resolveOrLinkInboundAttempt(tx, input, false);
}

export async function linkInboundDeskContact(db: Db, input: InboundContactLinkInput) {
  if (!deriveInboundIdentity(input)) return null;
  for (let attempt = 1; attempt <= MAX_LINK_ATTEMPTS; attempt++) {
    try {
      return await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        await lockWorkspaceKeyShare(tx, input.workspaceId);
        return resolveOrLinkInboundAttempt(tx, input, attempt < MAX_LINK_ATTEMPTS);
      });
    } catch (err) {
      if (err instanceof AbortInboundLinkError) return null;
      if (err instanceof RetryInboundLinkError && attempt < MAX_LINK_ATTEMPTS) continue;
      throw err;
    }
  }
  return null;
}

export function linkInboundDeskConversation(
  deps: Pick<AppDeps, "db" | "now">,
  bridge: { id: string; workspaceId: string; platform: T.DeskPlatform },
  conv: { id: string; externalKey: string; contactHandle: string; contactName: string | null },
  senderAuthenticated: boolean,
) {
  return linkInboundDeskContact(deps.db, {
    workspaceId: bridge.workspaceId,
    bridgeId: bridge.id,
    platform: bridge.platform,
    conversationId: conv.id,
    externalKey: conv.externalKey,
    contactHandle: conv.contactHandle,
    contactName: conv.contactName,
    senderAuthenticated,
    now: deps.now(),
  });
}
