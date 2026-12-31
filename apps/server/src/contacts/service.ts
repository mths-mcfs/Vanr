import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { readableDatabasesSql, viewerOfMember } from "../bases/access";
import type { AppDeps, WorkspaceMember } from "../context";
import { isUniqueViolation, pgConstraint } from "../db-errors";
import { lockWorkspaceKeyShare, visibleDeskConversationsSql } from "../desk/access";
import { toDeskConversation } from "../desk/queue";
import { badRequest, conflict, forbidden, notFound } from "../http";
import {
  type DeskContactBaseRowMeta,
  type DeskContactDetail,
  type DeskContactIdentityDto,
  type DeskContactIdentityKind,
  type DeskContactSummary,
  normalizeContactIdentity,
} from "./types";

export {
  type InboundContactLinkInput,
  linkInboundDeskContact,
  linkInboundDeskConversation,
  resolveOrLinkInboundContactInTx,
} from "./inbound-link";

const {
  dbDatabases,
  dbRows,
  dbTables,
  deskContactIdentities: identitiesTbl,
  deskContacts: contactsTbl,
  externalBridges,
  externalConversations: convsTbl,
  members,
} = schema;

type ContactRow = typeof contactsTbl.$inferSelect;
type IdentityRow = typeof identitiesTbl.$inferSelect;

const IDENTITY_UNIQUE_CONSTRAINT = "desk_contact_identities_ws_plat_kind_val_uq";
const CURSOR_CHARS = /^[A-Za-z0-9_-]+$/;
const CURSOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const contactCursorSchema = z
  .object({
    v: z.literal(1),
    t: z
      .string()
      .regex(CURSOR_TS)
      .refine((v) => {
        const ms = Date.parse(v);
        return Number(v.slice(0, 4)) >= 1 && !Number.isNaN(ms) && new Date(ms).toISOString() === v;
      }),
    id: z.string().min(1).max(128),
  })
  .strict();

export interface DeskContactIdentityInput {
  platform: T.DeskPlatform;
  identityKind: DeskContactIdentityKind;
  value: string;
  verified?: boolean;
  bridgeId?: string | null;
}

export interface DeskContactListFilter {
  q?: string;
  baseRowId?: string;
  cursor?: string;
  limit?: number;
}

export interface DeskContactListPage {
  contacts: DeskContactSummary[];
  nextCursor: string | null;
}

export const toDeskContactIdentityDto = (row: IdentityRow): DeskContactIdentityDto => ({
  id: row.id,
  contactId: row.contactId,
  platform: row.platform,
  identityKind: row.identityKind,
  identityValue: row.identityValue,
  rawValue: row.rawValue,
  verified: row.verified,
  bridgeId: row.bridgeId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export async function isLiveConfigureMember(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
): Promise<boolean> {
  const [row] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)))
    .limit(1);
  return row ? can(row.role, "configure") : false;
}

function decodeContactCursor(cursor: string): { t: string; id: string } {
  const invalid = () => badRequest("Invalid cursor", { field: "cursor" });
  if (cursor.length < 1 || cursor.length > 256 || !CURSOR_CHARS.test(cursor)) throw invalid();
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) throw invalid();
  try {
    const parsed = contactCursorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success) throw invalid();
    return { t: parsed.data.t, id: parsed.data.id };
  } catch {
    throw invalid();
  }
}

function mapIdentityUniqueError(err: unknown): never {
  if (isUniqueViolation(err)) {
    const constraint = pgConstraint(err);
    if (!constraint || constraint === IDENTITY_UNIQUE_CONSTRAINT) {
      throw conflict("contact.identity_exists", "This identity is already linked to a contact");
    }
  }
  throw err;
}

async function assertBridgesInWorkspace(
  db: Db,
  workspaceId: string,
  ids: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueIds = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (uniqueIds.length === 0) return;
  const rows = await db
    .select({ id: externalBridges.id })
    .from(externalBridges)
    .where(and(eq(externalBridges.workspaceId, workspaceId), inArray(externalBridges.id, uniqueIds)));
  if (rows.length !== uniqueIds.length) throw notFound("Bridge not found");
}

async function readAccessibleBaseRowMap(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
  rowIds: readonly string[],
): Promise<Map<string, DeskContactBaseRowMeta>> {
  const uniqueIds = [...new Set(rowIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      rowId: dbRows.id,
      tableId: dbTables.id,
      databaseId: dbDatabases.id,
      databaseTitle: dbDatabases.title,
    })
    .from(dbRows)
    .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, me.workspaceId)))
    .innerJoin(
      dbDatabases,
      and(eq(dbDatabases.id, dbTables.databaseId), eq(dbDatabases.workspaceId, me.workspaceId)),
    )
    .where(
      and(
        eq(dbRows.workspaceId, me.workspaceId),
        inArray(dbRows.id, uniqueIds),
        readableDatabasesSql(viewerOfMember(me)),
      ),
    );
  return new Map(rows.map((r) => [r.rowId, r]));
}

export async function readAccessibleBaseRowMeta(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
  baseRowId: string | null,
): Promise<DeskContactBaseRowMeta | null> {
  if (!baseRowId) return null;
  return (await readAccessibleBaseRowMap(db, me, [baseRowId])).get(baseRowId) ?? null;
}

export async function assertReadableBaseRow(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
  baseRowId: string,
): Promise<DeskContactBaseRowMeta> {
  const row = await readAccessibleBaseRowMeta(db, me, baseRowId);
  if (!row) throw notFound("Base row not found");
  return row;
}

async function lockEditableContact(
  tx: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
  contactId: string,
): Promise<{ contact: ContactRow; canConfigure: boolean }> {
  await lockWorkspaceKeyShare(tx, me.workspaceId);
  const canConfigure = await isLiveConfigureMember(tx, me);
  const [contact] = await tx
    .select()
    .from(contactsTbl)
    .where(
      and(
        eq(contactsTbl.workspaceId, me.workspaceId),
        eq(contactsTbl.id, contactId),
        isNull(contactsTbl.erasedAt),
      ),
    )
    .for("update");
  if (!contact) throw notFound("Contact not found");
  if (!canConfigure) {
    const [hit] = await tx
      .select({ id: convsTbl.id })
      .from(convsTbl)
      .where(and(eq(convsTbl.contactId, contactId), visibleDeskConversationsSql(me)))
      .limit(1);
    if (!hit) throw notFound("Contact not found");
  }
  if (contact.mergedIntoContactId !== null) {
    throw conflict("contact.already_merged", "Cannot modify a merged contact");
  }
  return { contact, canConfigure };
}

const toSummary = (
  row: ContactRow,
  canConfigure: boolean,
  baseRow: DeskContactBaseRowMeta | null,
  identities: DeskContactIdentityDto[],
  stats: { count: number; lastInteractionAt: string | null; lastMessagePreview: string | null },
): DeskContactSummary => ({
  id: row.id,
  displayName: row.displayName,
  notes: canConfigure ? row.notes : null,
  baseRowId: baseRow ? row.baseRowId : null,
  baseRow,
  mergedIntoContactId: row.mergedIntoContactId,
  mergedAt: row.mergedAt?.toISOString() ?? null,
  visibleConversationCount: stats.count,
  lastInteractionAt: stats.lastInteractionAt,
  lastMessagePreview: stats.lastMessagePreview,
  identities,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export async function listDeskContacts(
  deps: Pick<AppDeps, "db">,
  me: WorkspaceMember,
  filter: DeskContactListFilter = {},
): Promise<DeskContactListPage> {
  const canConfigure = await isLiveConfigureMember(deps.db, me);
  const sortAtSql = sql`date_trunc('milliseconds', ${contactsTbl.updatedAt})`;
  const sortAtTextSql = sql<string>`to_char(${sortAtSql} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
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
  if (filter.baseRowId) {
    conds.push(eq(contactsTbl.baseRowId, filter.baseRowId));
    conds.push(
      sql`exists (select 1 from ${dbRows} inner join ${dbTables} on ${dbTables.id} = ${dbRows.tableId} and ${dbTables.workspaceId} = ${me.workspaceId} inner join ${dbDatabases} on ${dbDatabases.id} = ${dbTables.databaseId} and ${dbDatabases.workspaceId} = ${me.workspaceId} where ${dbRows.workspaceId} = ${me.workspaceId} and ${dbRows.id} = ${contactsTbl.baseRowId} and ${readableDatabasesSql(viewerOfMember(me))})`,
    );
  }
  const q = filter.q?.trim();
  if (q) {
    const pat = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    const parts = [
      ilike(contactsTbl.displayName, pat),
      sql`exists (select 1 from ${identitiesTbl} where ${identitiesTbl.workspaceId} = ${me.workspaceId} and ${identitiesTbl.contactId} = ${contactsTbl.id} and (${ilike(identitiesTbl.identityValue, pat)} or ${ilike(identitiesTbl.rawValue, pat)}))`,
      sql`exists (select 1 from ${convsTbl} where ${convsTbl.contactId} = ${contactsTbl.id} and ${visibleDeskConversationsSql(me)} and (${ilike(convsTbl.contactName, pat)} or ${ilike(convsTbl.contactHandle, pat)}))`,
    ];
    if (canConfigure) parts.push(ilike(contactsTbl.notes, pat));
    const search = or(...parts);
    if (search) conds.push(search);
  }
  if (filter.cursor !== undefined) {
    const cur = decodeContactCursor(filter.cursor);
    conds.push(sql`(${sortAtSql}, ${contactsTbl.id}) < (${cur.t}::timestamptz, ${cur.id})`);
  }

  const rawLimit = filter.limit ?? 50;
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50, 1), 200);
  const rows = await deps.db
    .select({ row: contactsTbl, sortAt: sortAtTextSql })
    .from(contactsTbl)
    .where(and(...conds))
    .orderBy(desc(sortAtSql), desc(contactsTbl.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const contactIds = page.map((item) => item.row.id);

  const identityMap = new Map<string, DeskContactIdentityDto[]>();
  const statsMap = new Map<
    string,
    { count: number; lastInteractionAt: string | null; lastMessagePreview: string | null }
  >();
  let baseRowMap = new Map<string, DeskContactBaseRowMeta>();

  if (contactIds.length > 0) {
    const lastAtSql = sql`coalesce(${convsTbl.lastMessageAt}, ${convsTbl.createdAt})`;
    const [identities, countRows, latestRows, fetchedBaseRows] = await Promise.all([
      deps.db
        .select()
        .from(identitiesTbl)
        .where(
          and(eq(identitiesTbl.workspaceId, me.workspaceId), inArray(identitiesTbl.contactId, contactIds)),
        )
        .orderBy(asc(identitiesTbl.createdAt), asc(identitiesTbl.id)),
      deps.db
        .select({
          contactId: convsTbl.contactId,
          count: sql<number>`count(*)::int`,
          lastAt: sql<Date | string | null>`max(${lastAtSql})`,
        })
        .from(convsTbl)
        .where(and(inArray(convsTbl.contactId, contactIds), visibleDeskConversationsSql(me)))
        .groupBy(convsTbl.contactId),
      deps.db
        .selectDistinctOn([convsTbl.contactId], {
          contactId: convsTbl.contactId,
          lastMessagePreview: convsTbl.lastMessagePreview,
        })
        .from(convsTbl)
        .where(and(inArray(convsTbl.contactId, contactIds), visibleDeskConversationsSql(me)))
        .orderBy(convsTbl.contactId, desc(lastAtSql), desc(convsTbl.id)),
      readAccessibleBaseRowMap(
        deps.db,
        me,
        page.map((item) => item.row.baseRowId).filter((id): id is string => id !== null),
      ),
    ]);
    baseRowMap = fetchedBaseRows;
    for (const idRow of identities) {
      const list = identityMap.get(idRow.contactId) ?? [];
      list.push(toDeskContactIdentityDto(idRow));
      identityMap.set(idRow.contactId, list);
    }
    const previewMap = new Map(
      latestRows.filter((r) => r.contactId).map((r) => [r.contactId as string, r.lastMessagePreview]),
    );
    for (const r of countRows) {
      if (!r.contactId) continue;
      const lastAt =
        r.lastAt instanceof Date
          ? r.lastAt.toISOString()
          : typeof r.lastAt === "string"
            ? new Date(r.lastAt).toISOString()
            : null;
      statsMap.set(r.contactId, {
        count: Number(r.count),
        lastInteractionAt: lastAt,
        lastMessagePreview: previewMap.get(r.contactId) ?? null,
      });
    }
  }

  const last = page.at(-1);
  return {
    contacts: page.map(({ row }) =>
      toSummary(
        row,
        canConfigure,
        row.baseRowId ? (baseRowMap.get(row.baseRowId) ?? null) : null,
        identityMap.get(row.id) ?? [],
        statsMap.get(row.id) ?? { count: 0, lastInteractionAt: null, lastMessagePreview: null },
      ),
    ),
    nextCursor:
      hasMore && last
        ? Buffer.from(JSON.stringify({ v: 1 as const, t: last.sortAt, id: last.row.id }), "utf8").toString(
            "base64url",
          )
        : null,
  };
}

export async function getDeskContact(
  deps: Pick<AppDeps, "db">,
  me: WorkspaceMember,
  contactId: string,
): Promise<DeskContactDetail> {
  const canConfigure = await isLiveConfigureMember(deps.db, me);
  const [contact] = await deps.db
    .select()
    .from(contactsTbl)
    .where(
      and(
        eq(contactsTbl.workspaceId, me.workspaceId),
        eq(contactsTbl.id, contactId),
        isNull(contactsTbl.erasedAt),
      ),
    )
    .limit(1);
  if (!contact) throw notFound("Contact not found");
  const lastAtSql = sql`coalesce(${convsTbl.lastMessageAt}, ${convsTbl.createdAt})`;
  const [convRows, identityRows, baseRow] = await Promise.all([
    deps.db
      .select()
      .from(convsTbl)
      .where(and(eq(convsTbl.contactId, contact.id), visibleDeskConversationsSql(me)))
      .orderBy(desc(lastAtSql), desc(convsTbl.id)),
    deps.db
      .select()
      .from(identitiesTbl)
      .where(and(eq(identitiesTbl.workspaceId, me.workspaceId), eq(identitiesTbl.contactId, contact.id)))
      .orderBy(asc(identitiesTbl.createdAt), asc(identitiesTbl.id)),
    readAccessibleBaseRowMeta(deps.db, me, contact.baseRowId),
  ]);
  if (!canConfigure && convRows.length === 0) throw notFound("Contact not found");
  const latest = convRows[0];
  return {
    ...toSummary(contact, canConfigure, baseRow, identityRows.map(toDeskContactIdentityDto), {
      count: convRows.length,
      lastInteractionAt: latest ? (latest.lastMessageAt ?? latest.createdAt).toISOString() : null,
      lastMessagePreview: latest?.lastMessagePreview ?? null,
    }),
    conversations: convRows.map(toDeskConversation),
  };
}

export async function createDeskContact(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  input: {
    displayName?: string | null;
    notes?: string | null;
    baseRowId?: string | null;
    identities?: DeskContactIdentityInput[];
  },
): Promise<DeskContactDetail> {
  const normalized = (input.identities ?? []).map((item) => ({
    ...item,
    ...normalizeContactIdentity(item.platform, item.identityKind, item.value),
    verified: item.verified === true,
    bridgeId: item.bridgeId ?? null,
  }));
  const now = deps.now();
  const created = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, me.workspaceId);
    if (!(await isLiveConfigureMember(tx, me))) throw forbidden();
    const baseRow = input.baseRowId ? await assertReadableBaseRow(tx, me, input.baseRowId) : null;
    await assertBridgesInWorkspace(
      tx,
      me.workspaceId,
      normalized.map((i) => i.bridgeId),
    );
    const contactId = newId("dct");
    const [contact] = await tx
      .insert(contactsTbl)
      .values({
        id: contactId,
        workspaceId: me.workspaceId,
        displayName: input.displayName?.trim() || null,
        notes: input.notes ?? null,
        baseRowId: input.baseRowId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!contact) throw new Error("Failed to insert contact");
    let insertedIdentities: IdentityRow[] = [];
    if (normalized.length > 0) {
      try {
        insertedIdentities = await tx
          .insert(identitiesTbl)
          .values(
            normalized.map((i) => ({
              id: newId("dci"),
              workspaceId: me.workspaceId,
              contactId,
              platform: i.platform,
              identityKind: i.identityKind,
              identityValue: i.identityValue,
              rawValue: i.rawValue,
              verified: i.verified,
              bridgeId: i.bridgeId,
              createdAt: now,
              updatedAt: now,
            })),
          )
          .returning();
      } catch (err) {
        mapIdentityUniqueError(err);
      }
    }
    return { contact, insertedIdentities, baseRow };
  });
  return {
    ...toSummary(
      created.contact,
      true,
      created.baseRow,
      created.insertedIdentities.map(toDeskContactIdentityDto),
      {
        count: 0,
        lastInteractionAt: null,
        lastMessagePreview: null,
      },
    ),
    conversations: [],
  };
}

export async function updateDeskContact(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  contactId: string,
  input: { displayName?: string | null; notes?: string | null; baseRowId?: string | null },
): Promise<DeskContactDetail> {
  const now = deps.now();
  await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const { contact, canConfigure } = await lockEditableContact(tx, me, contactId);
    if (!canConfigure && input.notes !== undefined)
      throw forbidden("Only workspace admins can edit contact notes");
    if (input.baseRowId !== undefined) {
      if (!canConfigure && contact.baseRowId !== null) await assertReadableBaseRow(tx, me, contact.baseRowId);
      if (typeof input.baseRowId === "string") await assertReadableBaseRow(tx, me, input.baseRowId);
    }
    const patch: Partial<typeof contactsTbl.$inferInsert> = { updatedAt: now };
    if (input.displayName !== undefined) patch.displayName = input.displayName?.trim() || null;
    if (input.notes !== undefined) patch.notes = input.notes;
    if (input.baseRowId !== undefined) patch.baseRowId = input.baseRowId;
    await tx
      .update(contactsTbl)
      .set(patch)
      .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, contactId)));
  });
  return getDeskContact(deps, me, contactId);
}

export async function addDeskContactIdentity(
  deps: Pick<AppDeps, "db" | "now">,
  me: WorkspaceMember,
  contactId: string,
  input: DeskContactIdentityInput,
): Promise<DeskContactIdentityDto> {
  const normalized = normalizeContactIdentity(input.platform, input.identityKind, input.value);
  const now = deps.now();
  const row = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockEditableContact(tx, me, contactId);
    await assertBridgesInWorkspace(tx, me.workspaceId, [input.bridgeId]);
    try {
      const [inserted] = await tx
        .insert(identitiesTbl)
        .values({
          id: newId("dci"),
          workspaceId: me.workspaceId,
          contactId,
          platform: input.platform,
          identityKind: input.identityKind,
          identityValue: normalized.identityValue,
          rawValue: normalized.rawValue,
          verified: input.verified === true,
          bridgeId: input.bridgeId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new Error("Failed to insert contact identity");
      await tx
        .update(contactsTbl)
        .set({ updatedAt: now })
        .where(and(eq(contactsTbl.workspaceId, me.workspaceId), eq(contactsTbl.id, contactId)));
      return inserted;
    } catch (err) {
      mapIdentityUniqueError(err);
    }
  });
  return toDeskContactIdentityDto(row);
}
