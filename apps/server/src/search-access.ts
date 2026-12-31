import { type Db, schema } from "@vanr/engine/db";
import type { SearchAccess } from "@vanr/engine/search-pg";
import { and, eq, sql } from "drizzle-orm";
import { publicDbRowSql, readableDbRowSql } from "./bases/access";
import { visibleProjectsSql } from "./work-access";

const { agents, channelMemberships, channels, files, issues, members, projects } = schema;

// biome-ignore lint/suspicious/noExplicitAny: a raw row of db.execute
function rowsOf(result: unknown): Record<string, any>[] {
  if (Array.isArray(result)) return result;
  return (result as { rows?: Record<string, unknown>[] }).rows ?? [];
}

export function dbAccess(db: Db): SearchAccess {
  return {
    async readable(workspaceId, principal) {
      const [type, id] = principal.split(":") as [string, string];
      if (type === "user") {
        const [m] = await db
          .select({ id: members.userId })
          .from(members)
          .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, id)));
        if (!m) return null;
        const rows = await db.execute(sql`
          select c.id from ${channels} c
          where c.workspace_id = ${workspaceId}
            and ((c.kind = 'channel' and c.visibility = 'public')
              or exists (select 1 from ${channelMemberships} cm
                where cm.channel_id = c.id and cm.member_type = 'person' and cm.member_id = ${id}))`);
        return rowsOf(rows).map((r) => String(r.id));
      }
      if (type === "agent") {
        const [a] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, id)));
        if (!a) return null;
        const rows = await db.execute(sql`
          select c.id from ${channels} c join ${channelMemberships} cm on cm.channel_id = c.id
          where c.workspace_id = ${workspaceId} and c.archived_at is null
            and cm.member_type = 'agent' and cm.member_id = ${id}`);
        return rowsOf(rows).map((r) => String(r.id));
      }
      return null;
    },
    async isPublicChannel(channelId) {
      const [c] = await db
        .select({ kind: channels.kind, visibility: channels.visibility })
        .from(channels)
        .where(eq(channels.id, channelId));
      return c?.kind === "channel" && c.visibility === "public";
    },
    publicChannelSql(channelIdColumn) {
      return sql`exists (
        select 1 from ${channels} ch
        where ch.id = ${channelIdColumn} and ch.kind = 'channel' and ch.visibility = 'public'
      )`;
    },
    sourceAccessSql(viewer, c) {
      return sql`(
        (${c.sourceKind} <> 'issue' or exists (
          select 1 from ${issues}
          where ${issues.id} = ${c.sourceId}
            and ${issues.workspaceId} = ${viewer.workspaceId}
            and (${issues.projectId} is null or ${issues.projectId} in (
              select ${projects.id} from ${projects} where ${visibleProjectsSql(viewer)}
            ))
        ))
        and (${c.sourceKind} <> 'file' or exists (
          select 1 from ${files}
          where ${files.id} = ${c.sourceId}
            and ${files.workspaceId} = ${viewer.workspaceId}
            and ${files.deletedAt} is null
            and (${files.projectId} is null or ${files.projectId} in (
              select ${projects.id} from ${projects} where ${visibleProjectsSql(viewer)}
            ))
        ))
        and (${c.sourceKind} <> 'db_row' or ${readableDbRowSql(viewer, c.sourceId)})
      )`;
    },
    cloudEmbedSourceSql(c) {
      return sql`(
        (${c.sourceKind} <> 'issue' or exists (
          select 1 from ${issues}
          where ${issues.id} = ${c.sourceId}
            and (${issues.projectId} is null or exists (
              select 1 from ${projects}
              where ${projects.id} = ${issues.projectId}
                and ${projects.workspaceId} = ${issues.workspaceId}
                and ${projects.visibility} = 'workspace'
            ))
        ))
        and (${c.sourceKind} <> 'file' or exists (
          select 1 from ${files}
          where ${files.id} = ${c.sourceId}
            and ${files.deletedAt} is null
            and (${files.projectId} is null or exists (
              select 1 from ${projects}
              where ${projects.id} = ${files.projectId}
                and ${projects.workspaceId} = ${files.workspaceId}
                and ${projects.visibility} = 'workspace'
            ))
        ))
        and (${c.sourceKind} <> 'db_row' or ${publicDbRowSql(c.sourceId)})
      )`;
    },
  };
}
