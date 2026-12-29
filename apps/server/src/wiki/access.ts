// Wiki read ACL (`readablePagesSql` and `canReadPage` share parity; agent-for-person intersects both).
import type { ActorRef, WikiAccessInput, WikiAccess as WikiAccessView } from "@vanr/contract";
import type { ChunkScope } from "@vanr/core/search";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agentChannelsSql,
  canReadChannel,
  channelInWorkspace,
  isChannelMember,
  readableChannelsSql,
} from "../channels";
import { HttpError } from "../http";

const { knowledgePages, members, agents, users, channels } = schema;

export type WikiAccess = NonNullable<(typeof knowledgePages.$inferSelect)["access"]>;

export interface WikiViewer {
  workspaceId: string;
  userId?: string;
  agentId?: string;
}

export const viewerOfActor = (workspaceId: string, actor: ActorRef): WikiViewer =>
  actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };

export const userKey = (id: string) => `user:${id}`;
export const agentKey = (id: string) => `agent:${id}`;

export function readablePagesSql(viewer: WikiViewer): SQL {
  const open = sql`${knowledgePages.access} is null`;
  const parts: SQL[] = [];
  if (viewer.userId)
    parts.push(sql`(${open}
      or (${knowledgePages.access}->>'kind' = 'private'
        and ${knowledgePages.access}->'principals' @> jsonb_build_array(${userKey(viewer.userId)}::text))
      or (${knowledgePages.access}->>'kind' = 'channel'
        and ${knowledgePages.access}->>'channelId' in ${readableChannelsSql({ workspaceId: viewer.workspaceId, userId: viewer.userId })}))`);
  if (viewer.agentId)
    parts.push(sql`(${open}
      or (${knowledgePages.access}->>'kind' = 'private'
        and ${knowledgePages.access}->'principals' @> jsonb_build_array(${agentKey(viewer.agentId)}::text))
      or (${knowledgePages.access}->>'kind' = 'channel'
        and ${knowledgePages.access}->>'channelId' in ${agentChannelsSql(viewer.agentId)}))`);
  const [first, ...rest] = parts;
  if (!first) return open;
  return rest.reduce<SQL>((acc, p) => sql`(${acc} and ${p})`, first);
}

export async function canReadPage(
  db: Db,
  viewer: WikiViewer,
  row: { workspaceId: string; access: WikiAccess | null },
): Promise<boolean> {
  if (row.workspaceId !== viewer.workspaceId) return false;
  const access = row.access;
  if (!access) return true;
  if (!viewer.userId && !viewer.agentId) return false;
  if (access.kind === "private") {
    if (viewer.userId && !access.principals.includes(userKey(viewer.userId))) return false;
    if (viewer.agentId && !access.principals.includes(agentKey(viewer.agentId))) return false;
    return true;
  }
  if (
    viewer.userId &&
    !(await canReadChannel(db, {
      workspaceId: viewer.workspaceId,
      userId: viewer.userId,
      channelId: access.channelId,
    }))
  )
    return false;
  if (viewer.agentId && !(await isChannelMember(db, access.channelId, { type: "agent", id: viewer.agentId })))
    return false;
  return true;
}

/** Conservative containment check (list vs channel returns false). */
export function audienceWithin(inner: WikiAccess | null, outer: WikiAccess | null): boolean {
  if (!outer) return true;
  if (!inner) return false;
  if (outer.kind === "channel") return inner.kind === "channel" && inner.channelId === outer.channelId;
  return inner.kind === "private" && inner.principals.every((p) => outer.principals.includes(p));
}

/** Search chunk scope matching page access. */
export function accessScope(access: WikiAccess | null): ChunkScope {
  if (!access) return { kind: "workspace" };
  if (access.kind === "channel") return { kind: "channel", channelId: access.channelId };
  return { kind: "private", principals: [...access.principals] };
}

export async function parseAccess(
  db: Db,
  me: { workspaceId: string; userId: string },
  input: WikiAccessInput,
): Promise<WikiAccess | null> {
  if (input === null) return null;
  if (input.kind === "channel") {
    const channel = await channelInWorkspace(db, me.workspaceId, input.channelId);
    if (channel?.kind !== "channel" || !(await canReadChannel(db, { ...me, channelId: channel.id })))
      throw new HttpError(400, "wiki.access.channel", "Pick a channel you can read");
    return { kind: "channel", channelId: channel.id };
  }
  const userIds = [...new Set([me.userId, ...input.userIds])];
  const agentIds = [...new Set(input.agentIds)];
  const okUsers = await db
    .select({ id: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, me.workspaceId), inArray(members.userId, userIds)));
  const okAgents = agentIds.length
    ? await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, me.workspaceId),
            inArray(agents.id, agentIds),
            isNull(agents.archivedAt),
          ),
        )
    : [];
  if (okUsers.length !== userIds.length || okAgents.length !== agentIds.length)
    throw new HttpError(400, "wiki.access.principal", "Everyone on the list must be in this workspace");
  return {
    kind: "private",
    principals: [...userIds.map(userKey), ...agentIds.map(agentKey)].sort(),
  };
}

export const accessInput = z.union([
  z.null(),
  z.object({ kind: z.literal("channel"), channelId: z.string().min(1).max(64) }).strict(),
  z
    .object({
      kind: z.literal("private"),
      userIds: z.array(z.string().min(1).max(64)).max(200),
      agentIds: z.array(z.string().min(1).max(64)).max(100),
    })
    .strict(),
]);

export async function accessView(db: Db, access: WikiAccess | null): Promise<WikiAccessView | null> {
  if (!access) return null;
  if (access.kind === "channel") {
    const [ch] = await db
      .select({ name: channels.name })
      .from(channels)
      .where(eq(channels.id, access.channelId));
    return { kind: "channel", channelId: access.channelId, channelName: ch?.name ?? null };
  }
  const userIds = access.principals.filter((p) => p.startsWith("user:")).map((p) => p.slice(5));
  const agentIds = access.principals.filter((p) => p.startsWith("agent:")).map((p) => p.slice(6));
  const [people, bots] = await Promise.all([
    userIds.length
      ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))
      : [],
    agentIds.length
      ? db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds))
      : [],
  ]);
  return {
    kind: "private",
    people: userIds.map((id) => ({ id, name: people.find((p) => p.id === id)?.name ?? null })),
    agents: agentIds.map((id) => ({ id, name: bots.find((a) => a.id === id)?.name ?? null })),
  };
}
