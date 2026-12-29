import type { PropDef, RollupFn } from "../props";
import { filterKind } from "./view";

export type SummaryFn = Exclude<RollupFn, "show_original" | "show_unique">;

const COUNTS: readonly SummaryFn[] = [
  "count",
  "count_values",
  "count_unique",
  "count_empty",
  "count_not_empty",
  "percent_empty",
  "percent_not_empty",
];
const NUMBERS: readonly SummaryFn[] = ["sum", "average", "median", "min", "max", "range"];
const DATES: readonly SummaryFn[] = ["earliest", "latest", "date_range"];
const CHECKS: readonly SummaryFn[] = [
  "count",
  "checked",
  "unchecked",
  "percent_checked",
  "percent_unchecked",
];

export function summaryFns(def: PropDef): readonly SummaryFn[] {
  switch (filterKind(def)) {
    case "number":
      return [...COUNTS, ...NUMBERS];
    case "date":
      return [...COUNTS, ...DATES];
    case "checkbox":
      return CHECKS;
    default:
      return COUNTS;
  }
}

export const CHART_AGGS = ["count", "sum", "avg", "min", "max"] as const;
export type ChartAgg = (typeof CHART_AGGS)[number];
