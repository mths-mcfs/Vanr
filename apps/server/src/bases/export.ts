import type { ActorRef } from "@vanr/contract";
import { protectCell, toCsv } from "@vanr/core/bases/csv";
import { effectiveFilter, type ViewConfig } from "@vanr/core/bases/view";
import type { PropDef } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import type { AppDeps } from "../context";
import { HttpError, notFound } from "../http";
import { type BaseViewer, readableTableById, viewerOfBaseActor } from "./access";
import {
  type CellRow,
  cellText,
  linkedTitles,
  type Names,
  namesOf,
  type TableRow,
  type Tx,
  type ViewRow,
} from "./core";
import { redactRowComputed, unreadableDerivedPropIds } from "./derived-access";
import { queryRows } from "./query";
import { refreshVolatile, scheduleRecalc } from "./write";

const { dbDatabases, dbViews } = schema;

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export function exportBaseName(title: string | null | undefined): string {
  const cleaned = (title ?? "database").replace(/[^\p{L}\p{N} _-]+/gu, "").trim();
  return Array.from(cleaned).slice(0, 80).join("").trim() || "database";
}

function truncateUtf16Safe(value: string, maxCodeUnits: number): string {
  if (value.length <= maxCodeUnits) return value;
  let out = "";
  for (const cp of value) {
    if (out.length + cp.length > maxCodeUnits) break;
    out += cp;
  }
  return out;
}

export function safeExcelSheetName(raw: string, fallback = "Data"): string {
  const trimmed = raw.replace(/[[\]:*?/\\]/g, " ").replace(/^[\s']+|[\s']+$/g, "");
  const cleaned = truncateUtf16Safe(trimmed, 31).replace(/^[\s']+|[\s']+$/g, "");
  if (!cleaned) return fallback;
  if (/^history$/i.test(cleaned)) return `${cleaned} (1)`;
  return cleaned;
}

async function primeExport(deps: AppDeps, table: TableRow) {
  const fresh = await refreshVolatile(deps, table);
  if (fresh.calcDoneVersion < fresh.calcVersion) await scheduleRecalc(deps, fresh.id);
}

async function readExportSnapshot(tx: Tx, table: TableRow, view: ViewRow | null, viewer: BaseViewer) {
  const fresh = await readableTableById(tx, viewer, table.id);

  let freshView: ViewRow | null = null;
  if (view) {
    const [loadedView] = await tx
      .select()
      .from(dbViews)
      .where(
        and(
          eq(dbViews.id, view.id),
          eq(dbViews.databaseId, view.databaseId),
          eq(dbViews.workspaceId, table.workspaceId),
        ),
      );
    if (!loadedView) throw notFound("View not found");
    if (loadedView.tableId !== fresh.id) {
      throw new HttpError(400, "base.view_table", "This view shows another table");
    }
    freshView = loadedView;
  }

  const cfg: ViewConfig = freshView?.config ?? {};
  const hidden = new Set((cfg.columns ?? []).filter((c) => c.hidden).map((c) => c.prop));
  const ordered = (cfg.columns ?? []).map((c) => c.prop);
  const defs = [
    ...ordered.map((id) => fresh.defs.find((d) => d.id === id)).filter((d): d is PropDef => Boolean(d)),
    ...fresh.defs.filter((d) => !ordered.includes(d.id)),
  ].filter((d) => !hidden.has(d.id) || d.id === fresh.titlePropId);
  const title = defs.find((d) => d.id === fresh.titlePropId);
  const cols = title ? [title, ...defs.filter((d) => d !== title)] : defs;
  const filter = effectiveFilter(cfg, fresh.defs);

  const names = await namesOf(tx, fresh.workspaceId);
  const hiddenProps = await unreadableDerivedPropIds(tx, fresh, viewer);
  const [db] = await tx
    .select({ title: dbDatabases.title })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.id, fresh.databaseId), eq(dbDatabases.workspaceId, fresh.workspaceId)));
  const baseName = exportBaseName(db?.title);

  return { table: fresh, cfg, cols, filter, names, baseName, hiddenProps };
}

async function runExportTx<T>(
  deps: AppDeps,
  table: TableRow,
  view: ViewRow | null,
  me: ActorRef,
  viewer: BaseViewer | undefined,
  fn: (
    tx: Tx,
    snap: Awaited<ReturnType<typeof readExportSnapshot>>,
    accessViewer: BaseViewer,
    now: number,
  ) => Promise<T>,
): Promise<T> {
  await primeExport(deps, table);
  const now = deps.now().getTime();
  const accessViewer = viewer ?? viewerOfBaseActor(table.workspaceId, me);
  return deps.db.transaction(
    async (tx) => fn(tx, await readExportSnapshot(tx, table, view, accessViewer), accessViewer, now),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function exportCsv(
  deps: AppDeps,
  table: TableRow,
  view: ViewRow | null,
  me: ActorRef,
  viewer?: BaseViewer,
) {
  const { baseName, lines } = await runExportTx(
    deps,
    table,
    view,
    me,
    viewer,
    async (
      tx,
      { table: fresh, cfg, cols, filter, names, baseName: stem, hiddenProps },
      accessViewer,
      now,
    ) => {
      const out: string[][] = [cols.map((d) => d.name)];
      let cursor: string | null = null;
      do {
        const page = await queryRows(
          tx,
          fresh,
          { filter, sorts: cfg.sorts, limit: 500, cursor },
          { now, me, hiddenProps },
        );
        const linked = await linkedTitles(tx, fresh, page.rows, accessViewer);
        for (const raw of page.rows) {
          const r = redactRowComputed(raw, hiddenProps, fresh);
          out.push(cols.map((d) => cellText(d, r, names, linked)));
        }
        cursor = page.nextCursor;
      } while (cursor);
      return { baseName: stem, lines: out };
    },
  );
  return { fileName: `${baseName}.csv`, csv: toCsv(lines) };
}

function xlsxCellValue(
  def: PropDef,
  row: CellRow,
  names: Names,
  linked: Readonly<Record<string, { title: string; tableId: string; databaseId: string }>>,
): { value: ExcelJS.CellValue; numFmt?: string } {
  switch (def.type) {
    case "number": {
      const v = row.props[def.id];
      if (typeof v === "number" && Number.isFinite(v)) return { value: v };
      return { value: "" };
    }
    case "checkbox": {
      const v = row.props[def.id];
      if (typeof v === "boolean") return { value: v };
      return { value: "" };
    }
    case "date": {
      const v = row.props[def.id];
      if (v && typeof v === "object" && !Array.isArray(v) && "start" in v && typeof v.start === "string") {
        if (!v.end) {
          const isDayOnly = /^\d{4}-\d{2}-\d{2}$/.test(v.start);
          const parsed = new Date(isDayOnly ? `${v.start}T00:00:00.000Z` : v.start);
          if (!Number.isNaN(parsed.getTime())) {
            return { value: parsed, numFmt: isDayOnly ? "yyyy-mm-dd" : "yyyy-mm-dd hh:mm:ss" };
          }
        }
      }
      return { value: protectCell(cellText(def, row, names, linked)) };
    }
    case "created_time":
      return { value: row.createdAt, numFmt: "yyyy-mm-dd hh:mm:ss" };
    case "edited_time":
      return { value: row.editedAt, numFmt: "yyyy-mm-dd hh:mm:ss" };
    case "formula":
    case "rollup": {
      const v = row.computed[def.id];
      if (typeof v === "number" && Number.isFinite(v)) return { value: v };
      if (typeof v === "boolean") return { value: v };
      return { value: protectCell(cellText(def, row, names, linked)) };
    }
    default:
      return { value: protectCell(cellText(def, row, names, linked)) };
  }
}

export async function exportXlsx(
  deps: AppDeps,
  table: TableRow,
  view: ViewRow | null,
  me: ActorRef,
  viewer?: BaseViewer,
) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Vanr";
  const baseName = await runExportTx(
    deps,
    table,
    view,
    me,
    viewer,
    async (
      tx,
      { table: fresh, cfg, cols, filter, names, baseName: stem, hiddenProps },
      accessViewer,
      now,
    ) => {
      const ws = wb.addWorksheet(safeExcelSheetName(stem, "Data"));
      const headerRow = ws.addRow(cols.map((d) => protectCell(d.name)));
      headerRow.font = { bold: true };
      let cursor: string | null = null;
      do {
        const page = await queryRows(
          tx,
          fresh,
          { filter, sorts: cfg.sorts, limit: 500, cursor },
          { now, me, hiddenProps },
        );
        const linked = await linkedTitles(tx, fresh, page.rows, accessViewer);
        for (const raw of page.rows) {
          const r = redactRowComputed(raw, hiddenProps, fresh);
          const cells = cols.map((d) => xlsxCellValue(d, r, names, linked));
          const added = ws.addRow(cells.map((c) => c.value));
          cells.forEach((cell, idx) => {
            if (cell.numFmt) added.getCell(idx + 1).numFmt = cell.numFmt;
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      cols.forEach((d, idx) => {
        ws.getColumn(idx + 1).width = Math.min(48, Math.max(12, d.name.length + 4));
      });
      return stem;
    },
  );
  const buf = await wb.xlsx.writeBuffer();
  const bytes = new Uint8Array(buf instanceof ArrayBuffer ? buf : (buf as Uint8Array));
  return { fileName: `${baseName}.xlsx`, mimeType: XLSX_MIME, bytes };
}
