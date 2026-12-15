// Bounded pure-TypeScript client-side cross-Base BI analytics engine.
// Runs joins, multi-condition filters, GROUP BY aggregations, sorting, and CSV/XLSX export strictly over
// authorized rows loaded from workspace Bases, with explicit partial-result tracking when rows hit the cap.
import type { ActorRef, BaseLinkedRow, BasePropDef, BaseRow } from "@vanr/contract";
import { protectCell, toCsv } from "@vanr/engine/bases/csv";

export const BI_ROW_CAP = 2_000;
export const BI_PAGE_SIZE = 500;
export const BI_MAX_JOIN_OUTPUT = 20_000;
export const BI_PREVIEW_CAP = 500;

export const BI_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const BI_FILTER_OPS = ["=", "!=", "contains", ">", ">=", "<", "<="] as const;
export type BiFilterOp = (typeof BI_FILTER_OPS)[number];

export const BI_AGG_FNS = ["count", "sum", "avg", "min", "max"] as const;
export type BiAggFn = (typeof BI_AGG_FNS)[number];

export type BiJoinType = "inner" | "left";
export type BiValue = string | number | boolean | null;

export interface BiDataset {
  baseId: string;
  tableId: string;
  title: string;
  titlePropId?: string;
  defs: readonly BasePropDef[];
  rows: readonly BaseRow[];
  linked: Readonly<Record<string, BaseLinkedRow>>;
  /** Exact total matching rows reported by the server. */
  total: number;
  /** Number of rows actually fetched into the browser (<= BI_ROW_CAP). */
  loaded: number;
  /** True whenever more rows exist on the server than were loaded into the client. */
  truncated: boolean;
}

export interface BiColumn {
  key: string;
  label: string;
  source: "primary" | "secondary" | "agg";
  type: "text" | "number" | "boolean" | "date";
}

export interface BiFilter {
  column: string;
  op: BiFilterOp;
  value: string;
}

export interface BiAggregation {
  fn: BiAggFn;
  column?: string;
  alias?: string;
}

export interface BiSort {
  column: string;
  dir: "asc" | "desc";
}

export interface BiQuery {
  primary: BiDataset;
  join?: {
    dataset: BiDataset;
    type: BiJoinType;
    leftKey: string;
    rightKey: string;
  } | null;
  filters?: readonly BiFilter[];
  groupBy?: string | null;
  aggregations?: readonly BiAggregation[];
  sort?: BiSort | null;
  names?: (actor: ActorRef) => string;
}

export interface BiPartialSource {
  baseId: string;
  title: string;
  loaded: number;
  total: number;
}

export interface BiResult {
  columns: BiColumn[];
  rows: Record<string, BiValue>[];
  totalResultRows: number;
  /** Non-empty whenever any input Base exceeded the client row cap. */
  partialSources: BiPartialSource[];
  /** True whenever input data was capped at BI_ROW_CAP or join output hit BI_MAX_JOIN_OUTPUT. */
  truncated: boolean;
  joinTruncated: boolean;
}

export const leftKeyOf = (propId: string) => `left:${propId}`;
export const rightKeyOf = (propId: string) => `right:${propId}`;

function columnTypeOf(def: BasePropDef): BiColumn["type"] {
  switch (def.type) {
    case "number":
      return "number";
    case "checkbox":
      return "boolean";
    case "date":
    case "created_time":
    case "edited_time":
      return "date";
    default:
      return "text";
  }
}

/** Lists all columns exposed for filtering, grouping, sorting, and display across 1 or 2 Bases. */
export function columnsForDatasets(primary: BiDataset, secondary?: BiDataset | null): BiColumn[] {
  const prefix = secondary != null;
  const cols: BiColumn[] = primary.defs.map((def) => ({
    key: leftKeyOf(def.id),
    label: prefix ? `${primary.title}.${def.name}` : def.name,
    source: "primary",
    type: columnTypeOf(def),
  }));
  if (secondary) {
    for (const def of secondary.defs) {
      cols.push({
        key: rightKeyOf(def.id),
        label: `${secondary.title}.${def.name}`,
        source: "secondary",
        type: columnTypeOf(def),
      });
    }
  }
  return cols;
}

function actorText(actor: ActorRef, names?: (a: ActorRef) => string): string {
  return names ? names(actor) : actor.id;
}

/** Extracts a normalized scalar value from a BaseRow property for client-side BI operations. */
export function extractCellValue(
  def: BasePropDef,
  row: BaseRow,
  linked: Readonly<Record<string, BaseLinkedRow>>,
  names?: (actor: ActorRef) => string,
): BiValue {
  const optionName = (id: string) => def.options?.find((o) => o.id === id)?.name ?? id;
  switch (def.type) {
    case "number": {
      const v = row.props[def.id];
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    }
    case "checkbox": {
      const v = row.props[def.id];
      return typeof v === "boolean" ? v : null;
    }
    case "select":
    case "status": {
      const v = row.props[def.id];
      return typeof v === "string" && v !== "" ? optionName(v) : null;
    }
    case "multi_select": {
      const v = row.props[def.id];
      if (!Array.isArray(v) || v.length === 0) return null;
      return v.map((id) => optionName(String(id))).join(", ");
    }
    case "date": {
      const v = row.props[def.id];
      if (v && typeof v === "object" && !Array.isArray(v) && "start" in v && typeof v.start === "string") {
        const end = "end" in v && typeof v.end === "string" ? v.end : null;
        return end ? `${v.start} → ${end}` : v.start;
      }
      return null;
    }
    case "created_time":
      return row.createdAt;
    case "edited_time":
      return row.editedAt;
    case "creator":
      return actorText(row.createdBy, names);
    case "editor":
      return actorText(row.editedBy, names);
    case "person": {
      const v = row.props[def.id];
      if (!Array.isArray(v) || v.length === 0) return null;
      return v
        .map((a) =>
          a && typeof a === "object" && "type" in a && "id" in a
            ? actorText(a as ActorRef, names)
            : String(a),
        )
        .join(", ");
    }
    case "relation": {
      const v = row.props[def.id];
      if (!Array.isArray(v) || v.length === 0) return null;
      const titles = v.map((id) => linked[String(id)]?.title ?? String(id)).filter((s) => s.length > 0);
      return titles.length ? titles.join(", ") : null;
    }
    case "formula":
    case "rollup": {
      const v = row.computed[def.id];
      if (v === null || v === undefined) return null;
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "boolean") return v;
      if (typeof v === "string") return v;
      if (Array.isArray(v)) return v.map((x) => String(x)).join(", ");
      if (typeof v === "object" && "start" in v && typeof v.start === "string") return v.start;
      return null;
    }
    default: {
      const v = row.props[def.id];
      if (v === null || v === undefined || v === "") return null;
      if (Array.isArray(v)) return v.map((x) => String(x)).join(", ");
      return String(v);
    }
  }
}

interface ExtractedBiRow {
  raw: BaseRow;
  display: Record<string, BiValue>;
}

function extractRows(
  dataset: BiDataset,
  keyFn: (propId: string) => string,
  names?: (actor: ActorRef) => string,
): ExtractedBiRow[] {
  return dataset.rows.map((row) => {
    const display: Record<string, BiValue> = {};
    for (const def of dataset.defs) {
      display[keyFn(def.id)] = extractCellValue(def, row, dataset.linked, names);
    }
    return { raw: row, display };
  });
}

function normalizeJoinKey(value: BiValue | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return value ? "true" : "false";
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function relationRowIds(def: BasePropDef, row: BaseRow): string[] {
  const v = row.props[def.id];
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  for (const entry of v) {
    if (typeof entry === "string" && entry.trim().length > 0) seen.add(`id:${entry.trim()}`);
  }
  return [...seen];
}

function joinKeysForRow(
  entry: ExtractedBiRow,
  colKey: string,
  ownDef: BasePropDef | undefined,
  ownDataset: BiDataset,
  otherDef: BasePropDef | undefined,
): string[] {
  // Relation columns join strictly by target row IDs (never display titles) so identically named rows never cross-join.
  if (ownDef?.type === "relation") {
    return relationRowIds(ownDef, entry.raw);
  }
  // When the counterpart is a relation targeting this table and this side selects the title column, match this row's ID.
  if (otherDef?.type === "relation") {
    const titleId = ownDataset.titlePropId ?? ownDataset.defs[0]?.id;
    const targetsThisTable =
      otherDef.relation?.tableId === ownDataset.tableId ||
      (otherDef.relation?.tableId === undefined && ownDef?.id === titleId);
    if (targetsThisTable && ownDef?.id === titleId && entry.raw.id) {
      return [`id:${entry.raw.id}`];
    }
  }
  const normalized = normalizeJoinKey(entry.display[colKey]);
  return normalized !== null ? [normalized] : [];
}

/**
 * Picks a coordinated default `(leftKey, rightKey)` join pair across two datasets.
 * Keeps valid existing selections (matching the missing counterpart when only one side is valid) and prefers
 * relation links before matching column names.
 */
export function pickDefaultJoinKeys(
  primary: Pick<BiDataset, "tableId" | "titlePropId" | "defs">,
  secondary: Pick<BiDataset, "tableId" | "titlePropId" | "defs">,
  currentLeftKey: string,
  currentRightKey: string,
): { leftKey: string; rightKey: string } {
  const leftId = currentLeftKey.startsWith("left:") ? currentLeftKey.slice(5) : "";
  const rightId = currentRightKey.startsWith("right:") ? currentRightKey.slice(6) : "";
  const existingLeft = primary.defs.find((d) => d.id === leftId);
  const existingRight = secondary.defs.find((d) => d.id === rightId);
  if (existingLeft && existingRight) {
    return { leftKey: leftKeyOf(existingLeft.id), rightKey: rightKeyOf(existingRight.id) };
  }

  const primaryTitle = primary.defs.find((d) => d.id === primary.titlePropId) ?? primary.defs[0];
  const secondaryTitle = secondary.defs.find((d) => d.id === secondary.titlePropId) ?? secondary.defs[0];

  const matchCounterpart = (
    def: BasePropDef,
    own: Pick<BiDataset, "tableId" | "titlePropId" | "defs">,
    other: Pick<BiDataset, "tableId" | "titlePropId" | "defs">,
  ): BasePropDef | undefined => {
    const otherTitle = other.defs.find((d) => d.id === other.titlePropId) ?? other.defs[0];
    if (def.type === "relation" && def.relation?.tableId === other.tableId) return otherTitle;
    if (def.type === "relation" && def.relation?.tableId) {
      const sharedRel = other.defs.find(
        (d) => d.type === "relation" && d.relation?.tableId === def.relation?.tableId,
      );
      if (sharedRel) return sharedRel;
    }
    const ownTitleId = own.titlePropId ?? own.defs[0]?.id;
    if (def.id === ownTitleId) {
      const reverseRel = other.defs.find((d) => d.type === "relation" && d.relation?.tableId === own.tableId);
      if (reverseRel) return reverseRel;
    }
    return other.defs.find((d) => d.name.toLowerCase() === def.name.toLowerCase()) ?? other.defs[0];
  };

  if (existingLeft) {
    const matched = matchCounterpart(existingLeft, primary, secondary);
    return { leftKey: leftKeyOf(existingLeft.id), rightKey: matched ? rightKeyOf(matched.id) : "" };
  }
  if (existingRight) {
    const matched = matchCounterpart(existingRight, secondary, primary);
    return { leftKey: matched ? leftKeyOf(matched.id) : "", rightKey: rightKeyOf(existingRight.id) };
  }

  // Fresh pair: prefer relation -> target table title, then shared relation target, then matching column names.
  const leftRelToRight = primary.defs.find(
    (d) => d.type === "relation" && d.relation?.tableId === secondary.tableId,
  );
  if (leftRelToRight && secondaryTitle) {
    return { leftKey: leftKeyOf(leftRelToRight.id), rightKey: rightKeyOf(secondaryTitle.id) };
  }
  const rightRelToLeft = secondary.defs.find(
    (d) => d.type === "relation" && d.relation?.tableId === primary.tableId,
  );
  if (rightRelToLeft && primaryTitle) {
    return { leftKey: leftKeyOf(primaryTitle.id), rightKey: rightKeyOf(rightRelToLeft.id) };
  }
  for (const pd of primary.defs) {
    if (pd.type !== "relation" || !pd.relation?.tableId) continue;
    const sd = secondary.defs.find(
      (d) => d.type === "relation" && d.relation?.tableId === pd.relation?.tableId,
    );
    if (sd) return { leftKey: leftKeyOf(pd.id), rightKey: rightKeyOf(sd.id) };
  }
  for (const pd of primary.defs) {
    const sd = secondary.defs.find((d) => d.name.toLowerCase() === pd.name.toLowerCase());
    if (sd) return { leftKey: leftKeyOf(pd.id), rightKey: rightKeyOf(sd.id) };
  }
  return {
    leftKey: primary.defs[0] ? leftKeyOf(primary.defs[0].id) : "",
    rightKey: secondary.defs[0] ? rightKeyOf(secondary.defs[0].id) : "",
  };
}

function toFiniteNumber(value: BiValue | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function matchesFilter(
  cell: BiValue | undefined,
  filter: BiFilter,
  colType: BiColumn["type"] = "text",
): boolean {
  const target = filter.value.trim();
  if (filter.op === "contains") {
    if (cell === null || cell === undefined) return false;
    return String(cell).toLowerCase().includes(target.toLowerCase());
  }
  // Only apply numeric comparison for declared numeric columns (or numeric formula/rollup outputs),
  // so text codes like "00123" never coerce to 123 and falsely match "123".
  if (colType === "number" || typeof cell === "number") {
    const leftNum = toFiniteNumber(cell);
    const rightNum = toFiniteNumber(target);
    if (leftNum !== null && rightNum !== null) {
      switch (filter.op) {
        case "=":
          return leftNum === rightNum;
        case "!=":
          return leftNum !== rightNum;
        case ">":
          return leftNum > rightNum;
        case ">=":
          return leftNum >= rightNum;
        case "<":
          return leftNum < rightNum;
        case "<=":
          return leftNum <= rightNum;
      }
    }
    if (colType === "number") {
      return filter.op === "!=";
    }
  }
  const leftStr = cell === null || cell === undefined ? "" : String(cell).trim().toLowerCase();
  const rightStr = target.toLowerCase();
  switch (filter.op) {
    case "=":
      return leftStr === rightStr;
    case "!=":
      return leftStr !== rightStr;
    case ">":
      return leftStr !== "" && leftStr > rightStr;
    case ">=":
      return leftStr !== "" && leftStr >= rightStr;
    case "<":
      return leftStr !== "" && leftStr < rightStr;
    case "<=":
      return leftStr !== "" && leftStr <= rightStr;
  }
}

const BI_TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareValues(a: BiValue | undefined, b: BiValue | undefined): number {
  const aNull = a === null || a === undefined || a === "";
  const bNull = b === null || b === undefined || b === "";
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return BI_TEXT_COLLATOR.compare(String(a), String(b));
}

function aggKeyOf(agg: BiAggregation, index: number): string {
  return `agg:${index}:${agg.fn}:${agg.column ?? "*"}`;
}

function aggLabelOf(agg: BiAggregation, allCols: readonly BiColumn[]): string {
  if (agg.alias?.trim()) return agg.alias.trim();
  if (agg.fn === "count") return "Count";
  const col = allCols.find((c) => c.key === agg.column);
  return `${agg.fn.toUpperCase()}(${col?.label ?? agg.column ?? ""})`;
}

/** Runs a bounded cross-Base join, filter, group-by aggregation, and sort completely in-browser. */
export function runBiQuery(query: BiQuery): BiResult {
  const secondary = query.join?.dataset ?? null;
  const allCols = columnsForDatasets(query.primary, secondary);
  const partialSources: BiPartialSource[] = [];
  if (query.primary.truncated) {
    partialSources.push({
      baseId: query.primary.baseId,
      title: query.primary.title,
      loaded: query.primary.loaded,
      total: query.primary.total,
    });
  }
  if (secondary?.truncated) {
    partialSources.push({
      baseId: secondary.baseId,
      title: secondary.title,
      loaded: secondary.loaded,
      total: secondary.total,
    });
  }

  const colTypes = new Map<string, BiColumn["type"]>(allCols.map((c) => [c.key, c.type]));
  const activeFilters = (query.filters ?? []).filter((f) => f.column !== "" && f.value.trim() !== "");
  const leftFilters = activeFilters.filter((f) => f.column.startsWith("left:"));
  const rightFilters = activeFilters.filter((f) => f.column.startsWith("right:"));
  const otherFilters = activeFilters.filter(
    (f) => !f.column.startsWith("left:") && !f.column.startsWith("right:"),
  );
  const matchesAll = (row: Record<string, BiValue>, filters: readonly BiFilter[]) =>
    filters.every((f) => matchesFilter(row[f.column], f, colTypes.get(f.column) ?? "text"));

  const allLeftRows = extractRows(query.primary, leftKeyOf, query.names);
  // Left-side predicates always apply identically before INNER or LEFT JOIN.
  const leftRows = leftFilters.length
    ? allLeftRows.filter((entry) => matchesAll(entry.display, leftFilters))
    : allLeftRows;

  let filtered: Record<string, BiValue>[];
  let joinTruncated = false;

  if (query.join && secondary) {
    const allRightRows = extractRows(secondary, rightKeyOf, query.names);
    // In an INNER JOIN, right-side predicates can be pushed down before building the hash index.
    // In a LEFT JOIN, right-side predicates must run after matching so matched-but-excluded rows
    // do not turn into synthetic unmatched NULL-padded rows.
    const pushRight = query.join.type === "inner" && rightFilters.length > 0;
    const rightRows = pushRight
      ? allRightRows.filter((entry) => matchesAll(entry.display, rightFilters))
      : allRightRows;
    const postJoinFilters = pushRight ? otherFilters : [...rightFilters, ...otherFilters];
    const matchesPair = (left: Record<string, BiValue>, right: Record<string, BiValue>) =>
      postJoinFilters.every((f) => {
        const cell = f.column.startsWith("right:") ? right[f.column] : left[f.column];
        return matchesFilter(cell, f, colTypes.get(f.column) ?? "text");
      });

    const rightIndex = new Map<string, Record<string, BiValue>[]>();
    const rightKey = query.join.rightKey.startsWith("right:")
      ? query.join.rightKey
      : rightKeyOf(query.join.rightKey);
    const leftKey = query.join.leftKey.startsWith("left:")
      ? query.join.leftKey
      : leftKeyOf(query.join.leftKey);
    const leftPropId = leftKey.slice(5);
    const rightPropId = rightKey.slice(6);
    const leftDef = query.primary.defs.find((d) => d.id === leftPropId);
    const rightDef = secondary.defs.find((d) => d.id === rightPropId);
    const emptyRight: Record<string, BiValue> = {};
    for (const def of secondary.defs) emptyRight[rightKeyOf(def.id)] = null;

    for (const r of rightRows) {
      const keys = joinKeysForRow(r, rightKey, rightDef, secondary, leftDef);
      for (const k of keys) {
        const bucket = rightIndex.get(k);
        if (bucket) bucket.push(r.display);
        else rightIndex.set(k, [r.display]);
      }
    }

    filtered = [];
    outer: for (const l of leftRows) {
      const keys = joinKeysForRow(l, leftKey, leftDef, query.primary, rightDef);
      let matchedAny = false;
      const seenRight = keys.length > 1 ? new Set<Record<string, BiValue>>() : null;
      for (const k of keys) {
        const matches = rightIndex.get(k);
        if (!matches?.length) continue;
        for (const r of matches) {
          if (seenRight) {
            if (seenRight.has(r)) continue;
            seenRight.add(r);
          }
          matchedAny = true;
          if (postJoinFilters.length > 0 && !matchesPair(l.display, r)) continue;
          if (filtered.length >= BI_MAX_JOIN_OUTPUT) {
            joinTruncated = true;
            break outer;
          }
          filtered.push({ ...l.display, ...r });
        }
      }
      if (!matchedAny && query.join.type === "left") {
        if (postJoinFilters.length > 0 && !matchesPair(l.display, emptyRight)) continue;
        if (filtered.length >= BI_MAX_JOIN_OUTPUT) {
          joinTruncated = true;
          break;
        }
        filtered.push({ ...l.display, ...emptyRight });
      }
    }
  } else {
    const remaining = [...rightFilters, ...otherFilters];
    filtered = remaining.length
      ? leftRows.map((entry) => entry.display).filter((row) => matchesAll(row, remaining))
      : leftRows.map((entry) => entry.display);
  }

  // Group by + aggregations
  const aggs = query.aggregations ?? [];
  const groupCol = query.groupBy ? (allCols.find((c) => c.key === query.groupBy) ?? null) : null;
  let resultCols: BiColumn[];
  let resultRows: Record<string, BiValue>[];

  if (groupCol !== null || aggs.length > 0) {
    const effectiveAggs: readonly BiAggregation[] = aggs.length > 0 ? aggs : [{ fn: "count" }];
    const groups = new Map<string, { label: BiValue; rows: Record<string, BiValue>[] }>();
    for (const row of filtered) {
      const rawVal = groupCol ? (row[groupCol.key] ?? null) : "All";
      const mapKey = rawVal === null ? "\0__null__" : `${typeof rawVal}:${String(rawVal)}`;
      const bucket = groups.get(mapKey);
      if (bucket) bucket.rows.push(row);
      else groups.set(mapKey, { label: rawVal, rows: [row] });
    }

    resultCols = [
      ...(groupCol ? [groupCol] : []),
      ...effectiveAggs.map((agg, idx) => ({
        key: aggKeyOf(agg, idx),
        label: aggLabelOf(agg, allCols),
        source: "agg" as const,
        type: "number" as const,
      })),
    ];

    resultRows = [];
    for (const bucket of groups.values()) {
      const out: Record<string, BiValue> = {};
      if (groupCol) out[groupCol.key] = bucket.label;
      effectiveAggs.forEach((agg, idx) => {
        const key = aggKeyOf(agg, idx);
        if (agg.fn === "count") {
          out[key] = bucket.rows.length;
          return;
        }
        const nums: number[] = [];
        if (agg.column) {
          for (const r of bucket.rows) {
            const n = toFiniteNumber(r[agg.column]);
            if (n !== null) nums.push(n);
          }
        }
        if (nums.length === 0) {
          out[key] = agg.fn === "sum" ? 0 : null;
          return;
        }
        switch (agg.fn) {
          case "sum":
            out[key] = nums.reduce((acc, v) => acc + v, 0);
            break;
          case "avg":
            out[key] = nums.reduce((acc, v) => acc + v, 0) / nums.length;
            break;
          case "min":
            out[key] = Math.min(...nums);
            break;
          case "max":
            out[key] = Math.max(...nums);
            break;
        }
      });
      resultRows.push(out);
    }
  } else {
    resultCols = allCols;
    resultRows = filtered;
  }

  // Sort
  if (query.sort?.column) {
    const sortCol = query.sort.column;
    const mult = query.sort.dir === "desc" ? -1 : 1;
    if (resultCols.some((c) => c.key === sortCol)) {
      resultRows = [...resultRows].sort((a, b) => compareValues(a[sortCol], b[sortCol]) * mult);
    }
  }

  return {
    columns: resultCols,
    rows: resultRows,
    totalResultRows: resultRows.length,
    partialSources,
    truncated: partialSources.length > 0 || joinTruncated,
    joinTruncated,
  };
}

// ---------- Export helpers (CSV + pure-TS minimal OOXML XLSX with zero extra web bundle deps) ----------

function formatBiCell(value: BiValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/** Formats a BI export filename, explicitly marking capped/partial results in the filename itself. */
export function biExportFileName(stem: string, result: BiResult, ext: "csv" | "xlsx"): string {
  const safeStem = stem.trim() || "bi-query";
  if (!result.truncated) return `${safeStem}.${ext}`;
  if (result.partialSources.length === 1) {
    const src = result.partialSources[0] as BiPartialSource;
    return `${safeStem}-partial-${src.loaded}-of-${src.total}.${ext}`;
  }
  if (result.partialSources.length > 1) {
    const loaded = result.partialSources.reduce((sum, src) => sum + src.loaded, 0);
    const total = result.partialSources.reduce((sum, src) => sum + src.total, 0);
    return `${safeStem}-partial-${loaded}-of-${total}.${ext}`;
  }
  return `${safeStem}-partial-cap-${BI_MAX_JOIN_OUTPUT}.${ext}`;
}

/** Exports a BI query result to RFC 4180 CSV with OWASP formula-injection protection. */
export function biResultToCsv(result: BiResult): string {
  const header = result.columns.map((c) => c.label);
  const rows = result.rows.map((row) => result.columns.map((c) => formatBiCell(row[c.key])));
  return toCsv([header, ...rows]);
}

function escapeXml(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these ASCII control bytes.
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
  );
}

function excelColRef(zeroBased: number): string {
  let n = zeroBased + 1;
  let ref = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    ref = String.fromCharCode(65 + rem) + ref;
    n = Math.floor((n - 1) / 26);
  }
  return ref;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Builds an uncompressed (STORE) PKZIP archive from UTF-8 text entries. */
function buildStoreZip(entries: readonly { name: string; content: string }[]): Uint8Array {
  const enc = new TextEncoder();
  const encoded = entries.map((e) => {
    const nameBytes = enc.encode(e.name);
    const data = enc.encode(e.content);
    return { nameBytes, data, crc: crc32(data) };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const e of encoded) {
    localTotal += 30 + e.nameBytes.length + e.data.length;
    centralTotal += 46 + e.nameBytes.length;
  }
  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer);
  const offsets: number[] = [];

  let pos = 0;
  for (const e of encoded) {
    offsets.push(pos);
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(pos + 8, 0, true); // STORE
    view.setUint16(pos + 10, 0, true);
    view.setUint16(pos + 12, 0, true);
    view.setUint32(pos + 14, e.crc, true);
    view.setUint32(pos + 18, e.data.length, true);
    view.setUint32(pos + 22, e.data.length, true);
    view.setUint16(pos + 26, e.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    out.set(e.nameBytes, pos + 30);
    out.set(e.data, pos + 30 + e.nameBytes.length);
    pos += 30 + e.nameBytes.length + e.data.length;
  }

  const centralStart = pos;
  encoded.forEach((e, idx) => {
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, 0x0800, true);
    view.setUint16(pos + 10, 0, true);
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0, true);
    view.setUint32(pos + 16, e.crc, true);
    view.setUint32(pos + 20, e.data.length, true);
    view.setUint32(pos + 24, e.data.length, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint16(pos + 34, 0, true);
    view.setUint16(pos + 36, 0, true);
    view.setUint32(pos + 38, 0, true);
    view.setUint32(pos + 42, offsets[idx] ?? 0, true);
    out.set(e.nameBytes, pos + 46);
    pos += 46 + e.nameBytes.length;
  });

  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, encoded.length, true);
  view.setUint16(pos + 10, encoded.length, true);
  view.setUint32(pos + 12, centralTotal, true);
  view.setUint32(pos + 16, centralStart, true);
  view.setUint16(pos + 20, 0, true);
  return out;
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

/** Exports a BI query result to a standard OOXML `.xlsx` binary (formula-injection safe on string cells). */
export function biResultToXlsx(result: BiResult, sheetName = "BI Query"): Uint8Array {
  const trimmedSheet = sheetName.replace(/[[\]:*?/\\]/g, " ").replace(/^[\s']+|[\s']+$/g, "");
  const cleanedSheet = truncateUtf16Safe(trimmedSheet, 31).replace(/^[\s']+|[\s']+$/g, "");
  const safeSheet = !cleanedSheet
    ? "BI Query"
    : /^history$/i.test(cleanedSheet)
      ? `${cleanedSheet} (1)`
      : cleanedSheet;

  const rowXmls: string[] = [];
  const headerCells = result.columns
    .map((c, idx) => {
      const ref = `${excelColRef(idx)}1`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(protectCell(c.label))}</t></is></c>`;
    })
    .join("");
  rowXmls.push(`<row r="1">${headerCells}</row>`);

  result.rows.forEach((row, rIdx) => {
    const rowNum = rIdx + 2;
    const cells = result.columns
      .map((c, cIdx) => {
        const ref = `${excelColRef(cIdx)}${rowNum}`;
        const val = row[c.key];
        if (val === null || val === undefined || val === "") return "";
        if (typeof val === "number" && Number.isFinite(val)) {
          return `<c r="${ref}"><v>${val}</v></c>`;
        }
        if (typeof val === "boolean") {
          return `<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(protectCell(String(val)))}</t></is></c>`;
      })
      .filter(Boolean)
      .join("");
    rowXmls.push(`<row r="${rowNum}">${cells}</row>`);
  });

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${rowXmls.join("")}</sheetData></worksheet>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${escapeXml(safeSheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const workbookRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `</Types>`;

  return buildStoreZip([
    { name: "[Content_Types].xml", content: contentTypes },
    { name: "_rels/.rels", content: rootRels },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: workbookRels },
    { name: "xl/worksheets/sheet1.xml", content: sheetXml },
  ]);
}
