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

/** Formula risk: leading tab/CR, or first non-`\s` char (incl. U+00A0/U+FEFF) is = + - @. */
function risky(text: string): boolean {
  const lead = text.replace(/^\s+/, "");
  return (/^[\t\r]/.test(text) || /^[=+\-@]/.test(lead)) && !NUMBER.test(lead);
}

/** Prefix risky cells and apostrophes before risky text so round-trip never strips user quotes. */
function needsMark(text: string): boolean {
  return risky(text.replace(/^'+/, ""));
}

export function protectCell(text: string): string {
  return needsMark(text) ? `'${text}` : text;
}

/** The inverse of protectCell: removes exactly the `'` it added, nothing else. */
function unprotectCell(cell: string): string {
  return cell.startsWith("'") && needsMark(cell.slice(1)) ? cell.slice(1) : cell;
}

// Quote `;` and tab so delimiter detection never switches separator on round-trip.
function quote(cell: string): string {
  return /[",;\t\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((r) => r.map((c) => quote(protectCell(c))).join(",")).join("\r\n");
}

const URL_RE = /^https?:\/\/\S+$/i;

export interface InferredColumn {
  name: string;
  type: "text" | "number" | "checkbox" | "date" | "url" | "select";
  options?: PropOption[];
}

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

export function uniqueNames(names: readonly string[], taken: readonly string[] = []): string[] {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  return names.map((n) => {
    let name = n.slice(0, 100);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${n.slice(0, 95)} ${i}`;
    used.add(name.toLowerCase());
    return name;
  });
}

export function matchHeader(header: readonly string[], defs: readonly PropDef[]): (PropDef | null)[] {
  return header.map((h) => defs.find((d) => d.name.toLowerCase() === h.trim().toLowerCase()) ?? null);
}
