import { type ActorRef, can, PERMISSIONS } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import type { WorkspaceMember } from "../context";
import { canSeeFile, visibleFilesSql } from "../drive/drive";
import { notFound } from "../http";
import { canReadPage, readablePagesSql, type WikiViewer } from "../wiki/access";

const {
  agents,
  channels,
  dbDatabases,
  dbRows,
  dbTables,
  files,
  knowledgePages,
  knowledgeWatchers,
  members,
  projects,
  searchChunks,
  sectorGrants,
  sectorMembers,
  sectors,
} = schema;

export const DB_ROW_CHUNK_MARKER = "db_row_v2";

type DatabaseRow = typeof dbDatabases.$inferSelect;
type TableRow = typeof dbTables.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Tx;

const CONFIGURE_ROLES = [...PERMISSIONS.configure];

export interface BaseViewer {
  workspaceId: string;
  userId?: string;
  agentId?: string;
  sectorIds?: readonly string[];
  requireActiveSector?: boolean;
}

export type BaseAccessRow = Pick<DatabaseRow, "id" | "workspaceId" | "sectorId" | "pageId" | "sourceFileId">;

export const viewerOfMember = (me: Pick<WorkspaceMember, "workspaceId" | "userId">): BaseViewer => ({
  workspaceId: me.workspaceId,
  userId: me.userId,
});

export const viewerOfBaseActor = (workspaceId: string, actor: ActorRef): BaseViewer =>
  actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };

function wikiViewerOf(viewer: BaseViewer): WikiViewer {
  return {
    workspaceId: viewer.workspaceId,
    ...(viewer.userId ? { userId: viewer.userId } : {}),
    ...(viewer.agentId ? { agentId: viewer.agentId } : {}),
  };
}

function publicFileVisibilitySql(): SQL {
  return and(
    sql`(${files.channelId} is null or exists (
      select 1 from ${channels}
      where ${channels.id} = ${files.channelId}
        and ${channels.workspaceId} = ${files.workspaceId}
        and ${channels.kind} = 'channel'
        and ${channels.visibility} = 'public'
    ))`,
    sql`(${files.projectId} is null or exists (
      select 1 from ${projects}
      where ${projects.id} = ${files.projectId}
        and ${projects.workspaceId} = ${files.workspaceId}
        and ${projects.visibility} = 'workspace'
    ))`,
  ) as SQL;
}

async function canSeePublicFile(
  db: Queryable,
  file: Pick<typeof files.$inferSelect, "workspaceId" | "channelId" | "projectId">,
  lock?: "share",
): Promise<boolean> {
  if (file.channelId !== null) {
    const chQuery = db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.id, file.channelId),
          eq(channels.workspaceId, file.workspaceId),
          eq(channels.kind, "channel"),
          eq(channels.visibility, "public"),
        ),
      )
      .limit(1);
    const [ch] = await (lock === "share" ? chQuery.for("share") : chQuery);
    if (!ch) return false;
  }
  if (file.projectId !== null) {
    const projQuery = db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.id, file.projectId),
          eq(projects.workspaceId, file.workspaceId),
          eq(projects.visibility, "workspace"),
        ),
      )
      .limit(1);
    const [proj] = await (lock === "share" ? projQuery.for("share") : projQuery);
    if (!proj) return false;
  }
  return true;
}

export function readableDatabasesSql(viewer: BaseViewer): SQL {
  if (!viewer.userId && !viewer.agentId && viewer.sectorIds === undefined) return sql`false`;
  const ws = viewer.workspaceId;
  const parts: SQL[] = [eq(dbDatabases.workspaceId, ws)];

  if (viewer.userId) {
    parts.push(sql`exists (
      select 1 from ${members}
      where ${members.workspaceId} = ${ws}
        and ${members.userId} = ${viewer.userId}
    )`);
  }

  if (viewer.agentId) {
    parts.push(sql`exists (
      select 1 from ${agents}
      where ${agents.workspaceId} = ${ws}
        and ${agents.id} = ${viewer.agentId}
        and ${agents.archivedAt} is null
    )`);
  }

  if (viewer.requireActiveSector) {
    parts.push(sql`(${dbDatabases.sectorId} is null or exists (
      select 1 from ${sectors}
      where ${sectors.workspaceId} = ${ws}
        and ${sectors.id} = ${dbDatabases.sectorId}
        and ${sectors.archivedAt} is null
    ))`);
  }

  const sectorChecks: SQL[] = [];
  if (viewer.userId) {
    sectorChecks.push(sql`(
      exists (
        select 1 from ${members}
        where ${members.workspaceId} = ${ws}
          and ${members.userId} = ${viewer.userId}
          and ${inArray(members.role, CONFIGURE_ROLES)}
      )
      or exists (
        select 1 from ${sectorMembers}
        where ${sectorMembers.workspaceId} = ${ws}
          and ${sectorMembers.sectorId} = ${dbDatabases.sectorId}
          and ${sectorMembers.userId} = ${viewer.userId}
      )
    )`);
  }
  if (viewer.sectorIds !== undefined || viewer.agentId) {
    const ids = [...new Set(viewer.sectorIds ?? [])];
    if (ids.length === 0) {
      sectorChecks.push(sql`false`);
    } else {
      sectorChecks.push(sql`(
        ${inArray(dbDatabases.sectorId, ids)}
        or exists (
          select 1 from ${sectorGrants}
          where ${sectorGrants.workspaceId} = ${ws}
            and ${sectorGrants.resourceKind} = 'database'
            and ${sectorGrants.resourceId} = ${dbDatabases.id}
            and ${inArray(sectorGrants.sectorId, ids)}
            and ${sectorGrants.revokedAt} is null
        )
      )`);
    }
  }
  parts.push(or(isNull(dbDatabases.sectorId), and(...sectorChecks)) as SQL);

  parts.push(sql`(${dbDatabases.pageId} is null or exists (
    select 1 from ${knowledgePages}
    where ${knowledgePages.id} = ${dbDatabases.pageId}
      and ${knowledgePages.workspaceId} = ${ws}
      and ${knowledgePages.deletedAt} is null
      and ${readablePagesSql(wikiViewerOf(viewer))}
  ))`);

  const fileChecks: SQL[] = [];
  if (viewer.userId) fileChecks.push(visibleFilesSql({ type: "person", id: viewer.userId }, ws));
  if (viewer.agentId) fileChecks.push(visibleFilesSql({ type: "agent", id: viewer.agentId }, ws));
  if (fileChecks.length === 0) fileChecks.push(publicFileVisibilitySql());
  parts.push(sql`(${dbDatabases.sourceFileId} is null or exists (
    select 1 from ${files}
    where ${files.id} = ${dbDatabases.sourceFileId}
      and ${files.workspaceId} = ${ws}
      and ${files.deletedAt} is null
      and ${and(...fileChecks)}
  ))`);

  return and(...parts) as SQL;
}

export function publicDatabasesSql(workspaceId?: string): SQL {
  const parts: SQL[] = [
    isNull(dbDatabases.sectorId),
    sql`(${dbDatabases.pageId} is null or exists (
      select 1 from ${knowledgePages}
      where ${knowledgePages.id} = ${dbDatabases.pageId}
        and ${knowledgePages.workspaceId} = ${dbDatabases.workspaceId}
        and ${knowledgePages.deletedAt} is null
        and ${ne(knowledgePages.docStatus, "archived")}
        and ${knowledgePages.access} is null
        and ${knowledgePages.sectorId} is null
    ))`,
    sql`(${dbDatabases.sourceFileId} is null or exists (
      select 1 from ${files}
      where ${files.id} = ${dbDatabases.sourceFileId}
        and ${files.workspaceId} = ${dbDatabases.workspaceId}
        and ${files.deletedAt} is null
        and ${publicFileVisibilitySql()}
    ))`,
  ];
  if (workspaceId !== undefined) parts.unshift(eq(dbDatabases.workspaceId, workspaceId));
  return and(...parts) as SQL;
}

export async function isPublicDatabase(
  db: Queryable,
  workspaceId: string,
  databaseId: string,
  opts?: { lock?: "share" },
): Promise<boolean> {
  const lock = opts?.lock;
  const baseQuery = db
    .select({
      sectorId: dbDatabases.sectorId,
      pageId: dbDatabases.pageId,
      sourceFileId: dbDatabases.sourceFileId,
    })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.id, databaseId)))
    .limit(1);
  const [base] = await (lock === "share" ? baseQuery.for("share") : baseQuery);
  if (!base || base.sectorId !== null) return false;
  if (base.pageId !== null) {
    const pageQuery = db
      .select({ id: knowledgePages.id })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, workspaceId),
          eq(knowledgePages.id, base.pageId),
          isNull(knowledgePages.deletedAt),
          ne(knowledgePages.docStatus, "archived"),
          isNull(knowledgePages.access),
          isNull(knowledgePages.sectorId),
        ),
      )
      .limit(1);
    const [page] = await (lock === "share" ? pageQuery.for("share") : pageQuery);
    if (!page) return false;
  }
  if (base.sourceFileId !== null) {
    const fileQuery = db
      .select({
        workspaceId: files.workspaceId,
        channelId: files.channelId,
        projectId: files.projectId,
      })
      .from(files)
      .where(
        and(eq(files.workspaceId, workspaceId), eq(files.id, base.sourceFileId), isNull(files.deletedAt)),
      )
      .limit(1);
    const [file] = await (lock === "share" ? fileQuery.for("share") : fileQuery);
    if (!file || !(await canSeePublicFile(db, file, lock))) return false;
  }
  return true;
}

export async function canReadDatabase(
  db: Queryable,
  viewer: BaseViewer,
  row: BaseAccessRow,
): Promise<boolean> {
  if (row.workspaceId !== viewer.workspaceId) return false;
  if (!viewer.userId && !viewer.agentId && viewer.sectorIds === undefined) return false;
  const ws = viewer.workspaceId;

  let memberRole: (typeof members.$inferSelect)["role"] | null = null;
  if (viewer.userId) {
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, ws), eq(members.userId, viewer.userId)))
      .limit(1);
    if (!member) return false;
    memberRole = member.role;
  }

  if (viewer.agentId) {
    const [agent] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, ws), eq(agents.id, viewer.agentId), isNull(agents.archivedAt)))
      .limit(1);
    if (!agent) return false;
  }

  if (row.sectorId !== null) {
    if (viewer.requireActiveSector) {
      const [active] = await db
        .select({ id: sectors.id })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, ws), eq(sectors.id, row.sectorId), isNull(sectors.archivedAt)))
        .limit(1);
      if (!active) return false;
    }
    if (viewer.userId && (!memberRole || !can(memberRole, "configure"))) {
      const [sm] = await db
        .select({ userId: sectorMembers.userId })
        .from(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, ws),
            eq(sectorMembers.sectorId, row.sectorId),
            eq(sectorMembers.userId, viewer.userId),
          ),
        )
        .limit(1);
      if (!sm) return false;
    }
    if (viewer.sectorIds !== undefined || viewer.agentId) {
      const ids = [...new Set(viewer.sectorIds ?? [])];
      if (ids.length === 0) return false;
      if (!ids.includes(row.sectorId)) {
        const [grant] = await db
          .select({ id: sectorGrants.id })
          .from(sectorGrants)
          .where(
            and(
              eq(sectorGrants.workspaceId, ws),
              eq(sectorGrants.resourceKind, "database"),
              eq(sectorGrants.resourceId, row.id),
              inArray(sectorGrants.sectorId, ids),
              isNull(sectorGrants.revokedAt),
            ),
          )
          .limit(1);
        if (!grant) return false;
      }
    }
  }

  if (row.pageId !== null) {
    const [page] = await db
      .select({
        workspaceId: knowledgePages.workspaceId,
        access: knowledgePages.access,
        deletedAt: knowledgePages.deletedAt,
      })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, ws), eq(knowledgePages.id, row.pageId)))
      .limit(1);
    if (!page || page.deletedAt || !(await canReadPage(db as Db, wikiViewerOf(viewer), page))) {
      return false;
    }
  }

  if (row.sourceFileId !== null) {
    const [file] = await db
      .select()
      .from(files)
      .where(and(eq(files.workspaceId, ws), eq(files.id, row.sourceFileId), isNull(files.deletedAt)))
      .limit(1);
    if (!file) return false;
    if (viewer.userId && !(await canSeeFile(db as Db, file, { type: "person", id: viewer.userId }))) {
      return false;
    }
    if (viewer.agentId && !(await canSeeFile(db as Db, file, { type: "agent", id: viewer.agentId }))) {
      return false;
    }
    if (!viewer.userId && !viewer.agentId && !(await canSeePublicFile(db, file))) {
      return false;
    }
  }

  return true;
}

export async function readableDatabaseById(
  db: Queryable,
  viewer: BaseViewer,
  id: string,
): Promise<DatabaseRow> {
  const [row] = await db
    .select()
    .from(dbDatabases)
    .where(and(eq(dbDatabases.id, id), readableDatabasesSql(viewer)))
    .limit(1);
  if (!row) throw notFound("Database not found");
  return row;
}

export async function canReadBaseForSectors(
  db: Queryable,
  workspaceId: string,
  sectorIds: readonly string[],
  databaseId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: dbDatabases.id })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.id, databaseId), readableDatabasesSql({ workspaceId, sectorIds })))
    .limit(1);
  return !!row;
}

export async function readableTableById(
  db: Queryable,
  viewer: BaseViewer,
  tableId: string,
): Promise<TableRow> {
  const [row] = await db
    .select({ table: dbTables })
    .from(dbTables)
    .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
    .where(
      and(
        eq(dbTables.id, tableId),
        eq(dbTables.workspaceId, viewer.workspaceId),
        readableDatabasesSql(viewer),
      ),
    )
    .limit(1);
  if (!row) throw notFound("Table not found");
  return row.table;
}

export async function readableDatabaseBySourceFile(
  db: Queryable,
  viewer: BaseViewer,
  fileId: string,
): Promise<DatabaseRow | null> {
  const [existing] = await db
    .select()
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, viewer.workspaceId), eq(dbDatabases.sourceFileId, fileId)))
    .limit(1);
  if (!existing) return null;
  if (!(await canReadDatabase(db, viewer, existing))) throw notFound("File not found");
  return existing;
}

export function readableDbRowSql(viewer: BaseViewer, sourceId: SQL): SQL {
  return sql`exists (
    select 1 from ${dbRows} "acl_db_row"
    inner join ${dbTables} "acl_db_table"
      on "acl_db_table"."id" = "acl_db_row"."table_id"
      and "acl_db_table"."workspace_id" = ${viewer.workspaceId}
    inner join ${dbDatabases}
      on ${dbDatabases.id} = "acl_db_table"."database_id"
    where "acl_db_row"."id" = ${sourceId}
      and "acl_db_row"."workspace_id" = ${viewer.workspaceId}
      and ${readableDatabasesSql(viewer)}
      and exists (
        select 1 from ${searchChunks} "acl_db_chunk"
        where "acl_db_chunk"."source_kind" = 'db_row'
          and "acl_db_chunk"."source_id" = "acl_db_row"."id"
          and "acl_db_chunk"."is_facets" @> array[${DB_ROW_CHUNK_MARKER}]::text[]
      )
  )`;
}

export function publicDbRowSql(sourceId: SQL): SQL {
  return sql`exists (
    select 1 from ${dbRows} "acl_db_row"
    inner join ${dbTables} "acl_db_table"
      on "acl_db_table"."id" = "acl_db_row"."table_id"
      and "acl_db_table"."workspace_id" = "acl_db_row"."workspace_id"
    inner join ${dbDatabases}
      on ${dbDatabases.id} = "acl_db_table"."database_id"
      and ${dbDatabases.workspaceId} = "acl_db_row"."workspace_id"
    where "acl_db_row"."id" = ${sourceId}
      and ${publicDatabasesSql()}
      and exists (
        select 1 from ${searchChunks} "acl_db_chunk"
        where "acl_db_chunk"."source_kind" = 'db_row'
          and "acl_db_chunk"."source_id" = "acl_db_row"."id"
          and "acl_db_chunk"."is_facets" @> array[${DB_ROW_CHUNK_MARKER}]::text[]
      )
  )`;
}

export function readableDecisionBasesSql(viewer: BaseViewer, kindCol: SQL, payloadCol: SQL): SQL {
  const accessSql = readableDatabasesSql(viewer);
  const readsKey = (key: string) => sql`(${payloadCol}->>${key} is null or exists (
    select 1 from ${dbDatabases}
    where ${dbDatabases.id} = ${payloadCol}->>${key}
      and ${accessSql}
  ))`;
  const readsDeps = sql`(
    ${payloadCol}->'depDatabaseIds' is null
    or ${payloadCol}->'depDatabaseIds' = 'null'::jsonb
    or (
      jsonb_typeof(${payloadCol}->'depDatabaseIds') = 'array'
      and not exists (
        select 1 from jsonb_array_elements(${payloadCol}->'depDatabaseIds') as dep_el(v)
        where jsonb_typeof(dep_el.v) <> 'string'
          or not exists (
            select 1 from ${dbDatabases}
            where ${dbDatabases.id} = (dep_el.v #>> '{}')
              and ${accessSql}
          )
      )
    )
  )`;
  const readsLegacyPremise = sql`(
    ${kindCol} is distinct from 'premise_challenged'
    or (
      ${payloadCol}->>'databaseId' is not null
      and jsonb_typeof(${payloadCol}->'depDatabaseIds') = 'array'
    )
    or (
      ${payloadCol}->>'watcherId' is not null
      and exists (
        select 1 from ${knowledgeWatchers} kw
        where kw.id = ${payloadCol}->>'watcherId'
          and kw.workspace_id = ${viewer.workspaceId}
          and exists (
            select 1 from ${dbDatabases}
            where ${dbDatabases.id} = kw.database_id
              and ${accessSql}
          )
          and exists (
            select 1 from ${dbTables} t
            inner join ${dbDatabases} on ${dbDatabases.id} = t.database_id
            where t.workspace_id = ${viewer.workspaceId}
              and (
                (kw.query_json->>'tableId' is not null and t.id = kw.query_json->>'tableId')
                or (kw.query_json->>'tableId' is null and t.database_id = kw.database_id)
              )
              and ${accessSql}
              and not exists (
                select 1 from jsonb_array_elements(t.defs) as def_el(d)
                where def_el.d->>'type' = 'relation'
                  and def_el.d->'relation'->>'tableId' is not null
                  and not exists (
                    select 1 from ${dbTables} rt
                    inner join ${dbDatabases} on ${dbDatabases.id} = rt.database_id
                    where rt.id = def_el.d->'relation'->>'tableId'
                      and rt.workspace_id = ${viewer.workspaceId}
                      and ${accessSql}
                  )
              )
          )
      )
    )
  )`;
  return and(readsKey("databaseId"), readsKey("sourceDatabaseId"), readsDeps, readsLegacyPremise) as SQL;
}
