// Rollup: a function over the value of a property in the rows a relation links. The server gathers the values
// (one per linked row, as a formula sees them) and calls `rollupValue`; the result type comes from
// `rollupType` when the schema is saved, for the filter, the order and the grid.
import {
  FORMULA_LIMITS,
  type FormulaPlan,
  planFormulas,
  propFType,
  propValue,
  type RowData,
} from "../formula/index";
import {
  type ComputedJson,
  type FType,
  type FValue,
  fromJson,
  isDate,
  isPerson,
  jsonSize,
  T,
  toJson,
} from "../formula/values";
import type { PropActor, PropDef, RollupFn } from "../props";

/** The rollup's result type; `null` when the function doesn't fit the target property's type. */
export function rollupType(fn: RollupFn, target: FType): FType | null {
  const item = target.k === "list" ? target.of : target;
  const loose = item.k === "any" || item.k === "empty";
  switch (fn) {
    case "show_original":
    case "show_unique":
      return T.list(loose ? T.any : item);
    case "count":
    case "count_values":
    case "count_unique":
    case "count_empty":
    case "count_not_empty":
    case "percent_empty":
    case "percent_not_empty":
      return T.number;
    case "sum":
    case "average":
    case "median":
    case "min":
    case "max":
    case "range":
      return item.k === "number" || loose ? T.number : null;
    case "earliest":
    case "latest":
    case "date_range":
      return item.k === "date" || loose ? T.date : null;
    case "checked":
    case "unchecked":
    case "percent_checked":
    case "percent_unchecked":
      return item.k === "boolean" || loose ? T.number : null;
  }
}

const isEmpty = (v: FValue) => v === null || v === "" || (Array.isArray(v) && v.length === 0);

/** Equality key (unique): dates by the instant, a person by type and id. */
function keyOf(v: FValue): string {
  if (isDate(v)) return `d:${v.start}:${v.end ?? ""}`;
  if (isPerson(v)) return `p:${v.type}:${v.id}`;
  return JSON.stringify(v);
}

const POW10: bigint[] = [1n];

function pow10(n: number): bigint {
  if (n > 700) return 10n ** BigInt(n);
  let cached = POW10[n];
  if (cached !== undefined) return cached;
  cached = POW10[POW10.length - 1] as bigint;
  for (let i = POW10.length; i <= n; i++) {
    cached *= 10n;
    POW10.push(cached);
  }
  return cached;
}

function exactSumBigInt(
  nums: readonly number[],
  startIdx: number,
  initTotal: bigint,
  divisor: number,
): number {
  let total = initTotal;
  let minExp = 0;
  for (let i = startIdx; i < nums.length; i++) {
    const x = nums[i] as number;
    if (x === 0) continue;
    let coeff: bigint;
    let exp: number;
    if (Number.isSafeInteger(x)) {
      coeff = BigInt(x);
      exp = 0;
    } else {
      const s = String(x);
      const eIdx = s.indexOf("e");
      const mEnd = eIdx === -1 ? s.length : eIdx;
      exp = eIdx === -1 ? 0 : Number(s.slice(eIdx + 1));
      const dotIdx = s.indexOf(".");
      if (dotIdx === -1 || dotIdx > mEnd) {
        coeff = BigInt(eIdx === -1 ? s : s.slice(0, eIdx));
      } else {
        exp -= mEnd - dotIdx - 1;
        coeff = BigInt(s.slice(0, dotIdx) + s.slice(dotIdx + 1, mEnd));
      }
    }
    if (total === 0n) {
      total = coeff;
      minExp = exp;
    } else if (exp < minExp) {
      total = total * pow10(minExp - exp) + coeff;
      minExp = exp;
    } else if (exp > minExp) {
      total += coeff * pow10(exp - minExp);
    } else {
      total += coeff;
    }
  }
  if (total === 0n) {
    if (divisor === 0) throw new RangeError("Division by zero");
    return 0;
  }
  if (divisor === 1) return Number(`${total}e${minExp}`);
  // Extra division digits keep rounding at the final conversion even for large divisors.
  const absDiv = Math.abs(divisor);
  const extra = absDiv <= 1e9 ? 40 : 40 + String(absDiv).length;
  return Number(`${(total * pow10(extra)) / BigInt(divisor)}e${minExp - extra}`);
}

/** Sum the serialized decimal coefficients, as jsonb/numeric does, before rounding or dividing. */
export function exactSum(nums: readonly number[], divisor = 1): number {
  if (Number.isSafeInteger(divisor) && divisor > 0) {
    let intSum = 0;
    let i = 0;
    for (; i < nums.length; i++) {
      const x = nums[i] as number;
      if (!Number.isInteger(x) || Math.abs(x) > 1e12) break;
      const next = intSum + x;
      if (!Number.isSafeInteger(next)) break;
      intSum = next;
    }
    if (i === nums.length) return intSum / divisor;
    return exactSumBigInt(nums, i, BigInt(intSum), divisor);
  }
  return exactSumBigInt(nums, 0, 0n, divisor);
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  const at = (i: number) => sorted[i] ?? 0;
  return sorted.length % 2 ? at(mid) : exactSum([at(mid - 1), at(mid)], 2);
}

function collectNums(values: readonly FValue[]): number[] {
  const nums: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as FValue;
    if (typeof v === "number") {
      if (Number.isFinite(v)) nums.push(v);
    } else if (Array.isArray(v)) {
      for (let j = 0; j < v.length; j++) {
        const x = v[j] as FValue;
        if (typeof x === "number" && Number.isFinite(x)) nums.push(x);
      }
    }
  }
  return nums;
}

function countEmpties(values: readonly FValue[]): number {
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    if (isEmpty(values[i] as FValue)) n++;
  }
  return n;
}

function countChecked(values: readonly FValue[]): number {
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as FValue;
    if (v === true || (Array.isArray(v) && v.includes(true))) n++;
  }
  return n;
}

/**
 * The rollup's value. `values` has one item per linked row that exists (the target property's value, `null`
 * when empty; a list for multi, person, file and a list formula). With no linked row: counts give 0, the sum
 * gives 0, the rest stays empty.
 */
export function rollupValue(fn: RollupFn, values: readonly FValue[]): FValue {
  switch (fn) {
    case "count":
      return values.length;
    case "show_original": {
      const out: FValue[] = [];
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (!isEmpty(x)) out.push(x);
          }
        } else if (!isEmpty(v)) {
          out.push(v);
        }
      }
      return out;
    }
    case "show_unique": {
      const seen = new Set<string>();
      const out: FValue[] = [];
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (isEmpty(x)) continue;
            const k = keyOf(x);
            if (!seen.has(k)) {
              seen.add(k);
              out.push(x);
            }
          }
        } else if (!isEmpty(v)) {
          const k = keyOf(v);
          if (!seen.has(k)) {
            seen.add(k);
            out.push(v);
          }
        }
      }
      return out;
    }
    case "count_values": {
      let n = 0;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            if (!isEmpty(v[j] as FValue)) n++;
          }
        } else if (!isEmpty(v)) {
          n++;
        }
      }
      return n;
    }
    case "count_unique": {
      const seen = new Set<string>();
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (!isEmpty(x)) seen.add(keyOf(x));
          }
        } else if (!isEmpty(v)) {
          seen.add(keyOf(v));
        }
      }
      return seen.size;
    }
    case "count_empty":
      return countEmpties(values);
    case "count_not_empty":
      return values.length - countEmpties(values);
    case "percent_empty":
      return values.length ? countEmpties(values) / values.length : null;
    case "percent_not_empty":
      return values.length ? (values.length - countEmpties(values)) / values.length : null;
    case "sum":
    case "average": {
      let intSum = 0;
      let count = 0;
      let fast = true;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (typeof v === "number") {
          if (!Number.isFinite(v)) continue;
          count++;
          if (!Number.isInteger(v) || Math.abs(v) > 1e12) {
            fast = false;
            break;
          }
          const next = intSum + v;
          if (!Number.isSafeInteger(next)) {
            fast = false;
            break;
          }
          intSum = next;
        } else if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (typeof x !== "number" || !Number.isFinite(x)) continue;
            count++;
            if (!Number.isInteger(x) || Math.abs(x) > 1e12) {
              fast = false;
              break;
            }
            const next = intSum + x;
            if (!Number.isSafeInteger(next)) {
              fast = false;
              break;
            }
            intSum = next;
          }
          if (!fast) break;
        }
      }
      if (fast) {
        if (fn === "average") return count ? intSum / count : null;
        return intSum;
      }
      const nums = collectNums(values);
      if (fn === "average") return nums.length ? exactSum(nums, nums.length) : null;
      return exactSum(nums);
    }
    case "median": {
      const nums = collectNums(values);
      return nums.length ? median(nums.sort((a, b) => a - b)) : null;
    }
    case "min": {
      let found = false;
      let min = Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (typeof v === "number") {
          if (!Number.isFinite(v)) continue;
          if (!found) {
            min = v;
            found = true;
          } else if (v < min) {
            min = v;
          }
        } else if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (typeof x !== "number" || !Number.isFinite(x)) continue;
            if (!found) {
              min = x;
              found = true;
            } else if (x < min) {
              min = x;
            }
          }
        }
      }
      return found ? min : null;
    }
    case "max": {
      let found = false;
      let max = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (typeof v === "number") {
          if (!Number.isFinite(v)) continue;
          if (!found) {
            max = v;
            found = true;
          } else if (v > max) {
            max = v;
          }
        } else if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (typeof x !== "number" || !Number.isFinite(x)) continue;
            if (!found) {
              max = x;
              found = true;
            } else if (x > max) {
              max = x;
            }
          }
        }
      }
      return found ? max : null;
    }
    case "range": {
      let found = false;
      let min = Infinity;
      let max = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (typeof v === "number") {
          if (!Number.isFinite(v)) continue;
          if (!found) {
            min = v;
            max = v;
            found = true;
          } else {
            if (v < min) min = v;
            if (v > max) max = v;
          }
        } else if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (typeof x !== "number" || !Number.isFinite(x)) continue;
            if (!found) {
              min = x;
              max = x;
              found = true;
            } else {
              if (x < min) min = x;
              if (x > max) max = x;
            }
          }
        }
      }
      return found ? exactSum([max, -min]) : null;
    }
    case "earliest": {
      let best: { start: number; time: boolean } | null = null;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (isDate(x) && (!best || x.start < best.start)) best = x;
          }
        } else if (isDate(v) && (!best || v.start < best.start)) {
          best = v;
        }
      }
      return best ? { kind: "date", start: best.start, time: best.time } : null;
    }
    case "latest": {
      let best: { start: number; end?: number; time: boolean } | null = null;
      let bestEnd = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (!isDate(x)) continue;
            const end = x.end ?? x.start;
            if (!best || end > bestEnd) {
              best = x;
              bestEnd = end;
            }
          }
        } else if (isDate(v)) {
          const end = v.end ?? v.start;
          if (!best || end > bestEnd) {
            best = v;
            bestEnd = end;
          }
        }
      }
      return best ? { kind: "date", start: bestEnd, time: best.time } : null;
    }
    case "date_range": {
      let found = false;
      let start = Infinity;
      let end = -Infinity;
      let time = false;
      for (let i = 0; i < values.length; i++) {
        const v = values[i] as FValue;
        if (Array.isArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const x = v[j] as FValue;
            if (!isDate(x)) continue;
            const xEnd = x.end ?? x.start;
            if (!found) {
              start = x.start;
              end = xEnd;
              found = true;
            } else {
              if (x.start < start) start = x.start;
              if (xEnd > end) end = xEnd;
            }
            if (x.time) time = true;
          }
        } else if (isDate(v)) {
          const vEnd = v.end ?? v.start;
          if (!found) {
            start = v.start;
            end = vEnd;
            found = true;
          } else {
            if (v.start < start) start = v.start;
            if (vEnd > end) end = vEnd;
          }
          if (v.time) time = true;
        }
      }
      return found ? { kind: "date", start, end, time } : null;
    }
    case "checked":
      return countChecked(values);
    case "unchecked":
      return values.length - countChecked(values);
    case "percent_checked":
      return values.length ? countChecked(values) / values.length : null;
    case "percent_unchecked":
      return values.length ? (values.length - countChecked(values)) / values.length : null;
  }
}

/** The error of a result that doesn't fit a number (a sum or a range past ±1.8e308), as a formula's. */
export const NOT_FINITE = { err: "not_finite" } as const;

/**
 * The rollup's value as it is stored and answered: its JSON, `null` when empty, and `{ err: "not_finite" }`
 * when a number doesn't fit (the footer's summary answers the same).
 */
export function rollupJson(fn: RollupFn, values: readonly FValue[]): ComputedJson | null {
  const v = rollupValue(fn, values);
  if (typeof v === "number" && !Number.isFinite(v)) return NOT_FINITE;
  return toJson(v) ?? null;
}

/**
 * A property a rollup can read in the linked row: a value stored in it, or a formula that depends only on
 * that. A relation, a rollup and a formula that reads one of them stay out: that is what rules out a cycle
 * between sources (A sums B that sums A) and a recalculation chain without end. A formula with an error stays
 * out too, and so does one that uses now() or today(): its value moves with the clock, not with the row, and
 * two sources rolling up each other's clock would recalculate each other forever.
 */
export function rollupReadable(defs: readonly PropDef[], targetId: string, plan?: FormulaPlan): boolean {
  let target: PropDef | undefined;
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i] as PropDef;
    if (d.id === targetId) target = d;
  }
  if (!target || target.type === "relation" || target.type === "rollup") return false;
  if (target.type !== "formula") return true;
  const resolvedPlan = plan ?? planFormulas(defs);
  const byId = new Map<string, PropDef>();
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i] as PropDef;
    byId.set(d.id, d);
  }
  const compiled = new Map<string, FormulaPlan["order"][number]>();
  for (let i = 0; i < resolvedPlan.order.length; i++) {
    const f = resolvedPlan.order[i] as FormulaPlan["order"][number];
    compiled.set(f.propId, f);
  }
  const seen = new Set<string>();
  const ok = (id: string): boolean => {
    if (seen.has(id)) return true;
    seen.add(id);
    const d = byId.get(id);
    if (!d || d.type === "relation" || d.type === "rollup") return false;
    if (d.type !== "formula") return true;
    const f = compiled.get(id);
    return f !== undefined && !f.volatile && f.deps.every(ok);
  };
  return ok(targetId);
}

/** A row of another source, as the server loads it for the relation and the rollup. */
export interface LinkedRow extends Omit<RowData, "extra"> {
  tableId: string;
  computed: Record<string, unknown>;
}

/** The linked source: its schema, its title and the plan of its formulas. */
export interface LinkedTable {
  id: string;
  defs: readonly PropDef[];
  titlePropId: string;
  plan?: FormulaPlan;
}

/**
 * What the row takes from the linked rows: the title of each one (the relation, for the formulas) and each
 * rollup. `extra` goes to `RowData.extra`; `computed` has the rollup in JSON (or `{err}`), next to the
 * formulas'. An id that finds no row (deleted, of another source) is ignored.
 */
export function linkedValues(
  defs: readonly PropDef[],
  props: Record<string, unknown>,
  linked: { tables: ReadonlyMap<string, LinkedTable>; rows: ReadonlyMap<string, LinkedRow> },
  names?: (a: PropActor) => string,
): { extra: Record<string, FValue>; computed: Record<string, unknown>; output: number } {
  let output = 0;
  const extra: Record<string, FValue> = {};
  const computed: Record<string, unknown> = {};
  // Call-scoped lookup tables (never cached across calls so caller mutations to `defs` are always seen).
  let relById: Map<string, PropDef> | null = null;
  let rowsByRel: Map<string, LinkedRow[]> | null = null;
  let rollups: PropDef[] | null = null;

  const resolveRows = (rel: PropDef): LinkedRow[] => {
    if (rowsByRel) {
      const cached = rowsByRel.get(rel.id);
      if (cached !== undefined) return cached;
    }
    const ids = props[rel.id];
    const out: LinkedRow[] = [];
    if (Array.isArray(ids) && rel.relation) {
      const tableId = rel.relation.tableId;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const r = linked.rows.get(typeof id === "string" ? id : String(id));
        if (r !== undefined && r.tableId === tableId) out.push(r);
      }
    }
    if (!rowsByRel) rowsByRel = new Map();
    rowsByRel.set(rel.id, out);
    return out;
  };

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i] as PropDef;
    if (def.type === "relation" && def.relation) {
      if (!relById) relById = new Map();
      if (!relById.has(def.id)) relById.set(def.id, def);
      const table = linked.tables.get(def.relation.tableId);
      const titlePropId = table?.titlePropId ?? "";
      const rows = resolveRows(def);
      const titles: string[] = new Array(rows.length);
      for (let j = 0; j < rows.length; j++) {
        titles[j] = String((rows[j] as LinkedRow).props[titlePropId] ?? "");
      }
      extra[def.id] = titles;
    } else if (def.type === "rollup" && def.rollup) {
      if (!rollups) rollups = [];
      rollups.push(def);
    }
  }

  if (!rollups) return { extra, computed, output };

  // Call-scoped index per linked table: target lookup, lazy formula plan, and readability memo.
  interface TableIndex {
    table: LinkedTable;
    defById: Map<string, PropDef>;
    plan?: FormulaPlan;
    compiled?: Map<string, FormulaPlan["order"][number]>;
    readable: Map<string, boolean>;
  }
  const tableCache = new Map<string, TableIndex>();
  const getTableIndex = (table: LinkedTable): TableIndex => {
    let idx = tableCache.get(table.id);
    if (idx) return idx;
    const defById = new Map<string, PropDef>();
    for (let i = 0; i < table.defs.length; i++) {
      const d = table.defs[i] as PropDef;
      if (!defById.has(d.id)) defById.set(d.id, d);
    }
    idx = { table, defById, plan: table.plan, readable: new Map() };
    tableCache.set(table.id, idx);
    return idx;
  };
  const isReadable = (idx: TableIndex, target: PropDef): boolean => {
    const cached = idx.readable.get(target.id);
    if (cached !== undefined) return cached;
    if (target.type === "relation" || target.type === "rollup") {
      idx.readable.set(target.id, false);
      return false;
    }
    if (target.type !== "formula") {
      idx.readable.set(target.id, true);
      return true;
    }
    if (!idx.plan) idx.plan = planFormulas(idx.table.defs);
    if (!idx.compiled) {
      idx.compiled = new Map();
      for (let i = 0; i < idx.plan.order.length; i++) {
        const f = idx.plan.order[i] as FormulaPlan["order"][number];
        idx.compiled.set(f.propId, f);
      }
    }
    const seen = new Set<string>();
    const ok = (id: string): boolean => {
      if (seen.has(id)) return true;
      seen.add(id);
      const d = idx.defById.get(id);
      if (!d || d.type === "relation" || d.type === "rollup") return false;
      if (d.type !== "formula") return true;
      const f = idx.compiled?.get(id);
      return f !== undefined && !f.volatile && f.deps.every(ok);
    };
    const res = ok(target.id);
    idx.readable.set(target.id, res);
    return res;
  };

  for (let i = 0; i < rollups.length; i++) {
    const def = rollups[i] as PropDef;
    const rollup = def.rollup;
    if (!rollup) continue;
    const rel = relById?.get(rollup.relationPropId);
    const table = rel?.relation ? linked.tables.get(rel.relation.tableId) : undefined;
    const idx = table ? getTableIndex(table) : undefined;
    const target = idx?.defById.get(rollup.targetPropId);
    if (
      !rel ||
      !table ||
      !idx ||
      !target ||
      !isReadable(idx, target) ||
      !rollupType(rollup.fn, propFType(target, table.plan?.types))
    ) {
      extra[def.id] = null;
      computed[def.id] = { err: "bad_rollup" };
      continue;
    }
    const rows = resolveRows(rel);
    let v: FValue;
    if (rollup.fn === "count") {
      v = rows.length;
    } else {
      const values: FValue[] = new Array(rows.length);
      if (target.type === "formula") {
        for (let j = 0; j < rows.length; j++) {
          values[j] = fromJson((rows[j] as LinkedRow).computed[target.id], names);
        }
      } else {
        for (let j = 0; j < rows.length; j++) {
          values[j] = propValue(target, rows[j] as LinkedRow, names);
        }
      }
      v = rollupValue(rollup.fn, values);
    }
    output += v === null ? 0 : jsonSize(v, FORMULA_LIMITS.maxRowOutput - output);
    const err =
      output > FORMULA_LIMITS.maxRowOutput
        ? "too_large"
        : typeof v === "number" && !Number.isFinite(v)
          ? "not_finite"
          : null;
    extra[def.id] = err ? null : v;
    const json = err ? { err } : toJson(v);
    if (json !== undefined) computed[def.id] = json;
  }
  return { extra, computed, output };
}
