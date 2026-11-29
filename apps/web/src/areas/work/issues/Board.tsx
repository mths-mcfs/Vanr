// The board: one column per board column, its cards in board order. A card moves by dragging it, or
// from the keyboard with its move button: Space picks it up, the arrows carry it across columns and
// up or down, Space drops it and Escape puts it back. Each step is announced. The card is drawn where
// it is going while it is carried, so what is seen is what will be saved. A card shows who owns it, the
// agent it is delegated to and that agent's session; a column can have an agent that takes every issue
// moved into it (an admin sets it).
import { useApiMutation } from "@vanr/client/react";
import type { Issue, IssueColumn } from "@vanr/contract";
import {
  Chip,
  Menu,
  MenuContent,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  StatusBadge,
} from "@vanr/ui";
import { Bot, GripVertical, Lock, PanelRight } from "lucide-react";
import { type DragEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { SESSION_STATUS, sessionOpen } from "./rules.ts";
import {
  type Actors,
  CriteriaMark,
  NOBODY,
  PriorityMark,
  positionBetween,
  StageDot,
  useColumnName,
  useConfigures,
  useOutcome,
} from "./shared.tsx";

/** A blocker still open blocks; a finished one doesn't. */
const blocked = (issue: Issue) =>
  issue.blockedBy.some((blocker) => blocker.status !== "done" && blocker.status !== "canceled");

/** The column's agent: shown to everyone, set by an admin among the agents they may talk to. */
function ColumnAgent({
  workspaceId,
  column,
  actors,
}: {
  workspaceId: string;
  column: IssueColumn;
  actors: Actors;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const admin = useConfigures(workspaceId);
  const columnName = useColumnName();
  const set = useApiMutation("updateIssueColumn", {
    invalidates: () => [{ method: "listIssueColumns", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  const name = column.agentId === null ? null : actors.name({ type: "agent", id: column.agentId });
  if (!admin)
    return name === null ? null : (
      <span className="work-lane__agent" title={t("board.columnAgent")}>
        <Bot size={14} aria-hidden="true" /> {name}
      </span>
    );
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="work-lane__agent work-lane__agent--button"
          aria-label={t("board.columnAgentOf", { column: columnName(column) })}
        >
          <Bot size={14} aria-hidden="true" /> {name ?? ""}
        </button>
      </MenuTrigger>
      <MenuContent>
        <MenuLabel>{t("board.columnAgent")}</MenuLabel>
        <MenuRadioGroup
          value={column.agentId ?? NOBODY}
          onValueChange={(value) =>
            set.mutate({
              workspaceId,
              issueColumnId: column.id,
              body: { agentId: value === NOBODY ? null : value },
            })
          }
        >
          <MenuRadioItem value={NOBODY}>{t("issue.noAgent")}</MenuRadioItem>
          {actors.reachable.map((agent) => (
            <MenuRadioItem key={agent.id} value={agent.id}>
              {agent.name}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** Where a card goes: its column and its position there. */
export type Move = { columnId: string; boardPosition: number };

/** A card being carried from the keyboard: the column and the slot it would drop into. */
type Carry = { issueId: string; column: number; slot: number; from: { column: number; slot: number } };

const byPosition = (a: Issue, b: Issue) => a.boardPosition - b.boardPosition || b.number - a.number;

/** The cards of each column, in order, without the one being carried. */
function lanes(columns: IssueColumn[], issues: Issue[], without?: string): Issue[][] {
  return columns.map((column) =>
    issues.filter((issue) => issue.columnId === column.id && issue.id !== without).sort(byPosition),
  );
}

/** The position that puts a card at `slot` among `cards` (which do not include it). */
function positionAt(cards: Issue[], slot: number): number {
  return positionBetween(cards[slot - 1]?.boardPosition, cards[slot]?.boardPosition);
}

export function Board({
  workspaceId,
  columns,
  issues,
  actors,
  selected,
  onSelect,
  onPeek,
  onMove,
}: {
  workspaceId: string;
  columns: IssueColumn[];
  issues: Issue[];
  actors: Actors;
  /** The card the keyboard selected (j/k). */
  selected: string | null;
  onSelect: (issueId: string) => void;
  onPeek: (issue: Issue) => void;
  onMove: (issue: Issue, to: Move) => void;
}) {
  const t = useMessages("work");
  const columnName = useColumnName();
  const hint = useId();
  const [carry, setCarry] = useState<Carry | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const board = useRef<HTMLDivElement>(null);

  const carried = carry === null ? undefined : issues.find((issue) => issue.id === carry.issueId);
  const rest = lanes(columns, issues, carried?.id);
  // A refresh can take a card out of the column while one is carried: the slot never passes its end, so the
  // place drawn and the place saved stay the same.
  const slotOf = (held: Pick<Carry, "column" | "slot">) =>
    Math.min(held.slot, rest[held.column]?.length ?? 0);
  // While carried, the card is drawn in the slot it would drop into.
  const drawn = rest.map((cards, index) =>
    carry !== null && carried !== undefined && carry.column === index
      ? [...cards.slice(0, slotOf(carry)), carried, ...cards.slice(slotOf(carry))]
      : cards,
  );

  // A card that changes column is drawn anew, so its button is a new element: focus follows it after each
  // keyboard step, whether it was carried, dropped or put back (a new object per step runs the effect again).
  const [focusOn, setFocusOn] = useState<{ issueId: string } | null>(null);
  useEffect(() => {
    if (focusOn === null) return;
    const button = board.current?.querySelector<HTMLButtonElement>(`[data-grab="${focusOn.issueId}"]`);
    if (button !== null && button !== undefined && document.activeElement !== button) button.focus();
  }, [focusOn]);

  /** What a step says: the card's column, and its place there counting itself. */
  const where = (issue: Issue, column: number, slot: number) => {
    const target = columns[column];
    const others = issues.filter((each) => each.columnId === target?.id && each.id !== issue.id);
    return {
      number: issue.number,
      column: target === undefined ? "" : columnName(target),
      position: slot + 1,
      total: others.length + 1,
    };
  };

  const keyDown = (issue: Issue, column: number, slot: number) => (event: KeyboardEvent) => {
    const key = event.key;
    if (carry === null || carry.issueId !== issue.id) {
      if (key !== " " && key !== "Enter") return;
      event.preventDefault();
      setCarry({ issueId: issue.id, column, slot, from: { column, slot } });
      setFocusOn({ issueId: issue.id });
      setSaid(t("board.picked", where(issue, column, slot)));
      return;
    }
    let next = { column: carry.column, slot: carry.slot };
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const to = carry.column + (key === "ArrowLeft" ? -1 : 1);
      if (to < 0 || to >= columns.length) return;
      next = { column: to, slot: Math.min(carry.slot, rest[to]?.length ?? 0) };
    } else if (key === "ArrowUp" || key === "ArrowDown") {
      const to = slotOf(carry) + (key === "ArrowUp" ? -1 : 1);
      if (to < 0 || to > (rest[carry.column]?.length ?? 0)) return;
      next = { column: carry.column, slot: to };
    } else if (key === " " || key === "Enter") {
      event.preventDefault();
      const slot = slotOf(carry);
      setCarry(null);
      setFocusOn({ issueId: issue.id });
      setSaid(t("board.dropped", where(issue, carry.column, slot)));
      const target = columns[carry.column];
      const moved = carry.column !== carry.from.column || slot !== carry.from.slot;
      if (target !== undefined && moved) {
        onMove(issue, { columnId: target.id, boardPosition: positionAt(rest[carry.column] ?? [], slot) });
      }
      return;
    } else if (key === "Escape") {
      event.preventDefault();
      setCarry(null);
      setFocusOn({ issueId: issue.id });
      const home = columns[carry.from.column];
      setSaid(
        t("board.cancelled", { number: issue.number, column: home === undefined ? "" : columnName(home) }),
      );
      return;
    } else return;
    event.preventDefault();
    setCarry({ ...carry, ...next });
    setFocusOn({ issueId: issue.id });
    setSaid(t("board.moving", where(issue, next.column, next.slot)));
  };

  /** The slot under the pointer: before the first card whose middle is below it. */
  const slotUnder = (event: DragEvent<HTMLElement>, cards: Issue[]): number => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-card]")].filter(
      (item) => item.dataset.card !== dragging,
    );
    const index = items.findIndex((item) => {
      const box = item.getBoundingClientRect();
      return event.clientY < box.top + box.height / 2;
    });
    return index < 0 ? cards.length : index;
  };

  const drop = (column: number) => (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const id = event.dataTransfer.getData("text/plain") || dragging;
    setDragging(null);
    const issue = issues.find((each) => each.id === id);
    const target = columns[column];
    if (issue === undefined || target === undefined) return;
    const cards = lanes(columns, issues, issue.id)[column] ?? [];
    onMove(issue, { columnId: target.id, boardPosition: positionAt(cards, slotUnder(event, cards)) });
  };

  return (
    <div className="work-board" ref={board}>
      <p id={hint} className="vr-visually-hidden">
        {t("board.grabHint")}
      </p>
      <p className="vr-visually-hidden" role="status" aria-live="assertive">
        {said}
      </p>
      {columns.map((column, index) => {
        const cards = drawn[index] ?? [];
        const name = columnName(column);
        return (
          <section
            key={column.id}
            className={`work-lane work-lane--${column.stage}`}
            aria-label={t("board.column", { name, count: cards.length })}
            onDragOver={(event) => {
              if (dragging !== null) event.preventDefault();
            }}
            onDrop={drop(index)}
          >
            <header className="work-lane__head">
              <StageDot stage={column.stage} />
              <h2 className="work-lane__name">{name}</h2>
              <ColumnAgent workspaceId={workspaceId} column={column} actors={actors} />
              <span className="work-lane__count" aria-hidden="true">
                {cards.length}
              </span>
            </header>
            {cards.length === 0 ? (
              <p className="work-lane__empty">{t("board.emptyColumn")}</p>
            ) : (
              <ol className="work-lane__cards">
                {cards.map((issue, slot) => {
                  const lifted = carry?.issueId === issue.id || dragging === issue.id;
                  const classes = [
                    "work-card",
                    lifted && "is-lifted",
                    selected === issue.id && "is-selected",
                  ];
                  return (
                    <li
                      key={issue.id}
                      data-card={issue.id}
                      data-issue={issue.id}
                      data-testid={`issue-${issue.number}`}
                      aria-current={selected === issue.id ? "true" : undefined}
                      className={classes.filter(Boolean).join(" ")}
                      onFocus={() => onSelect(issue.id)}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData("text/plain", issue.id);
                        event.dataTransfer.effectAllowed = "move";
                        setDragging(issue.id);
                      }}
                      onDragEnd={() => setDragging(null)}
                    >
                      <div className="work-card__top">
                        <span className="work-card__number">#{issue.number}</span>
                        <PriorityMark priority={issue.priority} />
                        <button
                          type="button"
                          className="work-card__grab"
                          data-grab={issue.id}
                          aria-label={t("board.grab", { number: issue.number })}
                          aria-describedby={hint}
                          aria-pressed={carry?.issueId === issue.id}
                          onKeyDown={keyDown(issue, index, slot)}
                          onBlur={() => {
                            if (carry?.issueId !== issue.id) return;
                            // Focus leaving the carried card (a click elsewhere) puts it back.
                            requestAnimationFrame(() => {
                              const still = board.current?.querySelector(`[data-grab="${issue.id}"]`);
                              if (still !== document.activeElement) setCarry(null);
                            });
                          }}
                        >
                          <GripVertical size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="work-card__grab"
                          aria-label={t("peek.button", { number: issue.number })}
                          onClick={() => onPeek(issue)}
                        >
                          <PanelRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                      <AppLink
                        className="work-card__title"
                        route="issue"
                        params={{ workspaceId, issueSeq: String(issue.number) }}
                        draggable={false}
                      >
                        {issue.title}
                      </AppLink>
                      <div className="work-card__foot">
                        <CriteriaMark criteria={issue.criteria} />
                        {issue.subIssues.length > 0 && (
                          <span className="page__muted">
                            {t("board.subCount", {
                              done: issue.subIssues.filter((sub) => sub.status === "done").length,
                              count: issue.subIssues.length,
                            })}
                          </span>
                        )}
                        {blocked(issue) && (
                          <Chip icon={<Lock size={12} aria-hidden="true" />}>{t("board.blocked")}</Chip>
                        )}
                        {issue.triage?.state === "pending" && <Chip>{t("triage.chip")}</Chip>}
                        {issue.assignee !== null && (
                          <span className="work-card__who">{actors.name(issue.assignee)}</span>
                        )}
                        {issue.delegate !== null && (
                          <span className="work-card__agent">
                            <Bot size={12} aria-hidden="true" /> {actors.name(issue.delegate)}
                          </span>
                        )}
                        {issue.session !== null && sessionOpen(issue.session.state) && (
                          <StatusBadge
                            status={SESSION_STATUS[issue.session.state]}
                            label={t(`session.state.${issue.session.state}`)}
                          />
                        )}
                        {issue.session === null && issue.work?.state === "blocked" && (
                          <Chip>{t("tracker.agentBlocked")}</Chip>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        );
      })}
    </div>
  );
}
