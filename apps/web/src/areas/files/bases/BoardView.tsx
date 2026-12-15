// A board: one column per group, and cards that change column and place. A card is dragged with the
// pointer, or picked up from its grip with the keyboard and moved with the arrows; its own list also
// sends it to a column. A view without a sort keeps the order the cards are left in; with one, the sort
// says where a card goes in its column, and only the column changes.
import { Accessibility, Feedback, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider, type DragMoveEvent, useDraggable, useDroppable } from "@dnd-kit/react";
import type { BasePropDef, BaseRow } from "@vanr/contract";
import { Button, Icon } from "@vanr/ui";
import { GripVertical, Plus } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMessages } from "../../../i18n/react.tsx";
import {
  type Arrow,
  byPosition,
  groupable,
  groupKeyOf,
  moveBetween,
  type Places,
  placeCard,
  rawCell,
  stepCard,
  titleOf,
  valueForGroup,
} from "./model.ts";
import { Card, type Group, groupId, others, useGroups, type ViewProps } from "./views.tsx";

const ARROWS: Readonly<Record<string, Arrow>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

// The whole card is dragged, also from its title: a click that doesn't move still opens the row. A touch
// waits a moment first, so a finger can scroll the board.
const SENSORS = [
  PointerSensor.configure({
    preventActivation: (event) =>
      event.target instanceof Element && event.target.closest("select, a") !== null,
    activationConstraints: (event) =>
      event.pointerType === "touch"
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })],
  }),
];

type Plugins = Exclude<ComponentProps<typeof DragDropProvider>["plugins"], undefined>;
// What is said and how a card is picked up from the keyboard are the board's own, in the person's
// language, and a card put down is simply where it was left.
const PLUGINS: Plugins = (defaults) =>
  defaults.flatMap((plugin) =>
    plugin === Accessibility
      ? []
      : [plugin === Feedback ? Feedback.configure({ dropAnimation: null }) : plugin],
  );

const columnId = (group: Group) => `column:${groupId(group)}`;
/** Cards of a group that can't be set by moving stay in their column. */
const ANY_COLUMN = "card";

type ColumnMidpoints = { mids: number[]; monotonic: boolean };
type MidpointCache = {
  places: Places;
  rows: readonly BaseRow[];
  draggedId: string;
  columns: Map<number, ColumnMidpoints>;
};

function countAbove(entry: ColumnMidpoints, y: number): number {
  const { mids, monotonic } = entry;
  if (!monotonic) {
    let count = 0;
    for (const mid of mids) if (mid < y) count += 1;
    return count;
  }
  let lo = 0;
  let hi = mids.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((mids[mid] as number) < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const Column = memo(function Column({
  id,
  accept,
  color,
  label,
  children,
}: {
  id: string;
  accept: string;
  color: string | undefined;
  label: string;
  children: ReactNode;
}) {
  const { ref } = useDroppable({ id, accept });
  return (
    <section ref={ref} className="bases__column" aria-label={label} data-color={color}>
      {children}
    </section>
  );
});

const BoardCard = memo(function BoardCard({
  id,
  row,
  group,
  every,
  def,
  cardProps,
  shown,
  across,
  within,
  held,
  help,
  onMove,
  onToggle,
  onStep,
  onLeave,
}: {
  id: string;
  row: BaseRow;
  group: Group;
  every: readonly Group[];
  def: BasePropDef;
  cardProps: Pick<ViewProps, "table" | "context" | "onOpen">;
  shown: readonly BasePropDef[];
  across: boolean;
  within: boolean;
  held: boolean;
  help: string;
  onMove: ViewProps["onMove"];
  onToggle: (id: string) => void;
  onStep: (id: string, event: KeyboardEvent) => void;
  onLeave: (id: string) => void;
}) {
  const t = useMessages("files");
  const fixed = !across && !within;
  const type = across ? ANY_COLUMN : columnId(group);
  const { ref } = useDraggable({ id, type, disabled: fixed });
  const title = titleOf(cardProps.table, row) || t("row.untitled");
  return (
    <li
      ref={ref}
      className="bases__card"
      data-card={id}
      data-movable={fixed ? undefined : ""}
      data-held={held ? "" : undefined}
    >
      <Card props={cardProps} row={row} shown={shown} />
      {(across || within) && (
        <button
          type="button"
          className="bases__grip"
          data-grip=""
          aria-label={t("board.grip", { title })}
          aria-describedby={help}
          aria-pressed={held}
          // Only the keyboard (and what acts for it) picks a card up here; the pointer drags it.
          onClick={(event) => event.detail === 0 && onToggle(id)}
          onKeyDown={(event) => onStep(id, event)}
          onBlur={() => onLeave(id)}
        >
          <Icon icon={GripVertical} size="sm" />
        </button>
      )}
      {across && (
        <select
          className="bases__select bases__card-move"
          aria-label={t("board.move", { title })}
          value={group.key ?? ""}
          onChange={(event) => {
            const key = event.target.value === "" ? null : event.target.value;
            const value = valueForGroup(def, key, rawCell(def, row));
            if (value !== undefined && groupKeyOf(def, row) !== key)
              onMove(row, { props: { [def.id]: value } });
          }}
        >
          {every.map((each) => (
            <option key={each.key ?? "none"} value={each.key ?? ""}>
              {each.label}
            </option>
          ))}
        </select>
      )}
    </li>
  );
});

export default memo(function BoardView(props: ViewProps) {
  const t = useMessages("files");
  const { def, groups, every } = useGroups(props);
  if (def === undefined) return <p className="page__muted">{t("board.needsGroup")}</p>;
  return <Board {...props} def={def} groups={groups} every={every} />;
});

function Board({
  def,
  groups: unordered,
  every,
  ...props
}: ViewProps & { def: BasePropDef; groups: Group[]; every: Group[] }) {
  const t = useMessages("files");
  const help = useId();
  const board = useRef<HTMLElement>(null);
  const across = groupable(def);
  const within = (props.view.config.sorts ?? []).length === 0;
  const groups = useMemo(
    () =>
      within ? unordered.map((group) => ({ ...group, rows: group.rows.toSorted(byPosition) })) : unordered,
    [within, unordered],
  );
  const saved = useMemo<Places>(() => groups.map((group) => group.rows.map((row) => row.id)), [groups]);
  const savedColumnById = useMemo(() => {
    const map = new Map<string, number>();
    for (const [col, ids] of saved.entries()) {
      for (const id of ids) map.set(id, col);
    }
    return map;
  }, [saved]);
  // Where the cards are while one is being moved, by the pointer or by the keyboard.
  const columns = useMemo(() => groups.map(columnId).join("\n"), [groups]);
  const [moved, setMoved] = useState<{ columns: string; places: Places } | null>(null);
  const setMoving = (places: Places | null) => setMoved(places && { columns, places });
  const [held, setHeld] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  // Columns that came, went or changed order while a card moved make its places another board's: the saved
  // ones show.
  const places = moved?.columns === columns ? moved.places : saved;
  const rows = useMemo(() => new Map(props.rows.map((row) => [row.id, row])), [props.rows]);
  if (held !== null && !rows.has(held)) {
    setHeld(null);
    setMoving(null);
  }
  const { table, view } = props;
  const shown = useMemo(
    () =>
      others({ table, view })
        .filter((each) => each.id !== def.id)
        .slice(0, 3),
    [table, view, def.id],
  );
  const cardProps = useMemo(
    () => ({ table: props.table, context: props.context, onOpen: props.onOpen }),
    [props.table, props.context, props.onOpen],
  );

  const nameOf = (id: string) => {
    const row = rows.get(id);
    return (row === undefined ? "" : titleOf(props.table, row)) || t("row.untitled");
  };
  const where = (at: Places, id: string) => {
    const column = at.findIndex((ids) => ids.includes(id));
    const ids = at[column] ?? [];
    return {
      title: nameOf(id),
      group: groups[column]?.label ?? "",
      n: ids.indexOf(id) + 1,
      total: ids.length,
    };
  };

  const putDown = (id: string, at: Places) => {
    const row = rows.get(id);
    const column = at.findIndex((ids) => ids.includes(id));
    const group = groups[column];
    const from = saved.findIndex((ids) => ids.includes(id));
    const ids = at[column] ?? [];
    const index = ids.indexOf(id);
    const crossed = column !== from;
    if (row === undefined || group === undefined || (!crossed && (!within || saved[from]?.[index] === id)))
      return setMoving(null);
    props.onMove(row, {
      ...(crossed && { props: { [def.id]: valueForGroup(def, group.key, rawCell(def, row)) } }),
      ...(within && moveBetween(rows.get(ids[index - 1] ?? ""), rows.get(ids[index + 1] ?? ""))),
    });
    // The saved order reaches the screen in a timer of its own: the moved one holds until then.
    setTimeout(() => setMoving(null));
  };

  // ---------- Keyboard ----------

  // A card that changes column is a new element, so the focus goes after it.
  const grip = useRef<string | null>(null);
  const gripOf = (id: string) =>
    board.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(id)}"] [data-grip]`) ?? null;
  useLayoutEffect(() => {
    if (grip.current !== null && document.activeElement === document.body) gripOf(grip.current)?.focus();
  });
  const putBack = (id: string) => {
    setHeld(null);
    setMoving(null);
    setSaid(t("board.putBack", { title: nameOf(id) }));
  };
  const toggle = (id: string) => {
    grip.current = id;
    if (held === id) {
      setHeld(null);
      setSaid(t(within ? "board.dropped" : "board.droppedSorted", where(places, id)));
      putDown(id, places);
    } else {
      setHeld(id);
      setMoving(saved);
      setSaid(t(within ? "board.held" : "board.heldSorted", where(saved, id)));
    }
  };
  const step = (id: string, event: KeyboardEvent) => {
    if (held !== id) return;
    const arrow = ARROWS[event.key];
    if (event.key === "Escape") putBack(id);
    else if (arrow !== undefined) {
      const next = stepCard(places, id, arrow, { across, within });
      setMoving(next);
      setSaid(t(within ? "board.at" : "board.atSorted", where(next, id)));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  // Leaving a card that is being held puts it back: nothing is saved that was not put down.
  const leave = (id: string) => {
    setTimeout(() => {
      if (grip.current !== id || !document.hasFocus() || document.activeElement === gripOf(id)) return;
      grip.current = null;
      if (held === id) putBack(id);
    });
  };
  const keyboardActions = useRef({ toggle, step, leave });
  useLayoutEffect(() => {
    keyboardActions.current = { toggle, step, leave };
  });
  const onToggle = useCallback((id: string) => keyboardActions.current.toggle(id), []);
  const onStep = useCallback(
    (id: string, event: KeyboardEvent) => keyboardActions.current.step(id, event),
    [],
  );
  const onLeave = useCallback((id: string) => keyboardActions.current.leave(id), []);

  // ---------- Pointer ----------

  const midpointCache = useRef<MidpointCache | null>(null);
  useLayoutEffect(() => {
    if (midpointCache.current?.places !== places || midpointCache.current?.rows !== props.rows) {
      midpointCache.current = null;
    }
  }, [places, props.rows]);
  useEffect(() => {
    const invalidate = () => {
      midpointCache.current = null;
    };
    const boardEl = board.current;
    const contentEl = document.getElementById("content");
    window.addEventListener("scroll", invalidate, { capture: true, passive: true });
    document.addEventListener("scroll", invalidate, { capture: true, passive: true });
    window.addEventListener("resize", invalidate, { passive: true });
    boardEl?.addEventListener("scroll", invalidate, { passive: true });
    contentEl?.addEventListener("scroll", invalidate, { passive: true });
    const observer =
      boardEl !== null && typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidate) : null;
    observer?.observe(boardEl as Element);
    return () => {
      window.removeEventListener("scroll", invalidate, { capture: true });
      document.removeEventListener("scroll", invalidate, { capture: true });
      window.removeEventListener("resize", invalidate);
      boardEl?.removeEventListener("scroll", invalidate);
      contentEl?.removeEventListener("scroll", invalidate);
      observer?.disconnect();
    };
  }, []);

  // The place under the pointer: a column that takes the card, and how many of its other cards have their
  // middle above. Anywhere else there is none, and the card is where it was.
  const under = (id: string, { x, y }: { x: number; y: number }) => {
    const boardEl = board.current;
    const hit = document.elementsFromPoint(x, y).find((each) => each.parentElement === boardEl);
    let column = -1;
    if (hit !== undefined && boardEl !== null) {
      const { children } = boardEl;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i] === hit) {
          column = i;
          break;
        }
      }
    }
    const home = savedColumnById.get(id) ?? -1;
    if (column < 0 || (column !== home && !across) || (column === home && !within)) return saved;
    let cache = midpointCache.current;
    if (cache === null || cache.places !== places || cache.rows !== props.rows || cache.draggedId !== id) {
      cache = { places, rows: props.rows, draggedId: id, columns: new Map() };
      midpointCache.current = cache;
    }
    let entry = cache.columns.get(column);
    if (entry === undefined) {
      const colEl = boardEl?.children[column];
      const byId = new Map<string, HTMLElement>();
      if (colEl !== undefined) {
        for (const el of colEl.querySelectorAll<HTMLElement>("[data-card]")) {
          const cardId = el.dataset.card;
          if (cardId !== undefined) byId.set(cardId, el);
        }
      }
      const mids: number[] = [];
      let monotonic = true;
      for (const each of places[column] ?? []) {
        if (each === id) continue;
        const box = byId.get(each)?.getBoundingClientRect();
        if (box === undefined) continue;
        const mid = box.top + box.height / 2;
        if (mids.length > 0 && mid < (mids[mids.length - 1] as number)) monotonic = false;
        mids.push(mid);
      }
      entry = { mids, monotonic };
      cache.columns.set(column, entry);
    }
    return placeCard(places, id, column, countAbove(entry, y));
  };
  const follow = ({ source }: DragMoveEvent["operation"], at: { x: number; y: number }) => {
    if (typeof source?.id !== "string") return null;
    const next = under(source.id, at);
    if (next !== places) setMoving(next);
    return { id: source.id, next };
  };

  const card = (id: string, group: Group) => {
    const row = rows.get(id);
    if (row === undefined) return null;
    return (
      <BoardCard
        key={id}
        id={id}
        row={row}
        group={group}
        every={every}
        def={def}
        cardProps={cardProps}
        shown={shown}
        across={across}
        within={within}
        held={held === id}
        help={help}
        onMove={props.onMove}
        onToggle={onToggle}
        onStep={onStep}
        onLeave={onLeave}
      />
    );
  };

  return (
    <>
      {across && !within && <p className="page__muted">{t("board.sorted", { prop: def.name })}</p>}
      <p id={help} hidden>
        {t(within ? (across ? "board.help" : "board.helpWithin") : "board.helpSorted")}
      </p>
      <p className="vr-visually-hidden" role="status">
        {said}
      </p>
      <DragDropProvider
        sensors={SENSORS}
        plugins={PLUGINS}
        onDragStart={() => {
          midpointCache.current = null;
          setMoving(saved);
        }}
        onDragMove={({ operation, to }) => void follow(operation, to ?? operation.position.current)}
        onDragOver={({ operation }) => void follow(operation, operation.position.current)}
        onDragEnd={({ operation, canceled }) => {
          midpointCache.current = null;
          const last = canceled ? null : follow(operation, operation.position.current);
          midpointCache.current = null;
          if (last === null) setMoving(null);
          else putDown(last.id, last.next);
        }}
      >
        <section ref={board} className="bases__board" aria-label={props.name}>
          {groups.map((group, index) => (
            <Column
              key={columnId(group)}
              id={columnId(group)}
              accept={across ? ANY_COLUMN : columnId(group)}
              color={group.color}
              label={group.label}
            >
              <h3 className="bases__column-title">
                {group.label} <span className="files__meta">{places[index]?.length}</span>
              </h3>
              <ul className="bases__cards">{places[index]?.map((id) => card(id, group))}</ul>
              {across && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={Plus} />}
                  onClick={() => props.onNewRow(group.newProps)}
                >
                  {t("row.new")}
                </Button>
              )}
            </Column>
          ))}
        </section>
      </DragDropProvider>
    </>
  );
}
