// A board: one column per group, and cards that change column and place. A card is dragged with the
// pointer, or picked up from its grip with the keyboard and moved with the arrows; its own list also
// sends it to a column. A view without a sort keeps the order the cards are left in; with one, the sort
// says where a card goes in its column, and only the column changes.
import { Accessibility, Feedback, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider, type DragMoveEvent, useDraggable, useDroppable } from "@dnd-kit/react";
import type { BasePropDef } from "@vanr/contract";
import { Button, Icon } from "@vanr/ui";
import { GripVertical, Plus } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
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

function Column({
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
}

function BoardCard({
  id,
  type,
  fixed,
  held,
  children,
}: {
  id: string;
  type: string;
  fixed: boolean;
  held: boolean;
  children: ReactNode;
}) {
  const { ref } = useDraggable({ id, type, disabled: fixed });
  return (
    <li
      ref={ref}
      className="bases__card"
      data-card={id}
      data-movable={fixed ? undefined : ""}
      data-held={held ? "" : undefined}
    >
      {children}
    </li>
  );
}

export default function BoardView(props: ViewProps) {
  const t = useMessages("files");
  const { def, groups, every } = useGroups(props);
  if (def === undefined) return <p className="page__muted">{t("board.needsGroup")}</p>;
  return <Board {...props} def={def} groups={groups} every={every} />;
}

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
  const groups = within
    ? unordered.map((group) => ({ ...group, rows: group.rows.toSorted(byPosition) }))
    : unordered;
  const saved: Places = groups.map((group) => group.rows.map((row) => row.id));
  // Where the cards are while one is being moved, by the pointer or by the keyboard.
  const columns = groups.map(columnId).join("\n");
  const [moved, setMoved] = useState<{ columns: string; places: Places } | null>(null);
  const setMoving = (places: Places | null) => setMoved(places && { columns, places });
  const [held, setHeld] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  // Columns that came, went or changed order while a card moved make its places another board's: the saved
  // ones show.
  const places = moved?.columns === columns ? moved.places : saved;
  const rows = new Map(props.rows.map((row) => [row.id, row]));
  if (held !== null && !rows.has(held)) {
    setHeld(null);
    setMoving(null);
  }
  const shown = others(props)
    .filter((each) => each.id !== def.id)
    .slice(0, 3);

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

  // ---------- Pointer ----------

  // The place under the pointer: a column that takes the card, and how many of its other cards have their
  // middle above. Anywhere else there is none, and the card is where it was.
  const under = (id: string, { x, y }: { x: number; y: number }) => {
    const hit = document.elementsFromPoint(x, y).find((each) => each.parentElement === board.current);
    const column = hit === undefined ? -1 : [...(board.current?.children ?? [])].indexOf(hit);
    const home = saved.findIndex((ids) => ids.includes(id));
    if (column < 0 || (column !== home && !across) || (column === home && !within)) return saved;
    const above = (places[column] ?? []).filter((each) => {
      if (each === id) return false;
      const box = board.current?.querySelector(`[data-card="${CSS.escape(each)}"]`)?.getBoundingClientRect();
      return box !== undefined && box.top + box.height / 2 < y;
    });
    return placeCard(places, id, column, above.length);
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
    const title = nameOf(id);
    return (
      <BoardCard
        key={id}
        id={id}
        type={across ? ANY_COLUMN : columnId(group)}
        fixed={!across && !within}
        held={held === id}
      >
        <Card props={props} row={row} shown={shown} />
        {(across || within) && (
          <button
            type="button"
            className="bases__grip"
            data-grip=""
            aria-label={t("board.grip", { title })}
            aria-describedby={help}
            aria-pressed={held === id}
            // Only the keyboard (and what acts for it) picks a card up here; the pointer drags it.
            onClick={(event) => event.detail === 0 && toggle(id)}
            onKeyDown={(event) => step(id, event)}
            onBlur={() => leave(id)}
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
                props.onMove(row, { props: { [def.id]: value } });
            }}
          >
            {every.map((each) => (
              <option key={each.key ?? "none"} value={each.key ?? ""}>
                {each.label}
              </option>
            ))}
          </select>
        )}
      </BoardCard>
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
        onDragStart={() => setMoving(saved)}
        onDragMove={({ operation, to }) => void follow(operation, to ?? operation.position.current)}
        onDragOver={({ operation }) => void follow(operation, operation.position.current)}
        onDragEnd={({ operation, canceled }) => {
          const last = canceled ? null : follow(operation, operation.position.current);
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
