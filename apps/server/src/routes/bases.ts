import type {
  ActorRef,
  BaseAggregateResult,
  BaseBulkResult,
  BaseQueryResult,
  BaseRowDetail,
  BaseSummariesResult,
} from "@vanr/contract";
import { CHART_AGGS } from "@vanr/core/bases/summary";
import {
  effectiveFilter,
  filterSchema,
  sortSchema,
  VIEW_TYPES,
  type ViewConfig,
} from "@vanr/core/bases/view";
import { isStorable, MAX_PROPS, propDefSchema } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, desc, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type ZodType, z } from "zod";
import {
  readableDatabaseById,
  readableDatabasesSql,
  readableTableById,
  viewerOfMember,
} from "../bases/access";
import {
  type DatabaseRow,
  linkedTitles,
  MAX_BODY,
  requireDeleter,
  rowIn,
  tableIn,
  toBase,
  toRow,
  toSummaries,
  toTable,
  toView,
} from "../bases/core";
import { redactRowComputed, redactRowsSnapshot, unreadableDerivedPropIds } from "../bases/derived-access";
import {
  createFromCsv,
  createFromXlsx,
  databaseFromFile,
  exportCsv,
  exportXlsx,
  importCsv,
  importXlsx,
  XLSX_LIMITS,
} from "../bases/io";
import { aggregateRows, MAX_SUMMARIES, queryRows, summarizeRows } from "../bases/query";
import { publishBase } from "../bases/realtime";
import { promoteBaseRowTrust } from "../bases/trust";
import {
  bulkRows,
  createDatabase,
  createRow,
  createView,
  deleteDatabase,
  deleteRows,
  deleteView,
  MAX_BULK_ROWS,
  refreshVolatile,
  saveSchema,
  touchDatabase,
  updateRow,
  updateView,
  viewIn,
} from "../bases/write";
import type { AppEnv, Ctx, WorkspaceMember } from "../context";
import { HttpError, notFound, param, readJson, readQuery } from "../http";
import { viewerOf } from "../wiki/wiki";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { dbDatabases } = schema;
const B = `${WORKSPACE}/bases`;
const me$ = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });
const title = z.string().trim().min(1).max(200);
const icon = z.string().max(40).nullable();
const id = z.string().min(1).max(100);
const csv = z.string().min(1).max(10_000_000);
export const CSV_BODY_LIMIT = 10 * 1024 * 1024 + 64 * 1024;

const isXlsxBinaryContentType = (type: string | undefined) =>
  /^application\/(?:octet-stream|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet)(?:\s*;|$)/i.test(
    type ?? "",
  );

async function readXlsxBinaryBody(c: Context, limit = XLSX_LIMITS.maxBytes): Promise<Uint8Array> {
  if (!isXlsxBinaryContentType(c.req.header("content-type"))) {
    throw new HttpError(
      415,
      "unsupported_media_type",
      "Send binary XLSX bytes (application/vnd.openxmlformats-officedocument.spreadsheetml.sheet or application/octet-stream)",
    );
  }
  const req = c.req.raw;
  const declared = Number(req.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    throw new HttpError(413, "base.xlsx_too_large", "This spreadsheet is too large", { max: limit });
  }
  if (!req.body) {
    throw new HttpError(400, "base.xlsx_empty", "This spreadsheet is empty");
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        throw new HttpError(413, "base.xlsx_too_large", "This spreadsheet is too large", { max: limit });
      }
      chunks.push(next.value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  if (size === 0) {
    throw new HttpError(400, "base.xlsx_empty", "This spreadsheet is empty");
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function attachmentHeader(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "database.xlsx";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

// A NUL or half a surrogate pair doesn't go into Postgres (the insert and the LIKE would give a 500): the edge rejects it.
async function readBody<S extends ZodType>(c: Context, schema: S, limit?: number): Promise<z.infer<S>> {
  const body = await readJson(c, schema, limit);
  if (!isStorable(body))
    throw new HttpError(400, "base.invalid_text", "Text with a NUL or a broken character");
  return body;
}
function idOf(c: Context, name: string): string {
  const value = param(c, name);
  if (!isStorable(value)) throw notFound("Not found");
  return value;
}

async function database(c: Ctx, me: WorkspaceMember) {
  return readableDatabaseById(c.get("deps").db, viewerOfMember(me), idOf(c, "baseId"));
}

async function viewConfigOf(c: Ctx, row: DatabaseRow, tableId: string, viewId?: string): Promise<ViewConfig> {
  if (!viewId) return {};
  const view = await viewIn(c.get("deps").db, row, viewId);
  if (view.tableId !== tableId) throw new HttpError(400, "base.view_table", "This view shows another table");
  return view.config;
}

export function registerBases(app: Hono<AppEnv>) {
  app.get(B, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const rows = await db
      .select()
      .from(dbDatabases)
      .where(readableDatabasesSql(viewerOfMember(me)))
      .orderBy(desc(dbDatabases.updatedAt))
      .limit(500);
    return c.json({ bases: await toSummaries(db, rows, viewerOf(me)) });
  });

  app.post(B, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readBody(
      c,
      z
        .object({
          title,
          icon: icon.optional(),
          pageSlug: z.string().min(1).max(120).optional(),
          linkedTableId: id.optional(),
          titleName: z.string().trim().min(1).max(100).optional(),
        })
        .strict(),
    );
    const row = await createDatabase(deps, { workspaceId: me.workspaceId, actor: me$(me), ...input });
    return c.json(await toBase(deps.db, row, me), 201);
  });

  app.post(`${B}/import`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readBody(c, z.object({ title, csv }).strict(), CSV_BODY_LIMIT);
    const row = await createFromCsv(deps, me.workspaceId, input.title, input.csv, me$(me));
    return c.json(await toBase(deps.db, row, me), 201);
  });

  app.post(`${B}/import.xlsx`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { title: baseTitle } = readQuery(c, z.object({ title }));
    if (!isStorable(baseTitle)) {
      throw new HttpError(400, "base.invalid_text", "Text with a NUL or a broken character");
    }
    const bytes = await readXlsxBinaryBody(c);
    const row = await createFromXlsx(deps, me.workspaceId, baseTitle, bytes, me$(me));
    return c.json(await toBase(deps.db, row, me), 201);
  });

  app.post(`${B}/from-file`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { fileId } = await readBody(c, z.object({ fileId: id }).strict());
    const row = await databaseFromFile(deps, me.workspaceId, fileId, me$(me));
    return c.json(await toBase(deps.db, row, me), 201);
  });

  app.get(`${B}/:baseId`, async (c) => {
    const me = requireMember(c);
    return c.json(await toBase(c.get("deps").db, await database(c, me), me));
  });

  app.patch(`${B}/:baseId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const input = await readBody(c, z.object({ title: title.optional(), icon: icon.optional() }).strict());
    const [saved] = await deps.db
      .update(dbDatabases)
      .set({ ...input, updatedAt: deps.now() })
      .where(and(eq(dbDatabases.id, row.id), readableDatabasesSql(viewer)))
      .returning();
    if (!saved) throw notFound("Database not found");
    await publishBase(deps, me.workspaceId, row.id);
    return c.json(await toBase(deps.db, saved, me));
  });

  app.delete(`${B}/:baseId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await database(c, me);
    requireDeleter(row, me);
    await deleteDatabase(deps, row, viewerOfMember(me));
    return c.body(null, 204);
  });

  app.put(`${B}/:baseId/tables/:tableId/schema`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const input = await readBody(
      c,
      z
        .object({
          defs: z.array(propDefSchema).min(1).max(MAX_PROPS),
          parentVersion: z.number().int().min(1),
        })
        .strict(),
    );
    const saved = await saveSchema(deps, table, input, viewer, row.id);
    return c.json(toTable(saved));
  });

  app.post(`${B}/:baseId/tables/:tableId/query`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    let table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const q = await readBody(
      c,
      z
        .object({
          viewId: id.optional(),
          filter: filterSchema.nullable().optional(),
          within: filterSchema.nullable().optional(),
          sorts: z.array(sortSchema).max(10).optional(),
          groupBy: z.object({ prop: id, hideEmpty: z.boolean().optional() }).strict().nullable().optional(),
          search: z.string().max(200).optional(),
          limit: z.number().int().min(1).max(500).optional(),
          cursor: z.string().max(20).nullable().optional(),
        })
        .strict(),
    );
    table = await refreshVolatile(deps, table);
    const cfg = await viewConfigOf(c, row, table.id, q.viewId);
    const filter = q.filter !== undefined ? q.filter : effectiveFilter(cfg, table.defs);
    const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
    const page = await queryRows(
      deps.db,
      table,
      {
        filter,
        sorts: q.sorts ?? cfg.sorts,
        groupBy: q.groupBy !== undefined ? q.groupBy : (cfg.groupBy ?? null),
        search: q.search,
        within: q.within ?? null,
        limit: q.limit,
        cursor: q.cursor,
      },
      { now: deps.now().getTime(), me: me$(me), hiddenProps },
    );
    return c.json({
      rows: page.rows.map((r) => toRow(redactRowComputed(r, hiddenProps, table), table.databaseId)),
      total: page.total,
      nextCursor: page.nextCursor,
      ...(page.groups ? { groups: page.groups } : {}),
      linked: await linkedTitles(deps.db, table, page.rows, viewer),
    } satisfies BaseQueryResult);
  });

  const narrowing = {
    viewId: id.optional(),
    filter: filterSchema.nullable().optional(),
    within: filterSchema.nullable().optional(),
    search: z.string().max(200).optional(),
  };

  app.post(`${B}/:baseId/tables/:tableId/summaries`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    let table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const q = await readBody(
      c,
      z
        .object({
          ...narrowing,
          summaries: z
            .record(id, z.string().max(30))
            .refine((r) => Object.keys(r).length <= MAX_SUMMARIES)
            .optional(),
        })
        .strict(),
    );
    table = await refreshVolatile(deps, table);
    const cfg = await viewConfigOf(c, row, table.id, q.viewId);
    const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
    const values = await summarizeRows(
      deps.db,
      table,
      {
        filter: q.filter !== undefined ? q.filter : effectiveFilter(cfg, table.defs),
        ...(q.search ? { search: q.search } : {}),
        within: q.within ?? null,
        summaries: q.summaries ?? cfg.summaries ?? {},
      },
      { now: deps.now().getTime(), me: me$(me), hiddenProps },
    );
    return c.json({ values } satisfies BaseSummariesResult);
  });

  app.post(`${B}/:baseId/tables/:tableId/aggregate`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    let table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const q = await readBody(
      c,
      z
        .object({
          ...narrowing,
          x: id.nullable().optional(),
          y: id.nullable().optional(),
          agg: z.enum(CHART_AGGS).optional(),
        })
        .strict(),
    );
    table = await refreshVolatile(deps, table);
    const cfg = await viewConfigOf(c, row, table.id, q.viewId);
    const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
    const result = await aggregateRows(
      deps.db,
      table,
      {
        filter: q.filter !== undefined ? q.filter : effectiveFilter(cfg, table.defs),
        ...(q.search ? { search: q.search } : {}),
        within: q.within ?? null,
        x: q.x !== undefined ? q.x : (cfg.chart?.x ?? null),
        y: q.y !== undefined ? q.y : (cfg.chart?.y ?? null),
        agg: q.agg ?? cfg.chart?.agg ?? "count",
      },
      { now: deps.now().getTime(), me: me$(me), hiddenProps },
    );
    return c.json(result satisfies BaseAggregateResult);
  });

  const rowInput = {
    props: z.record(z.string().max(64), z.unknown()).optional(),
    body: z.string().max(MAX_BODY).optional(),
    afterId: id.nullable().optional(),
    beforeId: id.nullable().optional(),
  };

  app.post(`${B}/:baseId/tables/:tableId/rows`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const input = await readBody(c, z.object(rowInput).strict());
    const created = await createRow(deps, table, { ...input, actor: me$(me) }, undefined, viewer, row.id);
    await touchDatabase(deps.db, table.databaseId, deps.now());
    const [safe] = await redactRowsSnapshot(deps.db, table.id, [created], viewer);
    return c.json(toRow(safe ?? created, table.databaseId), 201);
  });

  app.post(`${B}/:baseId/tables/:tableId/rows/bulk`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const op = z
      .object({
        rowId: id.optional(),
        parentVersion: z.number().int().min(1).optional(),
        props: rowInput.props,
        text: z.record(z.string().max(64), z.string().max(100_000)).optional(),
      })
      .strict();
    const input = await readBody(c, z.object({ ops: z.array(op).min(1).max(MAX_BULK_ROWS) }).strict());
    const out = await bulkRows(deps, table, input.ops, me$(me), viewer, row.id);
    await touchDatabase(deps.db, table.databaseId, deps.now());
    const safeRows = await redactRowsSnapshot(deps.db, table.id, out.rows, viewer);
    return c.json({
      rows: safeRows.map((r) => toRow(r, table.databaseId)),
      skipped: out.skipped,
    } satisfies BaseBulkResult);
  });

  app.get(`${B}/:baseId/rows/:rowId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const db = await database(c, me);
    const { row, table } = await rowIn(deps.db, viewer, db.id, idOf(c, "rowId"));
    const hiddenProps = await unreadableDerivedPropIds(deps.db, table, viewer);
    return c.json({
      ...toRow(redactRowComputed(row, hiddenProps, table), table.databaseId),
      body: row.body ?? "",
      linked: await linkedTitles(deps.db, table, [row], viewer),
    } satisfies BaseRowDetail);
  });

  app.patch(`${B}/:baseId/rows/:rowId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const db = await database(c, me);
    const { row, table } = await rowIn(deps.db, viewer, db.id, idOf(c, "rowId"));
    const input = await readBody(
      c,
      z.object({ ...rowInput, parentVersion: z.number().int().min(1).optional() }).strict(),
    );
    const { row: saved } = await updateRow(
      deps,
      table,
      row.id,
      { ...input, actor: me$(me) },
      undefined,
      viewer,
      db.id,
    );
    await touchDatabase(deps.db, table.databaseId, deps.now());
    const [safe] = await redactRowsSnapshot(deps.db, table.id, [saved], viewer);
    return c.json(toRow(safe ?? saved, table.databaseId));
  });

  app.post(`${B}/:baseId/rows/:rowId/promote-trust`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const baseId = idOf(c, "baseId");
    const rowId = idOf(c, "rowId");
    const input = await readBody(
      c,
      z
        .object({ parentVersion: z.number().int().min(1), note: z.string().trim().max(1000).optional() })
        .strict(),
    );
    await promoteBaseRowTrust(deps, me, baseId, rowId, input);
    const body = await deps.db.transaction(
      async (tx) => {
        const { row, table } = await rowIn(tx, viewer, baseId, rowId);
        const hiddenProps = await unreadableDerivedPropIds(tx, table, viewer);
        return toRow(redactRowComputed(row, hiddenProps, table), table.databaseId);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    return c.json(body);
  });

  app.delete(`${B}/:baseId/rows/:rowId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const db = await database(c, me);
    const { row, table } = await rowIn(deps.db, viewer, db.id, idOf(c, "rowId"));
    await deleteRows(deps, table, [row.id], me$(me), viewer, db.id);
    return c.body(null, 204);
  });

  const viewType = z.enum(VIEW_TYPES);

  app.post(`${B}/:baseId/views`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const input = await readBody(
      c,
      z
        .object({
          tableId: id,
          name: z.string().trim().max(100),
          type: viewType,
          config: z.unknown().optional(),
        })
        .strict(),
    );
    const table = await readableTableById(deps.db, viewer, input.tableId);
    const view = await createView(deps, row, table, input, viewer);
    return c.json(toView(view), 201);
  });

  app.patch(`${B}/:baseId/views/:viewId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const view = await viewIn(deps.db, row, idOf(c, "viewId"));
    const table = await tableIn(deps.db, viewer, row.id, view.tableId);
    const input = await readBody(
      c,
      z
        .object({
          name: z.string().trim().max(100).optional(),
          type: viewType.optional(),
          config: z.unknown().optional(),
          afterId: id.nullable().optional(),
        })
        .strict(),
    );
    return c.json(toView(await updateView(deps, row, view, table, input, viewer)));
  });

  app.delete(`${B}/:baseId/views/:viewId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const view = await viewIn(deps.db, row, idOf(c, "viewId"));
    await tableIn(deps.db, viewer, row.id, view.tableId);
    await deleteView(deps, row, view, viewer);
    return c.body(null, 204);
  });

  app.post(`${B}/:baseId/tables/:tableId/import`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const input = await readBody(c, z.object({ csv }).strict(), CSV_BODY_LIMIT);
    const r = await importCsv(deps, table, input.csv, me$(me), viewer, row.id);
    return c.json({
      created: r.created,
      skipped: r.skipped,
      ...(r.skippedCells ? { skippedCells: r.skippedCells } : {}),
      addedProps: r.addedProps,
      table: toTable(r.table),
    });
  });

  app.post(`${B}/:baseId/tables/:tableId/import.xlsx`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const bytes = await readXlsxBinaryBody(c);
    const r = await importXlsx(deps, table, bytes, me$(me), viewer, row.id);
    return c.json({
      created: r.created,
      skipped: r.skipped,
      ...(r.skippedCells ? { skippedCells: r.skippedCells } : {}),
      addedProps: r.addedProps,
      table: toTable(r.table),
    });
  });

  app.post(`${B}/:baseId/tables/:tableId/export`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const { viewId } = await readBody(c, z.object({ viewId: id.optional() }).strict());
    const view = viewId ? await viewIn(deps.db, row, viewId) : null;
    if (view && view.tableId !== table.id)
      throw new HttpError(400, "base.view_table", "This view shows another table");
    return c.json(await exportCsv(deps, table, view, me$(me), viewer));
  });

  app.get(`${B}/:baseId/tables/:tableId/export.xlsx`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewer = viewerOfMember(me);
    const row = await database(c, me);
    const table = await tableIn(deps.db, viewer, row.id, idOf(c, "tableId"));
    const { viewId } = readQuery(c, z.object({ viewId: id.optional() }));
    const view = viewId ? await viewIn(deps.db, row, viewId) : null;
    if (view && view.tableId !== table.id)
      throw new HttpError(400, "base.view_table", "This view shows another table");
    const out = await exportXlsx(deps, table, view, me$(me), viewer);
    const bodyBytes = new Uint8Array(out.bytes.byteLength);
    bodyBytes.set(out.bytes);
    return new Response(bodyBytes, {
      status: 200,
      headers: {
        "Content-Type": out.mimeType,
        "Content-Disposition": attachmentHeader(out.fileName),
        "Content-Length": String(bodyBytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  });
}
