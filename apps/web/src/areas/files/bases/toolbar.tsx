// What a view shows: conditions joined by "all" or "any", up to ten sorts, one group, and which
// properties are visible. Every choice is saved in the view, so everyone who opens it sees the same.
import type {
  BaseFilterCondition,
  BasePropDef,
  BaseSort,
  BaseTable,
  BaseViewConfig,
  BaseViewType,
} from "@vanr/contract";
import { Button, Chip, Dialog, DialogContent } from "@vanr/ui";
import { useEffect, useState } from "react";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { formatEditable, parseNumber } from "./cells.tsx";
import {
  type Chart,
  calendarDates,
  chartable,
  chartOf,
  flatFilter,
  formDefs,
  isComputed,
  isDated,
  isHidden,
  isNumeric,
  newCondition,
  operatorsFor,
  takesNoValue,
  toFilter,
  toggleColumn,
} from "./model.ts";

export type Panel = "filter" | "sort" | "group" | "properties" | "chart" | "calendar" | "form";
const ROW_PANELS: readonly Panel[] = ["filter", "sort", "group", "properties"];
/** What each kind of view lets a person choose; the ones that show rows choose the same things. */
export const panelsOf = (type: BaseViewType): readonly Panel[] =>
  type === "chart"
    ? ["filter", "chart"]
    : type === "calendar"
      ? ["filter", "calendar"]
      : type === "form"
        ? ["form"]
        : ROW_PANELS;
const CHART_KINDS: readonly Chart["kind"][] = ["column", "bar", "line", "donut", "number"];
const CHART_AGGS: readonly Chart["agg"][] = ["count", "sum", "avg", "min", "max"];
/** The operators that take several options as their value. */
const MANY = new Set(["in", "not_in", "has_any", "has_all"]);
const SORTS_MAX = 10;

export function ViewPanel({
  panel,
  table,
  config,
  onChange,
  onClose,
}: {
  panel: Panel;
  table: BaseTable;
  config: BaseViewConfig;
  onChange: (config: BaseViewConfig) => void;
  onClose: () => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={t(`panel.${panel}`)} closeLabel={common("action.close")}>
        {panel === "filter" && <FilterPanel table={table} config={config} onChange={onChange} />}
        {panel === "sort" && <SortPanel table={table} config={config} onChange={onChange} />}
        {panel === "group" && <GroupPanel table={table} config={config} onChange={onChange} />}
        {panel === "properties" && <PropertiesPanel table={table} config={config} onChange={onChange} />}
        {panel === "chart" && <ChartPanel table={table} config={config} onChange={onChange} />}
        {panel === "calendar" && <CalendarPanel table={table} config={config} onChange={onChange} />}
        {panel === "form" && <FormPanel table={table} config={config} onChange={onChange} />}
      </DialogContent>
    </Dialog>
  );
}

type PanelProps = { table: BaseTable; config: BaseViewConfig; onChange: (config: BaseViewConfig) => void };

/** A condition's value, by what the operator and the property need. */
function ConditionValue({
  table,
  condition,
  onChange,
}: {
  table: BaseTable;
  condition: BaseFilterCondition;
  onChange: (condition: BaseFilterCondition) => void;
}) {
  const t = useMessages("files");
  const def = table.defs.find((each) => each.id === condition.prop);
  if (def === undefined || takesNoValue(condition.op)) return null;
  const label = t("filter.value", { prop: def.name });
  if (def.type === "checkbox") {
    return (
      <select
        className="bases__select"
        aria-label={label}
        value={condition.value === true ? "true" : "false"}
        onChange={(event) => onChange({ ...condition, value: event.target.value === "true" })}
      >
        <option value="true">{t("board.checked")}</option>
        <option value="false">{t("board.unchecked")}</option>
      </select>
    );
  }
  if (def.options !== undefined && MANY.has(condition.op)) {
    // Several options at once ("has all of", "is one of"): each one checked or not.
    const raw: unknown = condition.value;
    const chosen = Array.isArray(raw) ? raw.filter((each): each is string => typeof each === "string") : [];
    return (
      <fieldset className="bases__many">
        <legend className="vr-visually-hidden">{label}</legend>
        {def.options.map((option) => (
          <label key={option.id} className="bases__choice">
            <input
              type="checkbox"
              checked={chosen.includes(option.id)}
              onChange={(event) =>
                onChange({
                  ...condition,
                  value: event.target.checked
                    ? [...chosen, option.id]
                    : chosen.filter((id) => id !== option.id),
                })
              }
            />
            {option.name}
          </label>
        ))}
      </fieldset>
    );
  }
  if (def.options !== undefined) {
    return (
      <select
        className="bases__select"
        aria-label={label}
        value={typeof condition.value === "string" ? condition.value : ""}
        onChange={(event) => onChange({ ...condition, value: event.target.value })}
      >
        {def.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    );
  }
  if (def.type === "person" || def.type === "creator" || def.type === "editor") {
    return <span className="files__meta">{t("filter.me")}</span>;
  }
  if (def.type === "number") return <NumberValue label={label} condition={condition} onChange={onChange} />;
  return (
    <input
      className="bases__input bases__input--boxed"
      aria-label={label}
      type={def.type === "date" ? "date" : "text"}
      value={typeof condition.value === "string" ? condition.value : ""}
      onChange={(event) => {
        const text = event.target.value;
        if (def.type === "date")
          return onChange({ ...condition, value: text === "" ? { rel: "today" } : text });
        onChange({ ...condition, value: text });
      }}
    />
  );
}

/** A number typed freely ("-", "4,") and saved once it is one, on leaving the field or on Enter. */
function NumberValue({
  label,
  condition,
  onChange,
}: {
  label: string;
  condition: BaseFilterCondition;
  onChange: (condition: BaseFilterCondition) => void;
}) {
  const { locale } = useLocale();
  const saved = typeof condition.value === "number" ? condition.value : 0;
  const shown = formatEditable(saved, locale);
  const [draft, setDraft] = useState(shown);
  useEffect(() => setDraft(shown), [shown]);
  const commit = () => {
    const parsed = parseNumber(draft);
    if (parsed === undefined || parsed === null) return setDraft(shown);
    if (parsed !== saved) onChange({ ...condition, value: parsed });
  };
  return (
    <input
      className="bases__input bases__input--boxed"
      aria-label={label}
      inputMode="decimal"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

function FilterPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const lookup = useLookup("files");
  const { mode, conditions, nested } = flatFilter(config.filter);
  if (nested) {
    // Groups inside groups can't be shown here; rewriting them from a flat list would lose them.
    return (
      <div className="files__stack">
        <p className="page__muted">{t("filter.nested")}</p>
        <Button size="sm" onClick={() => onChange({ ...config, filter: null })}>
          {t("filter.clear")}
        </Button>
      </div>
    );
  }
  const write = (nextMode: "and" | "or", next: BaseFilterCondition[]) =>
    onChange({ ...config, filter: toFilter(nextMode, next) });
  const first = table.defs[0];
  return (
    <div className="files__stack">
      {conditions.length > 1 && (
        <label className="bases__inline">
          {t("filter.match")}
          <select
            className="bases__select"
            value={mode}
            onChange={(event) => write(event.target.value as "and" | "or", conditions)}
          >
            <option value="and">{t("filter.all")}</option>
            <option value="or">{t("filter.any")}</option>
          </select>
        </label>
      )}
      {conditions.length === 0 && <p className="page__muted">{t("filter.none")}</p>}
      <ul className="bases__conditions" aria-label={t("panel.filter")}>
        {conditions.map((condition, index) => {
          const def = table.defs.find((each) => each.id === condition.prop);
          const replace = (next: BaseFilterCondition) =>
            write(
              mode,
              conditions.map((each, at) => (at === index ? next : each)),
            );
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a condition has no id; it is its place in the list.
            <li key={index} className="bases__condition">
              <select
                className="bases__select"
                aria-label={t("filter.prop", { n: index + 1 })}
                value={condition.prop}
                onChange={(event) => {
                  const next = table.defs.find((each) => each.id === event.target.value);
                  if (next !== undefined) replace(newCondition(next));
                }}
              >
                {table.defs.map((each) => (
                  <option key={each.id} value={each.id}>
                    {each.name}
                  </option>
                ))}
              </select>
              {def !== undefined && (
                <select
                  className="bases__select"
                  aria-label={t("filter.op", { n: index + 1 })}
                  value={condition.op}
                  onChange={(event) => {
                    // Switching between one option and several keeps what was chosen, in the shape the
                    // new operator takes.
                    const op = event.target.value;
                    const current = condition.value;
                    const value = MANY.has(op)
                      ? Array.isArray(current)
                        ? current
                        : typeof current === "string"
                          ? [current]
                          : []
                      : Array.isArray(current)
                        ? (current[0] ?? def.options?.[0]?.id ?? "")
                        : current;
                    replace({ ...condition, op, ...(value !== undefined && { value }) });
                  }}
                >
                  {operatorsFor(def).map((op) => (
                    <option key={op} value={op}>
                      {lookup(`op.${op}`) ?? op}
                    </option>
                  ))}
                </select>
              )}
              <ConditionValue table={table} condition={condition} onChange={replace} />
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  write(
                    mode,
                    conditions.filter((_, at) => at !== index),
                  )
                }
              >
                {t("filter.remove")}
              </Button>
            </li>
          );
        })}
      </ul>
      {first !== undefined && (
        <Button size="sm" onClick={() => write(mode, [...conditions, newCondition(first)])}>
          {t("filter.add")}
        </Button>
      )}
    </div>
  );
}

function SortPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const sorts = config.sorts ?? [];
  const write = (next: BaseSort[]) => onChange({ ...config, sorts: next });
  const unused = table.defs.find((def) => !sorts.some((sort) => sort.prop === def.id));
  return (
    <div className="files__stack">
      {sorts.length === 0 && <p className="page__muted">{t("sort.none")}</p>}
      <ol className="bases__conditions" aria-label={t("panel.sort")}>
        {sorts.map((sort, index) => (
          <li key={sort.prop} className="bases__condition">
            <select
              className="bases__select"
              aria-label={t("sort.prop", { n: index + 1 })}
              value={sort.prop}
              onChange={(event) =>
                write(sorts.map((each, at) => (at === index ? { ...each, prop: event.target.value } : each)))
              }
            >
              {table.defs.map((def) => (
                <option key={def.id} value={def.id}>
                  {def.name}
                </option>
              ))}
            </select>
            <select
              className="bases__select"
              aria-label={t("sort.dir", { n: index + 1 })}
              value={sort.dir}
              onChange={(event) =>
                write(
                  sorts.map((each, at) =>
                    at === index ? { ...each, dir: event.target.value as "asc" | "desc" } : each,
                  ),
                )
              }
            >
              <option value="asc">{t("sort.asc")}</option>
              <option value="desc">{t("sort.desc")}</option>
            </select>
            <Button size="sm" variant="ghost" onClick={() => write(sorts.filter((_, at) => at !== index))}>
              {t("filter.remove")}
            </Button>
          </li>
        ))}
      </ol>
      {unused !== undefined && sorts.length < SORTS_MAX && (
        <Button size="sm" onClick={() => write([...sorts, { prop: unused.id, dir: "asc" }])}>
          {t("sort.add")}
        </Button>
      )}
    </div>
  );
}

function GroupPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const choices = table.defs.filter(
    (def) => def.type !== "multi_select" && def.type !== "file" && def.type !== "relation",
  );
  const [hideEmpty, setHideEmpty] = useState(config.groupBy?.hideEmpty === true);
  const prop = config.groupBy?.prop ?? "";
  return (
    <div className="files__stack">
      <label className="bases__inline">
        {t("group.by")}
        <select
          className="bases__select"
          value={prop}
          onChange={(event) =>
            onChange({
              ...config,
              groupBy: event.target.value === "" ? null : { prop: event.target.value, hideEmpty },
            })
          }
        >
          <option value="">{t("group.none")}</option>
          {choices.map((def) => (
            <option key={def.id} value={def.id}>
              {def.name}
            </option>
          ))}
        </select>
      </label>
      {prop !== "" && (
        <label className="bases__choice">
          <input
            type="checkbox"
            checked={hideEmpty}
            onChange={(event) => {
              setHideEmpty(event.target.checked);
              onChange({ ...config, groupBy: { prop, hideEmpty: event.target.checked } });
            }}
          />
          {t("group.hideEmpty")}
        </label>
      )}
    </div>
  );
}

function PropertiesPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  return (
    <ul className="bases__conditions" aria-label={t("panel.properties")}>
      {table.defs.map((def) => (
        <li key={def.id}>
          <label className="bases__choice">
            <input
              type="checkbox"
              checked={!isHidden(config, def.id)}
              disabled={def.id === table.titlePropId}
              onChange={() => onChange(toggleColumn(table, config, def.id))}
            />
            {def.name}
          </label>
        </li>
      ))}
    </ul>
  );
}

/** One property of the table, or none. */
function PropSelect({
  label,
  none,
  defs,
  value,
  onChange,
}: {
  label: string;
  /** What choosing none is called; without it, one has to be chosen. */
  none?: string;
  defs: readonly BasePropDef[];
  value: BasePropDef | undefined;
  onChange: (id: string | null) => void;
}) {
  return (
    <label className="bases__inline">
      {label}
      <select
        className="bases__select"
        value={value?.id ?? ""}
        onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
      >
        {none !== undefined && <option value="">{none}</option>}
        {defs.map((def) => (
          <option key={def.id} value={def.id}>
            {def.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function ChartPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const { kind, agg, y } = chartOf(table, config);
  const numbers = table.defs.filter(isNumeric);
  const x = table.defs.find((def) => def.id === config.chart?.x);
  const write = (next: Partial<NonNullable<BaseViewConfig["chart"]>>) =>
    onChange({ ...config, chart: { kind, agg, x: x?.id ?? null, y: y?.id ?? null, ...next } });
  return (
    <div className="files__stack">
      <label className="bases__inline">
        {t("chart.kind")}
        <select
          className="bases__select"
          value={kind}
          onChange={(event) => write({ kind: event.target.value as Chart["kind"] })}
        >
          {CHART_KINDS.map((each) => (
            <option key={each} value={each}>
              {t(`chart.kind.${each}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="bases__inline">
        {t("chart.show")}
        <select
          className="bases__select"
          value={agg}
          onChange={(event) => {
            const next = event.target.value as Chart["agg"];
            write({ agg: next, y: next === "count" ? null : (y?.id ?? numbers[0]?.id ?? null) });
          }}
        >
          {CHART_AGGS.map((each) => (
            <option key={each} value={each} disabled={each !== "count" && numbers.length === 0}>
              {t(`chart.agg.${each}`)}
            </option>
          ))}
        </select>
      </label>
      {numbers.length === 0 && <p className="page__muted">{t("chart.noNumbers")}</p>}
      {agg !== "count" && numbers.length > 0 && (
        <PropSelect
          label={t("chart.of")}
          {...(y === undefined && { none: t("cell.choose") })}
          defs={numbers}
          value={y}
          onChange={(id) => write({ y: id })}
        />
      )}
      {kind !== "number" && (
        <PropSelect
          label={t("group.by")}
          none={t("group.none")}
          defs={table.defs.filter(chartable)}
          value={x}
          onChange={(id) => write({ x: id })}
        />
      )}
    </div>
  );
}

function CalendarPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const dates = calendarDates(table, config);
  const dated = table.defs.filter(isDated);
  if (dated.length === 0) return <p className="page__muted">{t("calendar.noDates")}</p>;
  return (
    <div className="files__stack">
      <PropSelect
        label={t("calendar.start")}
        {...(dates === null && { none: t("cell.choose") })}
        defs={dated}
        value={dates?.start}
        onChange={(id) => onChange({ ...config, dateProp: id })}
      />
      <PropSelect
        label={t("calendar.end")}
        none={t("calendar.noEnd")}
        defs={dated.filter((def) => def.id !== dates?.start.id)}
        value={dates?.end}
        onChange={(id) => onChange({ ...config, endProp: id })}
      />
    </div>
  );
}

function FormPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const asked = formDefs(table, config).map((def) => def.id);
  return (
    <ul className="bases__conditions" aria-label={t("panel.form")}>
      {table.defs
        .filter((def) => !isComputed(def))
        .map((def) => (
          <li key={def.id}>
            <label className="bases__choice">
              <input
                type="checkbox"
                checked={asked.includes(def.id)}
                onChange={(event) =>
                  onChange({
                    ...config,
                    formProps: event.target.checked
                      ? [...asked, def.id]
                      : asked.filter((id) => id !== def.id),
                  })
                }
              />
              {def.name}
            </label>
          </li>
        ))}
    </ul>
  );
}

type QuickFilter = NonNullable<BaseViewConfig["quickFilters"]>[number];
type QuickChoice = { key: string; label: string; filter: QuickFilter };

/**
 * Quick filters: one-tap conditions on a choice, a person or a checkbox, joined with "and" to the
 * view's filter. Each shows as a chip that removes it.
 */
export function QuickFilters({
  table,
  config,
  onChange,
}: {
  table: BaseTable;
  config: BaseViewConfig;
  onChange: (config: BaseViewConfig) => void;
}) {
  const t = useMessages("files");
  const quick = config.quickFilters ?? [];
  const write = (next: typeof quick) => onChange({ ...config, quickFilters: next });
  const choices = table.defs.flatMap((def): QuickChoice[] => {
    if (def.type === "checkbox")
      return [
        {
          key: `${def.id}:true`,
          label: `${def.name}: ${t("board.checked")}`,
          filter: { prop: def.id, op: "eq", value: true },
        },
      ];
    if (def.type === "person")
      return [
        {
          key: `${def.id}:me`,
          label: `${def.name}: ${t("filter.me")}`,
          filter: { prop: def.id, op: "has", value: "me" as const },
        },
      ];
    if (def.options === undefined) return [];
    const op = def.type === "multi_select" ? "has" : "eq";
    return def.options.map((option) => ({
      key: `${def.id}:${option.id}`,
      label: `${def.name}: ${option.name}`,
      filter: { prop: def.id, op, value: option.id },
    }));
  });
  const keyOf = (filter: (typeof quick)[number]) => `${filter.prop}:${String(filter.value)}`;
  const label = (filter: (typeof quick)[number]) =>
    choices.find((each) => each.key === keyOf(filter))?.label ?? filter.prop;
  if (choices.length === 0) return null;
  return (
    <div className="bases__quick">
      {quick.map((filter) => (
        <Chip
          key={keyOf(filter)}
          onRemove={() => write(quick.filter((each) => keyOf(each) !== keyOf(filter)))}
          removeLabel={t("quick.remove", { filter: label(filter) })}
        >
          {label(filter)}
        </Chip>
      ))}
      <select
        className="bases__select bases__select--field bases__quick-add"
        aria-label={t("quick.add")}
        value=""
        onChange={(event) => {
          const picked = choices.find((each) => each.key === event.target.value);
          if (picked !== undefined && !quick.some((each) => keyOf(each) === picked.key))
            write([...quick, picked.filter]);
        }}
      >
        <option value="">{t("quick.add")}</option>
        {choices
          .filter((each) => !quick.some((filter) => keyOf(filter) === each.key))
          .map((each) => (
            <option key={each.key} value={each.key}>
              {each.label}
            </option>
          ))}
      </select>
    </div>
  );
}
