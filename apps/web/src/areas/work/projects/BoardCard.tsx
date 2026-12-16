// Human-first Kanban card for ProjectBoardView: #number + title opening TaskPeek, priority mark/label
// (omitting none; medium = Normal), due date with overdue highlight when open, human assignee avatar
// and name, structured colored work tags, subtask/checklist counters, and subtle blocked badge.
// Zero technical AI/USD/tool-log controls.
import { useDraggable } from "@dnd-kit/react";
import type { Issue, ProjectStatus, ProjectTone, WorkTag } from "@vanr/contract";
import { Avatar, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@vanr/ui";
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  CheckSquare,
  Ellipsis,
  GripVertical,
  ListTree,
  Lock,
} from "lucide-react";
import { type KeyboardEvent, memo, useMemo } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { isBlocked } from "../issues/filter.ts";
import { type Actors, isClosed, PriorityMark, useColumnName } from "../issues/shared.tsx";
import { type AssignablePerson, statusTone } from "./TaskInlineCells.tsx";

export type CardProgress = {
  readonly done: number;
  readonly total: number;
};

export type BoardCardProps = {
  readonly issue: Issue;
  readonly currentStatusId: string;
  readonly statuses: readonly ProjectStatus[];
  readonly actors: Actors;
  readonly assignablePeople: readonly AssignablePerson[];
  readonly workTags: readonly WorkTag[];
  readonly todayIso: string;
  readonly subtasks?: CardProgress;
  readonly checklist?: CardProgress;
  readonly canMove: boolean;
  readonly allowReorder: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly held: boolean;
  readonly dragType: string;
  readonly helpId: string;
  readonly onOpen: (issueNumber: number) => void;
  readonly onToggleHold: (issueId: string) => void;
  readonly onKeyStep: (issueId: string, event: KeyboardEvent) => void;
  readonly onLeaveHold: (issueId: string) => void;
  readonly onMoveToStatus: (issue: Issue, statusId: string) => void;
  readonly onStepPosition: (issue: Issue, delta: -1 | 1) => void;
};

function formatCardDate(iso: string, locale: string): string {
  const day = iso.slice(0, 10);
  const parsed = new Date(`${day}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return day;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(parsed);
}

export const BoardCard = memo(function BoardCard({
  issue,
  currentStatusId,
  statuses,
  actors,
  assignablePeople,
  workTags,
  todayIso,
  subtasks,
  checklist,
  canMove,
  allowReorder,
  canMoveUp,
  canMoveDown,
  held,
  dragType,
  helpId,
  onOpen,
  onToggleHold,
  onKeyStep,
  onLeaveHold,
  onMoveToStatus,
  onStepPosition,
}: BoardCardProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const columnName = useColumnName();

  const archived = (issue.archivedAt ?? null) !== null;
  const movable = canMove && !archived;
  const { ref } = useDraggable({ id: issue.id, type: dragType, disabled: !movable });

  const toneByLower = useMemo(() => {
    const map = new Map<string, ProjectTone>();
    for (const tag of workTags) {
      const key = tag.name.toLowerCase();
      if (!map.has(key) || tag.projectId !== null) map.set(key, tag.color);
    }
    return map;
  }, [workTags]);

  const dueIso = issue.dueDate ? issue.dueDate.slice(0, 10) : null;
  const dueFormatted = dueIso !== null ? formatCardDate(dueIso, locale) : null;
  const overdue = dueIso !== null && dueIso < todayIso && !isClosed(issue.status);

  const assigneeName = useMemo(() => {
    if (issue.assignee?.type !== "person") return null;
    const personId = issue.assignee.id;
    const known = assignablePeople.find((person) => person.id === personId);
    return known?.name ?? actors.name(issue.assignee);
  }, [actors, assignablePeople, issue.assignee]);

  const blocked = isBlocked(issue);
  const otherStatuses = useMemo(
    () => statuses.filter((status) => status.id !== currentStatusId),
    [currentStatusId, statuses],
  );
  const showMenu = movable && (otherStatuses.length > 0 || (allowReorder && (canMoveUp || canMoveDown)));

  const hasSubtasks = subtasks !== undefined && subtasks.total > 0;
  const hasChecklist = checklist !== undefined && checklist.total > 0;
  const hasFooter = dueFormatted !== null || hasSubtasks || hasChecklist || blocked || assigneeName !== null;

  return (
    <li
      ref={ref}
      className="project-board-card"
      data-card={issue.id}
      data-testid={`board-card-${issue.number}`}
      data-movable={movable ? "true" : undefined}
      data-held={held ? "true" : undefined}
      data-archived={archived ? "true" : undefined}
    >
      <div className="project-board-card__top">
        <span className="project-board-card__number">#{issue.number}</span>
        {issue.priority !== "none" && (
          <span className="project-board-card__priority">
            <PriorityMark priority={issue.priority} />
            <span>{t(`priority.${issue.priority}`)}</span>
          </span>
        )}
        {archived && <span className="project-list__archived-badge">{t("project.archived")}</span>}
        {movable && (
          <div className="project-board-card__tools">
            <button
              type="button"
              className="project-board-card__tool"
              data-grip=""
              aria-label={t("board.grab", { number: issue.number })}
              aria-describedby={helpId}
              aria-pressed={held}
              onClick={(event) => {
                if (event.detail === 0) onToggleHold(issue.id);
              }}
              onKeyDown={(event) => onKeyStep(issue.id, event)}
              onBlur={() => onLeaveHold(issue.id)}
            >
              <GripVertical size={14} aria-hidden="true" />
            </button>
            {showMenu && (
              <Menu>
                <MenuTrigger asChild>
                  <button
                    type="button"
                    className="project-board-card__tool"
                    data-no-drag=""
                    aria-label={t("project.board.cardActions", { number: issue.number })}
                  >
                    <Ellipsis size={14} aria-hidden="true" />
                  </button>
                </MenuTrigger>
                <MenuContent align="end">
                  {otherStatuses.length > 0 && (
                    <>
                      <MenuLabel>{t("project.board.moveToStatus")}</MenuLabel>
                      {otherStatuses.map((status) => (
                        <MenuItem key={status.id} onSelect={() => onMoveToStatus(issue, status.id)}>
                          <span
                            className="project-tone-dot"
                            data-tone={statusTone(status)}
                            aria-hidden="true"
                          />{" "}
                          {columnName(status)}
                        </MenuItem>
                      ))}
                    </>
                  )}
                  {allowReorder && (canMoveUp || canMoveDown) && (
                    <>
                      {otherStatuses.length > 0 && <MenuSeparator />}
                      <MenuLabel>{t("project.board.reorder")}</MenuLabel>
                      <MenuItem
                        icon={<ArrowUp size={14} />}
                        disabled={!canMoveUp}
                        onSelect={() => onStepPosition(issue, -1)}
                      >
                        {t("project.board.moveUp")}
                      </MenuItem>
                      <MenuItem
                        icon={<ArrowDown size={14} />}
                        disabled={!canMoveDown}
                        onSelect={() => onStepPosition(issue, 1)}
                      >
                        {t("project.board.moveDown")}
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            )}
          </div>
        )}
      </div>

      <button type="button" className="project-board-card__title" onClick={() => onOpen(issue.number)}>
        {issue.title}
      </button>

      {issue.labels.length > 0 && (
        <div className="project-board-card__tags">
          {issue.labels.map((label) => (
            <span
              key={label}
              className="work-tag-chip"
              data-tone={toneByLower.get(label.toLowerCase()) ?? "ink"}
            >
              {label}
            </span>
          ))}
        </div>
      )}

      {hasFooter && (
        <div className="project-board-card__meta">
          {dueFormatted !== null && (
            <span
              className="project-board-card__due"
              data-overdue={overdue ? "true" : undefined}
              title={
                overdue
                  ? t("project.board.overdue", { date: dueFormatted })
                  : t("project.board.dueOn", { date: dueFormatted })
              }
            >
              <Calendar size={12} aria-hidden="true" />
              <span aria-hidden="true">{dueFormatted}</span>
              <span className="vr-visually-hidden">
                {overdue
                  ? t("project.board.overdue", { date: dueFormatted })
                  : t("project.board.dueOn", { date: dueFormatted })}
              </span>
            </span>
          )}
          {hasSubtasks && (
            <span
              className="project-board-card__stat"
              title={t("board.subCount", { done: subtasks.done, count: subtasks.total })}
            >
              <ListTree size={12} aria-hidden="true" />
              <span aria-hidden="true">
                {subtasks.done}/{subtasks.total}
              </span>
              <span className="vr-visually-hidden">
                {t("board.subCount", { done: subtasks.done, count: subtasks.total })}
              </span>
            </span>
          )}
          {hasChecklist && (
            <span
              className="project-board-card__stat"
              title={t("project.board.checklistCount", {
                done: checklist.done,
                total: checklist.total,
              })}
            >
              <CheckSquare size={12} aria-hidden="true" />
              <span aria-hidden="true">
                {checklist.done}/{checklist.total}
              </span>
              <span className="vr-visually-hidden">
                {t("project.board.checklistCount", {
                  done: checklist.done,
                  total: checklist.total,
                })}
              </span>
            </span>
          )}
          {blocked && (
            <span className="project-board-card__blocked">
              <Lock size={12} aria-hidden="true" />
              <span>{t("board.blocked")}</span>
            </span>
          )}
          {assigneeName !== null && (
            <span className="project-board-card__assignee">
              <Avatar name={assigneeName} size="sm" />
              <span className="project-board-card__assignee-name">{assigneeName}</span>
            </span>
          )}
        </div>
      )}
    </li>
  );
});
