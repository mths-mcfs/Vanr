import type * as T from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "../context";
import { badRequest } from "../http";
import { visibleDeskConversationsSql } from "./access";

const { externalBridges: bridges, externalConversations: convs } = schema;

type ConvRow = typeof convs.$inferSelect;
type DeskQueueDirection = "asc" | "desc";

const CURSOR_MAX_LENGTH = 256;
const CURSOR_CHARS = /^[A-Za-z0-9_-]+$/;
const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const deskQueueCursorSchema = z
  .object({
    v: z.literal(1),
    d: z.enum(["asc", "desc"]),
    t: z
      .string()
      .regex(CURSOR_TIMESTAMP)
      .refine((value) => {
        const year = Number(value.slice(0, 4));
        const ms = Date.parse(value);
        return year >= 1 && !Number.isNaN(ms) && new Date(ms).toISOString() === value;
      }),
    id: z.string().min(1).max(128),
  })
  .strict();

export type DeskQueueCursor = z.infer<typeof deskQueueCursorSchema>;

export interface DeskQueueFilter {
  platform?: T.DeskPlatform;
  bridgeId?: string;
  status?: T.DeskConversationStatus;
  assignedUserId?: string;
  mine?: boolean;
  unassigned?: boolean;
  sectorId?: string;
  pauseReason?: T.DeskPauseReason;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface DeskQueuePage {
  conversations: T.DeskConversation[];
  nextCursor: string | null;
}

export function toDeskConversation(
  row: Omit<ConvRow, "contactId"> & { contactId?: string | null },
): T.DeskConversation {
  const {
    workspaceId: _w,
    contactId: _cid,
    inboundSeq: _is,
    bindingRevision: _br,
    automationGeneration: _ag,
    pauseSlaNotifiedAt: _psn,
    pausedAt,
    pauseExpiresAt,
    pauseSlaAt,
    lastMessageAt,
    createdAt,
    updatedAt,
    ...rest
  } = row;
  return {
    ...rest,
    pausedAt: pausedAt?.toISOString() ?? null,
    pauseExpiresAt: pauseExpiresAt?.toISOString() ?? null,
    pauseSlaAt: pauseSlaAt?.toISOString() ?? null,
    lastMessageAt: lastMessageAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

export function encodeDeskQueueCursor(dir: DeskQueueDirection, t: string, id: string): string {
  const payload: DeskQueueCursor = { v: 1, d: dir, t, id };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeDeskQueueCursor(cursor: string, expectedDir: DeskQueueDirection): DeskQueueCursor {
  const invalid = () => badRequest("Invalid cursor", { field: "cursor" });
  if (cursor.length < 1 || cursor.length > CURSOR_MAX_LENGTH || !CURSOR_CHARS.test(cursor)) {
    throw invalid();
  }
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) {
    throw invalid();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid();
  }
  const parsed = deskQueueCursorSchema.safeParse(raw);
  if (!parsed.success || parsed.data.d !== expectedDir) {
    throw invalid();
  }
  return parsed.data;
}

export async function listDeskConversations(
  deps: AppDeps,
  me: WorkspaceMember,
  filter: DeskQueueFilter = {},
): Promise<DeskQueuePage> {
  if (filter.mine && filter.unassigned) {
    throw badRequest("Cannot combine mine and unassigned filters", { field: "mine" });
  }
  if (filter.unassigned && filter.assignedUserId) {
    throw badRequest("Cannot combine unassigned and assignedUserId filters", { field: "unassigned" });
  }
  if (filter.mine && filter.assignedUserId) {
    throw badRequest("Cannot combine mine and assignedUserId filters", { field: "mine" });
  }

  const dir: DeskQueueDirection = filter.status === "pending" ? "asc" : "desc";
  const sortAtSql = sql`date_trunc('milliseconds', coalesce(${convs.lastMessageAt}, ${convs.createdAt}))`;
  const sortAtTextSql = sql<string>`to_char(${sortAtSql} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

  const conds = [visibleDeskConversationsSql(me)];
  if (filter.platform) conds.push(eq(convs.platform, filter.platform));
  if (filter.bridgeId) conds.push(eq(convs.bridgeId, filter.bridgeId));
  if (filter.status) conds.push(eq(convs.status, filter.status));
  if (filter.mine) conds.push(eq(convs.assignedUserId, me.userId));
  if (filter.unassigned) conds.push(isNull(convs.assignedUserId));
  if (filter.assignedUserId) conds.push(eq(convs.assignedUserId, filter.assignedUserId));
  if (filter.pauseReason) conds.push(eq(convs.pauseReason, filter.pauseReason));
  if (filter.sectorId) {
    conds.push(
      sql`exists (select 1 from ${bridges} where ${bridges.workspaceId} = ${convs.workspaceId} and ${bridges.id} = ${convs.bridgeId} and ${bridges.sectorId} = ${filter.sectorId})`,
    );
  }
  const q = filter.q?.trim();
  if (q) {
    const pat = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    const search = or(
      ilike(convs.contactName, pat),
      ilike(convs.contactHandle, pat),
      ilike(convs.subject, pat),
      ilike(convs.lastMessagePreview, pat),
    );
    if (search) conds.push(search);
  }
  if (filter.cursor !== undefined) {
    const cur = decodeDeskQueueCursor(filter.cursor, dir);
    conds.push(
      dir === "asc"
        ? sql`(${sortAtSql}, ${convs.id}) > (${cur.t}::timestamptz, ${cur.id})`
        : sql`(${sortAtSql}, ${convs.id}) < (${cur.t}::timestamptz, ${cur.id})`,
    );
  }

  const rawLimit = filter.limit ?? 50;
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50, 1), 200);
  const rows = await deps.db
    .select({ row: convs, sortAt: sortAtTextSql })
    .from(convs)
    .where(and(...conds))
    .orderBy(dir === "asc" ? asc(sortAtSql) : desc(sortAtSql), dir === "asc" ? asc(convs.id) : desc(convs.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    conversations: page.map((r) => toDeskConversation(r.row)),
    nextCursor: hasMore && last ? encodeDeskQueueCursor(dir, last.sortAt, last.row.id) : null,
  };
}
