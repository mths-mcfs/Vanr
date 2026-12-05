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
  isStorable,
  multiNames,
  type PropDef,
  type Props,
  parsePropText,
} from "@vanr/engine/props";
import { and, eq, isNull } from "drizzle-orm";
import ExcelJS from "exceljs";
import { Unzip, UnzipInflate } from "fflate";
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
  type ViewRow,
} from "./core";
import { queryRows } from "./query";
import { createDatabase, importRows, newOptionId, newPropId, refreshVolatile, scheduleRecalc } from "./write";

const { dbDatabases, files } = schema;

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const XLSX_LIMITS = {
  /** Compressed .xlsx byte limit (fits inside CSV_BODY_LIMIT when base64-encoded). */
  maxBytes: 7_500_000,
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

/** Cells → values by the schema; a cell that doesn't convert is skipped (counted in `skipped`). */
function rowsToProps(defs: readonly PropDef[], cols: (PropDef | null)[], rows: string[][]) {
  let skipped = 0;
  const out: Props[] = rows.map((r) => {
    const props: Props = {};
    cols.forEach((col, i) => {
      if (!col) return;
      const def = defs.find((d) => d.id === col.id) as PropDef;
      const text = r[i] ?? "";
      if (!text.trim()) return;
      const value = parsePropText(def, text);
      const ok = value === undefined ? null : applyProps([def], {}, { [def.id]: value });
      if (ok?.ok && ok.props[def.id] !== undefined) props[def.id] = ok.props[def.id] as Props[string];
      else skipped++;
    });
    return props;
  });
  return { props: out, skipped };
}

/** Shared tabular import pipeline for CSV and XLSX rows. */
async function importGrid(deps: AppDeps, table: TableRow, parsed: string[][], actor: ActorRef) {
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
  const done = await importRows(deps, table, {
    defs: JSON.stringify(defs) !== JSON.stringify(table.defs) ? defs : null,
    rows: (fresh) => {
      const out = rowsToProps(fresh.defs, cols, rows);
      skipped = out.skipped;
      return out.props;
    },
    actor,
  });
  return { created: done.created, skipped, addedProps: added.map((d) => d.id), table: done.table };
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

async function prepareExport(deps: AppDeps, table: TableRow, view: ViewRow | null) {
  const fresh = await refreshVolatile(deps, table);
  if (fresh.calcDoneVersion < fresh.calcVersion) await scheduleRecalc(deps, fresh.id);
  const cfg: ViewConfig = view?.config ?? {};
  const hidden = new Set((cfg.columns ?? []).filter((c) => c.hidden).map((c) => c.prop));
  const ordered = (cfg.columns ?? []).map((c) => c.prop);
  const defs = [
    ...ordered.map((id) => fresh.defs.find((d) => d.id === id)).filter((d): d is PropDef => Boolean(d)),
    ...fresh.defs.filter((d) => !ordered.includes(d.id)),
  ].filter((d) => !hidden.has(d.id) || d.id === fresh.titlePropId);
  const title = defs.find((d) => d.id === fresh.titlePropId);
  const cols = title ? [title, ...defs.filter((d) => d !== title)] : defs;
  const names = await namesOf(deps.db, fresh.workspaceId);
  const filter = effectiveFilter(cfg, fresh.defs);
  const [db] = await deps.db
    .select({ title: dbDatabases.title })
    .from(dbDatabases)
    .where(eq(dbDatabases.id, fresh.databaseId));
  const baseName =
    (db?.title ?? "database")
      .replace(/[^\p{L}\p{N} _-]+/gu, "")
      .trim()
      .slice(0, 80) || "database";
  return { table: fresh, cfg, cols, names, filter, baseName };
}

/** The source's CSV: in the order, the filter and the columns of the view, if there is one. */
export async function exportCsv(deps: AppDeps, table: TableRow, view: ViewRow | null, me: ActorRef) {
  const { table: fresh, cfg, cols, names, filter, baseName } = await prepareExport(deps, table, view);
  const lines: string[][] = [cols.map((d) => d.name)];
  let cursor: string | null = null;
  do {
    const page = await queryRows(
      deps.db,
      fresh,
      { filter, sorts: cfg.sorts, limit: 500, cursor },
      { now: deps.now().getTime(), me },
    );
    // a relation goes out as the titles of the linked rows (an id says nothing in a spreadsheet)
    const linked = await linkedTitles(deps.db, fresh, page.rows);
    for (const r of page.rows) lines.push(cols.map((d) => cellText(d, r, names, linked)));
    cursor = page.nextCursor;
  } while (cursor);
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

/** The source's XLSX workbook: typed numbers/booleans/dates/text with formula-injection protection. */
export async function exportXlsx(deps: AppDeps, table: TableRow, view: ViewRow | null, me: ActorRef) {
  const { table: fresh, cfg, cols, names, filter, baseName } = await prepareExport(deps, table, view);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Vanr";
  const sheetName =
    baseName
      .replace(/[[\]:*?/\\]/g, " ")
      .replace(/^'+|'+$/g, "")
      .trim()
      .slice(0, 31) || "Data";
  const ws = wb.addWorksheet(sheetName);

  const headerRow = ws.addRow(cols.map((d) => protectCell(d.name)));
  headerRow.font = { bold: true };

  let cursor: string | null = null;
  do {
    const page = await queryRows(
      deps.db,
      fresh,
      { filter, sorts: cfg.sorts, limit: 500, cursor },
      { now: deps.now().getTime(), me },
    );
    const linked = await linkedTitles(deps.db, fresh, page.rows);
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

const XML_MERGE_TOKEN_RE = /<!--|<!\[CDATA\[|<(?:[a-z_][a-z0-9_.-]*:)?mergeCell(?=[\s/>]|$)/gi;
const XML_ATTR_NAME_RE = /[a-z_:][a-z0-9_.:-]*/iy;
const TRAILING_TAG_NAME_RE = /^<(?:[a-z_][a-z0-9_.-]*:)?[a-z0-9_.-]*$/i;

type MergeScanState = {
  tail: string;
  mode: "normal" | "comment" | "cdata";
};

/**
 * Tokenizes `<mergeCell ...>` start/empty-element tags across streaming XML chunks while skipping
 * XML comments (`<!-- ... -->`) and CDATA (`<![CDATA[ ... ]]>`). Uses quote-aware attribute parsing
 * so attributes like `data-ref="A1:A1"`, namespaced `x:ref`, quoted `>` characters, or embedded
 * `ref="..."` values inside other attributes can never mask the real `ref` attribute.
 */
function scanMergeCellRefs(
  text: string,
  prevState: MergeScanState,
  final: boolean,
): { refs: string[]; state: MergeScanState; invalid: boolean } {
  const combined = prevState.tail + text;
  const refs: string[] = [];
  let mode = prevState.mode;
  let pos = 0;

  while (pos < combined.length) {
    if (mode === "comment") {
      const endIdx = combined.indexOf("-->", pos);
      if (endIdx === -1) {
        if (!final) {
          return { refs, state: { tail: combined.slice(-2), mode: "comment" }, invalid: false };
        }
        return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      }
      pos = endIdx + 3;
      mode = "normal";
      continue;
    }

    if (mode === "cdata") {
      const endIdx = combined.indexOf("]]>", pos);
      if (endIdx === -1) {
        if (!final) {
          return { refs, state: { tail: combined.slice(-2), mode: "cdata" }, invalid: false };
        }
        return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      }
      pos = endIdx + 3;
      mode = "normal";
      continue;
    }

    XML_MERGE_TOKEN_RE.lastIndex = pos;
    const openMatch = XML_MERGE_TOKEN_RE.exec(combined);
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

    const tagStart = openMatch.index;
    let cursor = tagStart + openMatch[0].length;
    const tagRefs: string[] = [];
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
            return { refs, state: { tail, mode: "normal" }, invalid: tail.length > 4096 };
          }
          return { refs, state: { tail: "", mode: "normal" }, invalid: true };
        }
        if (combined[cursor + 1] !== ">") {
          return { refs, state: { tail: "", mode: "normal" }, invalid: true };
        }
        cursor += 2;
        closed = true;
        break;
      }

      XML_ATTR_NAME_RE.lastIndex = cursor;
      const nameMatch = XML_ATTR_NAME_RE.exec(combined);
      if (!nameMatch) return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      const attrName = nameMatch[0];
      cursor += attrName.length;

      if (cursor >= combined.length && !final) break;

      while (cursor < combined.length && /\s/.test(combined[cursor] ?? "")) cursor += 1;
      if (cursor >= combined.length) break;
      if (combined[cursor] !== "=") return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      cursor += 1;

      while (cursor < combined.length && /\s/.test(combined[cursor] ?? "")) cursor += 1;
      if (cursor >= combined.length) break;
      const quote = combined[cursor];
      if (quote !== '"' && quote !== "'") {
        return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      }
      cursor += 1;

      const closeQuote = combined.indexOf(quote, cursor);
      if (closeQuote === -1) {
        if (!final) {
          const tail = combined.slice(tagStart);
          return { refs, state: { tail, mode: "normal" }, invalid: tail.length > 4096 };
        }
        return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      }

      const attrValue = combined.slice(cursor, closeQuote);
      cursor = closeQuote + 1;

      if (cursor < combined.length && !/[\s/>]/.test(combined[cursor] ?? "")) {
        return { refs, state: { tail: "", mode: "normal" }, invalid: true };
      }

      const colon = attrName.lastIndexOf(":");
      const localName = (colon >= 0 ? attrName.slice(colon + 1) : attrName).toLowerCase();
      if (localName === "ref") {
        tagRefs.push(attrValue);
      }
    }

    if (!closed) {
      if (!final) {
        const tail = combined.slice(tagStart);
        return { refs, state: { tail, mode: "normal" }, invalid: tail.length > 4096 };
      }
      return { refs, state: { tail: "", mode: "normal" }, invalid: true };
    }

    if (tagRefs.length !== 1) return { refs, state: { tail: "", mode: "normal" }, invalid: true };
    refs.push(tagRefs[0] as string);
    pos = cursor;
  }

  if (!final) {
    if (mode !== "normal") {
      return { refs, state: { tail: combined.slice(-2), mode }, invalid: false };
    }
    const lastLt = combined.lastIndexOf("<");
    if (lastLt >= pos) {
      const trailing = combined.slice(lastLt);
      if (
        "<!--".startsWith(trailing) ||
        "<![CDATA[".startsWith(trailing) ||
        (trailing.length <= 128 && TRAILING_TAG_NAME_RE.test(trailing))
      ) {
        return { refs, state: { tail: trailing, mode: "normal" }, invalid: false };
      }
    }
  } else if (mode !== "normal") {
    return { refs, state: { tail: "", mode: "normal" }, invalid: true };
  }

  return { refs, state: { tail: "", mode: "normal" }, invalid: false };
}

/**
 * Streaming pre-flight check on an uploaded `.xlsx` archive before handing it to ExcelJS.
 * Rejects non-ZIP files, path traversal entries, zip bombs (both header-declared and chunked stream-inflated),
 * XML DOCTYPE/ENTITY payloads, oversized `<mergeCell>` ranges, and ZIPs missing required OOXML spreadsheet parts.
 */
function inspectXlsxZip(bytes: Uint8Array, limits: XlsxLimits): void {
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

  let entryCount = 0;
  let declaredTotal = 0;
  let inflatedTotal = 0;
  let totalMergedCells = 0;
  let totalMergeCellCount = 0;
  const maxMergeCells = limits.maxMergeCells ?? XLSX_LIMITS.maxMergeCells;
  let hasContentTypes = false;
  let hasWorksheet = false;
  let failure: HttpError | null = null;
  const fail = (err: HttpError) => {
    if (!failure) failure = err;
  };

  try {
    const unzip = new Unzip((entry) => {
      if (failure) return;
      entryCount += 1;
      if (entryCount > limits.maxZipEntries) {
        fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive has too many entries"));
        return;
      }
      const name = entry.name;
      if (name.includes("..") || name.startsWith("/") || name.includes("\0")) {
        fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive contains an invalid path"));
        return;
      }
      const lowerName = name.toLowerCase();
      const isSheetXml = /^xl\/worksheets\/[^/]+\.xml$/i.test(name);
      if (name === "[Content_Types].xml") hasContentTypes = true;
      if (isSheetXml) hasWorksheet = true;

      if (typeof entry.originalSize === "number" && entry.originalSize > 0) {
        declaredTotal += entry.originalSize;
        if (
          declaredTotal > limits.maxUncompressedBytes ||
          (declaredTotal > 1_000_000 && declaredTotal / bytes.byteLength > limits.maxCompressionRatio)
        ) {
          fail(
            new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive exceeds safe decompression limits"),
          );
          return;
        }
      }

      const isXmlEntry = lowerName.endsWith(".xml");
      const isXml = isXmlEntry || lowerName.endsWith(".rels");
      const entryDecoder = isXml ? new TextDecoder("utf-8", { fatal: false }) : null;
      let entryInflated = 0;
      let xmlTail = "";
      let mergeScanState: MergeScanState = { tail: "", mode: "normal" };
      entry.ondata = (err, chunk, final) => {
        if (failure) {
          entry.terminate();
          return;
        }
        if (err) {
          fail(new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file"));
          entry.terminate();
          return;
        }
        entryInflated += chunk.byteLength;
        inflatedTotal += chunk.byteLength;
        if (
          entryInflated > limits.maxUncompressedBytes ||
          inflatedTotal > limits.maxUncompressedBytes ||
          (inflatedTotal > 1_000_000 && inflatedTotal / bytes.byteLength > limits.maxCompressionRatio)
        ) {
          fail(
            new HttpError(400, "base.xlsx_unsafe", "Spreadsheet archive exceeds safe decompression limits"),
          );
          entry.terminate();
          return;
        }
        if (entryDecoder) {
          const text = entryDecoder.decode(chunk, { stream: !final });
          const slice = xmlTail + text;
          if (/<!(?:DOCTYPE|ENTITY)\b/i.test(slice)) {
            fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet XML declarations are not allowed"));
            entry.terminate();
            return;
          }
          xmlTail = slice.slice(-24);

          if (isXmlEntry) {
            const scanned = scanMergeCellRefs(text, mergeScanState, final);
            if (scanned.invalid) {
              fail(new HttpError(400, "base.xlsx_unsafe", "Spreadsheet merged cell markup is invalid"));
              entry.terminate();
              return;
            }
            mergeScanState = scanned.state;
            for (const ref of scanned.refs) {
              totalMergeCellCount += 1;
              if (totalMergeCellCount > maxMergeCells) {
                fail(
                  new HttpError(400, "base.xlsx_unsafe", "Spreadsheet contains too many merged cell ranges"),
                );
                entry.terminate();
                return;
              }
              const span = mergeRangeCellCount(ref, limits);
              if (span === null) {
                fail(
                  new HttpError(400, "base.xlsx_unsafe", "Spreadsheet merged cell range exceeds safe bounds"),
                );
                entry.terminate();
                return;
              }
              totalMergedCells += span;
              if (totalMergedCells > limits.maxTotalCells) {
                fail(
                  new HttpError(
                    400,
                    "base.xlsx_unsafe",
                    "Spreadsheet merged cells exceed maximum cell limit",
                  ),
                );
                entry.terminate();
                return;
              }
            }
          }
        }
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    for (let offset = 0; offset < bytes.byteLength && !failure; offset += ZIP_PUSH_CHUNK_BYTES) {
      const end = Math.min(offset + ZIP_PUSH_CHUNK_BYTES, bytes.byteLength);
      unzip.push(bytes.subarray(offset, end), end >= bytes.byteLength);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }

  if (failure) throw failure;
  if (!hasContentTypes || !hasWorksheet) {
    throw new HttpError(400, "base.xlsx_invalid", "File is not a valid XLSX spreadsheet");
  }
}

function excelCellToText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return unprotectExcelText(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value === "object") {
    if ("richText" in value && Array.isArray(value.richText)) {
      return unprotectExcelText(value.richText.map((part) => part.text ?? "").join(""));
    }
    if ("text" in value && typeof value.text === "string") {
      return unprotectExcelText(value.text);
    }
    if ("hyperlink" in value && typeof value.hyperlink === "string") {
      return unprotectExcelText(value.hyperlink);
    }
    if ("result" in value && value.result !== undefined) {
      return excelCellToText(value.result as ExcelJS.CellValue);
    }
  }
  return "";
}

/** Parses a validated `.xlsx` buffer into a string matrix `[header, ...rows]` with strict row/col/cell caps. */
export async function parseXlsxBuffer(
  bytes: Uint8Array,
  limits: XlsxLimits = XLSX_LIMITS,
): Promise<string[][]> {
  inspectXlsxZip(bytes, limits);

  const wb = new ExcelJS.Workbook();
  try {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    await wb.xlsx.load(ab);
  } catch {
    throw new HttpError(400, "base.xlsx_invalid", "Can't read this XLSX file");
  }

  const ws = wb.worksheets[0];
  if (!ws) throw new HttpError(400, "base.xlsx_empty", "This spreadsheet has no sheets");

  const rows: string[][] = [];
  let totalCells = 0;
  let maxCol = 0;

  ws.eachRow({ includeEmpty: false }, (row) => {
    const colCount = row.cellCount;
    if (colCount > limits.maxCols) {
      throw new HttpError(400, "base.xlsx_too_many_columns", "Spreadsheet has too many columns", {
        max: limits.maxCols,
      });
    }
    const cells: string[] = [];
    let hasContent = false;
    for (let c = 1; c <= colCount; c++) {
      const text = excelCellToText(row.getCell(c).value);
      if (text.length > limits.maxCell) {
        throw new HttpError(400, "base.xlsx_cell_too_long", "A cell is too long", {
          max: limits.maxCell,
        });
      }
      if (!isStorable(text)) {
        throw new HttpError(400, "base.invalid_text", "Text with a NUL or a broken character");
      }
      if (text.trim() !== "") hasContent = true;
      cells.push(text);
    }
    if (!hasContent) return;
    if (colCount > maxCol) maxCol = colCount;
    rows.push(cells);
    if (rows.length > limits.maxRows + 1) {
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

  if (!rows.length) {
    throw new HttpError(400, "base.xlsx_empty", "This spreadsheet is empty");
  }

  // If data rows extend past row 1's headers, pad the header row with deterministic unique column names
  // so trailing columns are never silently dropped on import.
  const header = rows[0] as string[];
  if (header.length < maxCol) {
    const missingPlaceholders: string[] = [];
    for (let i = header.length; i < maxCol; i++) missingPlaceholders.push(`Column ${i + 1}`);
    const paddedNames = uniqueNames(missingPlaceholders, header);
    header.push(...paddedNames);
  }
  return rows;
}

/** Imports an `.xlsx` workbook into an existing source: creates missing columns and select options, appends rows. */
export async function importXlsx(deps: AppDeps, table: TableRow, bytes: Uint8Array, actor: ActorRef) {
  const parsed = await parseXlsxBuffer(bytes);
  return importGrid(deps, table, parsed, actor);
}

/** Creates a new database from an `.xlsx` workbook: inferred column types, first column is the row title. */
export async function createFromXlsx(
  deps: AppDeps,
  workspaceId: string,
  title: string,
  bytes: Uint8Array,
  actor: ActorRef,
) {
  const parsed = await parseXlsxBuffer(bytes);
  const [header = [], ...rows] = parsed;
  return createWithRows(deps, { workspaceId, title, header, rows, actor });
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
