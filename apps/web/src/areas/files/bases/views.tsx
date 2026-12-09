// The ways a view shows rows as they are. The grid edits cells in place, opens a row from its title and
// mounts only the rows near the screen; the list shows up to four properties and a gallery card two, or
// six when large. With a group, each one shows a section per group with its count and a new row that
// starts in that group when it can. The board, which moves cards, is in BoardView.tsx.

import {
  type ColumnDef,
  type HeaderContext,
  metaHelper,
  type CellContext as TableCellContext,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import type { BasePropDef, BaseRelationTarget, BaseRow, BaseTable, BaseView } from "@vanr/contract";
import { Button, Icon } from "@vanr/ui";
import { Maximize2, Plus } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { CellEditor, CellValue } from "./cells.tsx";
import {
  type CellContext,
  cellText,
  columnWidth,
  type GroupCount,
  groupable,
  groupRows,
  isComputed,
  isTabular,
  type Move,
  optionColor,
  optionName,
  type RowGroup,
  titleOf,
  valueForGroup,
  viewColumns,
} from "./model.ts";

export type ViewProps = {
  workspaceId: string;
  table: BaseTable;
  view: BaseView;
  rows: BaseRow[];
  /** How many rows the view has, also the ones not loaded yet. */
  total: number;
  /** How many rows each group has, when the server sent only the first of them. */
  counts: readonly GroupCount[] | undefined;
  context: CellContext;
  relationTargets: readonly BaseRelationTarget[];
  onOpen: (row: BaseRow) => void;
  onSave: (row: BaseRow, propId: string, value: unknown) => void;
  onMove: (row: BaseRow, move: Move) => void;
  onNewRow: (props?: Record<string, unknown>) => void;
  /** The grid's column headers open their property; its last header adds one ("new"). */
  onEditProperty: (def: BasePropDef | "new") => void;
  /** The view's name as shown (a nameless view goes by its type). */
  name: string;
};

export type Group = RowGroup & {
  label: string;
  color: string | undefined;
  newProps: Record<string, unknown> | undefined;
};

/** A group among the others: no value is not the text "none". */
export const groupId = (group: Group) => JSON.stringify(group.key);

/** The view's groups, or one group of every row when it has none. */
function groupsOf(
  props: Pick<ViewProps, "table" | "view" | "rows" | "counts" | "context">,
  t: ReturnType<typeof useMessages<"files">>,
): {
  def: BasePropDef | undefined;
  groups: Group[];
  every: Group[];
} {
  const def = props.table.defs.find((each) => each.id === props.view.config.groupBy?.prop);
  if (def === undefined) {
    const { rows } = props;
    const all = [{ key: null, label: "", rows, total: rows.length, color: undefined, newProps: undefined }];
    return { def, groups: all, every: all };
  }
  const label = (key: string | null, rows: BaseRow[]) => {
    if (key === null) return t("board.none", { prop: def.name });
    if (def.type === "checkbox") return key === "true" ? t("board.checked") : t("board.unchecked");
    if (def.type === "select" || def.type === "status") return optionName(def, key);
    const sample = rows[0];
    return sample === undefined ? key : cellText(def, sample, props.context);
  };
  const every = groupRows(def, props.rows, props.counts).map((group) => {
    const value = groupable(def) ? valueForGroup(def, group.key) : undefined;
    return {
      ...group,
      label: label(group.key, group.rows),
      color:
        group.key !== null && (def.type === "select" || def.type === "status")
          ? optionColor(def, group.key)
          : undefined,
      newProps: value === undefined || value === null ? undefined : { [def.id]: value },
    };
  });
  const groups = every.filter((group) => props.view.config.groupBy?.hideEmpty !== true || group.total > 0);
  return { def, groups, every };
}

/** The same, kept while the rows are: a grid asks for them on every turn of the wheel. */
export function useGroups({ table, view, rows, counts, context }: ViewProps) {
  const t = useMessages("files");
  return useMemo(
    () => groupsOf({ table, view, rows, counts, context }, t),
    [table, view, rows, counts, context, t],
  );
}

/** A group's heading: its name, how many rows, and a new row that starts in it. */
function GroupHead({ group, onNewRow }: { group: Group; onNewRow: ViewProps["onNewRow"] }) {
  const t = useMessages("files");
  return (
    <div className="bases__group-head" data-color={group.color}>
      <h3 className="bases__column-title">
        {group.label} <span className="files__meta">{group.total}</span>
      </h3>
      <Button
        size="sm"
        variant="ghost"
        icon={<Icon icon={Plus} />}
        aria-label={t("row.newIn", { group: group.label })}
        onClick={() => onNewRow(group.newProps)}
      />
    </div>
  );
}

/** Delete or Backspace on a focused cell that is not a text field empties it. */
const clearOnDelete =
  (def: BasePropDef, save: (value: unknown) => void) => (event: KeyboardEvent<HTMLTableCellElement>) => {
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    if (isComputed(def)) return;
    // Only the control that edits this cell counts: not the button that opens the row, not a text
    // field (where the keys edit the text), not a dialog opened from the cell.
    const target = event.target as HTMLElement;
    if (!event.currentTarget.contains(target) || target.dataset.cellEditor !== "clearable") return;
    event.preventDefault();
    save(def.type === "checkbox" ? false : null);
  };

const features = tableFeatures({ tableMeta: metaHelper<ViewProps>() });
type Column = ColumnDef<typeof features, BaseRow>;

/** One cell. The same component for every column, so a change of columns never drops what is being typed. */
function GridCell({ table, column, row: { original: row } }: TableCellContext<typeof features, BaseRow>) {
  const t = useMessages("files");
  const props = table.options.meta;
  const def = props?.table.defs.find((each) => each.id === column.id);
  if (props === undefined || def === undefined) return null;
  const title = titleOf(props.table, row);
  const save = (value: unknown) => props.onSave(row, def.id, value);
  const editor = <CellEditor {...props} def={def} row={row} rowTitle={title} onSave={save} />;
  return (
    <td className={isTabular(def) ? "bases__num" : undefined} onKeyDown={clearOnDelete(def, save)}>
      {def.id === props.table.titlePropId ? (
        <div className="bases__title-cell">
          {editor}
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={Maximize2} />}
            aria-label={t("row.open", { title: title === "" ? t("row.untitled") : title })}
            onClick={() => props.onOpen(row)}
          />
        </div>
      ) : (
        editor
      )}
    </td>
  );
}

function GridHead({ table, column }: HeaderContext<typeof features, BaseRow>) {
  const t = useMessages("files");
  const props = table.options.meta;
  const def = props?.table.defs.find((each) => each.id === column.id);
  if (props === undefined || def === undefined) return null;
  return (
    <th scope="col" className={isTabular(def) ? "bases__num" : undefined}>
      <button
        type="button"
        className="bases__header"
        aria-label={t("property.editNamed", { name: def.name })}
        onClick={() => props.onEditProperty(def)}
      >
        {def.name}
      </button>
    </th>
  );
}

/** The space between two rows, the same the stylesheet puts there (`border-spacing`). */
const ROW_GAP = 2;
/** A row's height until it is measured. */
const ROW_HEIGHT = 38;
/** Rows kept ready on each side of the screen, so Tab and a quick scroll find them there. */
const OVERSCAN = 8;

/** What scrolls a base: the page itself. */
const scroller = () => document.getElementById("content");

/** A line of the grid, and its place among all the view's lines, the ones not loaded included. */
type Line = { key: string; group: Group; row: BaseRow | null; at: number };

/**
 * The lines of the grid that are mounted: the ones near the screen, and the one being edited (with its
 * neighbors, for Tab), which stays however far the person scrolls, so a draft is never lost. Without a
 * layout to measure, every line is mounted.
 */
function useMountedLines(lines: Line[]) {
  const head = useRef<HTMLTableSectionElement>(null);
  const [virtual] = useState(() => (scroller()?.clientHeight ?? 0) > 0);
  const [margin, setMargin] = useState(0);
  const focused = useRef<string | null>(null);
  const virtualizer = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    enabled: virtual,
    count: lines.length,
    getScrollElement: scroller,
    getItemKey: (index) => lines[index]?.key ?? index,
    estimateSize: () => ROW_HEIGHT,
    gap: ROW_GAP,
    overscan: OVERSCAN,
    scrollMargin: margin,
    rangeExtractor: (range) => {
      const near = defaultRangeExtractor(range);
      const kept = lines.findIndex((line) => line.key === focused.current);
      if (kept < 0) return near;
      const around = [kept - 1, kept, kept + 1].filter((index) => index >= 0 && index < lines.length);
      return [...new Set([...near, ...around])].sort((a, b) => a - b);
    },
  });
  // What sits above the rows (the header, the filters) pushes them down within the page.
  useLayoutEffect(() => {
    const [box, top] = [scroller(), head.current];
    if (!virtual || box === null || top === null) return;
    const next =
      top.getBoundingClientRect().bottom - box.getBoundingClientRect().top + box.scrollTop + ROW_GAP;
    if (Math.abs(next - margin) >= 1) setMargin(next);
  });
  const mounted = virtual
    ? virtualizer.getVirtualItems().map((item) => item.index)
    : lines.map((_, index) => index);
  /** The height of the lines from one index up to another, which are not mounted. */
  const skipped = (from: number, to: number) => {
    const [first, last] = [virtualizer.measurementsCache[from], virtualizer.measurementsCache[to - 1]];
    return first === undefined || last === undefined ? 0 : last.end - first.start;
  };
  return { head, mounted, skipped, measure: virtual ? virtualizer.measureElement : undefined, focused };
}

export function TableView(props: ViewProps) {
  const t = useMessages("files");
  const { table: base, view, rows } = props;
  const defs = useMemo(() => viewColumns(base, view.config), [base, view.config]);
  const columns = useMemo(
    () => defs.map((def): Column => ({ id: def.id, header: GridHead, cell: GridCell })),
    [defs],
  );
  const table = useTable({ features, columns, data: rows, getRowId: (row) => row.id, meta: props });
  const { def: grouped, groups } = useGroups(props);
  const { lines, count } = useMemo(() => {
    const lines: Line[] = [];
    let at = 2; // The header is the first.
    for (const group of groups) {
      if (grouped !== undefined) lines.push({ key: `group:${groupId(group)}`, group, row: null, at: at++ });
      for (const [index, row] of group.rows.entries())
        lines.push({ key: row.id, group, row, at: at + index });
      at += group.total;
    }
    // Also the groups and rows the server only counted. The groups of a choice are all here: the options
    // that were removed are one, however many the server counted.
    const choice = grouped?.type === "select" || grouped?.type === "status";
    const heads = choice ? groups.length : (props.counts?.length ?? 0);
    return { lines, count: Math.max(at - 1, 1 + props.total + heads) };
  }, [grouped, groups, props.total, props.counts]);
  const { head, mounted, skipped, measure, focused } = useMountedLines(lines);

  const line = (index: number) => {
    const { key, group, row, at } = lines[index] as Line;
    return (
      <tr
        key={key}
        ref={measure}
        data-index={index}
        aria-rowindex={at}
        onFocus={() => {
          focused.current = key;
        }}
      >
        {row === null ? (
          <th scope="rowgroup" colSpan={defs.length + 1}>
            <GroupHead group={group} onNewRow={props.onNewRow} />
          </th>
        ) : (
          table
            .getRow(row.id)
            .getAllCells()
            .map((cell) => <table.FlexRender key={cell.id} cell={cell} />)
            .concat(<td key="end" className="bases__end" />)
        )}
      </tr>
    );
  };
  /** The room of the lines from one index up to another, which are not mounted. */
  const gap = (from: number, to: number) => (
    // biome-ignore lint/a11y/noAriaHiddenOnFocusable: an empty row, with nothing to focus.
    <tr key={`gap:${from}`} className="bases__gap" aria-hidden="true">
      <td colSpan={defs.length + 1} style={{ height: skipped(from, to) }} />
    </tr>
  );
  // One body per group. A line never changes body while it is mounted: it would start over, without its draft.
  const bodies: { group: Group; children: ReactNode[] }[] = [];
  let next = 0;
  for (const index of mounted) {
    const { group } = lines[index] as Line;
    let body = bodies.at(-1);
    if (body?.group !== group) {
      body = { group, children: [] };
      bodies.push(body);
    }
    if (index > next) body.children.push(gap(next, index));
    body.children.push(line(index));
    next = index + 1;
  }
  if (next < lines.length) bodies.at(-1)?.children.push(gap(next, lines.length));

  return (
    <div className="bases__scroll">
      <table className="bases__grid" aria-label={props.name} aria-rowcount={count}>
        <colgroup>
          {defs.map((def) => (
            <col key={def.id} style={{ width: `${columnWidth(def, def.id === base.titlePropId)}rem` }} />
          ))}
          <col className="bases__end-col" />
        </colgroup>
        <thead ref={head}>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id} aria-rowindex={1}>
              {group.headers.map((header) => (
                <table.FlexRender key={header.id} header={header} />
              ))}
              <th scope="col" className="bases__end">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={Plus} />}
                  aria-label={t("property.new")}
                  onClick={() => props.onEditProperty("new")}
                />
              </th>
            </tr>
          ))}
        </thead>
        {bodies.map(({ group, children }) => (
          <tbody key={groupId(group)} {...(grouped !== undefined && { "aria-label": group.label })}>
            {children}
          </tbody>
        ))}
      </table>
    </div>
  );
}

export function Card({ props, row, shown }: { props: ViewProps; row: BaseRow; shown: BasePropDef[] }) {
  const t = useMessages("files");
  const title = titleOf(props.table, row);
  return (
    <>
      <button type="button" className="bases__card-title" onClick={() => props.onOpen(row)}>
        {title === "" ? t("row.untitled") : title}
      </button>
      {shown.map((def) =>
        cellText(def, row, props.context) === "" ? null : (
          <span key={def.id} className="bases__card-prop">
            <span className="vr-visually-hidden">{def.name}: </span>
            <CellValue def={def} row={row} context={props.context} />
          </span>
        ),
      )}
    </>
  );
}

export const others = (props: ViewProps) =>
  viewColumns(props.table, props.view.config).filter((def) => def.id !== props.table.titlePropId);

/** List and gallery: the same rows as items or cards, one section per group when there are groups. */
function Items({
  props,
  className,
  itemClass,
  shown,
}: {
  props: ViewProps;
  className: string;
  itemClass: string;
  shown: BasePropDef[];
}) {
  const t = useMessages("files");
  const { def: grouped, groups } = useGroups(props);
  const items = (rows: BaseRow[], label: string): ReactNode => (
    <ul className={className} aria-label={label}>
      {rows.map((row) => (
        <li key={row.id} className={itemClass}>
          <Card props={props} row={row} shown={shown} />
        </li>
      ))}
    </ul>
  );
  if (grouped === undefined) {
    return (
      <>
        {items(props.rows, props.name)}
        <Button
          size="sm"
          variant="ghost"
          className="bases__new"
          icon={<Icon icon={Plus} />}
          onClick={() => props.onNewRow()}
        >
          {t("row.new")}
        </Button>
      </>
    );
  }
  return (
    <>
      {groups.map((group) => (
        <section key={groupId(group)} className="bases__group" aria-label={group.label}>
          <GroupHead group={group} onNewRow={props.onNewRow} />
          {items(group.rows, group.label)}
        </section>
      ))}
    </>
  );
}

export function ListView(props: ViewProps) {
  return (
    <Items props={props} className="bases__items" itemClass="bases__item" shown={others(props).slice(0, 4)} />
  );
}

export function GalleryView(props: ViewProps) {
  const shown = others(props).slice(0, props.view.config.cardSize === "large" ? 6 : 2);
  return <Items props={props} className="bases__gallery" itemClass="bases__card" shown={shown} />;
}
