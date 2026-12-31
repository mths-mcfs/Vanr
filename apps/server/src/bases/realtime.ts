import type { ActorRef } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { Publisher, RealtimeEvent } from "../realtime/hub";
import { canReadDatabase, isPublicDatabase } from "./access";
import type { TableRow, Tx } from "./core";

const { dbDatabases, members } = schema;

type Queryable = Db | Tx;
export type BaseAudience = "workspace" | string[];
type RealtimeDeps = { hub: Pick<Publisher, "toUser" | "toWorkspace"> };

export async function baseAudience(
  db: Queryable,
  workspaceId: string,
  databaseId: string,
): Promise<BaseAudience> {
  if (await isPublicDatabase(db, workspaceId, databaseId)) return "workspace";
  const [base] = await db
    .select({
      id: dbDatabases.id,
      workspaceId: dbDatabases.workspaceId,
      sectorId: dbDatabases.sectorId,
      pageId: dbDatabases.pageId,
      sourceFileId: dbDatabases.sourceFileId,
    })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.id, databaseId)))
    .limit(1);
  if (!base) return [];
  const wsMembers = await db
    .select({ userId: members.userId })
    .from(members)
    .where(eq(members.workspaceId, workspaceId));
  const recipients: string[] = [];
  for (const m of wsMembers) {
    if (await canReadDatabase(db, { workspaceId, userId: m.userId }, base)) {
      recipients.push(m.userId);
    }
  }
  return recipients;
}

export function emitBaseEvent(
  deps: RealtimeDeps,
  workspaceId: string,
  audience: BaseAudience,
  event: RealtimeEvent,
): void {
  if (audience === "workspace") {
    deps.hub.toWorkspace(workspaceId, event);
    return;
  }
  for (const userId of audience) {
    deps.hub.toUser(workspaceId, userId, event);
  }
}

export async function publishBase(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  databaseId: string,
): Promise<void> {
  const audience = await baseAudience(deps.db, workspaceId, databaseId);
  emitBaseEvent(deps, workspaceId, audience, { type: "base.updated", baseId: databaseId });
}

export async function publishRows(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  table: Pick<TableRow, "id" | "databaseId">,
  change: { rowIds?: string[]; deleted?: string[]; by?: ActorRef },
): Promise<void> {
  const audience = await baseAudience(deps.db, workspaceId, table.databaseId);
  emitBaseEvent(deps, workspaceId, audience, {
    type: "base.rows",
    baseId: table.databaseId,
    tableId: table.id,
    rowIds: change.rowIds ?? [],
    deleted: change.deleted ?? [],
    ...(change.by ? { by: change.by } : {}),
  });
}

export async function publishBaseCreated(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  databaseId: string,
): Promise<void> {
  const audience = await baseAudience(deps.db, workspaceId, databaseId);
  emitBaseEvent(deps, workspaceId, audience, { type: "base.created", baseId: databaseId });
}

export async function publishBaseRecalc(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  table: Pick<TableRow, "id" | "databaseId">,
  processed: number,
  done: boolean,
): Promise<void> {
  const audience = await baseAudience(deps.db, workspaceId, table.databaseId);
  emitBaseEvent(deps, workspaceId, audience, {
    type: "base.recalc",
    baseId: table.databaseId,
    tableId: table.id,
    processed,
    done,
  });
}

export async function baseAudiences(
  db: Queryable,
  workspaceId: string,
  databaseIds: Iterable<string>,
): Promise<Map<string, BaseAudience>> {
  const out = new Map<string, BaseAudience>();
  for (const id of databaseIds) out.set(id, await baseAudience(db, workspaceId, id));
  return out;
}

export function publishBaseDeleted(
  deps: RealtimeDeps,
  workspaceId: string,
  databaseId: string,
  audience: BaseAudience,
): void {
  emitBaseEvent(deps, workspaceId, audience, { type: "base.deleted", baseId: databaseId });
}
