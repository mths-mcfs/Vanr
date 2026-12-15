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
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { CellEditor, CellValue } from "./cells.tsx";
import {
  actorsOf,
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
  rawCell,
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

export const TableView = memo(function TableView(props: ViewProps) {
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
});

type CardProps = {
  props: Pick<ViewProps, "table" | "context" | "onOpen">;
  row: BaseRow;
  shown: readonly BasePropDef[];
};

function hasRichCellValue(def: BasePropDef, row: BaseRow): boolean {
  const value = rawCell(def, row);
  return (
    ((def.type === "select" || def.type === "status") && typeof value === "string") ||
    (def.type === "multi_select" && Array.isArray(value)) ||
    (def.type === "url" && typeof value === "string" && /^https?:\/\//i.test(value)) ||
    actorsOf(def, row).length > 0
  );
}

export const Card = memo(
  function Card({ props, row, shown }: CardProps) {
    const t = useMessages("files");
    const title = titleOf(props.table, row);
    return (
      <>
        <button type="button" className="bases__card-title" onClick={() => props.onOpen(row)}>
          {title === "" ? t("row.untitled") : title}
        </button>
        {shown.map((def) => {
          const text = cellText(def, row, props.context);
          if (text === "") return null;
          return (
            <span key={def.id} className="bases__card-prop">
              <span className="vr-visually-hidden">{def.name}: </span>
              {hasRichCellValue(def, row) ? (
                <CellValue def={def} row={row} context={props.context} />
              ) : (
                <span>{text}</span>
              )}
            </span>
          );
        })}
      </>
    );
  },
  (prev, next) =>
    prev.row === next.row &&
    prev.shown === next.shown &&
    prev.props.table === next.props.table &&
    prev.props.context === next.props.context &&
    prev.props.onOpen === next.props.onOpen,
);

export const others = (props: Pick<ViewProps, "table" | "view">) =>
  viewColumns(props.table, props.view.config).filter((def) => def.id !== props.table.titlePropId);

/** Estimated item heights (px) before DOM measurement, matching files.css defaults. */
const LIST_ITEM_HEIGHT = 56;
const GALLERY_CARD_HEIGHT = 108;
const GALLERY_LARGE_CARD_HEIGHT = 180;
const GROUP_HEAD_HEIGHT = 36;
const LIST_OVERSCAN = 6;
const GALLERY_OVERSCAN = 4;
/** Mirrors `.bases__gallery`: `repeat(auto-fill, minmax(14rem, 1fr))` with `gap: var(--vr-space-3)` (0.75rem). */
const GALLERY_MIN_CARD_REM = 14;
const GALLERY_GAP_REM = 0.75;
const DEFAULT_REM_PX = 16;

function rootFontPx(): number {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") return DEFAULT_REM_PX;
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : DEFAULT_REM_PX;
}

function galleryMetrics(element: HTMLElement | null): { minCard: number; gap: number } {
  const rem = rootFontPx();
  const minCard = GALLERY_MIN_CARD_REM * rem;
  let gap = GALLERY_GAP_REM * rem;
  if (element !== null && typeof getComputedStyle === "function") {
    const parsed = Number.parseFloat(getComputedStyle(element).columnGap);
    if (Number.isFinite(parsed) && parsed >= 0) gap = parsed;
  }
  return { minCard, gap };
}

function galleryColumnsForWidth(width: number, minCard: number, gap: number): number {
  if (width <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (minCard + gap)));
}

type ItemSlot =
  | { kind: "head"; key: string; groupIndex: number; group: Group }
  | { kind: "row"; key: string; groupIndex: number; group: Group; rows: BaseRow[] };

type GroupMeta = {
  group: Group;
  headSlot: number;
  firstRowSlot: number;
  lastRowSlot: number;
  endSlot: number;
};

/** List and gallery: the same rows as items or cards, one section per group when there are groups. */
function Items({
  props,
  layout,
  className,
  itemClass,
  shown,
}: {
  props: ViewProps;
  layout: "list" | "gallery";
  className: string;
  itemClass: string;
  shown: readonly BasePropDef[];
}) {
  const t = useMessages("files");
  const { def: grouped, groups } = useGroups(props);
  const containerRef = useRef<HTMLDivElement>(null);
  const [virtual, setVirtual] = useState(() => (scroller()?.clientHeight ?? 0) > 0);
  const [margin, setMargin] = useState(0);
  const [galleryLayout, setGalleryLayout] = useState(() => {
    const { minCard, gap } = galleryMetrics(null);
    if (layout !== "gallery") return { cols: 1, gap: 0 };
    return { cols: galleryColumnsForWidth(scroller()?.clientWidth ?? 0, minCard, gap), gap };
  });

  useLayoutEffect(() => {
    const box = scroller();
    const hasHeight = (box?.clientHeight ?? 0) > 0;
    if (hasHeight !== virtual) setVirtual(hasHeight);
    if (layout !== "gallery") return;
    const node = containerRef.current;
    const update = () => {
      const list = node?.querySelector<HTMLElement>(".bases__gallery") ?? null;
      const width = node?.clientWidth || list?.clientWidth || box?.clientWidth || 0;
      const { minCard, gap } = galleryMetrics(list);
      const cols = galleryColumnsForWidth(width, minCard, gap);
      setGalleryLayout((prev) => (prev.cols === cols && prev.gap === gap ? prev : { cols, gap }));
    };
    update();
    const observer =
      node !== null && typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(node as Element);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [layout, virtual]);

  const cols = layout === "gallery" ? galleryLayout.cols : 1;
  const gap = layout === "gallery" ? galleryLayout.gap : 0;
  const rowEstimate =
    layout === "gallery"
      ? props.view.config.cardSize === "large"
        ? GALLERY_LARGE_CARD_HEIGHT
        : GALLERY_CARD_HEIGHT
      : LIST_ITEM_HEIGHT;

  const { slots, groupMeta } = useMemo(() => {
    const slots: ItemSlot[] = [];
    const groupMeta: GroupMeta[] = [];
    if (grouped === undefined) {
      const single = groups[0] ?? {
        key: null,
        label: "",
        rows: props.rows,
        total: props.rows.length,
        color: undefined,
        newProps: undefined,
      };
      for (let i = 0; i < props.rows.length; i += cols) {
        const chunk = props.rows.slice(i, i + cols);
        slots.push({
          kind: "row",
          key: cols === 1 ? (chunk[0]?.id ?? `r:${i}`) : `r:${chunk[0]?.id ?? i}`,
          groupIndex: 0,
          group: single,
          rows: chunk,
        });
      }
      return { slots, groupMeta };
    }
    for (const [groupIndex, group] of groups.entries()) {
      const gid = groupId(group);
      const headSlot = slots.length;
      slots.push({ kind: "head", key: `head:${gid}`, groupIndex, group });
      const firstRowSlot = slots.length;
      for (let i = 0; i < group.rows.length; i += cols) {
        const chunk = group.rows.slice(i, i + cols);
        slots.push({
          kind: "row",
          key: cols === 1 ? (chunk[0]?.id ?? `${gid}:${i}`) : `${gid}:${chunk[0]?.id ?? i}`,
          groupIndex,
          group,
          rows: chunk,
        });
      }
      const lastRowSlot = slots.length - 1;
      groupMeta.push({
        group,
        headSlot,
        firstRowSlot,
        lastRowSlot,
        endSlot: Math.max(headSlot, lastRowSlot),
      });
    }
    return { slots, groupMeta };
  }, [grouped, groups, props.rows, cols]);

  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    enabled: virtual,
    count: slots.length,
    getScrollElement: scroller,
    getItemKey: (index) => slots[index]?.key ?? index,
    estimateSize: (index) => (slots[index]?.kind === "head" ? GROUP_HEAD_HEIGHT : rowEstimate),
    gap,
    overscan: layout === "gallery" ? GALLERY_OVERSCAN : LIST_OVERSCAN,
    scrollMargin: margin,
  });

  useLayoutEffect(() => {
    const [box, top] = [scroller(), containerRef.current];
    if (!virtual || box === null || top === null) return;
    const boxRect = box.getBoundingClientRect();
    const topRect = top.getBoundingClientRect();
    // Without a measurable viewport box (e.g. Happy DOM tests that mock only clientHeight), keep margin at 0.
    if (boxRect.height === 0 && topRect.top === 0 && boxRect.top === 0) return;
    const next = topRect.top - boxRect.top + box.scrollTop;
    if (Math.abs(next - margin) >= 1) setMargin(next);
  });

  const prevCols = useRef(cols);
  useLayoutEffect(() => {
    if (virtual && layout === "gallery" && prevCols.current !== cols) {
      prevCols.current = cols;
      virtualizer.measure();
    }
  }, [cols, layout, virtual, virtualizer]);

  // Full DOM mount fallback when the scroller has no measurable height (e.g. Happy DOM).
  if (!virtual) {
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
        <div ref={containerRef}>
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
        </div>
      );
    }
    return (
      <div ref={containerRef}>
        {groups.map((group) => (
          <section key={groupId(group)} className="bases__group" aria-label={group.label}>
            <GroupHead group={group} onNewRow={props.onNewRow} />
            {items(group.rows, group.label)}
          </section>
        ))}
      </div>
    );
  }

  const measure = virtualizer.measureElement;
  const virtualItems = virtualizer.getVirtualItems();
  const cache = virtualizer.measurementsCache;
  const startOf = (index: number) => cache[index]?.start ?? 0;
  const endOf = (index: number) => cache[index]?.end ?? 0;
  const listStyle = (topPad: number, bottomPad: number): CSSProperties | undefined => {
    const style: CSSProperties = {};
    if (topPad > 0) style.paddingTop = topPad;
    if (bottomPad > 0) style.paddingBottom = bottomPad;
    if (layout === "gallery") style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    return Object.keys(style).length > 0 ? style : undefined;
  };
  const renderRowSlot = (slotIndex: number, rows: BaseRow[]) =>
    rows.map((row, colIndex) => (
      <li
        key={row.id}
        ref={colIndex === 0 ? measure : undefined}
        data-index={colIndex === 0 ? slotIndex : undefined}
        className={itemClass}
      >
        <Card props={props} row={row} shown={shown} />
      </li>
    ));

  if (grouped === undefined) {
    const first = virtualItems[0];
    const last = virtualItems[virtualItems.length - 1];
    const topPad =
      first !== undefined && first.index > 0 ? Math.max(0, startOf(first.index) - startOf(0)) : 0;
    const bottomPad =
      last !== undefined && last.index < slots.length - 1
        ? Math.max(0, endOf(slots.length - 1) - endOf(last.index))
        : 0;
    return (
      <div ref={containerRef}>
        <ul className={className} aria-label={props.name} style={listStyle(topPad, bottomPad)}>
          {virtualItems.flatMap((item) => {
            const slot = slots[item.index];
            return slot !== undefined && slot.kind === "row" ? renderRowSlot(item.index, slot.rows) : [];
          })}
        </ul>
        <Button
          size="sm"
          variant="ghost"
          className="bases__new"
          icon={<Icon icon={Plus} />}
          onClick={() => props.onNewRow()}
        >
          {t("row.new")}
        </Button>
      </div>
    );
  }

  type MountedSection = {
    meta: GroupMeta;
    headMounted: boolean;
    rowItems: number[];
  };
  const sections: MountedSection[] = [];
  for (const item of virtualItems) {
    const slot = slots[item.index];
    if (slot === undefined) continue;
    const meta = groupMeta[slot.groupIndex];
    if (meta === undefined) continue;
    let section = sections[sections.length - 1];
    if (section?.meta !== meta) {
      section = { meta, headMounted: false, rowItems: [] };
      sections.push(section);
    }
    if (slot.kind === "head") section.headMounted = true;
    else section.rowItems.push(item.index);
  }

  const firstSec = sections[0];
  const lastSec = sections[sections.length - 1];
  const outerTopGap =
    firstSec !== undefined && firstSec.meta.headSlot > 0
      ? Math.max(0, startOf(firstSec.meta.headSlot) - startOf(0))
      : 0;
  const coveredThrough =
    lastSec === undefined ? -1 : lastSec.rowItems.length > 0 ? lastSec.meta.endSlot : lastSec.meta.headSlot;
  const outerBottomGap =
    coveredThrough >= 0 && coveredThrough < slots.length - 1
      ? Math.max(0, endOf(slots.length - 1) - endOf(coveredThrough))
      : slots.length > 0 && sections.length === 0
        ? virtualizer.getTotalSize()
        : 0;

  return (
    <div ref={containerRef}>
      {outerTopGap > 0 && <div aria-hidden="true" style={{ height: outerTopGap }} />}
      {sections.map(({ meta, headMounted, rowItems }) => {
        const hasRows = meta.lastRowSlot >= meta.firstRowSlot;
        const headGap =
          !headMounted && hasRows ? Math.max(0, startOf(meta.firstRowSlot) - startOf(meta.headSlot)) : 0;
        const firstRowIdx = rowItems[0];
        const lastRowIdx = rowItems[rowItems.length - 1];
        const ulTopPad =
          firstRowIdx !== undefined && firstRowIdx > meta.firstRowSlot
            ? Math.max(0, startOf(firstRowIdx) - startOf(meta.firstRowSlot))
            : 0;
        const ulBottomPad =
          lastRowIdx !== undefined && lastRowIdx < meta.lastRowSlot
            ? Math.max(0, endOf(meta.lastRowSlot) - endOf(lastRowIdx))
            : 0;
        return (
          <section key={groupId(meta.group)} className="bases__group" aria-label={meta.group.label}>
            {headMounted ? (
              <div ref={measure} data-index={meta.headSlot}>
                <GroupHead group={meta.group} onNewRow={props.onNewRow} />
              </div>
            ) : (
              headGap > 0 && <div aria-hidden="true" style={{ height: headGap }} />
            )}
            {(rowItems.length > 0 || !hasRows) && (
              <ul
                className={className}
                aria-label={meta.group.label}
                style={listStyle(ulTopPad, ulBottomPad)}
              >
                {rowItems.flatMap((slotIndex) => {
                  const slot = slots[slotIndex];
                  return slot !== undefined && slot.kind === "row" ? renderRowSlot(slotIndex, slot.rows) : [];
                })}
              </ul>
            )}
          </section>
        );
      })}
      {outerBottomGap > 0 && <div aria-hidden="true" style={{ height: outerBottomGap }} />}
    </div>
  );
}

export const ListView = memo(function ListView(props: ViewProps) {
  const { table, view } = props;
  const shown = useMemo(() => others({ table, view }).slice(0, 4), [table, view]);
  return <Items props={props} layout="list" className="bases__items" itemClass="bases__item" shown={shown} />;
});

export const GalleryView = memo(function GalleryView(props: ViewProps) {
  const { table, view } = props;
  const limit = view.config.cardSize === "large" ? 6 : 2;
  const shown = useMemo(() => others({ table, view }).slice(0, limit), [table, view, limit]);
  return (
    <Items props={props} layout="gallery" className="bases__gallery" itemClass="bases__card" shown={shown} />
  );
});
