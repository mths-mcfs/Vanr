import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { lockWorkspaceKeyShare, visibleDeskConversationsSql } from "../desk/access";
import { badRequest, conflict, forbidden, notFound } from "../http";
import { isLiveConfigureMember } from "./service";
import {
  type DeskContactMergeDto,
  type DeskContactMergeSuggestion,
  isUnauthenticatedEmailIdentity,
} from "./types";

const {
  deskContactIdentities: identitiesTbl,
  deskContactMerges: mergesTbl,
  deskContacts: contactsTbl,
  externalConversations: convsTbl,
} = schema;

type MergeRow = typeof mergesTbl.$inferSelect;
type ActiveContact = { id: string; displayName: string | null; createdAt: Date };

const canonicalPairKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);

const orderPairByAge = (a: ActiveContact, b: ActiveContact) => {
  const aMs = a.createdAt.getTime();
  const bMs = b.createdAt.getTime();
  return aMs < bMs || (aMs === bMs && a.id < b.id) ? { target: a, source: b } : { target: b, source: a };
};

const toMergeDto = (row: MergeRow): DeskContactMergeDto => ({
  id: row.id,
  sourceContactId: row.sourceContactId,
  targetContactId: row.targetContactId,
  status: row.status,
  reason: row.reason,
  matchKey: row.matchKey,
  movedIdentityIds: row.movedIdentityIds,
  movedConversationIds: row.movedConversationIds,
  confirmedByUserId: row.confirmedByUserId,
  confirmedAt: row.confirmedAt?.toISOString() ?? null,
  revertedByUserId: row.revertedByUserId,
  revertedAt: row.revertedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

async function lockContactPair(
  tx: Db,
  workspaceId: string,
  sourceId: string,
  targetId: string,
  mode: "share" | "update",
) {
  const orderedIds = [sourceId, targetId].sort();
  const rows = await tx
    .select()
    .from(contactsTbl)
    .where(and(eq(contactsTbl.workspaceId, workspaceId), inArray(contactsTbl.id, orderedIds)))
    .orderBy(asc(contactsTbl.id))
    .for(mode);
  const byId = new Map(rows.map((c) => [c.id, c]));
  const source = byId.get(sourceId);
  const target = byId.get(targetId);
  if (!source || !target) throw notFound("Contact not found");
  return { source, target, orderedIds };
}

export async function detectContactMergeSuggestions(
  deps: Pick<AppDeps, "db">,
  me: WorkspaceMember,
): Promise<DeskContactMergeSuggestion[]> {
  const canConfigure = await isLiveConfigureMember(deps.db, me);
  const conds = [
    eq(contactsTbl.workspaceId, me.workspaceId),
    isNull(contactsTbl.erasedAt),
    isNull(contactsTbl.mergedIntoContactId),
  ];
  if (!canConfigure) {
    conds.push(
      sql`exists (select 1 from ${convsTbl} where ${convsTbl.contactId} = ${contactsTbl.id} and ${visibleDeskConversationsSql(me)})`,
    );
  }
  const activeContacts = await deps.db
    .select({ id: contactsTbl.id, displayName: contactsTbl.displayName, createdAt: contactsTbl.createdAt })
    .from(contactsTbl)
    .where(and(...conds));
  if (activeContacts.length < 2) return [];

  const activeById = new Map(activeContacts.map((r) => [r.id, r]));
  const [identityRows, existingMerges] = await Promise.all([
    deps.db
      .select({
        contactId: identitiesTbl.contactId,
        identityKind: identitiesTbl.identityKind,
        identityValue: identitiesTbl.identityValue,
        rawValue: identitiesTbl.rawValue,
        verified: identitiesTbl.verified,
      })
      .from(identitiesTbl)
      .where(
        and(
          eq(identitiesTbl.workspaceId, me.workspaceId),
          inArray(
            identitiesTbl.contactId,
            activeContacts.map((r) => r.id),
          ),
        ),
      ),
    deps.db
      .select()
      .from(mergesTbl)
      .where(
        and(
          eq(mergesTbl.workspaceId, me.workspaceId),
          inArray(mergesTbl.status, ["suggested", "dismissed", "merged"]),
        ),
      )
      .orderBy(asc(mergesTbl.createdAt), asc(mergesTbl.id)),
  ]);

  const seenPairs = new Set<string>();
  const suggestions: DeskContactMergeSuggestion[] = [];
  for (const merge of existingMerges) {
    const pairKey = canonicalPairKey(merge.sourceContactId, merge.targetContactId);
    if (merge.status === "dismissed" || merge.status === "merged") {
      seenPairs.add(pairKey);
      continue;
    }
    const source = activeById.get(merge.sourceContactId);
    const target = activeById.get(merge.targetContactId);
    if (
      !source ||
      !target ||
      (merge.matchKey && isUnauthenticatedEmailIdentity(merge.matchKey)) ||
      seenPairs.has(pairKey)
    )
      continue;
    seenPairs.add(pairKey);
    suggestions.push({
      id: merge.id,
      sourceContactId: source.id,
      targetContactId: target.id,
      reason: merge.reason,
      matchKey: merge.matchKey ?? "manual",
      sourceDisplayName: source.displayName,
      targetDisplayName: target.displayName,
      status: "suggested",
      persisted: true,
    });
  }

  const addTo = (map: Map<string, Set<string>>, key: string, id: string) => {
    const set = map.get(key) ?? new Set<string>();
    set.add(id);
    map.set(key, set);
  };
  const emailGroups = new Map<string, Set<string>>();
  const phoneGroups = new Map<string, Set<string>>();
  const verifiedContacts = new Set<string>();
  for (const id of identityRows) {
    if (isUnauthenticatedEmailIdentity(id.identityValue) || isUnauthenticatedEmailIdentity(id.rawValue))
      continue;
    if (id.verified) verifiedContacts.add(id.contactId);
    if (id.identityKind === "email") {
      const key = id.identityValue.trim().toLowerCase();
      if (key) addTo(emailGroups, key, id.contactId);
    } else if (id.identityKind === "phone") {
      const key = id.identityValue.replace(/\D/g, "");
      if (key.length >= 6) addTo(phoneGroups, key, id.contactId);
    }
  }

  const pushGroups = (groups: Map<string, Set<string>>, label: string, prefix: string) => {
    for (const [value, set] of groups) {
      if (set.size < 2) continue;
      const list = [...set].map((id) => activeById.get(id)).filter((c): c is ActiveContact => Boolean(c));
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const left = list[i];
          const right = list[j];
          if (!left || !right) continue;
          const pairKey = canonicalPairKey(left.id, right.id);
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          const { source, target } = orderPairByAge(left, right);
          suggestions.push({
            id: null,
            sourceContactId: source.id,
            targetContactId: target.id,
            reason: `Shared ${label}: ${value}`,
            matchKey: `${prefix}:${value}`,
            sourceDisplayName: source.displayName,
            targetDisplayName: target.displayName,
            status: "suggested",
            persisted: false,
          });
        }
      }
    }
  };

  pushGroups(emailGroups, "email", "identity:email");
  pushGroups(phoneGroups, "phone", "identity:phone");
  const nameGroups = new Map<string, Set<string>>();
  for (const contact of activeContacts) {
    if (!verifiedContacts.has(contact.id)) continue;
    const normalized = contact.displayName?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
    if (normalized) addTo(nameGroups, normalized, contact.id);
  }
  pushGroups(nameGroups, "display name", "name");
  return suggestions;
}

export async function suggestContactMerge(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  input: { sourceContactId: string; targetContactId: string; reason: string; matchKey?: string | null },
): Promise<DeskContactMergeDto> {
  if (input.sourceContactId === input.targetContactId)
    throw badRequest("Source and target contacts must differ");
  const reason = input.reason.trim();
  if (!reason) throw badRequest("Reason is required");
  const matchKey = input.matchKey?.trim() || null;
  if (matchKey && isUnauthenticatedEmailIdentity(matchKey)) throw badRequest("Invalid merge match key");

  const now = deps.now();
  const row = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, me.workspaceId);
    const canConfigure = await isLiveConfigureMember(tx, me);
    const { source, target, orderedIds } = await lockContactPair(
      tx,
      me.workspaceId,
      input.sourceContactId,
      input.targetContactId,
      "share",
    );
    if (!canConfigure) {
      const visible = await tx
        .selectDistinct({ contactId: convsTbl.contactId })
        .from(convsTbl)
        .where(and(inArray(convsTbl.contactId, orderedIds), visibleDeskConversationsSql(me)));
      if (visible.length < 2) throw notFound("Contact not found");
    }
    if (
      source.erasedAt !== null ||
      target.erasedAt !== null ||
      source.mergedIntoContactId !== null ||
      target.mergedIntoContactId !== null
    ) {
      throw conflict("contact.merge_invalid_state", "Both contacts must be active and unmerged");
    }
    const [inserted] = await tx
      .insert(mergesTbl)
      .values({
        id: newId("dcm"),
        workspaceId: me.workspaceId,
        sourceContactId: source.id,
        targetContactId: target.id,
        status: "suggested",
        reason,
        matchKey,
        movedIdentityIds: [],
        movedConversationIds: [],
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!inserted) throw new Error("Failed to insert merge suggestion");
    return inserted;
  });
  return toMergeDto(row);
}

export async function confirmContactMerge(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  input: { sourceContactId: string; targetContactId: string; mergeId?: string; reason?: string },
): Promise<DeskContactMergeDto> {
  if (input.sourceContactId === input.targetContactId)
    throw badRequest("Source and target contacts must differ");
  const row = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, me.workspaceId);
    if (!(await isLiveConfigureMember(tx, me))) throw forbidden();

    const { source, target } = await lockContactPair(
      tx,
      me.workspaceId,
      input.sourceContactId,
      input.targetContactId,
      "update",
    );
    let existingMerge: MergeRow | null = null;
    if (input.mergeId) {
      const [found] = await tx
        .select()
        .from(mergesTbl)
        .where(and(eq(mergesTbl.workspaceId, me.workspaceId), eq(mergesTbl.id, input.mergeId)))
        .for("update");
      if (!found) throw notFound("Contact merge not found");
      if (
        found.status !== "suggested" ||
        found.sourceContactId !== input.sourceContactId ||
        found.targetContactId !== input.targetContactId
      ) {
        throw conflict("contact.merge_invalid_state", "Merge suggestion does not match request");
      }
      existingMerge = found;
    }
    if (
      source.erasedAt !== null ||
      target.erasedAt !== null ||
      source.mergedIntoContactId !== null ||
      target.mergedIntoContactId !== null
    ) {
      throw conflict("contact.merge_invalid_state", "Both contacts must be active and unmerged");
    }

    const pairIds = [source.id, target.id];
    const [latestMerge] = await tx
      .select({ confirmedAt: mergesTbl.confirmedAt })
      .from(mergesTbl)
      .where(
        and(
          eq(mergesTbl.workspaceId, me.workspaceId),
          isNotNull(mergesTbl.confirmedAt),
          or(inArray(mergesTbl.sourceContactId, pairIds), inArray(mergesTbl.targetContactId, pairIds)),
        ),
      )
      .orderBy(desc(mergesTbl.confirmedAt))
      .limit(1);
    const wallNow = deps.now();
    const confirmedAt =
      latestMerge?.confirmedAt && latestMerge.confirmedAt.getTime() >= wallNow.getTime()
        ? new Date(latestMerge.confirmedAt.getTime() + 1)
        : wallNow;

    const [identityRows, convRows] = await Promise.all([
      tx
        .select({ id: identitiesTbl.id })
        .from(identitiesTbl)
        .where(and(eq(identitiesTbl.workspaceId, me.workspaceId), eq(identitiesTbl.contactId, source.id)))
        .orderBy(asc(identitiesTbl.id)),
      tx
        .select({ id: convsTbl.id })
        .from(convsTbl)
        .where(and(eq(convsTbl.workspaceId, me.workspaceId), eq(convsTbl.contactId, source.id)))
        .orderBy(asc(convsTbl.id)),
    ]);
    const movedIdentityIds = identityRows.map((i) => i.id);
    const movedConversationIds = convRows.map((c) => c.id);

    if (movedIdentityIds.length > 0) {
      await tx
        .update(identitiesTbl)
        .set({ contactId: target.id, updatedAt: confirmedAt })
        .where(
          and(
            eq(identitiesTbl.workspaceId, me.workspaceId),
            eq(identitiesTbl.contactId, source.id),
            inArray(identitiesTbl.id, movedIdentityIds),
          ),
        );
    }
    if (movedConversationIds.length > 0) {
      await tx
        .update(convsTbl)
        .set({ contactId: target.id })
        .where(
          and(
            eq(convsTbl.workspaceId, me.workspaceId),
            eq(convsTbl.contactId, source.id),
            inArray(convsTbl.id, movedConversationIds),
          ),
        );
    }
    await tx
      .update(contactsTbl)
      .set({
        mergedIntoContactId: target.id,
        mergedAt: confirmedAt,
        mergedByUserId: me.userId,
        updatedAt: confirmedAt,
      })
      .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, source.id)));
    await tx
      .update(contactsTbl)
      .set({ updatedAt: confirmedAt })
      .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, target.id)));

    if (existingMerge) {
      const [updated] = await tx
        .update(mergesTbl)
        .set({
          status: "merged",
          reason: input.reason?.trim() || existingMerge.reason,
          movedIdentityIds,
          movedConversationIds,
          confirmedByUserId: me.userId,
          confirmedAt,
          updatedAt: confirmedAt,
        })
        .where(and(eq(mergesTbl.workspaceId, me.workspaceId), eq(mergesTbl.id, existingMerge.id)))
        .returning();
      if (!updated) throw new Error("Failed to update contact merge");
      return updated;
    }
    const [inserted] = await tx
      .insert(mergesTbl)
      .values({
        id: newId("dcm"),
        workspaceId: me.workspaceId,
        sourceContactId: source.id,
        targetContactId: target.id,
        status: "merged",
        reason: input.reason?.trim() || "Manual merge",
        matchKey: null,
        movedIdentityIds,
        movedConversationIds,
        confirmedByUserId: me.userId,
        confirmedAt,
        createdAt: confirmedAt,
        updatedAt: confirmedAt,
      })
      .returning();
    if (!inserted) throw new Error("Failed to insert contact merge");
    return inserted;
  });
  return toMergeDto(row);
}

export async function revertContactMerge(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  mergeId: string,
): Promise<DeskContactMergeDto> {
  const row = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, me.workspaceId);
    if (!(await isLiveConfigureMember(tx, me))) throw forbidden();
    const [mergeRef] = await tx
      .select({
        sourceContactId: mergesTbl.sourceContactId,
        targetContactId: mergesTbl.targetContactId,
      })
      .from(mergesTbl)
      .where(and(eq(mergesTbl.workspaceId, me.workspaceId), eq(mergesTbl.id, mergeId)))
      .limit(1);
    if (!mergeRef) throw notFound("Contact merge not found");

    const { source, target } = await lockContactPair(
      tx,
      me.workspaceId,
      mergeRef.sourceContactId,
      mergeRef.targetContactId,
      "update",
    );
    const now = deps.now();
    const [merge] = await tx
      .select()
      .from(mergesTbl)
      .where(and(eq(mergesTbl.workspaceId, me.workspaceId), eq(mergesTbl.id, mergeId)))
      .for("update");
    if (!merge) throw notFound("Contact merge not found");
    if (merge.status !== "merged")
      throw conflict("contact.merge_not_revertible", "This merge cannot be reverted");
    if (source.erasedAt !== null || target.erasedAt !== null) {
      throw conflict("contact.erased", "Cannot revert a merge involving an erased contact");
    }
    if (target.mergedIntoContactId !== null) {
      throw conflict("contact.merge_not_revertible", "Cannot revert merge while target contact is merged");
    }
    if (source.mergedIntoContactId !== merge.targetContactId) {
      throw conflict("contact.merge_state_changed", "Contact merge state has changed");
    }
    if (merge.confirmedAt !== null) {
      const pairIds = [source.id, target.id];
      const [newerMerge] = await tx
        .select({ id: mergesTbl.id })
        .from(mergesTbl)
        .where(
          and(
            eq(mergesTbl.workspaceId, me.workspaceId),
            eq(mergesTbl.status, "merged"),
            ne(mergesTbl.id, merge.id),
            or(inArray(mergesTbl.sourceContactId, pairIds), inArray(mergesTbl.targetContactId, pairIds)),
            gt(mergesTbl.confirmedAt, merge.confirmedAt),
          ),
        )
        .limit(1);
      if (newerMerge) {
        throw conflict("contact.merge_out_of_order", "Revert newer merges on these contacts first");
      }
    }
    if (merge.movedIdentityIds.length > 0) {
      const existingIdentities = await tx
        .select({ id: identitiesTbl.id, contactId: identitiesTbl.contactId })
        .from(identitiesTbl)
        .where(
          and(
            eq(identitiesTbl.workspaceId, me.workspaceId),
            inArray(identitiesTbl.id, merge.movedIdentityIds),
          ),
        );
      if (
        existingIdentities.some(
          (item) => item.contactId !== merge.targetContactId && item.contactId !== merge.sourceContactId,
        )
      ) {
        throw conflict("contact.merge_state_changed", "Moved records are no longer owned by target contact");
      }
      await tx
        .update(identitiesTbl)
        .set({ contactId: merge.sourceContactId, updatedAt: now })
        .where(
          and(
            eq(identitiesTbl.workspaceId, me.workspaceId),
            eq(identitiesTbl.contactId, merge.targetContactId),
            inArray(identitiesTbl.id, merge.movedIdentityIds),
          ),
        );
    }
    if (merge.movedConversationIds.length > 0) {
      const existingConvs = await tx
        .select({ id: convsTbl.id, contactId: convsTbl.contactId })
        .from(convsTbl)
        .where(
          and(eq(convsTbl.workspaceId, me.workspaceId), inArray(convsTbl.id, merge.movedConversationIds)),
        );
      if (
        existingConvs.some(
          (item) => item.contactId !== merge.targetContactId && item.contactId !== merge.sourceContactId,
        )
      ) {
        throw conflict("contact.merge_state_changed", "Moved records are no longer owned by target contact");
      }
      await tx
        .update(convsTbl)
        .set({ contactId: merge.sourceContactId })
        .where(
          and(
            eq(convsTbl.workspaceId, me.workspaceId),
            eq(convsTbl.contactId, merge.targetContactId),
            inArray(convsTbl.id, merge.movedConversationIds),
          ),
        );
    }
    await tx
      .update(contactsTbl)
      .set({ mergedIntoContactId: null, mergedAt: null, mergedByUserId: null, updatedAt: now })
      .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, merge.sourceContactId)));
    await tx
      .update(contactsTbl)
      .set({ updatedAt: now })
      .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, merge.targetContactId)));
    const [reverted] = await tx
      .update(mergesTbl)
      .set({ status: "reverted", revertedByUserId: me.userId, revertedAt: now, updatedAt: now })
      .where(and(eq(mergesTbl.workspaceId, me.workspaceId), eq(mergesTbl.id, merge.id)))
      .returning();
    if (!reverted) throw new Error("Failed to revert contact merge");
    return reverted;
  });
  return toMergeDto(row);
}
