// Project timeline view: horizontal date axis with Week/Month zoom, Previous/Today/Next
// navigation, vertical Today marker, startDate..dueDate bars clipped safely to the visible window
// and colored by custom status tone, accessible reschedule popover (shift -1/+1 day + start/due
// inputs validating startDate <= dueDate), unscheduled tray with 1-click scheduling, and
// fail-closed write guards with 403/404 cache invalidation.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { Issue, IssuePatch, IssuePriority, ProjectStatus, ProjectTone } from "@vanr/contract";
import { Button, Callout, EmptyState, Input, Popover, PopoverContent, PopoverTrigger } from "@vanr/ui";
import { CalendarPlus, CalendarRange, ChevronLeft, ChevronRight } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { isClosed, PriorityMark, useColumnName, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { addDays, dayKey, fromLocalInput, startOfDay, startOfWeek, weekDays } from "../time.ts";
import type { ProjectSortBy, ProjectViewProps } from "./ProjectShell.tsx";
import { type PatchIssueFn, statusTone } from "./TaskInlineCells.tsx";

const DAY_MS = 86_400_000;
const WORKSPACE_ISSUE_LIMIT = 1_000;

export type TimelineZoom = "week" | "month";

type BarKind = "range" | "startOnly" | "dueOnly";

export type TimelinePlacement =
  | {
      readonly inWindow: true;
      readonly kind: BarKind;
      readonly spanStart: string;
      readonly spanEnd: string;
      readonly clampedStart: number;
      readonly clampedEnd: number;
      readonly clippedLeft: boolean;
      readonly clippedRight: boolean;
      readonly leftPct: number;
      readonly widthPct: number;
    }
  | {
      readonly inWindow: false;
      readonly overflow: "before" | "after";
      readonly kind: BarKind;
      readonly spanStart: string;
      readonly spanEnd: string;
    };

const PRIORITY_RANK: Record<IssuePriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

function isoDateOf(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return fromLocalInput(trimmed) !== undefined ? trimmed : null;
}

function isoToUtcDay(iso: string): number {
  const parts = iso.split("-").map(Number);
  return Math.floor(Date.UTC(parts[0] ?? 0, (parts[1] ?? 1) - 1, parts[2] ?? 1) / DAY_MS);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  return isoToUtcDay(toIso) - isoToUtcDay(fromIso);
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const parsed = fromLocalInput(iso);
  if (parsed === undefined) return iso;
  return dayKey(addDays(parsed, deltaDays));
}

function windowDaysFor(zoom: TimelineZoom, anchor: Date): Date[] {
  if (zoom === "week") {
    return weekDays(startOfWeek(anchor));
  }
  const year = anchor.getFullYear();
  const month = anchor.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  return Array.from({ length: daysInMonth }, (_, offset) => new Date(year, month, offset + 1));
}

function stepAnchor(zoom: TimelineZoom, anchor: Date, direction: -1 | 1): Date {
  if (zoom === "week") {
    return addDays(startOfDay(anchor), direction * 7);
  }
  return new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1);
}

export function computeTimelinePlacement(
  startIso: string | null,
  dueIso: string | null,
  windowStartIso: string,
  totalDays: number,
): TimelinePlacement | null {
  if (startIso === null && dueIso === null) return null;
  let spanStart: string;
  let spanEnd: string;
  let kind: BarKind;

  if (startIso !== null && dueIso !== null) {
    kind = "range";
    if (startIso <= dueIso) {
      spanStart = startIso;
      spanEnd = dueIso;
    } else {
      // Defensive clamp if legacy server data has inverted dates.
      spanStart = dueIso;
      spanEnd = startIso;
    }
  } else if (startIso !== null) {
    kind = "startOnly";
    spanStart = startIso;
    spanEnd = startIso;
  } else {
    kind = "dueOnly";
    spanStart = dueIso as string;
    spanEnd = dueIso as string;
  }

  const rawStart = diffIsoDays(windowStartIso, spanStart);
  const rawEnd = diffIsoDays(windowStartIso, spanEnd);

  if (rawEnd < 0) {
    return { inWindow: false, overflow: "before", kind, spanStart, spanEnd };
  }
  if (rawStart >= totalDays) {
    return { inWindow: false, overflow: "after", kind, spanStart, spanEnd };
  }

  const clampedStart = Math.max(0, rawStart);
  const clampedEnd = Math.min(totalDays - 1, rawEnd);
  const clippedLeft = rawStart < 0;
  const clippedRight = rawEnd >= totalDays;
  const leftPct = (clampedStart / totalDays) * 100;
  const widthPct = ((clampedEnd - clampedStart + 1) / totalDays) * 100;

  return {
    inWindow: true,
    kind,
    spanStart,
    spanEnd,
    clampedStart,
    clampedEnd,
    clippedLeft,
    clippedRight,
    leftPct,
    widthPct,
  };
}

function resolveStatus(issue: Issue, statuses: readonly ProjectStatus[]): ProjectStatus | undefined {
  return (
    statuses.find((status) => status.id === issue.columnId) ??
    statuses.find((status) => status.stage === issue.status) ??
    statuses[0]
  );
}

function compareScheduled(
  a: { issue: Issue; spanStart: string; spanEnd: string },
  b: { issue: Issue; spanStart: string; spanEnd: string },
  sortBy: ProjectSortBy,
): number {
  switch (sortBy) {
    case "priority":
      return (
        PRIORITY_RANK[b.issue.priority] - PRIORITY_RANK[a.issue.priority] ||
        a.spanStart.localeCompare(b.spanStart) ||
        a.issue.boardPosition - b.issue.boardPosition ||
        a.issue.number - b.issue.number
      );
    case "dueDate": {
      const ad = isoDateOf(a.issue.dueDate);
      const bd = isoDateOf(b.issue.dueDate);
      if (ad !== null && bd !== null && ad !== bd) return ad.localeCompare(bd);
      if (ad !== null && bd === null) return -1;
      if (ad === null && bd !== null) return 1;
      return a.spanStart.localeCompare(b.spanStart) || a.issue.number - b.issue.number;
    }
    case "updatedAt":
      return b.issue.updatedAt.localeCompare(a.issue.updatedAt) || b.issue.number - a.issue.number;
    case "title":
      return a.issue.title.localeCompare(b.issue.title) || a.issue.number - b.issue.number;
    default:
      return (
        a.spanStart.localeCompare(b.spanStart) ||
        a.spanEnd.localeCompare(b.spanEnd) ||
        a.issue.boardPosition - b.issue.boardPosition ||
        a.issue.number - b.issue.number
      );
  }
}

function compareUnscheduled(a: Issue, b: Issue, sortBy: ProjectSortBy): number {
  switch (sortBy) {
    case "priority":
      return (
        PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
        a.boardPosition - b.boardPosition ||
        b.number - a.number
      );
    case "updatedAt":
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
    case "title":
      return a.title.localeCompare(b.title) || a.number - b.number;
    default:
      return a.boardPosition - b.boardPosition || b.number - a.number;
  }
}

function formatShortIso(iso: string, locale: string): string {
  const parsed = fromLocalInput(iso);
  if (parsed === undefined) return iso;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(parsed);
}

export function ProjectTimelineView({
  workspaceId,
  project,
  statuses,
  issues,
  allProjectIssues,
  issuesLoading,
  issuesError,
  issuesSyncSeq,
  issuesVariantSyncSeq,
  issuesStaleFetching,
  issuesTruncation,
  onRetryIssues,
  state,
  onOpenTask,
  canEdit,
}: ProjectViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const clock = useClock();
  const columnName = useColumnName();
  const outcome = useOutcome();
  const queryClient = useQueryClient();
  const client = useVanrClient();

  const [zoom, setZoom] = useState<TimelineZoom>("week");
  const [anchor, setAnchor] = useState<Date>(() => startOfDay(new Date(clock.now())));
  const [schedulingIds, setSchedulingIds] = useState<ReadonlySet<string>>(() => new Set());

  // Local confirmed overlay (same S2 contract as ProjectListView): never calls setQueriesData
  // on listIssues, preserving listIssues error states while keeping mutations responsive.
  const [confirmedIssues, setConfirmedIssues] = useState<
    ReadonlyMap<string, { issue: Issue; confirmedAfterSeq: number }>
  >(() => new Map());
  const latestSyncSeqRef = useRef(0);
  latestSyncSeqRef.current = Math.max(latestSyncSeqRef.current, issuesSyncSeq, issuesVariantSyncSeq);
  const issuePatchQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const [syncLockSeq, setSyncLockSeq] = useState<number | null>(null);

  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setConfirmedIssues(new Map());
      setSyncLockSeq(null);
      setSchedulingIds(new Set());
    }
  }, [project.id]);

  useEffect(() => {
    if (issuesError !== null) {
      setSyncLockSeq((current) => current ?? issuesVariantSyncSeq);
    } else if (syncLockSeq !== null && issuesVariantSyncSeq > syncLockSeq) {
      setSyncLockSeq(null);
    }
  }, [issuesError, issuesVariantSyncSeq, syncLockSeq]);

  const resolveIssue = useCallback(
    (issue: Issue): Issue => {
      const entry = confirmedIssues.get(issue.id);
      if (entry === undefined) return issue;
      return issuesVariantSyncSeq <= entry.confirmedAfterSeq ? entry.issue : issue;
    },
    [confirmedIssues, issuesVariantSyncSeq],
  );

  const effectiveIssues = useMemo(
    () => (confirmedIssues.size === 0 ? issues : issues.map(resolveIssue)),
    [confirmedIssues.size, issues, resolveIssue],
  );

  const updateIssue = useApiMutation("updateIssue", {
    onSuccess: (updated) => {
      const confirmedAfterSeq = latestSyncSeqRef.current;
      setConfirmedIssues((current) => {
        const next = new Map(current);
        next.set(updated.id, { issue: updated, confirmedAfterSeq });
        return next;
      });
      queryClient.setQueryData(
        queryKey(client, "getIssueBySeq", { workspaceId, issueSeq: String(updated.number) }),
        updated,
      );
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listIssues", args: { workspaceId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "getProject", args: { workspaceId, projectId: project.id } }),
      });
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "getIssueBySeq", args: { workspaceId } }),
      });
    },
    onError: (error) => {
      if (isApiError(error) && (error.status === 403 || error.status === 404)) {
        void queryClient.invalidateQueries({
          queryKey: prefixKey(client, { method: "getProject", args: { workspaceId, projectId: project.id } }),
        });
        void queryClient.invalidateQueries({
          queryKey: prefixKey(client, {
            method: "listProjectMembers",
            args: { workspaceId, projectId: project.id },
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: prefixKey(client, { method: "listIssues", args: { workspaceId } }),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKey(client, "getMe"),
        });
      }
    },
  });

  const syncLocked = issuesError !== null || syncLockSeq !== null || issuesStaleFetching;
  const effectiveCanEdit = canEdit && !syncLocked;
  const effectiveCanEditRef = useRef(effectiveCanEdit);
  effectiveCanEditRef.current = effectiveCanEdit;

  const patchIssue: PatchIssueFn = useCallback(
    (issueId: string, body: IssuePatch) => {
      if (!effectiveCanEditRef.current) {
        return Promise.reject(new Error("Project timeline is read-only"));
      }
      const prev = issuePatchQueuesRef.current.get(issueId) ?? Promise.resolve();
      const task = prev.catch(() => {}).then(() => updateIssue.mutateAsync({ workspaceId, issueId, body }));
      const tail = task.then(
        () => {},
        () => {},
      );
      issuePatchQueuesRef.current.set(issueId, tail);
      void tail.finally(() => {
        if (issuePatchQueuesRef.current.get(issueId) === tail) {
          issuePatchQueuesRef.current.delete(issueId);
        }
      });
      return task;
    },
    [updateIssue, workspaceId],
  );

  const todayDate = startOfDay(new Date(clock.now()));
  const todayIso = dayKey(todayDate);

  const days = useMemo(() => windowDaysFor(zoom, anchor), [anchor, zoom]);
  const windowStartIso = dayKey(days[0] ?? todayDate);
  const windowEndIso = dayKey(days[days.length - 1] ?? todayDate);
  const todayIndex = useMemo(() => days.findIndex((day) => dayKey(day) === todayIso), [days, todayIso]);
  const todayInWindow = todayIndex >= 0;
  const targetScheduleIso = todayInWindow ? todayIso : windowStartIso;

  const rangeLabel = useMemo(() => {
    if (zoom === "month") {
      return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(anchor);
    }
    const first = days[0];
    const last = days[days.length - 1];
    if (first === undefined || last === undefined) return "";
    const short = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
    const shortWithYear = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    return t("week.range", { from: short.format(first), to: shortWithYear.format(last) });
  }, [anchor, days, locale, t, zoom]);

  const { scheduledRows, unscheduledIssues } = useMemo(() => {
    const scheduled: Array<{
      issue: Issue;
      startIso: string | null;
      dueIso: string | null;
      spanStart: string;
      spanEnd: string;
      placement: TimelinePlacement;
      overdue: boolean;
      status: ProjectStatus | undefined;
      tone: ProjectTone;
    }> = [];
    const unscheduled: Issue[] = [];

    for (const issue of effectiveIssues) {
      const startIso = isoDateOf(issue.startDate);
      const dueIso = isoDateOf(issue.dueDate);
      const placement = computeTimelinePlacement(startIso, dueIso, windowStartIso, days.length);
      if (placement === null) {
        unscheduled.push(issue);
        continue;
      }
      const status = resolveStatus(issue, statuses);
      const tone: ProjectTone = status !== undefined ? statusTone(status) : "ink";
      const overdue = !isClosed(issue.status) && dueIso !== null && dueIso < todayIso;
      scheduled.push({
        issue,
        startIso,
        dueIso,
        spanStart: placement.spanStart,
        spanEnd: placement.spanEnd,
        placement,
        overdue,
        status,
        tone,
      });
    }

    scheduled.sort((a, b) => compareScheduled(a, b, state.sortBy));
    unscheduled.sort((a, b) => compareUnscheduled(a, b, state.sortBy));
    return { scheduledRows: scheduled, unscheduledIssues: unscheduled };
  }, [days.length, effectiveIssues, state.sortBy, statuses, todayIso, windowStartIso]);

  const handleQuickSchedule = async (issue: Issue) => {
    if (!effectiveCanEdit || (issue.archivedAt ?? null) !== null || schedulingIds.has(issue.id)) return;
    setSchedulingIds((current) => new Set(current).add(issue.id));
    try {
      await patchIssue(issue.id, { startDate: targetScheduleIso, dueDate: targetScheduleIso });
      outcome.done(t("project.timeline.scheduledDone"));
    } catch (error) {
      outcome.failed(error);
    } finally {
      setSchedulingIds((current) => {
        if (!current.has(issue.id)) return current;
        const next = new Set(current);
        next.delete(issue.id);
        return next;
      });
    }
  };

  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: zoom === "week" ? "short" : "narrow" }),
    [locale, zoom],
  );

  const axisColumnsStyle = useMemo(
    () => ({ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }),
    [days.length],
  );

  const targetScheduleLabel = formatShortIso(targetScheduleIso, locale);

  return (
    <div className="project-timeline">
      {issuesTruncation !== null && (
        <Callout tone="warning" title={t("project.tasks.truncated.title")}>
          {issuesTruncation === "limit"
            ? t("project.tasks.truncated.body", { limit: WORKSPACE_ISSUE_LIMIT })
            : t("project.tasks.incomplete.body")}
        </Callout>
      )}

      {issuesError !== null && allProjectIssues.length > 0 && (
        <PartError title={t("project.tasks.failed")} error={issuesError} onRetry={onRetryIssues} />
      )}

      {issuesLoading ? (
        <PartLoading />
      ) : issuesError !== null && allProjectIssues.length === 0 ? (
        <PartError title={t("project.tasks.failed")} error={issuesError} onRetry={onRetryIssues} />
      ) : allProjectIssues.length === 0 ? (
        issuesTruncation !== null ? null : (
          <EmptyState title={t("project.tasks.empty.title")} description={t("project.timeline.empty.body")} />
        )
      ) : effectiveIssues.length === 0 ? (
        <EmptyState title={t("tracker.none.title")} description={t("tracker.none.body")} />
      ) : (
        <>
          <div className="project-timeline__controls">
            <nav className="project-timeline__nav" aria-label={t("project.timeline.nav")}>
              <Button
                size="sm"
                variant="ghost"
                icon={<ChevronLeft size={16} />}
                aria-label={
                  zoom === "week" ? t("project.timeline.previousWeek") : t("project.timeline.previousMonth")
                }
                onClick={() => setAnchor((current) => stepAnchor(zoom, current, -1))}
              />
              <Button size="sm" variant="quiet" onClick={() => setAnchor(startOfDay(new Date(clock.now())))}>
                {t("project.timeline.today")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<ChevronRight size={16} />}
                aria-label={
                  zoom === "week" ? t("project.timeline.nextWeek") : t("project.timeline.nextMonth")
                }
                onClick={() => setAnchor((current) => stepAnchor(zoom, current, 1))}
              />
              <p className="project-timeline__range" aria-live="polite">
                {rangeLabel}
              </p>
            </nav>

            <div className="project-timeline__controls-end">
              {!canEdit && (
                <span className="project-timeline__readonly-badge">{t("project.list.readOnly")}</span>
              )}
              <fieldset className="project-timeline__zoom" aria-label={t("project.timeline.zoom")}>
                <Button
                  size="sm"
                  variant={zoom === "week" ? "secondary" : "ghost"}
                  aria-pressed={zoom === "week"}
                  onClick={() => setZoom("week")}
                >
                  {t("project.timeline.zoom.week")}
                </Button>
                <Button
                  size="sm"
                  variant={zoom === "month" ? "secondary" : "ghost"}
                  aria-pressed={zoom === "month"}
                  onClick={() => setZoom("month")}
                >
                  {t("project.timeline.zoom.month")}
                </Button>
              </fieldset>
            </div>
          </div>

          <section
            className="project-timeline__board"
            aria-label={t("project.timeline.label")}
            data-window-start={windowStartIso}
            data-window-end={windowEndIso}
          >
            <div className="project-timeline__scroll">
              <div className="project-timeline__grid" data-zoom={zoom}>
                <div className="project-timeline__header">
                  <div className="project-timeline__corner">
                    <span>{t("project.list.colTask")}</span>
                    <span className="project-timeline__count">{scheduledRows.length}</span>
                  </div>
                  <ol className="project-timeline__axis" style={axisColumnsStyle}>
                    {days.map((day) => {
                      const iso = dayKey(day);
                      const isToday = iso === todayIso;
                      const isWeekend = day.getDay() === 0 || day.getDay() === 6;
                      return (
                        <li
                          key={iso}
                          className="project-timeline__day-head"
                          data-date={iso}
                          data-today={isToday ? "true" : undefined}
                          data-weekend={isWeekend ? "true" : undefined}
                        >
                          <span className="project-timeline__weekday">{weekdayFormatter.format(day)}</span>
                          <span className="project-timeline__day-num">{day.getDate()}</span>
                        </li>
                      );
                    })}
                  </ol>
                </div>

                <div className="project-timeline__body">
                  {todayInWindow && (
                    <div className="project-timeline__today-overlay">
                      <div aria-hidden="true" />
                      <div className="project-timeline__today-track">
                        <div
                          className="project-timeline__today-line"
                          data-today-marker="true"
                          data-date={todayIso}
                          role="img"
                          aria-label={t("project.timeline.todayMarker")}
                          style={{ left: `${((todayIndex + 0.5) / days.length) * 100}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {scheduledRows.length === 0 ? (
                    <div className="project-timeline__empty-grid">
                      <p className="project-timeline__empty-note">{t("project.timeline.noScheduled")}</p>
                    </div>
                  ) : (
                    <ul className="project-timeline__rows" aria-label={t("project.timeline.scheduled")}>
                      {scheduledRows.map(({ issue, startIso, dueIso, placement, overdue, status, tone }) => {
                        const archived = (issue.archivedAt ?? null) !== null;
                        const statusLabel =
                          status !== undefined ? columnName(status) : t(`stage.${issue.status}`);
                        const dateSummary =
                          startIso !== null && dueIso !== null
                            ? startIso === dueIso
                              ? formatShortIso(startIso, locale)
                              : t("project.timeline.rangeDates", {
                                  start: formatShortIso(startIso, locale),
                                  due: formatShortIso(dueIso, locale),
                                })
                            : startIso !== null
                              ? t("project.timeline.startOnlyDate", {
                                  date: formatShortIso(startIso, locale),
                                })
                              : t("project.timeline.dueOnlyDate", {
                                  date: formatShortIso(dueIso as string, locale),
                                });

                        const barAriaLabel = overdue
                          ? t("project.timeline.barLabelOverdue", {
                              number: issue.number,
                              title: issue.title,
                              status: statusLabel,
                              dates: dateSummary,
                            })
                          : t("project.timeline.barLabel", {
                              number: issue.number,
                              title: issue.title,
                              status: statusLabel,
                              dates: dateSummary,
                            });

                        return (
                          <li
                            key={issue.id}
                            className="project-timeline__row"
                            data-archived={archived ? "true" : undefined}
                          >
                            <div className="project-timeline__task">
                              <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                              <div className="project-timeline__task-main">
                                <div className="project-timeline__task-line">
                                  <PriorityMark priority={issue.priority} />
                                  <button
                                    type="button"
                                    className="project-timeline__title-btn"
                                    onClick={() => onOpenTask(issue.number)}
                                  >
                                    #{issue.number} {issue.title}
                                  </button>
                                </div>
                                <div className="project-timeline__meta-line">
                                  <span>{dateSummary}</span>
                                  {overdue && (
                                    <span className="project-timeline__overdue-badge">
                                      {t("project.timeline.overdue")}
                                    </span>
                                  )}
                                  {archived && (
                                    <span className="project-list__archived-badge">
                                      {t("project.archived")}
                                    </span>
                                  )}
                                </div>
                              </div>
                              {effectiveCanEdit && !archived && (
                                <TaskReschedulePopover
                                  issue={issue}
                                  startIso={startIso}
                                  dueIso={dueIso}
                                  editable={effectiveCanEdit && !archived}
                                  onPatch={patchIssue}
                                />
                              )}
                            </div>

                            <div className="project-timeline__track">
                              <div
                                className="project-timeline__grid-cells"
                                style={axisColumnsStyle}
                                aria-hidden="true"
                              >
                                {days.map((day) => {
                                  const iso = dayKey(day);
                                  const isToday = iso === todayIso;
                                  const isWeekend = day.getDay() === 0 || day.getDay() === 6;
                                  return (
                                    <div
                                      key={iso}
                                      className="project-timeline__grid-cell"
                                      data-today={isToday ? "true" : undefined}
                                      data-weekend={isWeekend ? "true" : undefined}
                                    />
                                  );
                                })}
                              </div>

                              {placement.inWindow ? (
                                <button
                                  type="button"
                                  className="project-timeline__bar"
                                  data-issue-number={issue.number}
                                  data-tone={tone}
                                  data-bar-kind={placement.kind}
                                  data-clipped-left={placement.clippedLeft ? "true" : undefined}
                                  data-clipped-right={placement.clippedRight ? "true" : undefined}
                                  data-overdue={overdue ? "true" : undefined}
                                  data-archived={archived ? "true" : undefined}
                                  aria-label={barAriaLabel}
                                  style={{
                                    left: `${placement.leftPct}%`,
                                    width: `${placement.widthPct}%`,
                                  }}
                                  onClick={() => onOpenTask(issue.number)}
                                >
                                  {placement.clippedLeft && (
                                    <ChevronLeft
                                      size={12}
                                      aria-hidden="true"
                                      className="project-timeline__bar-edge"
                                    />
                                  )}
                                  <span className="project-timeline__bar-label">
                                    #{issue.number} {issue.title}
                                  </span>
                                  {placement.clippedRight && (
                                    <ChevronRight
                                      size={12}
                                      aria-hidden="true"
                                      className="project-timeline__bar-edge"
                                    />
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="project-timeline__jump"
                                  data-out-of-range={placement.overflow}
                                  aria-label={t("project.timeline.jumpTo", {
                                    number: issue.number,
                                    date: formatShortIso(placement.spanStart, locale),
                                  })}
                                  onClick={() => {
                                    const target = fromLocalInput(placement.spanStart);
                                    if (target !== undefined) setAnchor(startOfDay(target));
                                  }}
                                >
                                  {placement.overflow === "before" && (
                                    <ChevronLeft size={12} aria-hidden="true" />
                                  )}
                                  <span>{formatShortIso(placement.spanStart, locale)}</span>
                                  {placement.overflow === "after" && (
                                    <ChevronRight size={12} aria-hidden="true" />
                                  )}
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          </section>

          <section className="project-timeline__unscheduled" aria-label={t("project.timeline.unscheduled")}>
            <div className="project-timeline__unscheduled-head">
              <h2 className="project-timeline__unscheduled-title">{t("project.timeline.unscheduled")}</h2>
              <span className="project-timeline__count">{unscheduledIssues.length}</span>
            </div>

            {unscheduledIssues.length === 0 ? (
              <p className="project-timeline__unscheduled-empty">{t("project.timeline.unscheduledEmpty")}</p>
            ) : (
              <ul
                className="project-timeline__unscheduled-list"
                aria-label={t("project.timeline.unscheduled")}
              >
                {unscheduledIssues.map((issue) => {
                  const archived = (issue.archivedAt ?? null) !== null;
                  const status = resolveStatus(issue, statuses);
                  const tone: ProjectTone = status !== undefined ? statusTone(status) : "ink";
                  const statusLabel = status !== undefined ? columnName(status) : t(`stage.${issue.status}`);
                  const scheduling = schedulingIds.has(issue.id);

                  return (
                    <li key={issue.id} className="project-timeline__unscheduled-item">
                      <div className="project-timeline__unscheduled-main">
                        <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                        <PriorityMark priority={issue.priority} />
                        <button
                          type="button"
                          className="project-timeline__title-btn"
                          onClick={() => onOpenTask(issue.number)}
                        >
                          #{issue.number} {issue.title}
                        </button>
                        {archived && (
                          <span className="project-list__archived-badge">{t("project.archived")}</span>
                        )}
                        <span className="project-timeline__unscheduled-status">{statusLabel}</span>
                      </div>

                      {effectiveCanEdit && !archived && (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<CalendarPlus size={14} />}
                          disabled={scheduling}
                          loading={scheduling}
                          aria-label={t("project.timeline.scheduleOf", {
                            number: issue.number,
                            date: targetScheduleLabel,
                          })}
                          onClick={() => void handleQuickSchedule(issue)}
                        >
                          {todayInWindow
                            ? t("project.timeline.scheduleToday")
                            : t("project.timeline.scheduleInWindow")}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function TaskReschedulePopover({
  issue,
  startIso,
  dueIso,
  editable,
  onPatch,
}: {
  issue: Issue;
  startIso: string | null;
  dueIso: string | null;
  editable: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const startInputId = useId();
  const dueInputId = useId();
  const [open, setOpen] = useState(false);
  const [draftStart, setDraftStart] = useState(startIso ?? "");
  const [draftDue, setDraftDue] = useState(dueIso ?? "");
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!editable) setOpen(false);
  }, [editable]);

  useEffect(() => {
    if (!open) {
      setDraftStart(startIso ?? "");
      setDraftDue(dueIso ?? "");
      setRangeError(null);
    }
  }, [dueIso, open, startIso]);

  const handleOpenChange = (next: boolean) => {
    if (next && !editable) return;
    if (next) {
      setDraftStart(startIso ?? "");
      setDraftDue(dueIso ?? "");
      setRangeError(null);
    }
    setOpen(next);
  };

  const commitPatch = async (body: IssuePatch, closeAfter: boolean) => {
    if (!editable || pending) return;
    setPending(true);
    try {
      const updated = await onPatch(issue.id, body);
      setDraftStart(isoDateOf(updated.startDate) ?? "");
      setDraftDue(isoDateOf(updated.dueDate) ?? "");
      setRangeError(null);
      outcome.done(t("project.timeline.datesUpdated"));
      if (closeAfter) setOpen(false);
    } catch (error) {
      outcome.failed(error);
    } finally {
      setPending(false);
    }
  };

  const handleShift = (deltaDays: -1 | 1) => {
    const body: IssuePatch = {};
    if (startIso !== null) body.startDate = shiftIsoDate(startIso, deltaDays);
    if (dueIso !== null) body.dueDate = shiftIsoDate(dueIso, deltaDays);
    if (body.startDate === undefined && body.dueDate === undefined) return;
    void commitPatch(body, false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const nextStart = draftStart.trim() === "" ? null : draftStart.trim();
    const nextDue = draftDue.trim() === "" ? null : draftDue.trim();
    if (nextStart !== null && nextDue !== null && nextStart > nextDue) {
      setRangeError(t("issue.dateRangeInvalid"));
      return;
    }
    setRangeError(null);
    if (nextStart === startIso && nextDue === dueIso) {
      setOpen(false);
      return;
    }
    void commitPatch({ startDate: nextStart, dueDate: nextDue }, true);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          icon={<CalendarRange size={14} />}
          aria-label={t("project.timeline.rescheduleOf", { number: issue.number })}
          disabled={!editable}
        />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={t("project.timeline.reschedulePanel", { number: issue.number, title: issue.title })}
      >
        <form className="project-timeline__reschedule" onSubmit={handleSubmit}>
          <p className="project-timeline__reschedule-title">
            #{issue.number} {issue.title}
          </p>

          <div className="project-timeline__shift-row">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={pending}
              aria-label={t("project.timeline.shiftBackOf", { number: issue.number })}
              onClick={() => handleShift(-1)}
            >
              {t("project.timeline.shiftBack")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={pending}
              aria-label={t("project.timeline.shiftForwardOf", { number: issue.number })}
              onClick={() => handleShift(1)}
            >
              {t("project.timeline.shiftForward")}
            </Button>
          </div>

          <div className="project-timeline__date-fields">
            <div className="project-timeline__date-field">
              <label htmlFor={startInputId}>{t("project.list.colStartDate")}</label>
              <Input
                id={startInputId}
                size="sm"
                type="date"
                aria-label={t("project.list.startDateOf", { number: issue.number })}
                aria-invalid={rangeError !== null}
                value={draftStart}
                disabled={pending}
                onChange={(event) => {
                  setDraftStart(event.target.value);
                  setRangeError(null);
                }}
              />
            </div>
            <div className="project-timeline__date-field">
              <label htmlFor={dueInputId}>{t("project.list.colDueDate")}</label>
              <Input
                id={dueInputId}
                size="sm"
                type="date"
                aria-label={t("project.list.dueDateOf", { number: issue.number })}
                aria-invalid={rangeError !== null}
                value={draftDue}
                disabled={pending}
                onChange={(event) => {
                  setDraftDue(event.target.value);
                  setRangeError(null);
                }}
              />
            </div>
          </div>

          {rangeError !== null && (
            <p className="project-timeline__date-error" role="alert">
              {rangeError}
            </p>
          )}

          <div className="project-timeline__reschedule-actions">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => void commitPatch({ startDate: null, dueDate: null }, true)}
            >
              {t("project.timeline.clearDates")}
            </Button>
            <Button type="submit" size="sm" variant="primary" disabled={pending} loading={pending}>
              {t("project.timeline.applyDates")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export default ProjectTimelineView;
