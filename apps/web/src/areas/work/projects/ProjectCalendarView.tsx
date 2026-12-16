// Project calendar view (loaded on demand by ProjectShell): monthly and weekly grid synchronized
// with ProjectShell's search, filters, archived toggle and TaskPeek. Distributes startDate..dueDate
// spans across visible days with start/continuation/end markers, supports clicking a day to create
// a dated task inline, accessible rescheduling (direct edit with startDate <= dueDate validation,
// duration-preserving shifts, and drag-to-day), a discreet undated tasks tray, and fail-closed
// write locking on !canEdit, listIssues sync errors, stale fetches, or 403/404 permission errors.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { Issue, IssuePatch, IssuePriority, ProjectStatus, ProjectTone } from "@vanr/contract";
import { Button, Callout, Field, Input, Popover, PopoverContent, PopoverTrigger } from "@vanr/ui";
import {
  CalendarClock,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Plus,
} from "lucide-react";
import { type DragEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { monthCells, stepOf } from "../calendar/layout.ts";
import { PriorityMark, TITLE_MAX, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { addDays, dayKey, fromLocalInput, startOfWeek, weekDays } from "../time.ts";
import type { ProjectViewProps } from "./ProjectShell.tsx";
import { statusTone } from "./TaskInlineCells.tsx";

type CalendarPatchIssueFn = (issueId: string, body: IssuePatch) => Promise<Issue | null>;

const WORKSPACE_ISSUE_LIMIT = 1_000;
const MONTH_CELL_LIMIT = 4;

type CalendarMode = "month" | "week";
type CalendarTaskSpan = "single" | "startOnly" | "start" | "middle" | "end";

type CalendarTaskEntry = {
  readonly issue: Issue;
  readonly dayIso: string;
  readonly span: CalendarTaskSpan;
  readonly startIso: string | null;
  readonly dueIso: string | null;
};

type DragPayload = {
  readonly issueId: string;
  readonly fromDayIso: string | null;
};

const PRIORITY_TONE: Record<Exclude<IssuePriority, "none">, ProjectTone> = {
  urgent: "rose",
  high: "amber",
  medium: "cobalt",
  low: "teal",
};

function isoDateOf(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
  return trimmed.slice(0, 10);
}

function parseUtcDayMs(iso: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (match === null) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function diffIsoDays(fromIso: string, toIso: string): number {
  const a = parseUtcDayMs(fromIso);
  const b = parseUtcDayMs(toIso);
  if (a === null || b === null) return 0;
  return Math.round((b - a) / 86_400_000);
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const parsed = fromLocalInput(iso);
  if (parsed === undefined) return iso;
  return dayKey(addDays(parsed, deltaDays));
}

function hasInvertedDates(issue: Pick<Issue, "startDate" | "dueDate">): boolean {
  const startIso = isoDateOf(issue.startDate);
  const dueIso = isoDateOf(issue.dueDate);
  return startIso !== null && dueIso !== null && startIso > dueIso;
}

function moveIssueDates(issue: Pick<Issue, "startDate" | "dueDate">, deltaDays: number): IssuePatch | null {
  const startIso = isoDateOf(issue.startDate);
  const dueIso = isoDateOf(issue.dueDate);
  if (startIso !== null && dueIso !== null) {
    if (startIso > dueIso) return null;
    return {
      startDate: shiftIsoDate(startIso, deltaDays),
      dueDate: shiftIsoDate(dueIso, deltaDays),
    };
  }
  if (dueIso !== null) return { dueDate: shiftIsoDate(dueIso, deltaDays) };
  if (startIso !== null) return { startDate: shiftIsoDate(startIso, deltaDays) };
  return null;
}

function isMultiDaySpan(span: CalendarTaskSpan): boolean {
  return span === "start" || span === "middle" || span === "end";
}

function compareEntries(a: CalendarTaskEntry, b: CalendarTaskEntry): number {
  const spanRank = (entry: CalendarTaskEntry) => (isMultiDaySpan(entry.span) ? 0 : 1);
  const rankDiff = spanRank(a) - spanRank(b);
  if (rankDiff !== 0) return rankDiff;
  const aStart = a.startIso ?? a.dueIso ?? "";
  const bStart = b.startIso ?? b.dueIso ?? "";
  if (aStart !== bStart) return aStart.localeCompare(bStart);
  const aDue = a.dueIso ?? a.startIso ?? "";
  const bDue = b.dueIso ?? b.startIso ?? "";
  if (aDue !== bDue) return aDue.localeCompare(bDue);
  return a.issue.boardPosition - b.issue.boardPosition || a.issue.number - b.issue.number;
}

function taskTone(
  issue: Issue,
  statusById: ReadonlyMap<string, ProjectStatus>,
  statuses: readonly ProjectStatus[],
): ProjectTone {
  const status =
    statusById.get(issue.columnId) ?? statuses.find((candidate) => candidate.stage === issue.status);
  if (status !== undefined && status.color !== null && status.color !== undefined) return status.color;
  if (issue.priority !== "none") return PRIORITY_TONE[issue.priority];
  return status !== undefined ? statusTone(status) : "ink";
}

export function ProjectCalendarView({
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
  onOpenTask,
  canEdit,
  hasActiveFilter,
}: ProjectViewProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const { locale } = useLocale();
  const clock = useClock();
  const outcome = useOutcome();
  const queryClient = useQueryClient();
  const client = useVanrClient();

  const [mode, setMode] = useState<CalendarMode>("month");
  const [anchor, setAnchor] = useState(() => new Date(clock.now()));
  const [creatingDayIso, setCreatingDayIso] = useState<string | null>(null);
  const [creatingTitle, setCreatingTitle] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [expandedDays, setExpandedDays] = useState<ReadonlySet<string>>(() => new Set());
  const [showUndated, setShowUndated] = useState(false);
  const [dragOverDay, setDragOverDay] = useState<string | null>(null);
  const dragRef = useRef<DragPayload | null>(null);

  // S2: keep confirmed PATCH responses in a local overlay without calling setQueriesData on
  // listIssues (which would wipe listIssues's error state) and block concurrent/locked PATCHes per issue.
  const [confirmedIssues, setConfirmedIssues] = useState<
    ReadonlyMap<string, { issue: Issue; confirmedAfterSeq: number }>
  >(() => new Map());
  const latestSyncSeqRef = useRef(0);
  latestSyncSeqRef.current = Math.max(latestSyncSeqRef.current, issuesSyncSeq, issuesVariantSyncSeq);
  const pendingIssueIdsRef = useRef<Set<string>>(new Set());
  const [pendingIssueIds, setPendingIssueIds] = useState<ReadonlySet<string>>(() => new Set());
  const [syncLockSeq, setSyncLockSeq] = useState<number | null>(null);
  const [authLockSeq, setAuthLockSeq] = useState<number | null>(null);
  const authLockedRef = useRef(false);

  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setConfirmedIssues(new Map());
      pendingIssueIdsRef.current.clear();
      setPendingIssueIds(new Set());
      setSyncLockSeq(null);
      authLockedRef.current = false;
      setAuthLockSeq(null);
      setCreatingDayIso(null);
      setCreatingTitle("");
      setExpandedDays(new Set());
      setShowUndated(false);
    }
  }, [project.id]);

  // Engage sync lock on listIssues error and clear only after a fresh successful fetch completes.
  useEffect(() => {
    if (issuesError !== null) {
      setSyncLockSeq((current) => current ?? issuesVariantSyncSeq);
    } else if (syncLockSeq !== null && issuesVariantSyncSeq > syncLockSeq) {
      setSyncLockSeq(null);
    }
  }, [issuesError, issuesVariantSyncSeq, syncLockSeq]);

  // Clear auth lock only after permission and issue queries resolve cleanly again.
  useEffect(() => {
    if (
      authLockSeq !== null &&
      canEdit &&
      issuesError === null &&
      !issuesStaleFetching &&
      issuesVariantSyncSeq > authLockSeq
    ) {
      authLockedRef.current = false;
      setAuthLockSeq(null);
    }
  }, [authLockSeq, canEdit, issuesError, issuesStaleFetching, issuesVariantSyncSeq]);

  const invalidatePermissionsOnAuthError = useCallback(
    (error: unknown) => {
      if (!isApiError(error) || (error.status !== 403 && error.status !== 404)) return;
      const lockSeq = latestSyncSeqRef.current;
      authLockedRef.current = true;
      setAuthLockSeq((current) => current ?? lockSeq);
      void queryClient.invalidateQueries({ queryKey: queryKey(client, "getMe") });
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, {
          method: "getProject",
          args: { workspaceId, projectId: project.id },
        }),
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
    },
    [client, project.id, queryClient, workspaceId],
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
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "getCalendar", args: { workspaceId } }),
      });
    },
    onError: (error) => {
      invalidatePermissionsOnAuthError(error);
    },
  });

  const createIssue = useApiMutation("createIssue", {
    invalidates: () => [
      { method: "listIssues", args: { workspaceId } },
      { method: "getProject", args: { workspaceId, projectId: project.id } },
      { method: "listProjects", args: { workspaceId } },
      { method: "getCalendar", args: { workspaceId } },
    ],
    onError: (error) => {
      invalidatePermissionsOnAuthError(error);
    },
  });

  const syncLocked = issuesError !== null || syncLockSeq !== null || issuesStaleFetching;
  const authLocked = authLockSeq !== null;
  const effectiveCanEdit = canEdit && !syncLocked && !authLocked;
  const canQuickAdd = effectiveCanEdit && project.archivedAt === null;

  const editGateRef = useRef({
    canEdit: false,
    syncLocked: true,
    authLocked: false,
  });
  editGateRef.current = { canEdit, syncLocked, authLocked };

  const patchIssue: CalendarPatchIssueFn = useCallback(
    (issueId: string, body: IssuePatch) => {
      const gate = editGateRef.current;
      if (!gate.canEdit || gate.syncLocked || gate.authLocked || authLockedRef.current) {
        return Promise.resolve(null);
      }
      if (pendingIssueIdsRef.current.has(issueId)) {
        return Promise.resolve(null);
      }
      pendingIssueIdsRef.current.add(issueId);
      setPendingIssueIds(new Set(pendingIssueIdsRef.current));
      return updateIssue.mutateAsync({ workspaceId, issueId, body }).finally(() => {
        pendingIssueIdsRef.current.delete(issueId);
        setPendingIssueIds(new Set(pendingIssueIdsRef.current));
      });
    },
    [updateIssue, workspaceId],
  );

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

  const defaultColumnId = useMemo(
    () => statuses.find((status) => status.stage === "todo")?.id ?? statuses[0]?.id,
    [statuses],
  );

  const statusById = useMemo(() => new Map(statuses.map((status) => [status.id, status])), [statuses]);

  const days = useMemo(
    () => (mode === "month" ? monthCells(anchor) : weekDays(startOfWeek(anchor))),
    [anchor, mode],
  );
  const visibleDayKeys = useMemo(() => days.map(dayKey), [days]);

  const { byDay, undatedIssues } = useMemo(() => {
    const map = new Map<string, CalendarTaskEntry[]>(visibleDayKeys.map((key) => [key, []]));
    const undated: Issue[] = [];
    for (const issue of effectiveIssues) {
      const startIso = isoDateOf(issue.startDate);
      const dueIso = isoDateOf(issue.dueDate);
      if (startIso === null && dueIso === null) {
        undated.push(issue);
        continue;
      }
      if (startIso !== null && dueIso !== null && startIso < dueIso) {
        for (const key of visibleDayKeys) {
          if (key >= startIso && key <= dueIso) {
            const span: CalendarTaskSpan = key === startIso ? "start" : key === dueIso ? "end" : "middle";
            map.get(key)?.push({ issue, dayIso: key, span, startIso, dueIso });
          }
        }
      } else if (dueIso !== null) {
        map.get(dueIso)?.push({ issue, dayIso: dueIso, span: "single", startIso, dueIso });
      } else if (startIso !== null) {
        map.get(startIso)?.push({ issue, dayIso: startIso, span: "startOnly", startIso, dueIso });
      }
    }
    for (const list of map.values()) list.sort(compareEntries);
    undated.sort((a, b) => a.boardPosition - b.boardPosition || a.number - b.number);
    return { byDay: map, undatedIssues: undated };
  }, [effectiveIssues, visibleDayKeys]);

  const effectiveIssueById = useMemo(
    () => new Map(effectiveIssues.map((issue) => [issue.id, issue])),
    [effectiveIssues],
  );

  const todayKey = dayKey(new Date(clock.now()));
  const shortFmt = useMemo(
    () => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }),
    [locale],
  );
  const shortWithYearFmt = useMemo(
    () => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }),
    [locale],
  );
  const monthTitleFmt = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }),
    [locale],
  );
  const weekdayFmt = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: "short" }), [locale]);
  const dayLabelFmt = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }),
    [locale],
  );

  const rangeTitle = useMemo(() => {
    if (mode === "month") return monthTitleFmt.format(anchor);
    const first = days[0] ?? anchor;
    const last = days[days.length - 1] ?? anchor;
    return t("week.range", { from: shortFmt.format(first), to: shortWithYearFmt.format(last) });
  }, [anchor, days, mode, monthTitleFmt, shortFmt, shortWithYearFmt, t]);

  const openQuickCreate = (key: string) => {
    if (!canQuickAdd) return;
    setCreatingDayIso(key);
    setCreatingTitle("");
  };

  const closeQuickCreate = () => {
    setCreatingDayIso(null);
    setCreatingTitle("");
  };

  const handleQuickCreateSubmit = (event: FormEvent, dayIso: string) => {
    event.preventDefault();
    const trimmed = creatingTitle.trim();
    const gate = editGateRef.current;
    if (
      !canQuickAdd ||
      !gate.canEdit ||
      gate.syncLocked ||
      gate.authLocked ||
      authLockedRef.current ||
      trimmed === "" ||
      creatingBusy
    ) {
      return;
    }
    setCreatingBusy(true);
    void createIssue
      .mutateAsync({
        workspaceId,
        body: {
          title: trimmed,
          projectId: project.id,
          ...(defaultColumnId !== undefined && { columnId: defaultColumnId }),
          dueDate: dayIso,
        },
      })
      .then((created) => {
        outcome.done(t("new.created", { number: created.number }));
        setCreatingTitle("");
        setCreatingDayIso(null);
      })
      .catch((error) => {
        outcome.failed(error);
      })
      .finally(() => {
        setCreatingBusy(false);
      });
  };

  const handleDropOnDay = (targetDayIso: string) => {
    const payload = dragRef.current;
    dragRef.current = null;
    setDragOverDay(null);
    const gate = editGateRef.current;
    if (!gate.canEdit || gate.syncLocked || gate.authLocked || authLockedRef.current || payload === null) {
      return;
    }
    if (pendingIssueIdsRef.current.has(payload.issueId)) return;
    const issue = effectiveIssueById.get(payload.issueId);
    if (issue === undefined || (issue.archivedAt ?? null) !== null || hasInvertedDates(issue)) return;
    let body: IssuePatch | null;
    if (payload.fromDayIso !== null) {
      const delta = diffIsoDays(payload.fromDayIso, targetDayIso);
      if (delta === 0) return;
      body = moveIssueDates(issue, delta);
    } else {
      body = { dueDate: targetDayIso };
    }
    if (body === null) return;
    void patchIssue(issue.id, body)
      .then((updated) => {
        if (updated !== null) outcome.done(t("project.calendar.rescheduled"));
      })
      .catch((error) => {
        outcome.failed(error);
      });
  };

  const toggleDayExpand = (key: string) => {
    setExpandedDays((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const dragHandlersForDay = (key: string) => ({
    onDragOver: (event: DragEvent) => {
      if (!effectiveCanEdit || dragRef.current === null) return;
      event.preventDefault();
      setDragOverDay(key);
    },
    onDragLeave: () => {
      setDragOverDay((current) => (current === key ? null : current));
    },
    onDrop: (event: DragEvent) => {
      if (!effectiveCanEdit || dragRef.current === null) return;
      event.preventDefault();
      handleDropOnDay(key);
    },
  });

  if (issuesLoading) {
    return (
      <div className="project-overview">
        <PartLoading />
      </div>
    );
  }

  if (issuesError !== null && allProjectIssues.length === 0) {
    return (
      <div className="project-overview">
        <PartError title={t("project.tasks.failed")} error={issuesError} onRetry={onRetryIssues} />
      </div>
    );
  }

  const activeMonth = anchor.getMonth();

  return (
    <div className="project-overview project-cal">
      {issuesTruncation !== null && (
        <Callout tone="warning" title={t("project.tasks.truncated.title")}>
          {issuesTruncation === "limit"
            ? t("project.tasks.truncated.body", { limit: WORKSPACE_ISSUE_LIMIT })
            : t("project.tasks.incomplete.body")}
        </Callout>
      )}

      {issuesError !== null && (
        <PartError title={t("project.tasks.failed")} error={issuesError} onRetry={onRetryIssues} />
      )}

      <div className="project-cal__bar">
        <div className="project-cal__nav">
          <Button
            size="sm"
            variant="ghost"
            icon={<ChevronLeft size={16} />}
            aria-label={t(`cal.previous.${mode}`)}
            onClick={() => setAnchor((current) => stepOf(mode, current, -1))}
          />
          <Button size="sm" variant="quiet" onClick={() => setAnchor(new Date(clock.now()))}>
            {t("cal.today")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<ChevronRight size={16} />}
            aria-label={t(`cal.next.${mode}`)}
            onClick={() => setAnchor((current) => stepOf(mode, current, 1))}
          />
          <p className="project-cal__range" aria-live="polite">
            {rangeTitle}
          </p>
        </div>

        <div className="project-cal__actions">
          {undatedIssues.length > 0 && (
            <Button
              size="sm"
              variant={showUndated ? "secondary" : "quiet"}
              icon={showUndated ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              aria-expanded={showUndated}
              onClick={() => setShowUndated((current) => !current)}
            >
              {t("project.calendar.undatedCount", { count: undatedIssues.length })}
            </Button>
          )}
          {/* biome-ignore lint/a11y/useSemanticElements: compact mode switch group, not a form fieldset. */}
          <div className="project-cal__mode" role="group" aria-label={t("project.calendar.modeLabel")}>
            <Button
              size="sm"
              variant={mode === "month" ? "secondary" : "ghost"}
              aria-pressed={mode === "month"}
              onClick={() => setMode("month")}
            >
              {t("cal.view.month")}
            </Button>
            <Button
              size="sm"
              variant={mode === "week" ? "secondary" : "ghost"}
              aria-pressed={mode === "week"}
              onClick={() => setMode("week")}
            >
              {t("cal.view.week")}
            </Button>
          </div>
        </div>
      </div>

      {hasActiveFilter && issues.length === 0 && allProjectIssues.length > 0 && (
        <p className="project-cal__filter-empty">{t("tracker.none.title")}</p>
      )}

      <section
        className={mode === "month" ? "project-cal__month" : "project-cal__week"}
        aria-label={t("project.calendar.label")}
      >
        {mode === "month" &&
          days.slice(0, 7).map((day) => (
            <span key={`head:${dayKey(day)}`} className="project-cal__weekday" aria-hidden="true">
              {weekdayFmt.format(day)}
            </span>
          ))}

        {days.map((day) => {
          const key = dayKey(day);
          const dayLabel = dayLabelFmt.format(day);
          const allEntries = byDay.get(key) ?? [];
          const expanded = mode === "week" || expandedDays.has(key);
          const visibleEntries = expanded ? allEntries : allEntries.slice(0, MONTH_CELL_LIMIT);
          const hiddenCount = allEntries.length - visibleEntries.length;
          const isToday = key === todayKey;
          const isOutside = mode === "month" && day.getMonth() !== activeMonth;
          const isCreatingHere = creatingDayIso === key;

          return (
            <section
              key={key}
              className={mode === "month" ? "project-cal__cell" : "project-cal__col"}
              data-day={key}
              data-today={isToday ? "true" : undefined}
              data-outside={isOutside ? "true" : undefined}
              data-drop={dragOverDay === key ? "true" : undefined}
              aria-label={dayLabel}
              aria-current={isToday ? "date" : undefined}
              {...dragHandlersForDay(key)}
            >
              <header className="project-cal__day-head">
                {mode === "week" && (
                  <span className="project-cal__col-weekday" aria-hidden="true">
                    {weekdayFmt.format(day)}
                  </span>
                )}
                {canQuickAdd ? (
                  <button
                    type="button"
                    className="project-cal__date project-cal__date--btn"
                    aria-label={t("project.calendar.addOn", { day: dayLabel })}
                    onClick={() => openQuickCreate(key)}
                  >
                    {day.getDate()}
                  </button>
                ) : (
                  <span className="project-cal__date" aria-hidden="true">
                    {day.getDate()}
                  </span>
                )}
                {canQuickAdd && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="project-cal__add-btn"
                    icon={<Plus size={14} />}
                    aria-label={t("project.calendar.quickAddOn", { day: dayLabel })}
                    onClick={() => openQuickCreate(key)}
                  />
                )}
              </header>

              {visibleEntries.length > 0 && (
                <ul className="project-cal__entries">
                  {visibleEntries.map((entry) => {
                    const { issue, span } = entry;
                    const archived = (issue.archivedAt ?? null) !== null;
                    const tone = taskTone(issue, statusById, statuses);
                    const canEditTask = effectiveCanEdit && !archived;
                    const isIssuePending = pendingIssueIds.has(issue.id);
                    const canDragTask = canEditTask && !isIssuePending && !hasInvertedDates(issue);
                    const spanBadge =
                      span === "start"
                        ? t("project.calendar.span.start")
                        : span === "middle"
                          ? t("project.calendar.span.middle")
                          : span === "end"
                            ? t("project.calendar.span.end")
                            : span === "startOnly"
                              ? t("project.calendar.span.startOnly")
                              : null;

                    return (
                      <li key={issue.id} className="project-cal__item">
                        <div
                          className="project-cal__task"
                          data-tone={tone}
                          data-span={span}
                          data-archived={archived ? "true" : undefined}
                        >
                          <button
                            type="button"
                            className="project-cal__task-open"
                            draggable={canDragTask || undefined}
                            onDragStart={
                              canDragTask
                                ? (dragEvent) => {
                                    dragEvent.dataTransfer.effectAllowed = "move";
                                    dragEvent.dataTransfer.setData("text/plain", issue.id);
                                    dragRef.current = { issueId: issue.id, fromDayIso: key };
                                  }
                                : undefined
                            }
                            onDragEnd={
                              canDragTask
                                ? () => {
                                    dragRef.current = null;
                                    setDragOverDay(null);
                                  }
                                : undefined
                            }
                            onClick={() => onOpenTask(issue.number)}
                          >
                            <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                            {issue.priority !== "none" && <PriorityMark priority={issue.priority} />}
                            <span className="project-cal__task-text">
                              <span className="work-row__number">#{issue.number}</span>{" "}
                              <span>{issue.title}</span>
                            </span>
                            {spanBadge !== null && (
                              <span className="project-cal__span-badge">{spanBadge}</span>
                            )}
                          </button>
                          <TaskReschedulePopover
                            issue={issue}
                            canEdit={canEditTask}
                            pending={isIssuePending}
                            onPatch={patchIssue}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {hiddenCount > 0 && (
                <button type="button" className="project-cal__more" onClick={() => toggleDayExpand(key)}>
                  {t("cal.more", { count: hiddenCount })}
                </button>
              )}

              {mode === "month" && expanded && allEntries.length > MONTH_CELL_LIMIT && (
                <button type="button" className="project-cal__more" onClick={() => toggleDayExpand(key)}>
                  {t("project.calendar.showLess")}
                </button>
              )}

              {canQuickAdd && !isCreatingHere && (
                <button
                  type="button"
                  className="project-cal__cell-fill"
                  tabIndex={-1}
                  aria-hidden="true"
                  onClick={() => openQuickCreate(key)}
                />
              )}

              {isCreatingHere && (
                <form
                  className="project-cal__quick-create"
                  onSubmit={(event) => handleQuickCreateSubmit(event, key)}
                >
                  <Input
                    autoFocus
                    size="sm"
                    aria-label={t("project.calendar.newTaskOn", { day: dayLabel })}
                    placeholder={t("project.calendar.newTaskPlaceholder")}
                    value={creatingTitle}
                    maxLength={TITLE_MAX}
                    disabled={creatingBusy || !canQuickAdd}
                    onChange={(event) => setCreatingTitle(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && !creatingBusy) {
                        event.preventDefault();
                        closeQuickCreate();
                      }
                    }}
                  />
                  <div className="project-cal__quick-actions">
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      disabled={!canQuickAdd || creatingTitle.trim() === "" || creatingBusy}
                      loading={creatingBusy}
                    >
                      {t("form.add")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={creatingBusy}
                      onClick={closeQuickCreate}
                    >
                      {common("action.cancel")}
                    </Button>
                  </div>
                </form>
              )}
            </section>
          );
        })}
      </section>

      {undatedIssues.length > 0 && showUndated && (
        <section className="project-cal__undated" aria-label={t("project.calendar.undatedTitle")}>
          <header className="project-cal__undated-head">
            <CalendarDays size={14} aria-hidden="true" />
            <h2 className="project-cal__undated-title">
              {t("project.calendar.undatedCount", { count: undatedIssues.length })}
            </h2>
          </header>
          <ul className="project-cal__undated-list">
            {undatedIssues.map((issue) => {
              const archived = (issue.archivedAt ?? null) !== null;
              const tone = taskTone(issue, statusById, statuses);
              const canEditTask = effectiveCanEdit && !archived;
              const isIssuePending = pendingIssueIds.has(issue.id);
              const canDragTask = canEditTask && !isIssuePending;
              return (
                <li key={issue.id} className="project-cal__undated-item">
                  <div
                    className="project-cal__task"
                    data-tone={tone}
                    data-span="single"
                    data-archived={archived ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="project-cal__task-open"
                      draggable={canDragTask || undefined}
                      onDragStart={
                        canDragTask
                          ? (dragEvent) => {
                              dragEvent.dataTransfer.effectAllowed = "move";
                              dragEvent.dataTransfer.setData("text/plain", issue.id);
                              dragRef.current = { issueId: issue.id, fromDayIso: null };
                            }
                          : undefined
                      }
                      onDragEnd={
                        canDragTask
                          ? () => {
                              dragRef.current = null;
                              setDragOverDay(null);
                            }
                          : undefined
                      }
                      onClick={() => onOpenTask(issue.number)}
                    >
                      <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                      {issue.priority !== "none" && <PriorityMark priority={issue.priority} />}
                      <span className="project-cal__task-text">
                        <span className="work-row__number">#{issue.number}</span> <span>{issue.title}</span>
                      </span>
                    </button>
                    <TaskReschedulePopover
                      issue={issue}
                      canEdit={canEditTask}
                      pending={isIssuePending}
                      onPatch={patchIssue}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

function TaskReschedulePopover({
  issue,
  canEdit,
  pending,
  onPatch,
}: {
  issue: Issue;
  canEdit: boolean;
  pending: boolean;
  onPatch: CalendarPatchIssueFn;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [open, setOpen] = useState(false);
  const [editedStart, setEditedStart] = useState<string | null>(null);
  const [editedDue, setEditedDue] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const serverStart = isoDateOf(issue.startDate) ?? "";
  const serverDue = isoDateOf(issue.dueDate) ?? "";
  const hasAnyDate = serverStart !== "" || serverDue !== "";
  const inverted = hasInvertedDates(issue);
  const busy = saving || pending;

  // Preserve an already-open draft across transient revalidation locks; hide trigger when closed & read-only.
  if (!canEdit && !open) return null;

  const handleOpenChange = (next: boolean) => {
    if (next) {
      if (!canEdit || pending) return;
      setEditedStart(null);
      setEditedDue(null);
    } else {
      setEditedStart(null);
      setEditedDue(null);
    }
    setOpen(next);
  };

  const effectiveStart = editedStart ?? serverStart;
  const effectiveDue = editedDue ?? serverDue;
  const startChanged = editedStart !== null && editedStart !== serverStart;
  const dueChanged = editedDue !== null && editedDue !== serverDue;
  const invalidRange = effectiveStart !== "" && effectiveDue !== "" && effectiveStart > effectiveDue;
  const dirty = startChanged || dueChanged;

  const commit = (body: IssuePatch) => {
    if (!canEdit || busy) return;
    setSaving(true);
    void onPatch(issue.id, body)
      .then((updated) => {
        if (updated === null) return;
        outcome.done(t("project.calendar.rescheduled"));
        setEditedStart(null);
        setEditedDue(null);
        setOpen(false);
      })
      .catch((error) => {
        outcome.failed(error);
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const handleSave = (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || busy || invalidRange || !dirty) return;
    const body: IssuePatch = {};
    if (startChanged) body.startDate = editedStart === "" ? null : editedStart;
    if (dueChanged) body.dueDate = editedDue === "" ? null : editedDue;
    if (Object.keys(body).length === 0) return;
    commit(body);
  };

  const handleShift = (deltaDays: number) => {
    if (!canEdit || busy || !hasAnyDate || inverted) return;
    const body = moveIssueDates(issue, deltaDays);
    if (body === null) return;
    commit(body);
  };

  const handleClear = () => {
    if (!canEdit || busy) return;
    commit({ startDate: null, dueDate: null });
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="project-cal__reschedule-btn"
          icon={<CalendarClock size={12} />}
          aria-label={t("project.calendar.rescheduleOf", { number: issue.number })}
          disabled={!canEdit || busy}
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={t("project.calendar.rescheduleTitle", { number: issue.number })}
        className="project-cal__popover"
      >
        <form className="project-cal__reschedule-form" onSubmit={handleSave}>
          <p className="project-cal__popover-title">
            #{issue.number} {issue.title}
          </p>

          {hasAnyDate && (
            <div className="project-cal__shift-row">
              <span className="project-cal__shift-label">{t("project.calendar.shiftLabel")}</span>
              <div className="project-cal__shift-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  disabled={!canEdit || busy || inverted}
                  aria-label={t("project.calendar.shiftPrevDay", { number: issue.number })}
                  onClick={() => handleShift(-1)}
                >
                  {t("project.calendar.shiftMinus1d")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  disabled={!canEdit || busy || inverted}
                  aria-label={t("project.calendar.shiftNextDay", { number: issue.number })}
                  onClick={() => handleShift(1)}
                >
                  {t("project.calendar.shiftPlus1d")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  disabled={!canEdit || busy || inverted}
                  aria-label={t("project.calendar.shiftNextWeek", { number: issue.number })}
                  onClick={() => handleShift(7)}
                >
                  {t("project.calendar.shiftPlus1w")}
                </Button>
              </div>
            </div>
          )}

          <div className="project-cal__date-fields">
            <Field label={t("project.list.colStartDate")}>
              <Input
                size="sm"
                type="date"
                aria-label={t("project.list.startDateOf", { number: issue.number })}
                aria-invalid={invalidRange}
                value={effectiveStart}
                disabled={!canEdit || busy}
                onChange={(event) => {
                  const next = event.target.value;
                  setEditedStart(next === serverStart ? null : next);
                }}
              />
            </Field>
            <Field label={t("project.list.colDueDate")}>
              <Input
                size="sm"
                type="date"
                aria-label={t("project.list.dueDateOf", { number: issue.number })}
                aria-invalid={invalidRange}
                value={effectiveDue}
                disabled={!canEdit || busy}
                onChange={(event) => {
                  const next = event.target.value;
                  setEditedDue(next === serverDue ? null : next);
                }}
              />
            </Field>
          </div>

          {invalidRange && (
            <p className="project-cal__error" role="alert">
              {t("issue.dateRangeInvalid")}
            </p>
          )}

          <div className="project-cal__popover-actions">
            {hasAnyDate && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!canEdit || busy}
                onClick={handleClear}
              >
                {t("project.calendar.clearDates")}
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              {common("action.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={!canEdit || busy || invalidRange || !dirty}
              loading={busy}
            >
              {t("project.calendar.saveDates")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export default ProjectCalendarView;
