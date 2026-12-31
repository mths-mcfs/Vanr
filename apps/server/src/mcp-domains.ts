import type { ActorRef, BaseLinkedRow, CalendarEvent, FileKind, Memory, MemoryScope } from "@vanr/contract";
import { isTextual } from "@vanr/core/file-type";
import { isStorable } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, ilike, isNull, or } from "drizzle-orm";
import { agentInWorkspace } from "./agents";
import { readableDatabasesSql, viewerOfMember } from "./bases/access";
import {
  cellText,
  databaseById,
  linkedTitles,
  namesOf,
  type RowRow,
  type TableRow,
  tableIn,
  toSummaries,
} from "./bases/core";
import { redactRowComputed, unreadableDerivedPropIds } from "./bases/derived-access";
import { queryRows } from "./bases/query";
import { busyOf, eventFor, eventsInRange, expand, toEvent } from "./calendar/calendar";
import type { AppDeps, WorkspaceMember } from "./context";
import { contentOf, fileBytes, fileFor, textOf, versionOf, visibleFilesSql } from "./drive/drive";
import { HttpError } from "./http";
import { visibleTo } from "./memory/agent-memory";
import { viewMemories, viewMemory } from "./memory/view";
import { memoryFor } from "./routes/memories";
import { viewerOf } from "./wiki/wiki";

const { dbDatabases, dbTables, dbViews, files, memories } = schema;

export const MAX_TEXT = 20_000;
export const MCP_CALENDAR_MAX_DAYS = 90;
const MAX_CELL_TEXT = 500;
const MAX_DRIVE_INLINE_BYTES = 2 * 1024 * 1024;
const BASE_RESOURCE_ROWS = 50;
const BASE_ROW_RESERVE = 4_000;
const CALENDAR_RESOURCE_PAST_DAYS = 30;
const CALENDAR_RESOURCE_FUTURE_DAYS = 90;
const BUSY_CAP = 200;
const CUT_SUFFIX = "\n…(cut)";

export class McpToolError extends Error {}

export const NOT_VISIBLE = "Not found or not visible to you.";
export const cut = (s: string) =>
  s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - CUT_SUFFIX.length)}${CUT_SUFFIX}` : s;
export const toolMissing = () => new McpToolError(NOT_VISIBLE);

export async function orMissing<T>(read: Promise<T>, onMissing: () => Error = toolMissing): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw onMissing();
    throw err;
  }
}

const personRef = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });
const escapeLike = (s: string) => s.replace(/[%_\\]/g, "\\$&");

async function resolveBaseTable(
  deps: AppDeps,
  me: WorkspaceMember,
  baseId: string,
  tableId: string | undefined,
  onMissing: () => Error,
) {
  if (!isStorable(baseId) || (tableId !== undefined && !isStorable(tableId))) throw onMissing();
  const viewer = viewerOfMember(me);
  const base = await orMissing(databaseById(deps.db, viewer, baseId), onMissing);
  if (tableId) {
    const table = await orMissing(tableIn(deps.db, viewer, base.id, tableId), onMissing);
    return { base, table };
  }
  const [own] = await deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id)).limit(1);
  if (own) return { base, table: own };
  const [view] = await deps.db.select().from(dbViews).where(eq(dbViews.databaseId, base.id)).limit(1);
  if (!view) throw onMissing();
  const table = await orMissing(tableIn(deps.db, viewer, base.id, view.tableId), onMissing);
  return { base, table };
}

function rowValues(
  table: TableRow,
  row: RowRow,
  names: Awaited<ReturnType<typeof namesOf>>,
  linked: Readonly<Record<string, BaseLinkedRow>>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const def of table.defs) {
    const text = cellText(def, row, names, linked);
    if (text) values[def.name] = text.length > MAX_CELL_TEXT ? `${text.slice(0, MAX_CELL_TEXT - 1)}…` : text;
  }
  return values;
}

export async function listBasesRead(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { q?: string; limit?: number },
): Promise<string> {
  if (input.q && !isStorable(input.q)) return "No bases.";
  const access = readableDatabasesSql(viewerOfMember(me));
  const where = input.q ? and(access, ilike(dbDatabases.title, `%${escapeLike(input.q)}%`)) : access;
  const rows = await deps.db
    .select()
    .from(dbDatabases)
    .where(where)
    .orderBy(desc(dbDatabases.updatedAt))
    .limit(input.limit ?? 50);
  if (!rows.length) return "No bases.";
  const summaries = await toSummaries(deps.db, rows, viewerOf(me));
  return cut(
    JSON.stringify(
      summaries.map((b) => ({
        id: b.id,
        title: b.title,
        kind: b.kind,
        tableId: b.tableId,
        rowCount: b.rowCount,
        page: b.page,
        updatedAt: b.updatedAt,
      })),
      null,
      1,
    ),
  );
}

type ColumnMeta = { id: string; name: string; type: string };
type QueryRowItem = { id: string; values: Record<string, string> };

function budgetColumns<T>(
  allColumns: readonly T[],
  fits: (columns: T[], columnsTruncated: boolean) => boolean,
): { columns: T[]; columnsTruncated: boolean } {
  if (fits([...allColumns], false)) return { columns: [...allColumns], columnsTruncated: false };
  let lo = 0;
  let hi = allColumns.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(allColumns.slice(0, mid), true)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { columns: allColumns.slice(0, best), columnsTruncated: true };
}

function shrinkRowToFit(
  row: QueryRowItem,
  nextCursor: string | null,
  serialize: (rows: QueryRowItem[], nextCursor: string | null, truncated: boolean) => string,
): string {
  for (const cap of [250, 120, 60, 24, 8]) {
    const shrunkValues: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.values)) {
      shrunkValues[k] = v.length > cap ? `${v.slice(0, cap - 1)}…` : v;
    }
    const out = serialize([{ id: row.id, values: shrunkValues }], nextCursor, true);
    if (out.length <= MAX_TEXT) return out;
  }
  const shrunkValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(row.values)) {
    const val = v.length > 24 ? `${v.slice(0, 23)}…` : v;
    const candidate = { ...shrunkValues, [k]: val };
    if (serialize([{ id: row.id, values: candidate }], nextCursor, true).length > MAX_TEXT) break;
    shrunkValues[k] = val;
  }
  return serialize([{ id: row.id, values: shrunkValues }], nextCursor, true);
}

export async function queryBaseRead(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { baseId: string; tableId?: string; search?: string; limit?: number; cursor?: string },
): Promise<string> {
  if ((input.search && !isStorable(input.search)) || (input.cursor && !isStorable(input.cursor))) {
    throw new McpToolError("Invalid search or cursor.");
  }
  const { base, table } = await resolveBaseTable(deps, me, input.baseId, input.tableId, toolMissing);
  const viewer = viewerOfMember(me);
  const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
  let page: Awaited<ReturnType<typeof queryRows>>;
  try {
    page = await queryRows(
      deps.db,
      table,
      {
        search: input.search,
        limit: input.limit ?? 25,
        cursor: input.cursor ?? null,
      },
      { now: deps.now().getTime(), me: personRef(me), hiddenProps },
    );
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) throw new McpToolError(err.message);
    throw err;
  }
  const [names, linked] = await Promise.all([
    namesOf(deps.db, me.workspaceId),
    linkedTitles(deps.db, table, page.rows, viewer),
  ]);
  const offset = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
  const allColumns: ColumnMeta[] = table.defs.map((d) => ({ id: d.id, name: d.name, type: d.type }));
  const allItems: QueryRowItem[] = page.rows.map((r) => ({
    id: r.id,
    values: rowValues(table, redactRowComputed(r, hiddenProps, table), names, linked),
  }));
  const serializeWithColumns = (
    columns: ColumnMeta[],
    columnsTruncated: boolean,
    rows: QueryRowItem[],
    nextCursor: string | null,
    truncated: boolean,
  ) =>
    JSON.stringify(
      {
        baseId: base.id,
        title: base.title,
        tableId: table.id,
        columns,
        ...(columnsTruncated ? { columnsTruncated: true, totalColumns: allColumns.length } : {}),
        total: page.total,
        nextCursor,
        ...(truncated ? { truncated: true } : {}),
        rows,
      },
      null,
      1,
    );

  const full = serializeWithColumns(allColumns, false, allItems, page.nextCursor, false);
  if (full.length <= MAX_TEXT) return full;

  if (allItems.length === 0) {
    const { columns, columnsTruncated } = budgetColumns(
      allColumns,
      (cols, truncated) =>
        serializeWithColumns(cols, truncated, [], page.nextCursor, false).length <= MAX_TEXT,
    );
    return serializeWithColumns(columns, columnsTruncated, [], page.nextCursor, false);
  }

  const maxNextCursor = String(offset + allItems.length);
  const { columns, columnsTruncated } = budgetColumns(
    allColumns,
    (cols, truncated) =>
      serializeWithColumns(cols, truncated, [], maxNextCursor, true).length <= MAX_TEXT - BASE_ROW_RESERVE,
  );
  const serialize = (rows: QueryRowItem[], nextCursor: string | null, truncated: boolean) =>
    serializeWithColumns(columns, columnsTruncated, rows, nextCursor, truncated);

  const allWithBudgetedCols = serialize(allItems, page.nextCursor, false);
  if (allWithBudgetedCols.length <= MAX_TEXT) return allWithBudgetedCols;

  let lo = 1;
  let hi = allItems.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = serialize(allItems.slice(0, mid), String(offset + mid), true);
    if (candidate.length <= MAX_TEXT) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best >= 1) {
    return serialize(allItems.slice(0, best), String(offset + best), true);
  }
  const hasMore = allItems.length > 1 || page.nextCursor !== null;
  const firstRow = allItems[0];
  if (!firstRow) return serialize([], null, false);
  return shrinkRowToFit(firstRow, hasMore ? String(offset + 1) : null, serialize);
}

export async function listBaseResources(deps: AppDeps, me: WorkspaceMember, max: number) {
  const rows = await deps.db
    .select()
    .from(dbDatabases)
    .where(readableDatabasesSql(viewerOfMember(me)))
    .orderBy(desc(dbDatabases.updatedAt))
    .limit(max);
  const summaries = await toSummaries(deps.db, rows, viewerOf(me));
  return summaries.map((b) => ({
    uri: `vanr://bases/${encodeURIComponent(b.id)}`,
    name: b.id,
    title: b.title,
    description: `${b.rowCount} rows`,
    mimeType: "text/markdown",
  }));
}

export async function readBaseMarkdown(
  deps: AppDeps,
  me: WorkspaceMember,
  baseId: string,
  onMissing: () => Error,
): Promise<string> {
  const { base, table } = await resolveBaseTable(deps, me, baseId, undefined, onMissing);
  const viewer = viewerOfMember(me);
  const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
  const page = await queryRows(
    deps.db,
    table,
    { limit: BASE_RESOURCE_ROWS, cursor: null },
    { now: deps.now().getTime(), me: personRef(me), hiddenProps },
  );
  const [names, linked] = await Promise.all([
    namesOf(deps.db, me.workspaceId),
    linkedTitles(deps.db, table, page.rows, viewer),
  ]);
  const header = `# ${base.title}\n\nBase ID: ${base.id}\nTable ID: ${table.id}\nTotal rows: ${page.total}\nTotal columns: ${table.defs.length}`;
  const allColLines = table.defs.map((d) => `- ${d.name} (${d.type})`);
  const formatColsSection = (lines: string[], truncated: boolean) => {
    if (!allColLines.length) return "";
    const note = truncated ? `\n… (${lines.length} of ${allColLines.length} columns shown)` : "";
    return `## Columns\n${lines.join("\n")}${note}`;
  };
  const allRowLines = page.rows.map(
    (r) =>
      `- ${r.id}: ${JSON.stringify(rowValues(table, redactRowComputed(r, hiddenProps, table), names, linked))}`,
  );
  const fullColsSection = formatColsSection(allColLines, false);
  const fullRowsSection = allRowLines.length
    ? `## Rows (showing ${allRowLines.length} of ${page.total})\n${allRowLines.join("\n")}`
    : "## Rows\nNo rows.";
  const full = [header, fullColsSection, fullRowsSection].filter(Boolean).join("\n\n");
  if (full.length <= MAX_TEXT) return full;

  const reserveForRows = allRowLines.length > 0 ? BASE_ROW_RESERVE : `\n\n${fullRowsSection}`.length;
  const { columns: colLines, columnsTruncated } = budgetColumns(allColLines, (lines, truncated) => {
    const colsSection = formatColsSection(lines, truncated);
    return [header, colsSection].filter(Boolean).join("\n\n").length <= MAX_TEXT - reserveForRows;
  });
  const colsSection = formatColsSection(colLines, columnsTruncated);
  const prefix = [header, colsSection].filter(Boolean).join("\n\n");
  if (!allRowLines.length) {
    return cut(`${prefix}\n\n${fullRowsSection}`);
  }
  const includedRows: string[] = [];
  for (const line of allRowLines) {
    const candidate = `${prefix}\n\n## Rows (showing ${includedRows.length + 1} of ${page.total})\n${[...includedRows, line].join("\n")}`;
    if (candidate.length > MAX_TEXT) break;
    includedRows.push(line);
  }
  if (!includedRows.length && page.rows[0]) {
    const first = page.rows[0];
    const rowHeader = `${prefix}\n\n## Rows (showing 1 of ${page.total})\n- ${first.id}: `;
    const budget = Math.max(0, MAX_TEXT - rowHeader.length);
    const values = rowValues(table, redactRowComputed(first, hiddenProps, table), names, linked);
    const kept: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      const short = v.length > 60 ? `${v.slice(0, 59)}…` : v;
      const next = { ...kept, [k]: short };
      if (JSON.stringify(next).length > budget) break;
      kept[k] = short;
    }
    return cut(`${rowHeader}${JSON.stringify(kept)}`);
  }
  return cut(
    `${prefix}\n\n## Rows (showing ${includedRows.length} of ${page.total})\n${includedRows.join("\n")}`,
  );
}

export const DRIVE_FILE_KINDS = [
  "document",
  "table",
  "diff",
  "diagram",
  "html",
  "file",
] as const satisfies readonly FileKind[];

export async function listFilesRead(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { q?: string; kind?: FileKind; limit?: number },
): Promise<string> {
  if (input.q && !isStorable(input.q)) return "No files.";
  const rows = await deps.db
    .select()
    .from(files)
    .where(
      and(
        eq(files.workspaceId, me.workspaceId),
        isNull(files.deletedAt),
        visibleFilesSql(personRef(me), me.workspaceId),
        input.q ? ilike(files.title, `%${escapeLike(input.q)}%`) : undefined,
        input.kind ? eq(files.kind, input.kind) : undefined,
      ),
    )
    .orderBy(desc(files.updatedAt))
    .limit(input.limit ?? 50);
  if (!rows.length) return "No files.";
  return cut(
    JSON.stringify(
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        version: r.version,
        channelId: r.channelId,
        updatedAt: r.updatedAt.toISOString(),
      })),
      null,
      1,
    ),
  );
}

export async function listDriveResources(deps: AppDeps, me: WorkspaceMember, max: number) {
  const rows = await deps.db
    .select()
    .from(files)
    .where(
      and(
        eq(files.workspaceId, me.workspaceId),
        isNull(files.deletedAt),
        visibleFilesSql(personRef(me), me.workspaceId),
      ),
    )
    .orderBy(desc(files.updatedAt))
    .limit(max);
  return rows.map((r) => ({
    uri: `vanr://drive/${encodeURIComponent(r.id)}`,
    name: r.id,
    title: r.title,
    description: `${r.kind} · v${r.version}`,
    mimeType: "text/markdown",
  }));
}

export async function readFileMarkdown(
  deps: AppDeps,
  me: WorkspaceMember,
  fileId: string,
  onMissing: () => Error = toolMissing,
): Promise<string> {
  if (!isStorable(fileId)) throw onMissing();
  const row = await orMissing(fileFor(deps.db, me.workspaceId, fileId, personRef(me)), onMissing);
  const v = await orMissing(versionOf(deps.db, row), onMissing);
  const metaLines = [
    `# ${row.title}`,
    `File ID: ${row.id} | Kind: ${row.kind} | Version: ${v.version} | Updated: ${row.updatedAt.toISOString()}`,
  ];

  if (!v.blobKey) {
    const content = contentOf(v);
    switch (content.kind) {
      case "document":
        return cut(`${metaLines.join("\n")}\n\n${content.markdown}`);
      case "table": {
        const header = `| ${content.columns.join(" | ")} |`;
        const sep = `| ${content.columns.map(() => "---").join(" | ")} |`;
        const body = content.rows.map((r) => `| ${r.join(" | ")} |`).join("\n");
        return cut(`${metaLines.join("\n")}\n\n${header}\n${sep}${body ? `\n${body}` : ""}`);
      }
      case "diff": {
        const parts = content.files.map((f) => `## ${f.path}\n\`\`\`diff\n${f.patch}\n\`\`\``).join("\n\n");
        return cut(`${metaLines.join("\n")}\n\n${parts}`);
      }
      case "diagram":
        return cut(`${metaLines.join("\n")}\n\n\`\`\`mermaid\n${content.mermaid}\n\`\`\``);
      case "html":
        return cut(`${metaLines.join("\n")}\n\n\`\`\`html\n${content.html}\n\`\`\``);
      case "file":
        return cut(metaLines.join("\n"));
    }
  }

  const type = v.detectedType ?? v.contentType ?? "application/octet-stream";
  const size = v.size ?? 0;
  metaLines.push(`Filename: ${v.fileName ?? "file"} | Type: ${type} | Size: ${size} bytes`);

  if (size > MAX_DRIVE_INLINE_BYTES) {
    return cut(
      `${metaLines.join("\n")}\n\nOversized file (${size} bytes): file content is not returned over MCP.`,
    );
  }

  const storedText = textOf(v);
  if (storedText !== null) {
    return cut(`${metaLines.join("\n")}\n\n${storedText}`);
  }

  if (v.detectedType && isTextual(v.detectedType)) {
    const blob = await fileBytes(deps, v);
    if (blob) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(blob.bytes);
      return cut(`${metaLines.join("\n")}\n\n${decoded}`);
    }
  }

  const notice =
    v.extractStatus === "pending"
      ? `Binary file (${type}, ${size} bytes): text extraction is pending; raw binary bytes are not returned over MCP.`
      : `Binary file (${type}, ${size} bytes): raw binary bytes are not returned over MCP.`;
  return cut(`${metaLines.join("\n")}\n\n${notice}`);
}

export const MEMORY_SCOPES = ["workspace", "person", "agent"] as const satisfies readonly MemoryScope[];

function formatMemoryMarkdown(m: Memory): string {
  const meta = [
    `# Memory ${m.id}`,
    `Scope: ${m.scope}${m.agentId ? ` | Agent: ${m.agentId}` : ""}${m.path ? ` | Path: ${m.path}` : ""}${m.kind ? ` | Kind: ${m.kind}` : ""}${m.pinned ? " | Pinned" : ""}`,
    m.origin?.channel ? `Origin channel: #${m.origin.channel}` : "",
    `Updated: ${m.updatedAt}`,
  ].filter(Boolean);
  return cut(`${meta.join("\n")}\n\n${m.text}`);
}

function visibleMemoriesStoreFilter(me: WorkspaceMember, scope?: MemoryScope, agentId?: string) {
  if (agentId) {
    return and(eq(memories.scope, "agent"), eq(memories.agentId, agentId));
  }
  if (scope === "workspace") return eq(memories.scope, "workspace");
  if (scope === "person") return and(eq(memories.scope, "person"), eq(memories.ownerUserId, me.userId));
  if (scope === "agent") return eq(memories.scope, "agent");
  return or(
    eq(memories.scope, "workspace"),
    and(eq(memories.scope, "person"), eq(memories.ownerUserId, me.userId)),
    eq(memories.scope, "agent"),
  );
}

export async function listMemoriesRead(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { scope?: MemoryScope; agentId?: string; limit?: number },
): Promise<string> {
  if (input.agentId) {
    if (!isStorable(input.agentId)) throw toolMissing();
    if (input.scope && input.scope !== "agent") return "No memories.";
    await orMissing(agentInWorkspace(deps.db, me.workspaceId, input.agentId), toolMissing);
  }
  const rows = await deps.db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, me.workspaceId),
        eq(memories.archived, false),
        visibleTo(me),
        visibleMemoriesStoreFilter(me, input.scope, input.agentId),
      ),
    )
    .orderBy(desc(memories.pinned), desc(memories.updatedAt))
    .limit(input.limit ?? 50);
  if (!rows.length) return "No memories.";
  const viewed = await viewMemories(deps.db, me, rows);
  return cut(
    JSON.stringify(
      viewed.map((m) => ({
        id: m.id,
        scope: m.scope,
        agentId: m.agentId,
        path: m.path,
        kind: m.kind,
        pinned: m.pinned,
        originChannel: m.origin?.channel ?? null,
        preview: m.text.length > 200 ? `${m.text.slice(0, 199)}…` : m.text,
        updatedAt: m.updatedAt,
      })),
      null,
      1,
    ),
  );
}

export async function listMemoryResources(deps: AppDeps, me: WorkspaceMember, max: number) {
  const rows = await deps.db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, me.workspaceId),
        eq(memories.archived, false),
        visibleTo(me),
        visibleMemoriesStoreFilter(me),
      ),
    )
    .orderBy(desc(memories.pinned), desc(memories.updatedAt))
    .limit(max);
  const viewed = await viewMemories(deps.db, me, rows);
  return viewed.map((m) => ({
    uri: `vanr://memories/${encodeURIComponent(m.id)}`,
    name: m.id,
    title: m.path ? `${m.scope}:${m.path}` : `${m.scope} memory`,
    description: m.text.slice(0, 120),
    mimeType: "text/markdown",
  }));
}

export async function readMemoryMarkdown(
  deps: AppDeps,
  me: WorkspaceMember,
  memoryId: string,
  onMissing: () => Error = toolMissing,
): Promise<string> {
  if (!isStorable(memoryId)) throw onMissing();
  const { row } = await orMissing(memoryFor(deps, me, memoryId), onMissing);
  const viewed = await viewMemory(deps.db, me, row);
  return formatMemoryMarkdown(viewed);
}

function formatEventMarkdown(event: CalendarEvent): string {
  const lines = [
    `# ${event.title}`,
    `Event ID: ${event.id}`,
    event.allDay
      ? `When: ${event.startDate ?? event.start} to ${event.endDate ?? event.end} (all day, ${event.timezone})`
      : `When: ${event.start} to ${event.end} (${event.timezone})`,
    event.location ? `Location: ${event.location}` : "",
    event.recurrence ? `Recurrence: ${event.recurrence}` : "",
    event.participants.length
      ? `Participants: ${event.participants.map((p) => `${p.type}:${p.id}`).join(", ")}`
      : "Participants: workspace-wide",
  ].filter(Boolean);
  return cut(event.description ? `${lines.join("\n")}\n\n${event.description}` : lines.join("\n"));
}

export async function listCalendarEventsRead(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { from?: string; to?: string; includeBusy?: boolean; limit?: number },
): Promise<string> {
  const from = input.from ? new Date(input.from) : deps.now();
  const to = input.to ? new Date(input.to) : new Date(from.getTime() + 14 * 86_400_000);
  if (
    !Number.isFinite(from.getTime()) ||
    !Number.isFinite(to.getTime()) ||
    to <= from ||
    to.getTime() - from.getTime() > MCP_CALENDAR_MAX_DAYS * 86_400_000
  ) {
    throw new McpToolError(`Calendar range must be positive and at most ${MCP_CALENDAR_MAX_DAYS} days.`);
  }
  const rows = await eventsInRange(deps.db, me, from, to);
  const expanded = rows
    .flatMap((row) => expand(row, from, to))
    .sort((a, b) => a.start.localeCompare(b.start))
    .slice(0, input.limit ?? 100);
  const busy = input.includeBusy
    ? (await busyOf(deps.db, me.workspaceId, [me.userId], from, to, BUSY_CAP)).map((b) => ({
        start: b.start.toISOString(),
        end: b.end.toISOString(),
      }))
    : undefined;
  if (!expanded.length && !busy?.length) return "No calendar events in range.";
  return cut(
    JSON.stringify(
      {
        from: from.toISOString(),
        to: to.toISOString(),
        events: expanded.map((e) => ({
          id: e.id,
          title: e.title,
          start: e.start,
          end: e.end,
          allDay: e.allDay,
          timezone: e.timezone,
          location: e.location,
          recurrence: e.recurrence,
        })),
        ...(busy ? { busy } : {}),
      },
      null,
      1,
    ),
  );
}

export async function listCalendarResources(deps: AppDeps, me: WorkspaceMember, max: number) {
  const now = deps.now();
  const from = new Date(now.getTime() - CALENDAR_RESOURCE_PAST_DAYS * 86_400_000);
  const to = new Date(now.getTime() + CALENDAR_RESOURCE_FUTURE_DAYS * 86_400_000);
  const rows = await eventsInRange(deps.db, me, from, to);
  return rows
    .flatMap((row) => {
      const first = expand(row, from, to)[0];
      return first ? [{ row, first }] : [];
    })
    .sort((a, b) => a.first.start.localeCompare(b.first.start))
    .slice(0, max)
    .map(({ row, first }) => ({
      uri: `vanr://calendar/${encodeURIComponent(row.id)}`,
      name: row.id,
      title: row.title,
      description: `${first.start} – ${first.end}`,
      mimeType: "text/markdown",
    }));
}

export async function readCalendarEventMarkdown(
  deps: AppDeps,
  me: WorkspaceMember,
  eventId: string,
  onMissing: () => Error = toolMissing,
): Promise<string> {
  if (!isStorable(eventId)) throw onMissing();
  const row = await orMissing(eventFor(deps.db, me, eventId), onMissing);
  return formatEventMarkdown(toEvent(row));
}
