import { summaryFns } from "@vanr/core/bases/summary";
import {
  checkFilter,
  effectiveFilter,
  filterKind,
  OPS_BY_KIND,
  pruneFilter,
  type QuickFilter,
  type ViewConfig,
  viewConfigSchema,
} from "@vanr/core/bases/view";
import type { PropDef } from "@vanr/core/props";
import { HttpError } from "../http";
import type { TableRow } from "./core";
import { groupable, validateFilter, validateSorts } from "./query";

const bad = (code: string, message: string, params?: Record<string, unknown>) =>
  new HttpError(400, code, message, params);

function quickOk(q: QuickFilter, defs: readonly PropDef[]): boolean {
  const def = defs.find((d) => d.id === q.prop);
  if (!def) return false;
  if (q.op && !(OPS_BY_KIND[filterKind(def)] as readonly string[]).includes(q.op)) return false;
  const cond = effectiveFilter({ quickFilters: [q] }, defs);
  return !cond || checkFilter(cond, defs).length === 0;
}

export function pruneConfig(cfg: ViewConfig, defs: readonly PropDef[]): ViewConfig {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const known = (id: string | null | undefined) => id !== null && id !== undefined && byId.has(id);
  const out: ViewConfig = { ...cfg };
  if (cfg.filter) out.filter = pruneFilter(cfg.filter, defs);
  if (cfg.sorts) out.sorts = cfg.sorts.filter((s) => known(s.prop));
  if (cfg.groupBy) {
    const def = byId.get(cfg.groupBy.prop);
    if (!def || !groupable(def)) out.groupBy = null;
  }
  if (cfg.quickFilters) out.quickFilters = cfg.quickFilters.filter((q) => quickOk(q, defs));
  if (cfg.columns) out.columns = cfg.columns.filter((c) => known(c.prop));
  if (cfg.cover && !known(cfg.cover)) out.cover = null;
  if (cfg.dateProp && !known(cfg.dateProp)) out.dateProp = null;
  if (cfg.endProp && !known(cfg.endProp)) out.endProp = null;
  if (cfg.chart) {
    const chart = { ...cfg.chart };
    if (chart.x && !known(chart.x)) chart.x = null;
    if (chart.y && !known(chart.y)) chart.y = null;
    out.chart = chart;
  }
  if (cfg.formProps) out.formProps = cfg.formProps.filter(known);
  if (cfg.summaries)
    out.summaries = Object.fromEntries(
      Object.entries(cfg.summaries).filter(([k, fn]) => {
        const def = byId.get(k);
        return def && summaryFns(def).some((f) => f === fn);
      }),
    );
  return out;
}

export function validateViewConfig(config: unknown, table: TableRow): ViewConfig {
  const parsed = viewConfigSchema.safeParse(config ?? {});
  if (!parsed.success) throw bad("base.bad_view", "Invalid view settings");
  const cfg: ViewConfig = parsed.data;
  validateFilter(effectiveFilter(cfg, table.defs), table.defs);
  validateSorts(cfg.sorts, table.defs);
  const known = new Set(table.defs.map((d) => d.id));
  const refs = [
    cfg.groupBy?.prop,
    cfg.cover,
    cfg.dateProp,
    cfg.endProp,
    cfg.chart?.x,
    cfg.chart?.y,
    ...(cfg.quickFilters ?? []).map((q) => q.prop),
  ].filter((x): x is string => typeof x === "string");
  const unknown = refs.filter((r) => !known.has(r));
  if (unknown.length) throw bad("base.bad_view", "Unknown property in view", { props: unknown });
  if (JSON.stringify(pruneConfig(cfg, table.defs)) !== JSON.stringify(cfg))
    throw bad("base.bad_view", "Invalid view settings");
  return cfg;
}
