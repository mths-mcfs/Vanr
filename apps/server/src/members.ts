import { can, type Member, type Person, type Role } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL } from "@vanr/engine/models/catalog";
import { handleFrom, uniqueHandle } from "@vanr/engine/text";
import { and, count, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { initialInstructions } from "./agent-memory";
import { type AgentRow, lockPrincipal } from "./agents";
import { RECONNECT } from "./calendar-google";
import { archiveOrphans, lockPrivateChannels } from "./channels";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { BUILTIN_SCOPES } from "./integrations/catalog";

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

/** Handles already taken in the workspace. People and agents share the same @ namespace. */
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

/**
 * Adds the person to the workspace with a free handle and to #general. Idempotent: an existing member keeps
 * their role. It locks the workspace row first, like role changes and removals (`lockedRoles`): admissions run
 * one at a time, and a check that read the members under a share lock on the workspace (an approval's owner,
 * decisions/service.ts) still holds when it commits. A member renaming themselves takes no such lock, so a
 * handle claimed since the read is skipped and the next one tried, in the same transaction.
 */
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

/** Creates the workspace with the requester as owner and the #general channel. */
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

/** The name a workspace's own Principal Agent starts with; its @ comes from it. */
export const PRINCIPAL_NAME = "Principal";

/**
 * The workspace's Principal Agent, created when it has none. Idempotent and safe to call at once: it runs under the
 * role's lock (`lockPrincipal`), so two calls create one. A stale flag on an archived agent (the unique index covers
 * archived rows) comes off first. It starts with no grants: the Principal Agent never holds connector access.
 */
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
    // Every built-in area of the workspace, no connector and no `*`.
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

/** Online: seen in the last 2 min (the WebSocket and the workspace middleware update lastOnlineAt). */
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
    // Active now: a WebSocket open in this workspace or some request in the last 2 min.
    online: (online?.(r.userId) ?? false) || (seen ? now.getTime() - seen.getTime() < ONLINE_MS : false),
    lastOnlineAt: seen?.toISOString() ?? null,
    memberSince: r.memberSince.toISOString(),
  };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Role changes and removals of one workspace run one at a time: each locks the workspace row first and only then
 * reads the roles it decides on, so two owners demoting each other or leaving at once can't leave it without one.
 */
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

/** Makes sure the workspace keeps at least one owner after `userId` stops being one. */
async function assertAnotherOwner(tx: Tx, workspaceId: string, userId: string) {
  const [row] = await tx
    .select({ n: count() })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.role, "owner"), ne(members.userId, userId)));
  if ((row?.n ?? 0) === 0) throw conflict("last_owner", "The workspace needs at least one owner");
}

/** Role: nobody changes their own; touching an owner (from or to) needs manage_owners. */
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

/**
 * Remove: manage_members removes others; anyone can leave. An owner leaves only if another owner stays. The
 * person also leaves the workspace's channels.
 */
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
    // Their MCP tokens end with the membership: rejoining doesn't bring an old one back.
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
    // So do their calendar feed address and their Google Calendar link: rejoining needs a new address and a new
    // consent (the link waits for it as if Google had refused the token, until it is unlinked).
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
      // The running round loses its lease too: its ending can't clear the mark.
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
    // A private channel they were the last one in is archived with their leave.
    const ids = (
      await tx.select({ id: channelMemberships.channelId }).from(channelMemberships).where(mine)
    ).map((r) => r.id);
    await lockPrivateChannels(tx, ids);
    await tx.delete(channelMemberships).where(mine);
    await archiveOrphans(tx, ids, at);
  });
}
