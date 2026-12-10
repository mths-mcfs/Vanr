// What a view shows: conditions joined by "all" or "any", quick filters, up to ten sorts, one group, and
// which properties are visible. Every choice is saved in the view, so everyone who opens it sees the
// same. Each opens from the base's "more" menu as a drawer of groups and rows.
import type {
  BaseFilterCondition,
  BasePropDef,
  BaseSort,
  BaseTable,
  BaseViewConfig,
  BaseViewType,
} from "@vanr/contract";
import { Button, Drawer, DrawerContent, Group, Icon, Row, SwitchRow } from "@vanr/ui";
import { Plus } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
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
    ? ["filter", "chart", "properties"]
    : type === "calendar"
      ? ["filter", "calendar", "properties"]
      : type === "form"
        ? ["form", "properties"]
        : ROW_PANELS;
/** The views whose rows show the visible properties. */
const SHOWS_COLUMNS: ReadonlySet<BaseViewType> = new Set(["table", "board", "list", "gallery", "timeline"]);
const CHART_KINDS: readonly Chart["kind"][] = ["column", "bar", "line", "donut", "number"];
const CHART_AGGS: readonly Chart["agg"][] = ["count", "sum", "avg", "min", "max"];
/** The operators that take several options as their value. */
const MANY = new Set(["in", "not_in", "has_any", "has_all"]);
const SORTS_MAX = 10;

export function ViewPanel({
  panel,
  table,
  type,
  config,
  onChange,
  onEditProperty,
  onClose,
}: {
  panel: Panel;
  table: BaseTable;
  type: BaseViewType;
  config: BaseViewConfig;
  onChange: (config: BaseViewConfig) => void;
  /** A property, or "new" for a new one. */
  onEditProperty: (def: BasePropDef | "new") => void;
  onClose: () => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const props = { table, config, onChange };
  return (
    <Drawer open onOpenChange={(open) => !open && onClose()}>
      <DrawerContent side="right" variant="floating" title={t(`panel.${panel}`)} className="bases__drawer">
        <div className="bases__drawer-head">
          <h2 className="bases__drawer-title">{t(`panel.${panel}`)}</h2>
          <Button size="sm" variant="quiet" onClick={onClose}>
            {common("action.close")}
          </Button>
        </div>
        {panel === "filter" && <FilterPanel {...props} />}
        {panel === "sort" && <SortPanel {...props} />}
        {panel === "group" && <GroupPanel {...props} />}
        {panel === "properties" && (
          <PropertiesPanel {...props} columns={SHOWS_COLUMNS.has(type)} onEdit={onEditProperty} />
        )}
        {panel === "chart" && <ChartPanel {...props} />}
        {panel === "calendar" && <CalendarPanel {...props} />}
        {panel === "form" && <FormPanel {...props} />}
      </DrawerContent>
    </Drawer>
  );
}

type PanelProps = { table: BaseTable; config: BaseViewConfig; onChange: (config: BaseViewConfig) => void };

/** A sentence on the sheet of the drawer, outside any group. */
function Note({ children }: { children: ReactNode }) {
  return <p className="bases__note">{children}</p>;
}

/** A property row whose value is a choice: the row's title is the choice's label. */
function SelectRow({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <Row
      kind="property"
      title={<label htmlFor={id}>{label}</label>}
      value={
        <select
          id={id}
          className="bases__select"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {children}
        </select>
      }
    />
  );
}

/** The last row of a list group: adds one more. */
function AddRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Row
      className="bases__add"
      title={label}
      leading={<Icon icon={Plus} size="sm" />}
      trailing={null}
      onClick={onClick}
    />
  );
}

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
  const write = (nextMode: "and" | "or", next: BaseFilterCondition[]) =>
    onChange({ ...config, filter: toFilter(nextMode, next) });
  const first = table.defs[0];
  return (
    <>
      {nested ? (
        // Groups inside groups can't be shown here; rewriting them from a flat list would lose them.
        <>
          <Note>{t("filter.nested")}</Note>
          <Button size="sm" variant="quiet" onClick={() => onChange({ ...config, filter: null })}>
            {t("filter.clear")}
          </Button>
        </>
      ) : (
        <>
          {conditions.length === 0 && <Note>{t("filter.none")}</Note>}
          {conditions.length > 1 && (
            <Group>
              <SelectRow
                label={t("filter.match")}
                value={mode}
                onChange={(next) => write(next as "and" | "or", conditions)}
              >
                <option value="and">{t("filter.all")}</option>
                <option value="or">{t("filter.any")}</option>
              </SelectRow>
            </Group>
          )}
          <Group list aria-label={t("panel.filter")}>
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
                    variant="quiet"
                    className="bases__condition-remove"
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
            {first !== undefined && (
              <AddRow
                label={t("filter.add")}
                onClick={() => write(mode, [...conditions, newCondition(first)])}
              />
            )}
          </Group>
        </>
      )}
      <QuickFilters table={table} config={config} onChange={onChange} />
    </>
  );
}

function SortPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const sorts = config.sorts ?? [];
  const write = (next: BaseSort[]) => onChange({ ...config, sorts: next });
  const unused = table.defs.find((def) => !sorts.some((sort) => sort.prop === def.id));
  return (
    <>
      {sorts.length === 0 && <Note>{t("sort.none")}</Note>}
      <Group list aria-label={t("panel.sort")}>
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
            <Button
              size="sm"
              variant="quiet"
              className="bases__condition-remove"
              onClick={() => write(sorts.filter((_, at) => at !== index))}
            >
              {t("filter.remove")}
            </Button>
          </li>
        ))}
        {unused !== undefined && sorts.length < SORTS_MAX && (
          <AddRow label={t("sort.add")} onClick={() => write([...sorts, { prop: unused.id, dir: "asc" }])} />
        )}
      </Group>
    </>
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
    <Group>
      <SelectRow
        label={t("group.by")}
        value={prop}
        onChange={(next) => onChange({ ...config, groupBy: next === "" ? null : { prop: next, hideEmpty } })}
      >
        <option value="">{t("group.none")}</option>
        {choices.map((def) => (
          <option key={def.id} value={def.id}>
            {def.name}
          </option>
        ))}
      </SelectRow>
      {prop !== "" && (
        <SwitchRow
          title={t("group.hideEmpty")}
          checked={hideEmpty}
          onCheckedChange={(checked) => {
            setHideEmpty(checked);
            onChange({ ...config, groupBy: { prop, hideEmpty: checked } });
          }}
        />
      )}
    </Group>
  );
}

/** The table's properties, each opening its settings, and which of them the view shows. */
function PropertiesPanel({
  table,
  config,
  onChange,
  columns,
  onEdit,
}: PanelProps & { columns: boolean; onEdit: (def: BasePropDef | "new") => void }) {
  const t = useMessages("files");
  return (
    <>
      {/* The drawer's title already names this group. */}
      <Group aria-label={t("property.list")}>
        {table.defs.map((def) => (
          <Row
            key={def.id}
            kind="property"
            title={def.name}
            value={t(`type.${def.type}`)}
            trailing="chevron"
            onClick={() => onEdit(def)}
          />
        ))}
        <AddRow label={t("property.new")} onClick={() => onEdit("new")} />
      </Group>
      {columns && (
        <Group label={t("property.shown")}>
          {table.defs.map((def) => (
            <SwitchRow
              key={def.id}
              title={def.name}
              checked={!isHidden(config, def.id)}
              disabled={def.id === table.titlePropId}
              onCheckedChange={() => onChange(toggleColumn(table, config, def.id))}
            />
          ))}
        </Group>
      )}
    </>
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
    <SelectRow label={label} value={value?.id ?? ""} onChange={(next) => onChange(next === "" ? null : next)}>
      {none !== undefined && <option value="">{none}</option>}
      {defs.map((def) => (
        <option key={def.id} value={def.id}>
          {def.name}
        </option>
      ))}
    </SelectRow>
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
    <>
      <Group>
        <SelectRow
          label={t("chart.kind")}
          value={kind}
          onChange={(next) => write({ kind: next as Chart["kind"] })}
        >
          {CHART_KINDS.map((each) => (
            <option key={each} value={each}>
              {t(`chart.kind.${each}`)}
            </option>
          ))}
        </SelectRow>
        <SelectRow
          label={t("chart.show")}
          value={agg}
          onChange={(value) => {
            const next = value as Chart["agg"];
            write({ agg: next, y: next === "count" ? null : (y?.id ?? numbers[0]?.id ?? null) });
          }}
        >
          {CHART_AGGS.map((each) => (
            <option key={each} value={each} disabled={each !== "count" && numbers.length === 0}>
              {t(`chart.agg.${each}`)}
            </option>
          ))}
        </SelectRow>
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
      </Group>
      {numbers.length === 0 && <Note>{t("chart.noNumbers")}</Note>}
    </>
  );
}

function CalendarPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const dates = calendarDates(table, config);
  const dated = table.defs.filter(isDated);
  if (dated.length === 0) return <Note>{t("calendar.noDates")}</Note>;
  return (
    <Group>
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
    </Group>
  );
}

function FormPanel({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const asked = formDefs(table, config).map((def) => def.id);
  return (
    <Group aria-label={t("panel.form")}>
      {table.defs
        .filter((def) => !isComputed(def))
        .map((def) => (
          <SwitchRow
            key={def.id}
            title={def.name}
            checked={asked.includes(def.id)}
            onCheckedChange={(checked) =>
              onChange({
                ...config,
                formProps: checked ? [...asked, def.id] : asked.filter((id) => id !== def.id),
              })
            }
          />
        ))}
    </Group>
  );
}

type QuickFilter = NonNullable<BaseViewConfig["quickFilters"]>[number];
type QuickChoice = { key: string; label: string; filter: QuickFilter };

const quickKey = (filter: QuickFilter) => `${filter.prop}:${String(filter.value)}`;

/** The one-tap conditions a table offers: on a choice, a person or a checkbox. */
function useQuickChoices(table: BaseTable): QuickChoice[] {
  const t = useMessages("files");
  return table.defs.flatMap((def): QuickChoice[] => {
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
}

/**
 * Quick filters: one-tap conditions on a choice, a person or a checkbox, joined with "and" to the
 * view's filter. Each is a switch.
 */
function QuickFilters({ table, config, onChange }: PanelProps) {
  const t = useMessages("files");
  const quick = config.quickFilters ?? [];
  const choices = useQuickChoices(table);
  if (choices.length === 0) return null;
  return (
    <Group label={t("quick.title")}>
      {choices.map((choice) => {
        const on = quick.some((each) => quickKey(each) === choice.key);
        return (
          <SwitchRow
            key={choice.key}
            title={choice.label}
            checked={on}
            onCheckedChange={(checked) =>
              onChange({
                ...config,
                quickFilters: checked
                  ? [...quick, choice.filter]
                  : quick.filter((each) => quickKey(each) !== choice.key),
              })
            }
          />
        );
      })}
    </Group>
  );
}

/** What the view's filter holds, in words: its quick filters by name, then how many conditions. */
export function useFilterSummary(table: BaseTable, config: BaseViewConfig): string[] {
  const t = useMessages("files");
  const choices = useQuickChoices(table);
  const quick = (config.quickFilters ?? []).map(
    (filter) => choices.find((each) => each.key === quickKey(filter))?.label ?? filter.prop,
  );
  const { conditions, nested } = flatFilter(config.filter);
  const count = nested ? 1 : conditions.length;
  return count > 0 ? [...quick, t("filter.conditions", { count })] : quick;
}
