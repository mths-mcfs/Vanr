import { can, type Member, type Person, type Role } from "@vanr/contract";
import { handleFrom, uniqueHandle } from "@vanr/core/text";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL } from "@vanr/engine/models/catalog";
import { and, count, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { type AgentRow, lockPrincipal } from "./agents";
import { RECONNECT } from "./calendar/google";
import { archiveOrphans, lockPrivateChannels } from "./channels";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { BUILTIN_SCOPES } from "./integrations/catalog";
import { initialInstructions } from "./memory/agent-memory";

const {
  members,
  users,
  workspaces,
  channels,
  channelMemberships,
  mcpTokens,
  calendarIcsFeeds,
  googleCalendarConnections,
} = schema;

export async function takenHandles(db: Db, workspaceId: string): Promise<Set<string>> {
  const rows = await db
    .select({ handle: members.handle })
    .from(members)
    .where(eq(members.workspaceId, workspaceId));
  const agentRows = await db
    .select({ handle: schema.agents.handle })
    .from(schema.agents)
    .where(eq(schema.agents.workspaceId, workspaceId));
  return new Set([...rows.map((r) => r.handle), ...agentRows.map((r) => r.handle)]);
}

/** Locks workspace row first (matches `lockedRoles`); retries handle selection without lock on concurrent rename. */
export async function joinWorkspace(
  db: Db,
  input: { workspaceId: string; userId: string; name: string; role: Role },
): Promise<{ joined: boolean }> {
  return db.transaction(async (tx) => {
    const [workspace] = await tx
      .select({ general: workspaces.defaultChannelId })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId))
      .for("update");
    const [existing] = await tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, input.workspaceId), eq(members.userId, input.userId)));
    if (existing) return { joined: false };
    const base = handleFrom(input.name);
    for (let attempt = 0; attempt < 8; attempt++) {
      const handle = uniqueHandle(base, await takenHandles(tx, input.workspaceId));
      const [inserted] = await tx
        .insert(members)
        .values({ workspaceId: input.workspaceId, userId: input.userId, role: input.role, handle })
        .onConflictDoNothing({ target: [members.workspaceId, members.handle] })
        .returning({ userId: members.userId });
      if (!inserted) continue;
      if (workspace?.general) {
        await tx
          .insert(channelMemberships)
          .values({ channelId: workspace.general, memberType: "person", memberId: input.userId })
          .onConflictDoNothing();
      }
      return { joined: true };
    }
    throw conflict("member.handle_taken", "No free handle was found; try joining again");
  });
}

export async function createWorkspace(
  db: Db,
  input: { name: string; context: string; timezone?: string; user: { id: string; name: string } },
) {
  const workspaceId = newId("workspace");
  const generalId = newId("ch");
  await db.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id: workspaceId,
      name: input.name,
      context: input.context,
      ...(input.timezone ? { timezone: input.timezone } : {}),
      createdBy: input.user.id,
    });
    await tx.insert(channels).values({
      id: generalId,
      workspaceId,
      name: "general",
      topic: "",
      visibility: "public",
      createdBy: input.user.id,
    });
    await tx.update(workspaces).set({ defaultChannelId: generalId }).where(eq(workspaces.id, workspaceId));
    await joinWorkspace(tx, { workspaceId, userId: input.user.id, name: input.user.name, role: "owner" });
    await ensurePrincipal(tx, workspaceId, input.user.id);
  });
  return { workspaceId, defaultChannelId: generalId };
}

export const PRINCIPAL_NAME = "Principal";

/** Idempotent under `lockPrincipal`; clears stale `isPrimary` on archived rows. Starts with zero grants. */
export async function ensurePrincipal(db: Db, workspaceId: string, ownerUserId: string): Promise<AgentRow> {
  const { agents, agentGrants } = schema;
  return db.transaction(async (tx) => {
    await lockPrincipal(tx, workspaceId);
    const [current] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true), isNull(agents.archivedAt)));
    if (current) return current;
    await tx
      .update(agents)
      .set({ isPrimary: false })
      .where(
        and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true), isNotNull(agents.archivedAt)),
      );
    const id = newId("agt");
    const at = new Date();
    const [created] = await tx
      .insert(agents)
      .values({
        id,
        workspaceId,
        name: PRINCIPAL_NAME,
        handle: uniqueHandle(handleFrom(PRINCIPAL_NAME), await takenHandles(tx, workspaceId)),
        role: "assistant",
        model: DEFAULT_MODEL,
        ownerUserId,
        appearance: { color: "teal", eyes: "dots", adornment: "none" },
        isPrimary: true,
        createdBy: ownerUserId,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!created) throw new Error("principal insert returned nothing");
    await tx
      .insert(agentGrants)
      .values(BUILTIN_SCOPES.map((s) => ({ agentId: id, workspaceId, connectionId: "", scope: s.id })));
    await initialInstructions(
      tx,
      at,
      { id, workspaceId, instructions: "" },
      { type: "person", id: ownerUserId },
    );
    return created;
  });
}

export const logoUrl = (workspaceId: string, key: string | null) =>
  key ? `/api/v1/workspaces/${workspaceId}/logo?v=${encodeURIComponent(key.slice(-12))}` : null;

export const avatarUrl = (workspaceId: string, userId: string, key: string | null) =>
  key
    ? `/api/v1/workspaces/${workspaceId}/people/${userId}/avatar?v=${encodeURIComponent(key.slice(-12))}`
    : null;

const ONLINE_MS = 2 * 60_000;

export async function memberRows(db: Db, workspaceId: string, userId?: string) {
  return db
    .select({
      userId: members.userId,
      role: members.role,
      handle: members.handle,
      timezone: members.timezone,
      avatarKey: members.avatarKey,
      memberSince: members.memberSince,
      lastOnlineAt: members.lastOnlineAt,
      name: users.name,
      email: users.email,
      image: users.image,
    })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(
      userId
        ? and(eq(members.workspaceId, workspaceId), eq(members.userId, userId))
        : eq(members.workspaceId, workspaceId),
    )
    .orderBy(members.memberSince);
}

type MemberRow = Awaited<ReturnType<typeof memberRows>>[number];

export function toMember(workspaceId: string, r: MemberRow): Member {
  return {
    userId: r.userId,
    name: r.name,
    email: r.email,
    role: r.role,
    handle: r.handle,
    timezone: r.timezone,
    image: r.image,
    avatarUrl: avatarUrl(workspaceId, r.userId, r.avatarKey),
  };
}

export function toPerson(
  workspaceId: string,
  r: MemberRow,
  now: Date,
  online?: (userId: string) => boolean,
): Person {
  const seen = r.lastOnlineAt;
  return {
    ...toMember(workspaceId, r),
    online: (online?.(r.userId) ?? false) || (seen ? now.getTime() - seen.getTime() < ONLINE_MS : false),
    lastOnlineAt: seen?.toISOString() ?? null,
    memberSince: r.memberSince.toISOString(),
  };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Locks workspace row before reading roles so concurrent owner demotions/removals serialize. */
async function lockedRoles(tx: Tx, workspaceId: string, actorId: string, target: string) {
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
  const rows = await tx
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, [actorId, target])));
  const actor = rows.find((r) => r.userId === actorId)?.role;
  const current = rows.find((r) => r.userId === target)?.role;
  if (!actor) throw new HttpError(404, "not_found", "Workspace not found");
  if (!current) throw notFound("Member not found");
  return { actor, current };
}

async function assertAnotherOwner(tx: Tx, workspaceId: string, userId: string) {
  const [row] = await tx
    .select({ n: count() })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.role, "owner"), ne(members.userId, userId)));
  if ((row?.n ?? 0) === 0) throw conflict("last_owner", "The workspace needs at least one owner");
}

export async function changeRole(
  db: Db,
  input: { workspaceId: string; actorId: string; target: string; role: Role },
) {
  const { workspaceId, actorId, target, role } = input;
  if (target === actorId) throw forbidden("You can't change your own role");
  await db.transaction(async (tx) => {
    const { actor, current } = await lockedRoles(tx, workspaceId, actorId, target);
    if (!can(actor, "manage_members")) throw forbidden();
    if ((current === "owner" || role === "owner") && !can(actor, "manage_owners")) {
      throw forbidden("Only owners can promote or demote owners");
    }
    if (current === "owner" && role !== "owner") await assertAnotherOwner(tx, workspaceId, target);
    await tx
      .update(members)
      .set({ role })
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, target)));
  });
}

export async function removeMember(
  db: Db,
  input: { workspaceId: string; actorId: string; target: string; at: Date },
) {
  const { workspaceId, actorId, target, at } = input;
  const self = target === actorId;
  await db.transaction(async (tx) => {
    const { actor, current } = await lockedRoles(tx, workspaceId, actorId, target);
    if (!self && !can(actor, "manage_members")) throw forbidden();
    if (current === "owner") {
      if (!self && !can(actor, "manage_owners")) throw forbidden("Only owners can remove owners");
      await assertAnotherOwner(tx, workspaceId, target);
    }
    await tx.delete(members).where(and(eq(members.workspaceId, workspaceId), eq(members.userId, target)));
    await tx
      .update(mcpTokens)
      .set({ revokedAt: at })
      .where(
        and(
          eq(mcpTokens.workspaceId, workspaceId),
          eq(mcpTokens.userId, target),
          isNull(mcpTokens.revokedAt),
        ),
      );
    // Revoke calendar feed and Google link on removal so rejoining requires re-consent.
    await tx
      .update(calendarIcsFeeds)
      .set({ revokedAt: at })
      .where(
        and(
          eq(calendarIcsFeeds.workspaceId, workspaceId),
          eq(calendarIcsFeeds.userId, target),
          isNull(calendarIcsFeeds.revokedAt),
        ),
      );
    await tx
      .update(googleCalendarConnections)
      .set({ error: RECONNECT, syncingUntil: null })
      .where(
        and(
          eq(googleCalendarConnections.workspaceId, workspaceId),
          eq(googleCalendarConnections.userId, target),
        ),
      );
    const workspaceChannels = tx
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.workspaceId, workspaceId));
    const mine = and(
      eq(channelMemberships.memberType, "person"),
      eq(channelMemberships.memberId, target),
      inArray(channelMemberships.channelId, workspaceChannels),
    );
    const ids = (
      await tx.select({ id: channelMemberships.channelId }).from(channelMemberships).where(mine)
    ).map((r) => r.id);
    await lockPrivateChannels(tx, ids);
    await tx.delete(channelMemberships).where(mine);
    await archiveOrphans(tx, ids, at);
  });
}
