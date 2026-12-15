// CSV round trip. Reading follows RFC 4180 (quotes, doubled quotes, line breaks inside a field, BOM, a
// `,` `;` or tab separator detected on the first line) and writing neutralizes formulas: a cell that starts
// with = + - @ tab or CR gets an apostrophe in front, so Excel and Sheets do not run it (CSV injection,
// OWASP). A negative number stays as it is. On the way back, the apostrophe is removed.
import { isCalendarIso, isCheckboxWord, type PropDef, type PropOption } from "../props";

export interface CsvLimits {
  maxBytes: number;
  maxRows: number;
  maxCols: number;
  maxCell: number;
}

export const CSV_LIMITS: CsvLimits = {
  maxBytes: 10_000_000,
  maxRows: 100_000,
  maxCols: 200,
  maxCell: 100_000,
};

export class CsvError extends Error {
  constructor(
    readonly code:
      | "too_large"
      | "too_many_rows"
      | "too_many_columns"
      | "cell_too_long"
      | "unterminated_quote"
      | "empty",
    readonly detail?: Record<string, number>,
  ) {
    super(code);
  }
}

function detectDelimiterCode(text: string, start: number): number {
  let inQuote = false;
  let commas = 0;
  let semis = 0;
  let tabs = 0;
  const end = Math.min(text.length, start + 10_000);
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) inQuote = !inQuote;
    else if (!inQuote) {
      if (c === 10) break;
      if (c === 44) commas++;
      else if (c === 59) semis++;
      else if (c === 9) tabs++;
    }
  }
  if (semis > commas && semis >= tabs) return 59;
  if (tabs > commas && tabs > semis) return 9;
  return 44;
}

/** CSV text → rows of cells (the first is the header). Empty lines are dropped. */
export function parseCsv(input: string, limits: CsvLimits = CSV_LIMITS): string[][] {
  if (input.length > limits.maxBytes) throw new CsvError("too_large", { max: limits.maxBytes });
  const len = input.length;
  let i = len > 0 && input.charCodeAt(0) === 0xfeff ? 1 : 0;
  const delimCode = detectDelimiterCode(input, i);
  const { maxRows, maxCols, maxCell } = limits;
  const rows: string[][] = [];
  let row: string[] = [];

  const pushCell = (cell: string) => {
    if (cell.length > maxCell) throw new CsvError("cell_too_long", { max: maxCell });
    row.push(cell.charCodeAt(0) === 39 ? unprotectCell(cell) : cell);
    if (row.length > maxCols) throw new CsvError("too_many_columns", { max: maxCols });
  };

  const finishRow = (cell: string) => {
    pushCell(cell);
    if (row.length > 1 || row[0] !== "") rows.push(row);
    if (rows.length > maxRows + 1) throw new CsvError("too_many_rows", { max: maxRows });
    row = [];
  };

  while (i < len) {
    let cell = "";
    if (input.charCodeAt(i) === 34) {
      i++;
      let start = i;
      let closed = false;
      while (i < len) {
        const q = input.indexOf('"', i);
        if (q === -1) throw new CsvError("unterminated_quote");
        if (q + 1 < len && input.charCodeAt(q + 1) === 34) {
          cell += input.slice(start, q + 1);
          i = q + 2;
          start = i;
          continue;
        }
        cell = cell.length === 0 ? input.slice(start, q) : cell + input.slice(start, q);
        i = q + 1;
        closed = true;
        break;
      }
      if (!closed) throw new CsvError("unterminated_quote");
      if (i < len) {
        const next = input.charCodeAt(i);
        if (next === delimCode) {
          pushCell(cell);
          i++;
          if (i === len) finishRow("");
          continue;
        }
        if (next === 10) {
          finishRow(cell);
          i++;
          continue;
        }
        if (next === 13) {
          finishRow(cell);
          i += i + 1 < len && input.charCodeAt(i + 1) === 10 ? 2 : 1;
          continue;
        }
        const tailStart = i;
        while (i < len) {
          const c = input.charCodeAt(i);
          if (c === delimCode || c === 10 || c === 13) break;
          i++;
        }
        cell += input.slice(tailStart, i);
        if (i < len) {
          const end = input.charCodeAt(i);
          if (end === delimCode) {
            pushCell(cell);
            i++;
            if (i === len) finishRow("");
          } else {
            finishRow(cell);
            i += end === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10 ? 2 : 1;
          }
          continue;
        }
      }
      if (cell !== "" || row.length > 0) finishRow(cell);
      break;
    }

    const start = i;
    while (i < len) {
      const c = input.charCodeAt(i);
      if (c === delimCode || c === 10 || c === 13) break;
      i++;
    }
    cell = i === start ? "" : input.slice(start, i);
    if (i < len) {
      const end = input.charCodeAt(i);
      if (end === delimCode) {
        pushCell(cell);
        i++;
        if (i === len) finishRow("");
      } else {
        finishRow(cell);
        i += end === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10 ? 2 : 1;
      }
    } else if (cell !== "" || row.length > 0) {
      finishRow(cell);
    }
  }
  if (!rows.length) throw new CsvError("empty");
  return rows;
}

const NUMBER = /^-?\d+([.,]\d+)?([eE][+-]?\d+)?$/;

/**
 * A spreadsheet would read the cell as a formula: it starts with tab or CR, or its first character that
 * is not whitespace (any JS `\s`, so also U+00A0 and U+FEFF) is = + - or @. Importers and cleanup steps
 * often trim the leading whitespace before the spreadsheet reads it. A number is not a formula.
 */
function risky(text: string): boolean {
  const lead = text.replace(/^\s+/, "");
  return (/^[\t\r]/.test(text) || /^[=+\-@]/.test(lead)) && !NUMBER.test(lead);
}

/**
 * The cell needs an added `'`: it is risky, or it is apostrophes in front of a risky text (so the `'`
 * the user typed is not taken for ours on the way back and dropped).
 */
function needsMark(text: string): boolean {
  return risky(text.replace(/^'+/, ""));
}

/** A cell a spreadsheet would read as a formula gets a `'` in front. */
export function protectCell(text: string): string {
  return needsMark(text) ? `'${text}` : text;
}

/** The inverse of protectCell: removes exactly the `'` it added, nothing else. */
function unprotectCell(cell: string): string {
  return cell.startsWith("'") && needsMark(cell.slice(1)) ? cell.slice(1) : cell;
}

// Quote on `;` and tab too: the reader picks the separator from the first line, so a header with more
// `;` than commas outside quotes would switch the separator on the way back.
function quote(cell: string): string {
  return /[",;\t\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/** Rows → CSV with commas and CRLF, already protected against formulas. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((r) => r.map((c) => quote(protectCell(c))).join(",")).join("\r\n");
}

// ---------- schema inference on import ----------

const URL_RE = /^https?:\/\/\S+$/i;

export interface InferredColumn {
  name: string;
  type: "text" | "number" | "checkbox" | "date" | "url" | "select";
  options?: PropOption[];
}

/**
 * Type of each column from its values: all numbers → number; all yes/no → checkbox; all ISO dates →
 * date; all http(s) links → URL; up to 25 distinct values that repeat → select; otherwise text.
 * The first column stays text (it is the row title).
 */
export function inferColumns(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  newId: () => string,
): InferredColumn[] {
  const rowCount = rows.length;
  return header.map((raw, col) => {
    const name = raw.trim() || `Column ${col + 1}`;
    if (col === 0) return { name, type: "text" };
    let nonEmpty = 0;
    let allNum = true;
    let allCheck = true;
    let allDate = true;
    let allUrl = true;
    let canSelect = true;
    let distinct: Set<string> | null = new Set<string>();
    for (let r = 0; r < rowCount; r++) {
      const rawVal = rows[r]?.[col];
      if (!rawVal) continue;
      const v = rawVal.trim();
      if (!v) continue;
      nonEmpty++;
      if (allNum && !NUMBER.test(v)) allNum = false;
      if (allCheck && !isCheckboxWord(v)) allCheck = false;
      if (allDate && !isCalendarIso(v)) allDate = false;
      if (allUrl && !URL_RE.test(v)) allUrl = false;
      if (canSelect && distinct && !distinct.has(v)) {
        if (v.length > 100 || v.includes(",") || distinct.size >= 25) {
          canSelect = false;
          distinct = null;
        } else {
          distinct.add(v);
        }
      }
      if (!(allNum || allCheck || allDate || allUrl || canSelect)) break;
    }
    if (nonEmpty === 0) return { name, type: "text" };
    if (allNum) return { name, type: "number" };
    if (allCheck) return { name, type: "checkbox" };
    if (allDate) return { name, type: "date" };
    if (allUrl) return { name, type: "url" };
    if (canSelect && distinct && nonEmpty >= distinct.size * 2) {
      const options: PropOption[] = [];
      for (const v of distinct) options.push({ id: newId(), name: v });
      return { name, type: "select", options };
    }
    return { name, type: "text" };
  });
}

/** Unique names for the columns (a duplicate gets " 2", " 3"…), not clashing with the ones that exist. */
export function uniqueNames(names: readonly string[], taken: readonly string[] = []): string[] {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  return names.map((n) => {
    let name = n.slice(0, 100);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${n.slice(0, 95)} ${i}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** CSV header → existing property (by name, without case). */
export function matchHeader(header: readonly string[], defs: readonly PropDef[]): (PropDef | null)[] {
  return header.map((h) => defs.find((d) => d.name.toLowerCase() === h.trim().toLowerCase()) ?? null);
}
