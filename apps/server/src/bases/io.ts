// Bases: CSV and XLSX in and out, and turning a Drive table into a database.
import type { ActorRef } from "@vanr/contract";
import {
  CSV_LIMITS,
  CsvError,
  inferColumns,
  matchHeader,
  parseCsv,
  protectCell,
  toCsv,
  uniqueNames,
} from "@vanr/engine/bases/csv";
import { effectiveFilter, type ViewConfig } from "@vanr/engine/bases/view";
import { schema } from "@vanr/engine/db";
import { SNIFF_BYTES, sniffType } from "@vanr/engine/file-type";
import {
  applyProps,
  isCalendarIso,
  isStorable,
  multiNames,
  type PropDef,
  type PropOption,
  type Props,
  parsePropText,
} from "@vanr/engine/props";
import { and, eq, isNull } from "drizzle-orm";
import ExcelJS from "exceljs";
import { Inflate, zipSync } from "fflate";
import { channelInWorkspace } from "../channels";
import type { AppDeps } from "../context";
import { isUniqueViolation } from "../db-errors";
import { canSeeFile, contentOf, versionOf } from "../drive";
import { forbidden, HttpError, notFound } from "../http";
import {
  type CellRow,
  cellText,
  type DatabaseRow,
  databaseById,
  linkedTitles,
  type Names,
  namesOf,
  type TableRow,
  type Tx,
  type ViewRow,
} from "./core";
import { queryRows } from "./query";
import { createDatabase, importRows, newOptionId, newPropId, refreshVolatile, scheduleRecalc } from "./write";

const { dbDatabases, dbTables, dbViews, files } = schema;

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const XLSX_LIMITS = {
  /** Compressed .xlsx upload byte limit. */
  maxBytes: 10 * 1024 * 1024,
  maxZipEntries: 200,
  maxUncompressedBytes: 40 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxRows: 50_000,
  maxCols: CSV_LIMITS.maxCols,
  maxCell: CSV_LIMITS.maxCell,
  maxTotalCells: 500_000,
  maxMergeCells: 256,
} as const;

export type XlsxLimits = {
  maxBytes: number;
  maxZipEntries: number;
  maxUncompressedBytes: number;
  maxCompressionRatio: number;
  maxRows: number;
  maxCols: number;
  maxCell: number;
  maxTotalCells: number;
  maxMergeCells?: number;
};

function csvError(err: unknown): never {
  if (err instanceof CsvError)
    throw new HttpError(400, `base.csv_${err.code}`, "Can't read this CSV", err.detail);
  throw err;
}

const OPTION_TYPES = new Set(["select", "multi_select", "status"]);

/** Options missing from the selects (a new name in the import becomes an option). */
function addMissingOptions(defs: PropDef[], cols: (PropDef | null)[], rows: string[][]): PropDef[] {
  const extra = new Map<string, Set<string>>();
  cols.forEach((def, i) => {
    if (!def || !OPTION_TYPES.has(def.type)) return;
    const known = new Set((def.options ?? []).map((o) => o.name.toLowerCase()));
    for (const r of rows) {
      const cell = (r[i] ?? "").trim();
      if (!cell) continue;
      const names = def.type === "multi_select" ? multiNames(cell) : [cell];
      for (const n of names) {
        if (!n || known.has(n.toLowerCase())) continue;
        const set = extra.get(def.id) ?? new Set<string>();
        if ((def.options?.length ?? 0) + set.size < 200) set.add(n.slice(0, 100));
        extra.set(def.id, set);
      }
    }
  });
  return defs.map((d) => {
    const add = extra.get(d.id);
    if (!add?.size) return d;
    const options = [...(d.options ?? []), ...[...add].map((name) => ({ id: newOptionId(), name }))];
    return {
      ...d,
      options,
      ...(d.type === "status" && d.groups
        ? {
            groups: {
              ...d.groups,
              todo: [...d.groups.todo, ...options.slice(d.options?.length ?? 0).map((o) => o.id)],
            },
          }
        : {}),
    };
  });
}

export type SkippedCell = { row: number; column: string; reason: string };
const MAX_SKIPPED_CELLS = 50;

function addSkippedCell(cells: SkippedCell[], row: number, column: string, reason: string) {
  if (cells.length < MAX_SKIPPED_CELLS) cells.push({ row, column, reason });
}

function skippedReason(value: unknown, ok: ReturnType<typeof applyProps> | null): string {
  return value !== undefined && ok && !ok.ok ? (ok.errors[0]?.code ?? "invalid") : "invalid";
}

/**
 * Cells → values by the schema; a cell that doesn't convert is skipped (counted in `skipped`).
 * `SkippedCell.row` is the 1-based row of the parsed grid (header is row 1, first data row is 2); CSV's
 * `parseCsv` drops empty lines, so a blank physical CSV line is not counted in that row number.
 */
function rowsToProps(defs: readonly PropDef[], cols: (PropDef | null)[], rows: string[][]) {
  let skipped = 0;
  const skippedCells: SkippedCell[] = [];
  const out: Props[] = rows.map((r, rowIndex) => {
    const props: Props = {};
    cols.forEach((col, i) => {
      if (!col) return;
      const def = defs.find((d) => d.id === col.id) as PropDef;
      const text = r[i] ?? "";
      if (!text.trim()) return;
      const value = parsePropText(def, text);
      const ok = value === undefined ? null : applyProps([def], {}, { [def.id]: value });
      if (ok?.ok && ok.props[def.id] !== undefined) props[def.id] = ok.props[def.id] as Props[string];
      else {
        skipped++;
        addSkippedCell(skippedCells, rowIndex + 2, def.name, skippedReason(value, ok));
      }
    });
    return props;
  });
  return { props: out, skipped, skippedCells };
}

export type ImportGridResult = {
  created: number;
  skipped: number;
  skippedCells?: SkippedCell[];
  addedProps: string[];
  table: TableRow;
};

/** Shared tabular import pipeline for CSV and XLSX rows. */
async function importGrid(
  deps: AppDeps,
  table: TableRow,
  parsed: string[][],
  actor: ActorRef,
): Promise<ImportGridResult> {
  const [header = [], ...rows] = parsed;
  const matched = matchHeader(header, table.defs);
  const missing = header.map((h, i) => (matched[i] ? null : { i, name: h.trim() })).filter((x) => x !== null);
  const inferred = inferColumns(header, rows, newOptionId);
  const names = uniqueNames(
    missing.map((m) => m.name || `Column ${m.i + 1}`),
    table.defs.map((d) => d.name),
  );
  const added: PropDef[] = missing.map((m, k) => {
    const col = inferred[m.i];
    return {
      id: newPropId(),
      name: names[k] as string,
      type: m.i === 0 ? "text" : (col?.type ?? "text"),
      ...(col?.options && m.i !== 0 ? { options: col.options } : {}),
    };
  });
  const cols = header.map((_, i) => matched[i] ?? added[missing.findIndex((m) => m.i === i)] ?? null);
  const defs = addMissingOptions([...table.defs, ...added], cols, rows);
  let skipped = 0;
  let skippedCells: SkippedCell[] = [];
  const done = await importRows(deps, table, {
    defs: JSON.stringify(defs) !== JSON.stringify(table.defs) ? defs : null,
    rows: (fresh) => {
      const out = rowsToProps(fresh.defs, cols, rows);
      skipped = out.skipped;
      skippedCells = out.skippedCells;
      return out.props;
    },
    actor,
  });
  return {
    created: done.created,
    skipped,
    ...(skippedCells.length ? { skippedCells } : {}),
    addedProps: added.map((d) => d.id),
    table: done.table,
  };
}

/** Imports a CSV into a source: matches the header by name, creates the missing columns and appends the rows. */
export async function importCsv(deps: AppDeps, table: TableRow, csv: string, actor: ActorRef) {
  let parsed: string[][];
  try {
    parsed = parseCsv(csv);
  } catch (err) {
    csvError(err);
  }
  return importGrid(deps, table, parsed, actor);
}

/** A new database from a CSV: inferred types, the first column is the title. */
export async function createFromCsv(
  deps: AppDeps,
  workspaceId: string,
  title: string,
  csv: string,
  actor: ActorRef,
) {
  let parsed: string[][];
  try {
    parsed = parseCsv(csv);
  } catch (err) {
    csvError(err);
  }
  const [header = [], ...rows] = parsed;
  return createWithRows(deps, { workspaceId, title, header, rows, actor });
}

async function createWithRows(
  deps: AppDeps,
  input: {
    workspaceId: string;
    title: string;
    header: string[];
    rows: string[][];
    actor: ActorRef;
    sourceFileId?: string;
  },
): Promise<DatabaseRow> {
  const cols = inferColumns(input.header, input.rows, newOptionId);
  const names = uniqueNames(cols.map((c) => c.name));
  const defs: PropDef[] = cols.map((c, i) => ({
    id: newPropId(),
    name: names[i] as string,
    type: c.type,
    ...(c.options ? { options: c.options } : {}),
  }));
  if (!defs.length) defs.push({ id: newPropId(), name: "Name", type: "text" });
  // the database, its rows and its source in a single transaction: a failure halfway leaves no half database
  return createDatabase(deps, {
    workspaceId: input.workspaceId,
    title: input.title,
    actor: input.actor,
    defs,
    titlePropId: (defs[0] as PropDef).id,
    rows: rowsToProps(defs, defs, input.rows).props,
    ...(input.sourceFileId ? { sourceFileId: input.sourceFileId } : {}),
  });
}

// ---------- Shared export preparation ----------

/** Builds a safe export filename stem, truncating by Unicode code points so UTF-16 surrogate pairs are never split. */
export function exportBaseName(title: string | null | undefined): string {
  const cleaned = (title ?? "database").replace(/[^\p{L}\p{N} _-]+/gu, "").trim();
  return Array.from(cleaned).slice(0, 80).join("").trim() || "database";
}

/** Truncates `value` to at most `maxCodeUnits` UTF-16 code units without splitting surrogate pairs. */
function truncateUtf16Safe(value: string, maxCodeUnits: number): string {
  if (value.length <= maxCodeUnits) return value;
  let out = "";
  for (const cp of value) {
    if (out.length + cp.length > maxCodeUnits) break;
    out += cp;
  }
  return out;
}

/** Refreshes volatile formulas before opening the read-only export snapshot transaction. */
async function primeExport(deps: AppDeps, table: TableRow) {
  const fresh = await refreshVolatile(deps, table);
  if (fresh.calcDoneVersion < fresh.calcVersion) await scheduleRecalc(deps, fresh.id);
}

/**
 * Loads the table schema, view config, effective filter/columns, actor names, and database title
 * INSIDE the same `REPEATABLE READ READ ONLY` transaction snapshot as the row pages so concurrent
 * schema or view mutations can never emit headers/filters mismatched to the exported rows.
 */
async function readExportSnapshot(tx: Tx, table: TableRow, view: ViewRow | null) {
  const [fresh] = await tx
    .select()
    .from(dbTables)
    .where(and(eq(dbTables.id, table.id), eq(dbTables.workspaceId, table.workspaceId)));
  if (!fresh) throw notFound("Table not found");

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
  const [db] = await tx
    .select({ title: dbDatabases.title })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.id, fresh.databaseId), eq(dbDatabases.workspaceId, fresh.workspaceId)));
  const baseName = exportBaseName(db?.title);

  return { table: fresh, cfg, cols, filter, names, baseName };
}

/** The source's CSV: in the order, the filter and the columns of the view, if there is one. */
export async function exportCsv(deps: AppDeps, table: TableRow, view: ViewRow | null, me: ActorRef) {
  await primeExport(deps, table);
  const now = deps.now().getTime();
  // Read schema, view config, actor names, all row pages, and linked titles under a single
  // REPEATABLE READ READ ONLY snapshot so concurrent edits can never skew headers or rows.
  const { baseName, lines } = await deps.db.transaction(
    async (tx) => {
      const {
        table: fresh,
        cfg,
        cols,
        filter,
        names,
        baseName: stem,
      } = await readExportSnapshot(tx, table, view);
      const out: string[][] = [cols.map((d) => d.name)];
      let cursor: string | null = null;
      do {
        const page = await queryRows(
          tx,
          fresh,
          { filter, sorts: cfg.sorts, limit: 500, cursor },
          { now, me },
        );
        // a relation goes out as the titles of the linked rows (an id says nothing in a spreadsheet)
        const linked = await linkedTitles(tx, fresh, page.rows);
        for (const r of page.rows) out.push(cols.map((d) => cellText(d, r, names, linked)));
        cursor = page.nextCursor;
      } while (cursor);
      return { baseName: stem, lines: out };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  return { fileName: `${baseName}.csv`, csv: toCsv(lines) };
}

// ---------- XLSX export & guarded import ----------

/** Exact inverse of `protectCell`: strips only the apostrophe added to neutralize formula prefixes. */
function unprotectExcelText(text: string): string {
  return text.startsWith("'") && protectCell(text.slice(1)) === text ? text.slice(1) : text;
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

/** Sanitizes a worksheet name for Excel / ExcelJS (<= 31 UTF-16 code units, no surrogate split, no []:*?/\, no edge apostrophes, not reserved "History"). */
export function safeExcelSheetName(raw: string, fallback = "Data"): string {
  const trimmed = raw.replace(/[[\]:*?/\\]/g, " ").replace(/^[\s']+|[\s']+$/g, "");
  const cleaned = truncateUtf16Safe(trimmed, 31).replace(/^[\s']+|[\s']+$/g, "");
  if (!cleaned) return fallback;
  if (/^history$/i.test(cleaned)) return `${cleaned} (1)`;
  return cleaned;
}

/** The source's XLSX workbook: typed numbers/booleans/dates/text with formula-injection protection. */
export async function exportXlsx(deps: AppDeps, table: TableRow, view: ViewRow | null, me: ActorRef) {
  await primeExport(deps, table);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Vanr";
  const now = deps.now().getTime();

  // Read schema, view config, actor names, all row pages, and linked titles under a single
  // REPEATABLE READ READ ONLY snapshot so concurrent edits can never skew headers or rows.
  const baseName = await deps.db.transaction(
    async (tx) => {
      const {
        table: fresh,
        cfg,
        cols,
        filter,
        names,
        baseName: stem,
      } = await readExportSnapshot(tx, table, view);
      const sheetName = safeExcelSheetName(stem, "Data");
      const ws = wb.addWorksheet(sheetName);

      const headerRow = ws.addRow(cols.map((d) => protectCell(d.name)));
      headerRow.font = { bold: true };

      let cursor: string | null = null;
      do {
        const page = await queryRows(
          tx,
          fresh,
          { filter, sorts: cfg.sorts, limit: 500, cursor },
          { now, me },
        );
        const linked = await linkedTitles(tx, fresh, page.rows);
        for (const r of page.rows) {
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
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  const buf = await wb.xlsx.writeBuffer();
  const bytes = new Uint8Array(buf instanceof ArrayBuffer ? buf : (buf as Uint8Array));
  return { fileName: `${baseName}.xlsx`, mimeType: XLSX_MIME, bytes };
}

/** Compressed chunk size fed to streaming Unzip so a forged originalSize bomb aborts within a few MB. */
const ZIP_PUSH_CHUNK_BYTES = 4096;

function colLettersToNumber(letters: string): number {
  let num = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i) - 64;
    if (code < 1 || code > 26) return -1;
    num = num * 26 + code;
  }
  return num;
}

/** Validates an OOXML `<mergeCell ref="A1:C5"/>` span before ExcelJS materializes cells. */
function mergeRangeCellCount(ref: string, limits: XlsxLimits): number | null {
  const m = /^([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/i.exec(ref.trim());
  if (!m) return null;
  const c1 = colLettersToNumber((m[1] ?? "").toUpperCase());
  const r1 = Number(m[2]);
  const c2 = m[3] ? colLettersToNumber(m[3].toUpperCase()) : c1;
  const r2 = m[4] ? Number(m[4]) : r1;
  if (c1 < 1 || c2 < 1 || r1 < 1 || r2 < 1 || !Number.isSafeInteger(r1) || !Number.isSafeInteger(r2)) {
    return null;
  }
  const maxCol = Math.max(c1, c2);
  const maxRow = Math.max(r1, r2);
  if (maxCol > limits.maxCols || maxRow > limits.maxRows + 1) return null;
  const span = (maxCol - Math.min(c1, c2) + 1) * (maxRow - Math.min(r1, r2) + 1);
  return span > limits.maxTotalCells ? null : span;
}

const XML_WORKSHEET_TOKEN_RE =
  /<!--|<!\[CDATA\[|<(?:[a-z_][a-z0-9_.-]*:)?(mergeCell|row|col|c)(?=[\s/>]|$)/gi;
const XML_ATTR_NAME_RE = /[a-z_:][a-z0-9_.:-]*/iy;
const TRAILING_TAG_NAME_RE = /^<(?:[a-z_][a-z0-9_.-]*:)?[a-z0-9_.-]*$/i;
const EXCEL_SPEC_MAX_COLS = 16_384;
const MAX_COL_DEFS_PER_WORKBOOK = 1_024;
const MAX_EXPANDED_COLS_PER_WORKBOOK = 32_768;

export type MergeScanState = {
  tail: string;
  mode: "normal" | "comment" | "cdata";
};

type WorksheetTokenKind = "mergeCell" | "row" | "col" | "c";

/**
 * Streaming, comment/CDATA-skipping, quote-aware tokenizer for worksheet structural elements
 * (`<mergeCell>`, `<row>`, `<col>`, `<c>`) across streaming XML chunks. Invokes `onToken` in
 * document order so structural budgets can abort mid-chunk before ExcelJS materializes anything.
 */
function scanWorksheetXml(
  text: string,
  prevState: MergeScanState,
  final: boolean,
  onToken: (kind: WorksheetTokenKind, attrValue: string | null, auxAttrValue?: string | null) => boolean,
): { state: MergeScanState; invalid: boolean; aborted: boolean } {
  const combined = prevState.tail + text;
  let mode = prevState.mode;
  let pos = 0;

  while (pos < combined.length) {
    if (mode === "comment") {
      const endIdx = combined.indexOf("-->", pos);
      if (endIdx === -1) {
        if (!final) {
          return {
            state: { tail: combined.slice(Math.max(pos, combined.length - 2)), mode: "comment" },
            invalid: false,
            aborted: false,
          };
        }
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
      pos = endIdx + 3;
      mode = "normal";
      continue;
    }

    if (mode === "cdata") {
      const endIdx = combined.indexOf("]]>", pos);
      if (endIdx === -1) {
        if (!final) {
          return {
            state: { tail: combined.slice(Math.max(pos, combined.length - 2)), mode: "cdata" },
            invalid: false,
            aborted: false,
          };
        }
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
      pos = endIdx + 3;
      mode = "normal";
      continue;
    }

    XML_WORKSHEET_TOKEN_RE.lastIndex = pos;
    const openMatch = XML_WORKSHEET_TOKEN_RE.exec(combined);
    if (!openMatch) break;

    if (openMatch[0] === "<!--") {
      pos = openMatch.index + 4;
      mode = "comment";
      continue;
    }
    if (openMatch[0] === "<![CDATA[") {
      pos = openMatch.index + 9;
      mode = "cdata";
      continue;
    }
    if (openMatch[0].startsWith("<![")) {
      pos = openMatch.index + 1;
      continue;
    }

    const rawKind = (openMatch[1] ?? "").toLowerCase();
    const kind: WorksheetTokenKind =
      rawKind === "mergecell" ? "mergeCell" : rawKind === "row" ? "row" : rawKind === "col" ? "col" : "c";
    const wantAttr = kind === "mergeCell" ? "ref" : kind === "col" ? "min" : "r";
    const wantAuxAttr = kind === "col" ? "max" : null;

    const tagStart = openMatch.index;
    let cursor = tagStart + openMatch[0].length;
    const attrValues: string[] = [];
    const auxAttrValues: string[] = [];
    let closed = false;

    while (cursor < combined.length) {
      while (cursor < combined.length && /\s/.test(combined[cursor] ?? "")) cursor += 1;
      if (cursor >= combined.length) break;

      const ch = combined[cursor];
      if (ch === ">") {
        cursor += 1;
        closed = true;
        break;
      }
      if (ch === "/") {
        if (cursor + 1 >= combined.length) {
          if (!final) {
            const tail = combined.slice(tagStart);
            return { state: { tail, mode: "normal" }, invalid: tail.length > 4096, aborted: false };
          }
          return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
        }
        if (combined[cursor + 1] !== ">") {
          return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
        }
        cursor += 2;
        closed = true;
        break;
      }

      XML_ATTR_NAME_RE.lastIndex = cursor;
      const nameMatch = XML_ATTR_NAME_RE.exec(combined);
      if (!nameMatch) return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      const attrName = nameMatch[0];
      cursor += attrName.length;

      if (cursor >= combined.length && !final) break;

      while (cursor < combined.length && /\s/.test(combined[cursor] ?? "")) cursor += 1;
      if (cursor >= combined.length) break;
      if (combined[cursor] !== "=") {
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
      cursor += 1;

      while (cursor < combined.length && /\s/.test(combined[cursor] ?? "")) cursor += 1;
      if (cursor >= combined.length) break;
      const quote = combined[cursor];
      if (quote !== '"' && quote !== "'") {
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
      cursor += 1;

      const closeQuote = combined.indexOf(quote, cursor);
      if (closeQuote === -1) {
        if (!final) {
          const tail = combined.slice(tagStart);
          return { state: { tail, mode: "normal" }, invalid: tail.length > 4096, aborted: false };
        }
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }

      const attrValue = combined.slice(cursor, closeQuote);
      cursor = closeQuote + 1;

      if (cursor < combined.length && !/[\s/>]/.test(combined[cursor] ?? "")) {
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }

      const colon = attrName.lastIndexOf(":");
      const localName = (colon >= 0 ? attrName.slice(colon + 1) : attrName).toLowerCase();
      if (localName === wantAttr) {
        attrValues.push(attrValue);
      } else if (wantAuxAttr !== null && localName === wantAuxAttr) {
        auxAttrValues.push(attrValue);
      }
    }

    if (!closed) {
      if (!final) {
        const tail = combined.slice(tagStart);
        return { state: { tail, mode: "normal" }, invalid: tail.length > 4096, aborted: false };
      }
      return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
    }

    if (kind === "mergeCell") {
      if (attrValues.length !== 1) {
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
    } else if (kind === "col") {
      if (attrValues.length !== 1 || auxAttrValues.length !== 1) {
        return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
      }
    } else if (attrValues.length > 1) {
      return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
    }

    if (!onToken(kind, attrValues[0] ?? null, auxAttrValues[0] ?? null)) {
      return { state: { tail: "", mode: "normal" }, invalid: false, aborted: true };
    }
    pos = cursor;
  }

  if (!final) {
    if (mode !== "normal") {
      return {
        state: { tail: combined.slice(Math.max(pos, combined.length - 2)), mode },
        invalid: false,
        aborted: false,
      };
    }
    const lastLt = combined.lastIndexOf("<");
    if (lastLt >= pos) {
      const trailing = combined.slice(lastLt);
      if (
        "<!--".startsWith(trailing) ||
        "<![CDATA[".startsWith(trailing) ||
        (trailing.length <= 128 && TRAILING_TAG_NAME_RE.test(trailing))
      ) {
        return { state: { tail: trailing, mode: "normal" }, invalid: false, aborted: false };
      }
    }
  } else if (mode !== "normal") {
    return { state: { tail: "", mode: "normal" }, invalid: true, aborted: false };
  }

  return { state: { tail: "", mode: "normal" }, invalid: false, aborted: false };
}

/**
 * Tokenizes `<mergeCell ...>` start/empty-element tags across streaming XML chunks while skipping
 * XML comments (`<!-- ... -->`) and CDATA (`<![CDATA[ ... ]]>`).
 */
export function scanMergeCellRefs(
  text: string,
  prevState: MergeScanState,
  final: boolean,
): { refs: string[]; state: MergeScanState; invalid: boolean } {
  const refs: string[] = [];
  const res = scanWorksheetXml(text, prevState, final, (kind, attr) => {
    if (kind === "mergeCell" && attr !== null) refs.push(attr);
    return true;
  });
  return { refs, state: res.state, invalid: res.invalid };
}

const MAX_ZIP_PATH_BYTES = 512;
const MAX_ZIP_PATH_DEPTH = 32;

/** Validates a canonical POSIX ZIP entry path (<= 512 bytes, <= 32 segments, no leading `/`, `./`, `//`, `..`, `\`, or ASCII control chars). */
function validateCanonicalZipEntryName(
  raw: string,
  rawByteLen?: number,
): { name: string; lowerSegments: string[]; isDir: boolean } | null {
  if (
    !raw ||
    raw.length > MAX_ZIP_PATH_BYTES ||
    (rawByteLen !== undefined && rawByteLen > MAX_ZIP_PATH_BYTES) ||
    raw.startsWith("/") ||
    raw.includes("\\") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control bytes in ZIP paths.
    /[\x00-\x1f\x7f]/.test(raw)
  ) {
    return null;
  }
  const isDir = raw.endsWith("/");
  const body = isDir ? raw.slice(0, -1) : raw;
  if (!body) return null;
  const segments = body.split("/");
  if (segments.length > MAX_ZIP_PATH_DEPTH) return null;
  const lowerSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    lowerSegments.push(seg.toLowerCase());
  }
  return { name: raw, lowerSegments, isDir };
}

interface ZipPathTrieNode {
  kind: "implicit-dir" | "explicit-dir" | "file";
  children: Map<string, ZipPathTrieNode>;
}

interface ZipCdEntry {
  name: string;
  isDir: boolean;
  flags: number;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  lhOffset: number;
  dataStart: number;
}

/**
 * Validates the ZIP End of Central Directory, Central Directory headers, and 1:1 contiguity with
 * Local File Headers from offset 0 through the start of the Central Directory. Rejects non-canonical
 * entry names, duplicate canonical names, file-vs-implicit/explicit-directory collisions, concatenated
 * polyglots, Central-Directory offset smuggling, hidden/phantom entries, and local-vs-CD mismatches
 * BEFORE inflation or STORE ZIP rebuilding. Returns the validated entries in offset order with exact
 * `[dataStart, dataStart + csize)` payload bounds.
 */
function validateZipCentralDirectory(bytes: Uint8Array, limits: XlsxLimits): ZipCdEntry[] {
  const len = bytes.byteLength;
  if (len < 22) {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const minEocd = Math.max(0, len - 65_557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === len) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskNum !== 0 ||
    cdStartDisk !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive uses an unsupported ZIP structure");
  }
  if (totalEntries === 0) {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }
  if (totalEntries > limits.maxZipEntries) {
    throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has too many entries");
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
  }

  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
  const decodeName = (start: number, byteLen: number): string => {
    try {
      return strictUtf8.decode(bytes.subarray(start, start + byteLen));
    } catch {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains an invalid path");
    }
  };

  const cdEntries: ZipCdEntry[] = [];
  const pathTrieRoot: ZipPathTrieNode = { kind: "implicit-dir", children: new Map() };
  let declaredTotal = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > eocdOffset || view.getUint32(pos, true) !== 0x02014b50) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const csize = view.getUint32(pos + 20, true);
    const usize = view.getUint32(pos + 24, true);
    const nlen = view.getUint16(pos + 28, true);
    const xlen = view.getUint16(pos + 30, true);
    const clen = view.getUint16(pos + 32, true);
    const lhOffset = view.getUint32(pos + 42, true);

    if ((flags & 0x01) !== 0 || (method !== 0 && method !== 8)) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive uses an unsupported entry format");
    }
    if (method === 0 && csize !== usize) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    if (pos + 46 + nlen + xlen + clen > eocdOffset || lhOffset >= cdOffset) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    if (nlen > MAX_ZIP_PATH_BYTES) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains an invalid path");
    }

    const rawName = decodeName(pos + 46, nlen);
    const canonical = validateCanonicalZipEntryName(rawName, nlen);
    if (!canonical) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains an invalid path");
    }

    // Walk segments through an O(N) case-insensitive trie to reject exact duplicates, explicit
    // dir-vs-file collisions, and implicit parent-dir-vs-file collisions in either entry order.
    let trieNode = pathTrieRoot;
    const lastSegIdx = canonical.lowerSegments.length - 1;
    for (let s = 0; s < lastSegIdx; s++) {
      const seg = canonical.lowerSegments[s] as string;
      let child = trieNode.children.get(seg);
      if (!child) {
        child = { kind: "implicit-dir", children: new Map() };
        trieNode.children.set(seg, child);
      } else if (child.kind === "file") {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains conflicting paths");
      }
      trieNode = child;
    }
    const leafSeg = canonical.lowerSegments[lastSegIdx] as string;
    const existingNode = trieNode.children.get(leafSeg);
    if (canonical.isDir) {
      if (csize !== 0 || usize !== 0) {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains an invalid directory");
      }
      if (existingNode) {
        if (existingNode.kind === "file") {
          throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains conflicting paths");
        }
        if (existingNode.kind === "explicit-dir") {
          throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains duplicate entries");
        }
        existingNode.kind = "explicit-dir";
      } else {
        trieNode.children.set(leafSeg, { kind: "explicit-dir", children: new Map() });
      }
    } else {
      if (existingNode) {
        throw new HttpError(
          400,
          "base.xlsx_unsafe",
          existingNode.kind === "file"
            ? "Spreadsheet archive contains duplicate entries"
            : "Spreadsheet archive contains conflicting paths",
        );
      }
      trieNode.children.set(leafSeg, { kind: "file", children: new Map() });
    }

    declaredTotal += usize;
    if (
      declaredTotal > limits.maxUncompressedBytes ||
      (declaredTotal > 1_000_000 && declaredTotal / len > limits.maxCompressionRatio)
    ) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive exceeds safe decompression limits");
    }

    cdEntries.push({
      name: canonical.name,
      isDir: canonical.isDir,
      flags,
      method,
      crc,
      csize,
      usize,
      lhOffset,
      dataStart: 0,
    });
    pos += 46 + nlen + xlen + clen;
  }

  if (pos !== eocdOffset) {
    throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
  }

  // Verify 1:1 contiguity between Central Directory entries and Local File Headers from offset 0 to cdOffset.
  const sorted = [...cdEntries].sort((a, b) => a.lhOffset - b.lhOffset);
  if ((sorted[0]?.lhOffset ?? -1) !== 0) {
    throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
  }

  for (let i = 0; i < sorted.length; i++) {
    const cd = sorted[i] as ZipCdEntry;
    const lh = cd.lhOffset;
    if (lh + 30 > cdOffset || view.getUint32(lh, true) !== 0x04034b50) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    const lflags = view.getUint16(lh + 6, true);
    const lmethod = view.getUint16(lh + 8, true);
    const lcrc = view.getUint32(lh + 14, true);
    const lcsize = view.getUint32(lh + 18, true);
    const lusize = view.getUint32(lh + 22, true);
    const lnlen = view.getUint16(lh + 26, true);
    const lxlen = view.getUint16(lh + 28, true);

    if ((lflags & 0x01) !== 0 || lmethod !== cd.method || lh + 30 + lnlen + lxlen > cdOffset) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    const lname = decodeName(lh + 30, lnlen);
    if (lname !== cd.name) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }

    const dataStart = lh + 30 + lnlen + lxlen;
    const dataEnd = dataStart + cd.csize;
    if (dataEnd > cdOffset) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
    cd.dataStart = dataStart;

    let nextOffset: number;
    if ((lflags & 0x08) !== 0) {
      if (
        (lcsize !== 0 && lcsize !== cd.csize) ||
        (lusize !== 0 && lusize !== cd.usize) ||
        (lcrc !== 0 && lcrc !== cd.crc)
      ) {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
      }
      if (
        dataEnd + 16 <= cdOffset &&
        view.getUint32(dataEnd, true) === 0x08074b50 &&
        view.getUint32(dataEnd + 4, true) === cd.crc &&
        view.getUint32(dataEnd + 8, true) === cd.csize &&
        view.getUint32(dataEnd + 12, true) === cd.usize
      ) {
        nextOffset = dataEnd + 16;
      } else if (
        dataEnd + 12 <= cdOffset &&
        view.getUint32(dataEnd, true) === cd.crc &&
        view.getUint32(dataEnd + 4, true) === cd.csize &&
        view.getUint32(dataEnd + 8, true) === cd.usize
      ) {
        nextOffset = dataEnd + 12;
      } else {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
      }
    } else {
      if (lcsize !== cd.csize || lusize !== cd.usize || lcrc !== cd.crc) {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
      }
      nextOffset = dataEnd;
    }

    const expectedNext = i + 1 < sorted.length ? (sorted[i + 1] as ZipCdEntry).lhOffset : cdOffset;
    if (nextOffset !== expectedNext) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent ZIP directory");
    }
  }

  return sorted;
}

/** Matches ExcelJS's worksheet entry pattern (`xl/worksheets/sheetN.xml`, even unanchored) and `xl/worksheets/*.xml`. */
function isWorksheetXmlPath(name: string): boolean {
  return /xl\/worksheets\/[^/]+\.xml/i.test(name);
}

/** Resolves an OOXML relationship Target relative to `xl/` without allowing traversal above archive root. */
function resolveWorkbookRelTarget(target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) return null;
  const raw = trimmed.startsWith("/") ? trimmed.slice(1) : `xl/${trimmed}`;
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join("/") : null;
}

/** Extracts normalized archive paths for worksheet relationships declared in `xl/_rels/workbook.xml.rels`. */
function extractWorksheetRelTargets(relsXml: string): string[] {
  const targets: string[] = [];
  const cleaned = relsXml.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  const tagRe = /<(?:[a-z_][a-z0-9_.-]*:)?Relationship\b([^>]*?)\/?>/gi;
  let match: RegExpExecArray | null = tagRe.exec(cleaned);
  while (match !== null) {
    const attrs = match[1] ?? "";
    const attrRe = /([a-z_:][a-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let relType = "";
    let relTarget = "";
    let attr: RegExpExecArray | null = attrRe.exec(attrs);
    while (attr !== null) {
      const local = (attr[1] ?? "").split(":").pop()?.toLowerCase();
      const val = attr[2] ?? attr[3] ?? "";
      if (local === "type") relType = val;
      else if (local === "target") relTarget = val;
      attr = attrRe.exec(attrs);
    }
    if (/\/relationships\/worksheet$/i.test(relType.trim()) && relTarget) {
      const resolved = resolveWorkbookRelTarget(relTarget);
      if (resolved) targets.push(resolved);
    }
    match = tagRe.exec(cleaned);
  }
  return targets;
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Streaming pre-flight check on an uploaded `.xlsx` archive before handing it to ExcelJS.
 * Enforces canonical ZIP paths, 1:1 Central-Directory vs Local-File-Header consistency, decompression
 * limits, XML DOCTYPE/ENTITY bans, and workbook-wide worksheet structural limits (`<row>`, `<c>`,
 * `<col>`, `<mergeCell>`) across ALL worksheets BEFORE `wb.xlsx.load` materializes any cells.
 * Returns a canonical STORE ZIP rebuilt strictly from the validated inflated entries.
 */
function inspectAndRebuildXlsxZip(bytes: Uint8Array, limits: XlsxLimits): Uint8Array {
  if (bytes.byteLength === 0) {
    throw new HttpError(400, "base.xlsx_empty", "This spreadsheet is empty");
  }
  if (bytes.byteLength > limits.maxBytes) {
    throw new HttpError(400, "base.xlsx_too_large", "This spreadsheet is too large", {
      max: limits.maxBytes,
    });
  }
  if (sniffType(bytes.subarray(0, SNIFF_BYTES), "upload.xlsx") !== XLSX_MIME) {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }

  const cdEntries = validateZipCentralDirectory(bytes, limits);

  let inflatedTotal = 0;
  let totalMergedCells = 0;
  let totalMergeCellCount = 0;
  let totalWorkbookRows = 0;
  let totalWorkbookCells = 0;
  let totalColDefs = 0;
  let totalAllocatedCols = 0;
  const maxMergeCells = limits.maxMergeCells ?? XLSX_LIMITS.maxMergeCells;
  let hasContentTypes = false;
  let hasWorksheet = false;
  const validatedEntries: Record<string, Uint8Array> = Object.create(null);
  const worksheetScannedNames = new Set<string>();
  let failure: HttpError | null = null;
  const fail = (err: HttpError) => {
    if (!failure) failure = err;
  };

  interface SheetCounters {
    currentRow: number;
    currentCol: number;
    rowCount: number;
    cellsInRow: number;
    maxColDef: number;
  }

  const makeSheetTokenHandler =
    (sheet: SheetCounters) => (kind: WorksheetTokenKind, attr: string | null, auxAttr?: string | null) => {
      if (kind === "mergeCell") {
        if (attr === null) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet merged cell markup is invalid"));
          return false;
        }
        totalMergeCellCount += 1;
        if (totalMergeCellCount > maxMergeCells) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet contains too many merged cell ranges"));
          return false;
        }
        const span = mergeRangeCellCount(attr, limits);
        if (span === null) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet merged cell range exceeds safe bounds"));
          return false;
        }
        totalMergedCells += span;
        if (totalMergedCells > limits.maxTotalCells) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet merged cells exceed maximum cell limit"));
          return false;
        }
        return true;
      }

      if (kind === "col") {
        totalColDefs += 1;
        if (totalColDefs > MAX_COL_DEFS_PER_WORKBOOK) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet contains too many column definitions"));
          return false;
        }
        if (attr === null || auxAttr === null || auxAttr === undefined) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet column definition is invalid"));
          return false;
        }
        const minStr = attr.trim();
        const maxStr = auxAttr.trim();
        if (!/^\d+$/.test(minStr) || !/^\d+$/.test(maxStr)) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet column definition is invalid"));
          return false;
        }
        const minCol = Number(minStr);
        const maxCol = Number(maxStr);
        if (
          !Number.isSafeInteger(minCol) ||
          !Number.isSafeInteger(maxCol) ||
          minCol < 1 ||
          maxCol < minCol ||
          maxCol > EXCEL_SPEC_MAX_COLS
        ) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet column definition exceeds safe bounds"));
          return false;
        }
        // ExcelJS gap-fills `1..sheetMaxCol` with default column objects whenever a sheet declares
        // a high `<col max>`, so charge the delta above this sheet's previous highest `max` immediately.
        if (maxCol > sheet.maxColDef) {
          totalAllocatedCols += maxCol - sheet.maxColDef;
          sheet.maxColDef = maxCol;
          if (totalAllocatedCols > MAX_EXPANDED_COLS_PER_WORKBOOK) {
            fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet column definitions exceed safe bounds"));
            return false;
          }
        }
        return true;
      }

      if (kind === "row") {
        sheet.rowCount += 1;
        totalWorkbookRows += 1;
        sheet.cellsInRow = 0;
        sheet.currentCol = 0;
        if (attr !== null) {
          if (!/^\d+$/.test(attr.trim())) {
            fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet row reference is invalid"));
            return false;
          }
          const rowNum = Number(attr.trim());
          if (!Number.isSafeInteger(rowNum) || rowNum < 1) {
            fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet row reference is invalid"));
            return false;
          }
          if (rowNum > limits.maxRows + 1) {
            fail(
              new HttpError(400, "base.xlsx_too_many_rows", "Spreadsheet has too many rows", {
                max: limits.maxRows,
              }),
            );
            return false;
          }
          sheet.currentRow = rowNum;
        } else {
          sheet.currentRow += 1;
          if (sheet.currentRow > limits.maxRows + 1) {
            fail(
              new HttpError(400, "base.xlsx_too_many_rows", "Spreadsheet has too many rows", {
                max: limits.maxRows,
              }),
            );
            return false;
          }
        }
        if (sheet.rowCount > limits.maxRows + 1 || totalWorkbookRows > limits.maxRows + 1) {
          fail(
            new HttpError(400, "base.xlsx_too_many_rows", "Spreadsheet has too many rows", {
              max: limits.maxRows,
            }),
          );
          return false;
        }
        return true;
      }

      // kind === "c"
      sheet.cellsInRow += 1;
      totalWorkbookCells += 1;
      if (totalWorkbookCells > limits.maxTotalCells) {
        fail(
          new HttpError(400, "base.xlsx_too_many_cells", "Spreadsheet has too many cells", {
            max: limits.maxTotalCells,
          }),
        );
        return false;
      }
      if (attr !== null) {
        const m = /^([A-Z]{1,3})(\d+)$/i.exec(attr.trim());
        if (!m) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet cell reference is invalid"));
          return false;
        }
        const colNum = colLettersToNumber((m[1] ?? "").toUpperCase());
        const rowNum = Number(m[2]);
        if (colNum < 1 || !Number.isSafeInteger(rowNum) || rowNum < 1) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet cell reference is invalid"));
          return false;
        }
        if (colNum > limits.maxCols) {
          fail(
            new HttpError(400, "base.xlsx_too_many_columns", "Spreadsheet has too many columns", {
              max: limits.maxCols,
            }),
          );
          return false;
        }
        if (rowNum > limits.maxRows + 1) {
          fail(
            new HttpError(400, "base.xlsx_too_many_rows", "Spreadsheet has too many rows", {
              max: limits.maxRows,
            }),
          );
          return false;
        }
        sheet.currentCol = colNum;
      } else {
        sheet.currentCol += 1;
        if (sheet.currentCol > limits.maxCols) {
          fail(
            new HttpError(400, "base.xlsx_too_many_columns", "Spreadsheet has too many columns", {
              max: limits.maxCols,
            }),
          );
          return false;
        }
      }
      if (sheet.cellsInRow > limits.maxCols) {
        fail(
          new HttpError(400, "base.xlsx_too_many_columns", "Spreadsheet has too many columns", {
            max: limits.maxCols,
          }),
        );
        return false;
      }
      return true;
    };

  // Inflate every validated CD/LFH entry directly from its verified [dataStart, dataStart + csize) slice
  // (supporting both 12-byte unsigned and 16-byte signed data descriptors cleanly), enforcing per-entry
  // usize, CRC32, decompression caps, XML DOCTYPE/ENTITY bans, and worksheet structural budgets.
  for (const cdEntry of cdEntries) {
    if (failure) break;
    const { name, isDir } = cdEntry;
    if (isDir) continue;

    const lowerName = name.toLowerCase();
    const isWorksheetXml = isWorksheetXmlPath(name);
    if (name === "[Content_Types].xml") hasContentTypes = true;
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) hasWorksheet = true;

    const isXml = lowerName.endsWith(".xml") || isWorksheetXml || lowerName.endsWith(".rels");
    const entryDecoder = isXml ? new TextDecoder("utf-8", { fatal: false }) : null;
    const chunks: Uint8Array[] = [];
    let entryInflated = 0;
    let xmlTail = "";
    let sheetScanState: MergeScanState = { tail: "", mode: "normal" };
    const sheetCounters: SheetCounters = {
      currentRow: 0,
      currentCol: 0,
      rowCount: 0,
      cellsInRow: 0,
      maxColDef: 0,
    };
    const onSheetToken = makeSheetTokenHandler(sheetCounters);

    const processChunk = (chunk: Uint8Array, final: boolean): void => {
      if (failure) return;
      entryInflated += chunk.byteLength;
      inflatedTotal += chunk.byteLength;
      if (
        entryInflated > cdEntry.usize ||
        entryInflated > limits.maxUncompressedBytes ||
        inflatedTotal > limits.maxUncompressedBytes ||
        (inflatedTotal > 1_000_000 && inflatedTotal / bytes.byteLength > limits.maxCompressionRatio)
      ) {
        fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive exceeds safe decompression limits"));
        return;
      }
      if (chunk.byteLength > 0) {
        chunks.push(chunk.slice());
      }
      if (entryDecoder) {
        const text = entryDecoder.decode(chunk, { stream: !final });
        const slice = xmlTail + text;
        if (/<!(?:DOCTYPE|ENTITY)\b/i.test(slice)) {
          fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet XML declarations are not allowed"));
          return;
        }
        xmlTail = slice.slice(-24);

        if (isWorksheetXml) {
          const scanned = scanWorksheetXml(text, sheetScanState, final, onSheetToken);
          if (scanned.invalid) {
            fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet worksheet markup is invalid"));
            return;
          }
          if (scanned.aborted) return;
          sheetScanState = scanned.state;
        }
      }
    };

    const payload = bytes.subarray(cdEntry.dataStart, cdEntry.dataStart + cdEntry.csize);
    if (cdEntry.method === 0) {
      if (payload.byteLength === 0) {
        processChunk(payload, true);
      } else {
        for (let offset = 0; offset < payload.byteLength && !failure; offset += ZIP_PUSH_CHUNK_BYTES) {
          const end = Math.min(offset + ZIP_PUSH_CHUNK_BYTES, payload.byteLength);
          processChunk(payload.subarray(offset, end), end >= payload.byteLength);
        }
      }
    } else {
      let sawFinal = false;
      try {
        const inflater = new Inflate((chunk, final) => {
          if (final) sawFinal = true;
          processChunk(chunk, final);
        });
        if (payload.byteLength === 0) {
          inflater.push(payload, true);
        } else {
          for (let offset = 0; offset < payload.byteLength && !failure; offset += ZIP_PUSH_CHUNK_BYTES) {
            const end = Math.min(offset + ZIP_PUSH_CHUNK_BYTES, payload.byteLength);
            inflater.push(payload.subarray(offset, end), end >= payload.byteLength);
          }
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
      }
      if (!failure && !sawFinal) {
        throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
      }
    }

    if (failure) throw failure;
    if (entryInflated !== cdEntry.usize) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has an inconsistent entry size");
    }
    const fullBytes = concatUint8Arrays(chunks, entryInflated);
    if (Number(Bun.hash.crc32(fullBytes)) >>> 0 !== cdEntry.crc) {
      throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive failed CRC verification");
    }
    validatedEntries[name] = fullBytes;
    if (isWorksheetXml) worksheetScannedNames.add(lowerName);
  }

  if (failure) throw failure;

  // Also enforce structural + <mergeCell> bounds on any worksheet target declared in workbook.xml.rels
  // that uses a non-standard path outside xl/worksheets/*.xml, without flagging unrelated customXml parts.
  const entryByLower = new Map<string, string>(
    Object.keys(validatedEntries).map((k) => [k.toLowerCase(), k]),
  );
  const relsKey = entryByLower.get("xl/_rels/workbook.xml.rels");
  if (relsKey) {
    const relsXml = new TextDecoder("utf-8", { fatal: false }).decode(validatedEntries[relsKey]);
    for (const target of extractWorksheetRelTargets(relsXml)) {
      const actualKey = entryByLower.get(target.toLowerCase());
      if (!actualKey) continue;
      hasWorksheet = true;
      if (worksheetScannedNames.has(actualKey.toLowerCase())) continue;
      const sheetXml = new TextDecoder("utf-8", { fatal: false }).decode(validatedEntries[actualKey]);
      if (/<!(?:DOCTYPE|ENTITY)\b/i.test(sheetXml)) {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet XML declarations are not allowed");
      }
      const sheetCounters: SheetCounters = {
        currentRow: 0,
        currentCol: 0,
        rowCount: 0,
        cellsInRow: 0,
        maxColDef: 0,
      };
      const scanned = scanWorksheetXml(
        sheetXml,
        { tail: "", mode: "normal" },
        true,
        makeSheetTokenHandler(sheetCounters),
      );
      if (scanned.invalid) {
        throw new HttpError(400, "base.xlsx_unsafe", "Spreadsheet worksheet markup is invalid");
      }
      if (scanned.aborted && failure) throw failure;
      worksheetScannedNames.add(actualKey.toLowerCase());
    }
  }

  if (!hasContentTypes || !hasWorksheet) {
    throw new HttpError(400, "base.xlsx_invalid", "File is not a valid XLSX spreadsheet");
  }

  return zipSync(validatedEntries, { level: 0 });
}

type XlsxCellKind = "empty" | "string" | "number" | "boolean" | "date";

export interface XlsxCell {
  kind: XlsxCellKind;
  text: string;
  numberValue?: number;
  booleanValue?: boolean;
  hasTime?: boolean;
}

export interface ParsedXlsxGrid {
  header: string[];
  rows: XlsxCell[][];
  /** The real 1-based Excel row number of each data row (blank rows keep the gap). */
  rowNumbers: number[];
}

const EMPTY_XLSX_CELL: XlsxCell = { kind: "empty", text: "" };

/** True when an Excel number format string includes time components (h, s, AM/PM, or elapsed [m]). */
export function numFmtHasTime(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  // Strip quoted literals and backslash/underscore escapes before splitting on `;` so semicolons
  // inside literals or escapes (e.g. `"Dia; "yyyy-mm-dd hh:mm:ss`) don't truncate the primary section.
  const primary = numFmt.replace(/"[^"]*"|\\.|_./gu, "").split(";")[0] ?? "";
  const stripped = primary.replace(/\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, "");
  return /(?:[hs]|am\/pm|a\/p|\[m+\])/i.test(stripped);
}

function dateToXlsxCell(value: Date, numFmt: string | undefined): XlsxCell {
  if (Number.isNaN(value.getTime())) return EMPTY_XLSX_CELL;
  const iso = value.toISOString();
  const hasTime = numFmtHasTime(numFmt) || !iso.endsWith("T00:00:00.000Z");
  return { kind: "date", text: hasTime ? iso : iso.slice(0, 10), hasTime };
}

function stringToXlsxCell(raw: string): XlsxCell {
  const text = unprotectExcelText(raw);
  return text.trim() === "" ? EMPTY_XLSX_CELL : { kind: "string", text };
}

function richTextToXlsxCell(parts: readonly { text?: string }[]): XlsxCell {
  return stringToXlsxCell(parts.map((part) => part.text ?? "").join(""));
}

function excelCellToTyped(cell: ExcelJS.Cell, depth = 0): XlsxCell {
  if (depth > 4) return EMPTY_XLSX_CELL;
  const value = cell.value;
  if (value === null || value === undefined) return EMPTY_XLSX_CELL;

  switch (cell.type) {
    case ExcelJS.ValueType.Merge:
      if (cell.master && cell.master !== cell) return excelCellToTyped(cell.master, depth + 1);
      break;
    case ExcelJS.ValueType.Null:
    case ExcelJS.ValueType.Error:
      return EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.Number:
      return typeof value === "number" && Number.isFinite(value)
        ? { kind: "number", text: String(value), numberValue: value }
        : EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.Boolean:
      return typeof value === "boolean"
        ? { kind: "boolean", text: value ? "true" : "false", booleanValue: value }
        : EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.Date:
      return value instanceof Date ? dateToXlsxCell(value, cell.numFmt) : EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.String:
    case ExcelJS.ValueType.SharedString:
      return typeof value === "string" ? stringToXlsxCell(value) : EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.RichText:
      if (typeof value === "object" && "richText" in value && Array.isArray(value.richText)) {
        return richTextToXlsxCell(value.richText);
      }
      return EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.Hyperlink:
      if (typeof value === "object") {
        if ("text" in value) {
          const t = value.text as unknown;
          if (typeof t === "string") return stringToXlsxCell(t);
          if (t && typeof t === "object" && "richText" in t && Array.isArray(t.richText)) {
            return richTextToXlsxCell(t.richText as { text?: string }[]);
          }
        }
        if ("hyperlink" in value && typeof value.hyperlink === "string") {
          return stringToXlsxCell(value.hyperlink);
        }
      }
      return EMPTY_XLSX_CELL;
    case ExcelJS.ValueType.Formula: {
      // ExcelJS 4.4.0 omits falsy cached results (`0`, `false`) from `cell.value`,
      // whereas `cell.result` preserves them.
      const res: unknown =
        cell.result !== undefined
          ? cell.result
          : typeof value === "object" && "result" in value
            ? value.result
            : undefined;
      if (typeof res === "number" && Number.isFinite(res)) {
        return { kind: "number", text: String(res), numberValue: res };
      }
      if (typeof res === "boolean") {
        return { kind: "boolean", text: res ? "true" : "false", booleanValue: res };
      }
      if (res instanceof Date) return dateToXlsxCell(res, cell.numFmt);
      if (typeof res === "string") return stringToXlsxCell(res);
      if (res && typeof res === "object" && "richText" in res && Array.isArray(res.richText)) {
        return richTextToXlsxCell(res.richText as { text?: string }[]);
      }
      return EMPTY_XLSX_CELL;
    }
  }

  // Fallback for any synthetic cell value whose runtime JS type is known.
  if (typeof value === "string") return stringToXlsxCell(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    return { kind: "number", text: String(value), numberValue: value };
  }
  if (typeof value === "boolean") {
    return { kind: "boolean", text: value ? "true" : "false", booleanValue: value };
  }
  if (value instanceof Date) return dateToXlsxCell(value, cell.numFmt);
  return EMPTY_XLSX_CELL;
}

const XLSX_URL_RE = /^https?:\/\/\S+$/i;

function isIsoDateRange(text: string): boolean {
  const parts = text.trim().split(/\s*→\s*/);
  return parts.length === 2 && isCalendarIso(parts[0] ?? "") && isCalendarIso(parts[1] ?? "");
}

interface InferredXlsxColumn {
  name: string;
  type: "text" | "number" | "checkbox" | "date" | "url" | "select";
  options?: PropOption[];
  withTime?: boolean;
}

/**
 * Infers Base property types from native ExcelJS cell kinds (preserving string cells like `"00123"`
 * as text instead of coercing them to numbers, and preserving time-formatted Date cells with `withTime`).
 */
function inferXlsxColumns(
  header: readonly string[],
  rows: readonly (readonly XlsxCell[])[],
  newId: () => string,
): InferredXlsxColumn[] {
  return header.map((raw, col) => {
    const name = raw.trim() || `Column ${col + 1}`;
    if (col === 0) return { name, type: "text" };
    const cells = rows.map((r) => r[col]).filter((c): c is XlsxCell => c !== undefined && c.kind !== "empty");
    if (!cells.length) return { name, type: "text" };
    if (cells.every((c) => c.kind === "number")) return { name, type: "number" };
    if (cells.every((c) => c.kind === "boolean")) return { name, type: "checkbox" };
    if (cells.every((c) => c.kind === "date" || (c.kind === "string" && isIsoDateRange(c.text)))) {
      const hasTime = cells.some(
        (c) => (c.kind === "date" && c.hasTime === true) || (c.kind === "string" && c.text.includes("T")),
      );
      return { name, type: "date", ...(hasTime ? { withTime: true } : {}) };
    }
    if (cells.every((c) => c.kind === "string" && XLSX_URL_RE.test(c.text.trim()))) {
      return { name, type: "url" };
    }
    if (cells.every((c) => c.kind === "string")) {
      const values = cells.map((c) => c.text.trim()).filter(Boolean);
      const distinct = [...new Set(values)];
      // Stay "text" if distinct values collide case-insensitively (e.g. "SKU-A" vs "sku-a")
      // because `parsePropText` matches select options case-insensitively and would collapse casing.
      const normalizedCount = new Set(distinct.map((v) => v.toLowerCase())).size;
      if (
        distinct.length > 0 &&
        normalizedCount === distinct.length &&
        distinct.length <= 25 &&
        distinct.every((v) => v.length <= 100 && !v.includes(",")) &&
        values.length >= distinct.length * 2
      ) {
        return { name, type: "select", options: distinct.map((v) => ({ id: newId(), name: v })) };
      }
    }
    return { name, type: "text" };
  });
}

/** Converts typed XLSX cells into validated Base `Props` using native cell kinds before text fallbacks. */
function xlsxRowsToProps(
  defs: readonly PropDef[],
  cols: readonly (PropDef | null)[],
  rows: readonly (readonly XlsxCell[])[],
  rowNumbers: readonly number[],
) {
  let skipped = 0;
  const skippedCells: SkippedCell[] = [];
  const out: Props[] = rows.map((r, rowIndex) => {
    const excelRow = rowNumbers[rowIndex] ?? rowIndex + 2;
    const props: Props = {};
    cols.forEach((col, i) => {
      if (!col) return;
      const def = defs.find((d) => d.id === col.id) as PropDef;
      const cell = r[i];
      if (!cell || cell.kind === "empty") return;

      let value: unknown;
      switch (def.type) {
        case "text":
          value = cell.text;
          break;
        case "number":
          value =
            cell.kind === "number"
              ? cell.numberValue
              : cell.kind === "string"
                ? parsePropText(def, cell.text)
                : undefined;
          break;
        case "checkbox":
          value =
            cell.kind === "boolean"
              ? cell.booleanValue
              : cell.kind === "string"
                ? parsePropText(def, cell.text)
                : undefined;
          break;
        case "date":
          value =
            cell.kind === "date"
              ? { start: cell.text }
              : cell.kind === "string"
                ? parsePropText(def, cell.text)
                : undefined;
          break;
        default:
          value = parsePropText(def, cell.text);
          break;
      }

      const ok = value === undefined ? null : applyProps([def], {}, { [def.id]: value });
      if (ok?.ok && ok.props[def.id] !== undefined) props[def.id] = ok.props[def.id] as Props[string];
      else {
        skipped++;
        addSkippedCell(skippedCells, excelRow, def.name, skippedReason(value, ok));
      }
    });
    return props;
  });
  return { props: out, skipped, skippedCells };
}

/** Parses a validated `.xlsx` buffer into a header + typed cell grid with strict row/col/cell caps. */
export async function parseXlsxGrid(
  bytes: Uint8Array,
  limits: XlsxLimits = XLSX_LIMITS,
): Promise<ParsedXlsxGrid> {
  const sanitizedZip = inspectAndRebuildXlsxZip(bytes, limits);

  const wb = new ExcelJS.Workbook();
  try {
    const ab = sanitizedZip.buffer.slice(
      sanitizedZip.byteOffset,
      sanitizedZip.byteOffset + sanitizedZip.byteLength,
    ) as ArrayBuffer;
    await wb.xlsx.load(ab);
  } catch {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }

  const ws = wb.worksheets[0];
  if (!ws) throw new HttpError(400, "base.xlsx_empty", "This spreadsheet has no sheets");

  const typedRows: { cells: XlsxCell[]; rowNumber: number }[] = [];
  let totalCells = 0;
  let maxCol = 0;

  ws.eachRow({ includeEmpty: false }, (row) => {
    const colCount = row.cellCount;
    if (colCount > limits.maxCols) {
      throw new HttpError(400, "base.xlsx_too_many_columns", "Spreadsheet has too many columns", {
        max: limits.maxCols,
      });
    }
    const cells: XlsxCell[] = [];
    let hasContent = false;
    for (let c = 1; c <= colCount; c++) {
      const cell = excelCellToTyped(row.getCell(c));
      if (cell.text.length > limits.maxCell) {
        throw new HttpError(400, "base.xlsx_cell_too_long", "A cell is too long", {
          max: limits.maxCell,
        });
      }
      if (!isStorable(cell.text)) {
        throw new HttpError(400, "base.invalid_text", "Text with a NUL or a broken character");
      }
      if (cell.kind !== "empty") hasContent = true;
      cells.push(cell);
    }
    if (!hasContent) return;
    if (colCount > maxCol) maxCol = colCount;
    typedRows.push({ cells, rowNumber: row.number });
    if (typedRows.length > limits.maxRows + 1) {
      throw new HttpError(400, "base.xlsx_too_many_rows", "Spreadsheet has too many rows", {
        max: limits.maxRows,
      });
    }
    totalCells += cells.length;
    if (totalCells > limits.maxTotalCells) {
      throw new HttpError(400, "base.xlsx_too_many_cells", "Spreadsheet has too many cells", {
        max: limits.maxTotalCells,
      });
    }
  });

  if (!typedRows.length) {
    throw new HttpError(400, "base.xlsx_empty", "This spreadsheet is empty");
  }

  const [headerEntry, ...dataEntries] = typedRows;
  const headerRow = headerEntry?.cells ?? [];
  const dataRows = dataEntries.map((entry) => entry.cells);
  const rowNumbers = dataEntries.map((entry) => entry.rowNumber);
  const header = headerRow.map((cell) => cell.text);
  // If data rows extend past row 1's headers, pad the header row with deterministic unique column names
  // normalized the same way `matchHeader` compares them so trailing columns never collide or get dropped.
  if (header.length < maxCol) {
    const missingPlaceholders: string[] = [];
    for (let i = header.length; i < maxCol; i++) missingPlaceholders.push(`Column ${i + 1}`);
    const paddedNames = uniqueNames(
      missingPlaceholders,
      header.map((h) => h.trim()),
    );
    header.push(...paddedNames);
  }
  return { header, rows: dataRows, rowNumbers };
}

/** Parses a validated `.xlsx` buffer into a string matrix `[header, ...rows]` with strict row/col/cell caps. */
export async function parseXlsxBuffer(
  bytes: Uint8Array,
  limits: XlsxLimits = XLSX_LIMITS,
): Promise<string[][]> {
  const grid = await parseXlsxGrid(bytes, limits);
  return [grid.header, ...grid.rows.map((r) => r.map((c) => c.text))];
}

/** Imports an `.xlsx` workbook into an existing source: creates missing columns and select options, appends rows. */
export async function importXlsx(
  deps: AppDeps,
  table: TableRow,
  bytes: Uint8Array,
  actor: ActorRef,
): Promise<ImportGridResult> {
  const { header, rows, rowNumbers } = await parseXlsxGrid(bytes);
  const matched = matchHeader(header, table.defs);
  const missing = header.map((h, i) => (matched[i] ? null : { i, name: h.trim() })).filter((x) => x !== null);
  const inferred = inferXlsxColumns(header, rows, newOptionId);
  const names = uniqueNames(
    missing.map((m) => m.name || `Column ${m.i + 1}`),
    table.defs.map((d) => d.name.trim()),
  );
  const added: PropDef[] = missing.map((m, k) => {
    const col = inferred[m.i];
    return {
      id: newPropId(),
      name: names[k] as string,
      type: m.i === 0 ? "text" : (col?.type ?? "text"),
      ...(col?.options && m.i !== 0 ? { options: col.options } : {}),
      ...(col?.withTime && m.i !== 0 ? { withTime: true } : {}),
    };
  });
  const cols = header.map((_, i) => matched[i] ?? added[missing.findIndex((m) => m.i === i)] ?? null);
  const seenPropIds = new Set<string>();
  for (const col of cols) {
    if (!col) continue;
    if (seenPropIds.has(col.id)) {
      throw new HttpError(400, "base.xlsx_duplicate_column", `Duplicate column header "${col.name}"`, {
        column: col.name,
      });
    }
    seenPropIds.add(col.id);
  }
  const textRows = rows.map((r) => r.map((c) => c.text));
  const defs = addMissingOptions([...table.defs, ...added], cols, textRows);
  let skipped = 0;
  let skippedCells: SkippedCell[] = [];
  const done = await importRows(deps, table, {
    defs: JSON.stringify(defs) !== JSON.stringify(table.defs) ? defs : null,
    rows: (fresh) => {
      const out = xlsxRowsToProps(fresh.defs, cols, rows, rowNumbers);
      skipped = out.skipped;
      skippedCells = out.skippedCells;
      return out.props;
    },
    actor,
  });
  return {
    created: done.created,
    skipped,
    ...(skippedCells.length ? { skippedCells } : {}),
    addedProps: added.map((d) => d.id),
    table: done.table,
  };
}

/** Creates a new database from an `.xlsx` workbook: inferred column types, first column is the row title. */
export async function createFromXlsx(
  deps: AppDeps,
  workspaceId: string,
  title: string,
  bytes: Uint8Array,
  actor: ActorRef,
) {
  const { header, rows, rowNumbers } = await parseXlsxGrid(bytes);
  const cols = inferXlsxColumns(header, rows, newOptionId);
  const names = uniqueNames(cols.map((c) => c.name));
  const defs: PropDef[] = cols.map((c, i) => ({
    id: newPropId(),
    name: names[i] as string,
    type: c.type,
    ...(c.options ? { options: c.options } : {}),
    ...(c.withTime ? { withTime: true } : {}),
  }));
  if (!defs.length) defs.push({ id: newPropId(), name: "Name", type: "text" });
  return createDatabase(deps, {
    workspaceId,
    title,
    actor,
    defs,
    titlePropId: (defs[0] as PropDef).id,
    rows: xlsxRowsToProps(defs, defs, rows, rowNumbers).props,
  });
}

/**
 * A Drive table → a database. Only from a table the whole workspace reads (no channel, or a public channel):
 * the database belongs to the whole workspace, so bringing a table from a private channel or a DM would leak
 * its content. Running it again returns the same database.
 */
export async function databaseFromFile(deps: AppDeps, workspaceId: string, fileId: string, actor: ActorRef) {
  const { db } = deps;
  const [file] = await db
    .select()
    .from(files)
    .where(and(eq(files.id, fileId), eq(files.workspaceId, workspaceId), isNull(files.deletedAt)));
  if (!file || !(await canSeeFile(db, file, actor))) throw notFound("File not found");
  if (file.kind !== "table")
    throw new HttpError(400, "base.not_a_table", "Only Drive tables become databases");
  if (file.channelId) {
    const channel = await channelInWorkspace(db, workspaceId, file.channelId);
    if (channel?.kind !== "channel" || channel.visibility !== "public") {
      throw forbidden("Tables from private channels and DMs can't become workspace-wide databases");
    }
  }
  const [existing] = await db
    .select()
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.sourceFileId, file.id)));
  if (existing) return existing;
  const content = contentOf(await versionOf(db, file));
  if (content.kind !== "table")
    throw new HttpError(400, "base.not_a_table", "Only Drive tables become databases");
  // The database, its rows and its source go in together. Two conversions at the same time: the unique index
  // on the source brings the second transaction down whole, and it returns the first one.
  try {
    const created = await createWithRows(deps, {
      workspaceId,
      title: file.title,
      header: content.columns,
      rows: content.rows,
      actor,
      sourceFileId: file.id,
    });
    return databaseById(db, workspaceId, created.id);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const [winner] = await db
      .select()
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.sourceFileId, file.id)));
    if (!winner) throw err;
    return winner;
  }
}
