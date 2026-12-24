// What the base screens work out without the server: the text of each cell, the columns of a view in
// their saved order, the filter operators of each type, the group a row falls in on a board, and the
// formula preview, from the same engine the server runs.
import type {
  ActorRef,
  BaseFilter,
  BaseFilterCondition,
  BaseLinkedRow,
  BasePropDef,
  BaseRow,
  BaseTable,
  BaseView,
  BaseViewConfig,
} from "@vanr/contract";
import { keyBetween } from "@vanr/engine/bases/position";
import { filterKind, OPS_BY_KIND } from "@vanr/engine/bases/view";
import { previewFormula } from "@vanr/engine/formula";
import { rewritePropRefs } from "@vanr/engine/formula/syntax";
import { parseIso, typeName } from "@vanr/engine/formula/values";
import type { PropDef } from "@vanr/engine/props";
import { dateTimeFormat, numberFormat } from "../../../i18n/format.ts";

export type Names = (actor: ActorRef) => string;

/** What a cell's text needs besides the row: names of people and agents, file titles, linked rows. */
export type CellContext = {
  names: Names;
  locale: string;
  files?: (id: string) => string;
  linked?: Readonly<Record<string, BaseLinkedRow>>;
};

/** The colors an option may take, as stored; each one is drawn with one of the interface's tones. */
export const OPTION_COLORS = ["neutral", "agent", "waiting", "done", "danger"] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

/** The color of an option: the stored one, or by its status group (done green, in progress amber). */
export function optionColor(def: BasePropDef, optionId: string): OptionColor {
  const color = def.options?.find((option) => option.id === optionId)?.color;
  if ((OPTION_COLORS as readonly string[]).includes(color ?? "")) return color as OptionColor;
  if (def.type === "status" && def.groups !== undefined) {
    if (def.groups.done.includes(optionId)) return "done";
    if (def.groups.inProgress.includes(optionId)) return "waiting";
  }
  return "neutral";
}

export const optionName = (def: BasePropDef, id: string) =>
  def.options?.find((option) => option.id === id)?.name ?? id;

const COMPUTED = new Set<BasePropDef["type"]>([
  "created_time",
  "creator",
  "edited_time",
  "editor",
  "formula",
  "rollup",
]);
/** A value the server works out: shown, never edited. */
export const isComputed = (def: BasePropDef) => COMPUTED.has(def.type);

/** Numbers, dates and numeric results line up on the right. */
export const isTabular = (def: BasePropDef) => {
  const result = def.formula?.resultType ?? def.rollup?.resultType;
  return (
    def.type === "number" ||
    def.type === "created_time" ||
    def.type === "edited_time" ||
    ((def.type === "formula" || def.type === "rollup") && (result === "number" || result === "date"))
  );
};

/**
 * The width of a grid column, in rem, by its type and its name. The grid mounts only some of its rows, so
 * a width that followed their content would change as the person scrolls.
 */
export function columnWidth(def: BasePropDef, isTitle: boolean): number {
  const byType: Partial<Record<BasePropDef["type"], number>> = {
    checkbox: 7,
    number: 8,
    date: def.withTime === true ? 14 : 10,
    text: isTitle ? 20 : 14,
    multi_select: 14,
    person: 14,
    relation: 14,
    file: 14,
    url: 14,
  };
  return Math.max(byType[def.type] ?? 11, Math.min(def.name.length * 0.55 + 2, 20));
}

/** The cell's raw value: its prop, the computed value of a formula or rollup, or a system column. */
export function rawCell(def: BasePropDef, row: BaseRow): unknown {
  switch (def.type) {
    case "created_time":
      return row.createdAt;
    case "edited_time":
      return row.editedAt;
    case "creator":
      return row.createdBy;
    case "editor":
      return row.editedBy;
    case "formula":
    case "rollup":
      return row.computed[def.id];
    default:
      return row.props[def.id];
  }
}

/** The error code of a formula or rollup that failed on this row, or null. */
export function computedError(value: unknown): string | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "err" in value
    ? String((value as { err: unknown }).err)
    : null;
}

const isActor = (value: unknown): value is ActorRef =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  "id" in value &&
  (value.type === "person" || value.type === "agent") &&
  typeof value.id === "string";

/** The people and agents a cell names, or none when it holds something else. */
export function actorsOf(def: BasePropDef, row: BaseRow): ActorRef[] {
  const value = rawCell(def, row);
  const each: unknown[] = Array.isArray(value) ? value : [value];
  return each.every(isActor) ? each : [];
}

const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 2 };
const CURRENCY_BRL: Intl.NumberFormatOptions = { style: "currency", currency: "BRL" };
const CURRENCY_USD: Intl.NumberFormatOptions = { style: "currency", currency: "USD" };
const PLAIN_NUMBER: Intl.NumberFormatOptions = { maximumFractionDigits: 10 };

export function formatNumber(n: number, format: BasePropDef["numberFormat"], locale: string): string {
  switch (format) {
    case "percent":
      return numberFormat(locale, PERCENT).format(n);
    case "currency_brl":
      return numberFormat(locale, CURRENCY_BRL).format(n);
    case "currency_usd":
      return numberFormat(locale, CURRENCY_USD).format(n);
    default:
      return numberFormat(locale, PLAIN_NUMBER).format(n);
  }
}

const DAY_UTC: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
};
const DAY_LOCAL: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
};
const DAY_LOCAL_TIME: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

/** A day ("2026-11-01") or an instant, in the interface language; a day never moves with the time zone. */
export function formatDay(iso: string, locale: string, withTime = false): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(iso);
  const date = new Date(day ? `${iso}T12:00:00Z` : iso);
  if (Number.isNaN(date.getTime())) return iso;
  const options = day ? DAY_UTC : withTime ? DAY_LOCAL_TIME : DAY_LOCAL;
  return dateTimeFormat(locale, options).format(date);
}

/** The text of a computed value: a number, a date, a person, or a list of them. */
function computedText(value: unknown, context: CellContext): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return formatNumber(value, "plain", context.locale);
  if (typeof value === "boolean") return value ? "✓" : "✗";
  if (Array.isArray(value)) return value.map((each) => computedText(each, context)).join(", ");
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (typeof object.start === "string") {
      const start = formatDay(object.start, context.locale, object.start.length > 10);
      return typeof object.end === "string"
        ? `${start} → ${formatDay(object.end, context.locale, true)}`
        : start;
    }
    if (isActor(object)) return context.names(object);
    if (typeof object.name === "string") return object.name;
    return "";
  }
  return String(value);
}

/** The ids a relation cell holds. */
export const relationIds = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];

/** A cell's text for reading (grid, card, board). Empty is "". */
export function cellText(def: BasePropDef, row: BaseRow, context: CellContext): string {
  const value = rawCell(def, row);
  if (value === undefined || value === null || value === "") return "";
  switch (def.type) {
    case "number":
      return typeof value === "number" ? formatNumber(value, def.numberFormat, context.locale) : "";
    case "select":
    case "status":
      return optionName(def, String(value));
    case "multi_select":
      return Array.isArray(value) ? value.map((id) => optionName(def, String(id))).join(", ") : "";
    case "checkbox":
      return value === true ? "✓" : "";
    case "date": {
      const range = value as { start?: string; end?: string };
      if (range.start === undefined) return "";
      const start = formatDay(range.start, context.locale, def.withTime);
      return range.end === undefined
        ? start
        : `${start} → ${formatDay(range.end, context.locale, def.withTime)}`;
    }
    case "created_time":
    case "edited_time":
      return formatDay(String(value), context.locale, true);
    case "person":
      return Array.isArray(value) ? value.filter(isActor).map(context.names).join(", ") : "";
    case "creator":
    case "editor":
      return isActor(value) ? context.names(value) : "";
    case "file":
      return Array.isArray(value)
        ? value.map((id) => context.files?.(String(id)) ?? String(id)).join(", ")
        : "";
    case "relation":
      return relationIds(value)
        .flatMap((id) => {
          const linked = context.linked?.[id];
          return linked === undefined ? [] : [linked.title];
        })
        .join(", ");
    case "formula":
    case "rollup":
      return computedError(value) !== null ? "" : computedText(value, context);
    default:
      return String(value);
  }
}

export const titleOf = (table: BaseTable, row: BaseRow) => {
  const value = row.props[table.titlePropId];
  return typeof value === "string" ? value : "";
};

/** The view's columns: the title first, then the saved order, then the ones added since. Hidden ones out. */
export function viewColumns(table: BaseTable, config: BaseViewConfig): BasePropDef[] {
  const saved = config.columns ?? [];
  const byId = new Map(table.defs.map((def) => [def.id, def]));
  const out: { def: BasePropDef; hidden: boolean }[] = [];
  const title = byId.get(table.titlePropId);
  if (title !== undefined) out.push({ def: title, hidden: false });
  for (const column of saved) {
    const def = byId.get(column.prop);
    if (def !== undefined && def.id !== table.titlePropId && !out.some((each) => each.def.id === def.id)) {
      out.push({ def, hidden: column.hidden === true });
    }
  }
  for (const def of table.defs)
    if (!out.some((each) => each.def.id === def.id)) out.push({ def, hidden: false });
  return out.filter((each) => !each.hidden).map((each) => each.def);
}

/** Shows or hides a column in the view; the title never hides. */
export function toggleColumn(table: BaseTable, config: BaseViewConfig, propId: string): BaseViewConfig {
  if (propId === table.titlePropId) return config;
  const columns = [...(config.columns ?? [])];
  const at = columns.findIndex((column) => column.prop === propId);
  const current = columns[at];
  if (current === undefined) columns.push({ prop: propId, hidden: true });
  else columns[at] = { ...current, hidden: current.hidden !== true };
  return { ...config, columns };
}

export const isHidden = (config: BaseViewConfig, propId: string) =>
  config.columns?.find((column) => column.prop === propId)?.hidden === true;

/** The operators that fit the property (the server's own list). */
export function operatorsFor(def: BasePropDef): readonly string[] {
  return OPS_BY_KIND[filterKind(def as PropDef)];
}

/** An operator that takes no value. */
export const takesNoValue = (op: string) => op === "empty" || op === "not_empty";

/** A new condition with the type's first operator and a value that already fits it. */
export function newCondition(def: BasePropDef): BaseFilterCondition {
  switch (filterKind(def as PropDef)) {
    case "checkbox":
      return { prop: def.id, op: "eq", value: true };
    case "option":
    case "status":
      return { prop: def.id, op: "eq", value: def.options?.[0]?.id ?? "" };
    case "multi":
      return def.type === "relation"
        ? { prop: def.id, op: "not_empty" }
        : { prop: def.id, op: "has", value: def.options?.[0]?.id ?? "" };
    case "person":
      return { prop: def.id, op: "has", value: "me" };
    case "date":
      return { prop: def.id, op: "eq", value: { rel: "today" } };
    case "number":
      return { prop: def.id, op: "eq", value: 0 };
    case "file":
      return { prop: def.id, op: "not_empty" };
    default:
      return { prop: def.id, op: "contains", value: "" };
  }
}

const isCondition = (filter: BaseFilter): filter is BaseFilterCondition => "prop" in filter;

/**
 * The screen's filter: a flat list of conditions joined by "and" or by "or". `nested` says the saved
 * filter has groups inside groups (made through the API or by an agent), which the panel can't show
 * and so must not rewrite.
 */
export function flatFilter(filter: BaseFilter | null | undefined): {
  mode: "and" | "or";
  conditions: BaseFilterCondition[];
  nested: boolean;
} {
  if (filter === null || filter === undefined) return { mode: "and", conditions: [], nested: false };
  if ("and" in filter || "or" in filter) {
    const mode = "and" in filter ? "and" : "or";
    const parts = "and" in filter ? filter.and : filter.or;
    const conditions = parts.filter(isCondition);
    return { mode, conditions, nested: conditions.length !== parts.length };
  }
  return { mode: "and", conditions: [filter], nested: false };
}

export function toFilter(mode: "and" | "or", conditions: BaseFilterCondition[]): BaseFilter | null {
  if (conditions.length === 0) return null;
  return mode === "and" ? { and: conditions } : { or: conditions };
}

/** A formula as stored (references by id) written with the properties' names, as the editor shows it. */
export function formulaByName(expression: string, defs: readonly BasePropDef[]): string {
  return rewritePropRefs(expression, (ref) => defs.find((def) => def.id === ref)?.name);
}

export type Preview =
  | { kind: "value"; text: string; type: string }
  | {
      kind: "errors";
      errors: { code: string; at: [number, number]; detail?: Record<string, string | number> }[];
    }
  | { kind: "runtime"; code: string; type: string };

/** The formula on the first row (or on an empty one), with the server's own engine. */
export function previewOf(
  expression: string,
  defs: readonly BasePropDef[],
  row: BaseRow | null,
  context: { now: number; names: Names; locale: string; selfId?: string },
): Preview {
  const others = defs.filter((def) => def.id !== context.selfId) as PropDef[];
  const now = new Date(context.now).toISOString();
  const result = previewFormula(
    expression,
    others,
    {
      id: row?.id ?? "preview",
      props: (row?.props ?? {}) as never,
      createdAt: row?.createdAt ?? now,
      createdBy: row?.createdBy ?? null,
      editedAt: row?.editedAt ?? now,
      editedBy: row?.editedBy ?? null,
    },
    { now: context.now, names: (actor) => context.names(actor) },
  );
  if ("errors" in result) return { kind: "errors", errors: result.errors };
  if ("runtime" in result) return { kind: "runtime", code: result.runtime, type: typeName(result.type) };
  return { kind: "value", text: computedText(result.value, context), type: typeName(result.type) };
}

/** The type's key for "Result: …" (list<number> is a list). */
export const typeKey = (type: string) => (type.startsWith("list") ? "list" : type);

/**
 * The day the database puts a date's text on: a day as written, or the UTC day of a time's instant. It reads
 * a second's fraction as a double and rounds it to microseconds (half to even), so .9999995 is the next
 * second, which can be the next day. Its year has no zero: 1 BC is 0001, and past 9999 it takes more digits.
 */
function serverDay(text: string): string | null {
  if (!text.includes("T")) return text.slice(0, 10);
  const fraction = /:\d{2}\.(\d+)/.exec(text)?.[1];
  const carry = fraction !== undefined && Number(`0.${fraction}`) * 1e6 >= 999_999.5;
  const at = parseIso(text.replace(/\.\d+/, ""));
  if (at === null) return null;
  const utc = new Date(at.ms + (carry ? 1000 : 0));
  const year = utc.getUTCFullYear();
  const [month, day] = [utc.getUTCMonth() + 1, utc.getUTCDate()].map((n) => String(n).padStart(2, "0"));
  return `${String(year <= 0 ? 1 - year : year).padStart(4, "0")}-${month}-${day}`;
}

/** The group a row falls in, as the server keys it. No value is null. */
export function groupKeyOf(def: BasePropDef, row: BaseRow): string | null {
  const raw = rawCell(def, row);
  if (def.type === "creator" || def.type === "editor") return isActor(raw) ? `${raw.type}:${raw.id}` : null;
  // A formula that failed has no value, and goes where no value goes: a checkbox's under false.
  const value = computedError(raw) === null ? raw : null;
  switch (filterKind(def as PropDef)) {
    case "checkbox":
      return value === true ? "true" : "false";
    case "person": {
      // A formula can give one actor, not a list of them.
      const first = Array.isArray(value) ? value[0] : value;
      return isActor(first) ? `${first.type}:${first.id}` : null;
    }
    case "date": {
      if (def.type === "created_time" || def.type === "edited_time") return String(value).slice(0, 10);
      const start = typeof value === "object" && value !== null && "start" in value ? value.start : null;
      // The day the server groups by: a time with an offset falls on the UTC day of its instant.
      return typeof start === "string" ? serverDay(start) : null;
    }
    case "number":
      return typeof value === "number" ? String(value) : null;
    default:
      // An empty text is no value, as the server groups it.
      return typeof value === "string" && value !== "" ? value : null;
  }
}

/**
 * The value that puts a row in a group (dragging on a board); undefined when the row can't move there. Only
 * the first person decides the group, so moving to a person trades that one and keeps the others.
 */
export function valueForGroup(def: BasePropDef, key: string | null, current?: unknown): unknown {
  switch (def.type) {
    case "select":
    case "status":
      return key;
    case "checkbox":
      return key === "true";
    case "person": {
      if (key === null) return null;
      const [type, id] = key.split(":");
      const others = (Array.isArray(current) ? current.slice(1) : []).filter(
        (each) => isActor(each) && `${each.type}:${each.id}` !== key,
      );
      return [{ type: type === "agent" ? "agent" : "person", id }, ...others];
    }
    default:
      return undefined;
  }
}

/** The order rows are left in, as the server keeps it (by bytes, not by language). */
export const byPosition = (a: BaseRow, b: BaseRow) =>
  a.position === b.position ? (a.id < b.id ? -1 : 1) : a.position < b.position ? -1 : 1;

/** A card that moved: the cell it changed, and the card it goes after (or before), with its new place. */
export type Move = {
  props?: Record<string, unknown>;
  afterId?: string;
  beforeId?: string;
  position?: string;
};

/** The place between two cards; `position` is a guess to show until the server's own answer. */
export function moveBetween(previous: BaseRow | undefined, next: BaseRow | undefined): Move {
  if (previous === undefined) {
    return next === undefined ? {} : { beforeId: next.id, position: keyBetween(null, next.position) };
  }
  const tied = next !== undefined && previous.position >= next.position;
  return {
    afterId: previous.id,
    position: tied ? previous.position : keyBetween(previous.position, next?.position ?? null),
  };
}

/** The cards of each column of a board, in order, by the row's id. */
export type Places = readonly (readonly string[])[];
export type Arrow = "up" | "down" | "left" | "right";

/** The places with one card put at an index of a column; the same ones when it is there already. */
export function placeCard(places: Places, id: string, column: number, index: number): Places {
  const at = Math.min(Math.max(index, 0), (places[column] ?? []).filter((each) => each !== id).length);
  if (places[column]?.[at] === id) return places;
  return places.map((ids, each) => {
    const rest = ids.filter((other) => other !== id);
    return each === column ? rest.toSpliced(at, 0, id) : rest;
  });
}

/** The places after one arrow: up and down within the column, left and right to the one beside it. */
export function stepCard(
  places: Places,
  id: string,
  arrow: Arrow,
  can: { across: boolean; within: boolean },
): Places {
  const column = places.findIndex((ids) => ids.includes(id));
  const index = places[column]?.indexOf(id) ?? -1;
  if (arrow === "up" || arrow === "down") {
    return can.within ? placeCard(places, id, column, index + (arrow === "up" ? -1 : 1)) : places;
  }
  const beside = column + (arrow === "left" ? -1 : 1);
  return can.across && places[beside] !== undefined ? placeCard(places, id, beside, index) : places;
}

/** A view's name; one saved without a name (a base's first view) goes by its type. */
export const viewName = (view: BaseView, typeName: (type: BaseView["type"]) => string) =>
  view.name.trim() === "" ? typeName(view.type) : view.name;

export type GroupCount = { key: string | null; count: number };
/** The rows that came of a group, and how many it has. */
export type RowGroup = { key: string | null; rows: BaseRow[]; total: number };

/**
 * The groups of a view: each key in order (a choice's options first, then "none"), with its rows. `counts` is
 * what the server counted in each, when it sent only the first rows of some; a free value counted there but
 * with no row among those comes after the others, empty of rows.
 */
export function groupRows(
  def: BasePropDef,
  rows: readonly BaseRow[],
  counts: readonly GroupCount[] = [],
): RowGroup[] {
  const options = def.type === "select" || def.type === "status";
  const fixed = options
    ? [...(def.options ?? []).map((option) => option.id), null]
    : def.type === "checkbox"
      ? ["true", "false"]
      : [];
  const groups = new Map(fixed.map((key): [string | null, RowGroup] => [key, { key, rows: [], total: 0 }]));
  // A value whose option was removed has no group of its own: the row shows under "none", not nowhere.
  const groupOf = (key: string | null) => groups.get(key) ?? (options ? groups.get(null) : undefined);
  for (const row of rows) {
    const key = groupKeyOf(def, row);
    const group = groupOf(key);
    if (group === undefined) groups.set(key, { key, rows: [row], total: 0 });
    else group.rows.push(row);
  }
  for (const { key, count } of counts) {
    // The database keeps the zeros a number was written with: 1.50 is the group 1.5.
    const own = key !== null && isNumeric(def) ? String(Number(key)) : key;
    const group = groupOf(own);
    if (group !== undefined) group.total += count;
    // A free value past the first rows the server sent still has its group, with none of its rows here.
    else if (count > 0) groups.set(own, { key: own, rows: [], total: count });
  }
  for (const group of groups.values()) group.total = Math.max(group.total, group.rows.length);
  return [...groups.values()];
}

/** The properties a board can group by: the ones a card can be dragged across. */
export const groupable = (def: BasePropDef) =>
  def.type === "select" || def.type === "status" || def.type === "checkbox" || def.type === "person";

/** What a chart can group by, as the server's grouping takes it: a row never falls in two groups. */
export const chartable = (def: BasePropDef) => {
  const kind = filterKind(def as PropDef);
  return kind !== "multi" && kind !== "file" && kind !== "list";
};
export const isNumeric = (def: BasePropDef) => filterKind(def as PropDef) === "number";
export const isDated = (def: BasePropDef) => filterKind(def as PropDef) === "date";

type ChartConfig = NonNullable<BaseViewConfig["chart"]>;
export type Chart = {
  kind: ChartConfig["kind"];
  agg: NonNullable<ChartConfig["agg"]>;
  x: BasePropDef | undefined;
  y: BasePropDef | undefined;
};

/** A view's chart, without the properties that no longer fit it. A single number has no groups. */
export function chartOf(table: BaseTable, config: BaseViewConfig): Chart {
  const { kind = "column", agg = "count", x, y } = config.chart ?? {};
  return {
    kind,
    agg,
    x: kind === "number" ? undefined : table.defs.find((def) => def.id === x && chartable(def)),
    y: agg === "count" ? undefined : table.defs.find((def) => def.id === y && isNumeric(def)),
  };
}

export const chartReady = ({ agg, y }: Chart) => agg === "count" || y !== undefined;

/** The properties a form asks for, in its order; one that never chose asks for all that can be filled. */
export function formDefs(table: BaseTable, config: BaseViewConfig): BasePropDef[] {
  const fillable = table.defs.filter((def) => !isComputed(def));
  return config.formProps?.flatMap((id) => fillable.find((def) => def.id === id) ?? []) ?? fillable;
}

export type CalendarDates = { start: BasePropDef; end: BasePropDef | undefined };

/** The dates a calendar places rows by, or null when it has no date property. */
export function calendarDates(table: BaseTable, config: BaseViewConfig): CalendarDates | null {
  const dated = (id: string | null | undefined) => table.defs.find((def) => def.id === id && isDated(def));
  const start = dated(config.dateProp);
  return start === undefined ? null : { start, end: dated(config.endProp) };
}

const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** The day so many days after a day. */
export function shiftDay(day: string, days: number): string {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const localDay = (at: Date) =>
  `${String(at.getFullYear()).padStart(4, "0")}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/**
 * The rows that touch the days from `from` up to (not including) `to`. The server reads an instant by its
 * UTC day, up to a day away from the person's, so the window is a day wider on each side.
 */
export function calendarWindow({ start, end }: CalendarDates, from: Date, to: Date): BaseFilter {
  const first = shiftDay(localDay(from), -1);
  const last = localDay(to);
  const own: BaseFilter = { prop: start.id, op: "overlaps", value: [first, last] };
  if (end === undefined) return own;
  return {
    or: [
      own,
      {
        and: [
          { prop: start.id, op: "on_or_before", value: last },
          { prop: end.id, op: "on_or_after", value: first },
        ],
      },
    ],
  };
}

export type CalendarSpan = { start: string; end: string | undefined; allDay: boolean };

/**
 * When a row happens, as a calendar takes it: `end` is the first moment after it, so the last day of a
 * range (which the row includes) ends at the start of the next one. Null when the row has no date.
 */
export function calendarSpan({ start, end }: CalendarDates, row: BaseRow): CalendarSpan | null {
  const own = rangeOf(rawCell(start, row));
  if (own === null) return null;
  const ends = [own.end, end === undefined ? undefined : rangeOf(rawCell(end, row))?.start].filter(
    (each) => each !== undefined,
  );
  if (DAY_ONLY.test(own.start)) {
    const last = ends
      .map((each) => (DAY_ONLY.test(each) ? each : localDay(new Date(each))))
      .reduce((a, b) => (b > a ? b : a), own.start);
    return { start: own.start, end: shiftDay(last, 1), allDay: true };
  }
  const after = ends
    .map((each) => new Date(DAY_ONLY.test(each) ? `${shiftDay(each, 1)}T00:00:00` : each).getTime())
    .filter((at) => at > new Date(own.start).getTime());
  return {
    start: own.start,
    end: after.length === 0 ? undefined : new Date(Math.max(...after)).toISOString(),
    allDay: false,
  };
}

/** A date cell's own start and end: a range, or the instant a row was made or changed. */
function rangeOf(value: unknown): { start: string; end: string | undefined } | null {
  if (typeof value === "string" && value !== "") return { start: value, end: undefined };
  if (typeof value !== "object" || value === null) return null;
  const { start, end } = value as { start?: unknown; end?: unknown };
  if (typeof start !== "string" || start === "") return null;
  return { start, end: typeof end === "string" && end !== "" ? end : undefined };
}
