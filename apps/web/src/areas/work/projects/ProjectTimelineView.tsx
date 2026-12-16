// Project timeline view: horizontal date axis with Week/Month zoom, Previous/Today/Next
// navigation, vertical Today marker, startDate..dueDate bars clipped safely to the visible window
// and colored by custom status tone, accessible reschedule popover (shift -1/+1 day + start/due
// inputs validating startDate <= dueDate), unscheduled tray with 1-click scheduling, and
// fail-closed write guards with 403/404 cache invalidation.
import { hashKey, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { Issue, IssuePatch, IssuePriority, ProjectStatus, ProjectTone } from "@vanr/contract";
import { Button, Callout, EmptyState, Input, Popover, PopoverContent, PopoverTrigger } from "@vanr/ui";
import { CalendarPlus, CalendarRange, ChevronLeft, ChevronRight } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { isClosed, PriorityMark, useColumnName, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { addDays, dayKey, fromLocalInput, startOfDay, startOfWeek, weekDays } from "../time.ts";
import type { ProjectSortBy, ProjectViewProps } from "./ProjectShell.tsx";
import { type PatchIssueFn, statusTone } from "./TaskInlineCells.tsx";

const DAY_MS = 86_400_000;
const WORKSPACE_ISSUE_LIMIT = 1_000;

type TimelineWriteState = {
  readonly pendingIssueIds: ReadonlySet<string>;
  readonly authLockedProjects: ReadonlyMap<string, number>;
  readonly syncLockedProjects: ReadonlyMap<string, number>;
  readonly variantSeqs: ReadonlyMap<string, number>;
};

/**
 * QueryClient-scoped write lock store so per-issue in-flight PATCH locks, 403/404/503 failure
 * locks, and per-variant listIssues sync sequences share the same lifetime across tab switches,
 * route navigation, and search hide/show cycles.
 */
class TimelineWriteStore {
  private readonly pending = new Set<string>();
  private readonly authLocked = new Map<string, number>();
  private readonly syncLocked = new Map<string, number>();
  private readonly trackedHashes = new Set<string>();
  private readonly variantSeqs = new Map<string, number>();
  private seq = 0;
  private readonly listeners = new Set<() => void>();
  private snapshot: TimelineWriteState = {
    pendingIssueIds: new Set(),
    authLockedProjects: new Map(),
    syncLockedProjects: new Map(),
    variantSeqs: new Map(),
  };

  constructor(queryClient: QueryClient) {
    queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.action.manual !== true &&
        this.trackedHashes.has(event.query.queryHash)
      ) {
        this.seq += 1;
        this.variantSeqs.set(event.query.queryHash, this.seq);
        this.emit();
      }
    });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): TimelineWriteState => this.snapshot;

  private emit() {
    this.snapshot = {
      pendingIssueIds: new Set(this.pending),
      authLockedProjects: new Map(this.authLocked),
      syncLockedProjects: new Map(this.syncLocked),
      variantSeqs: new Map(this.variantSeqs),
    };
    for (const listener of this.listeners) listener();
  }

  track(variantHash: string): void {
    this.trackedHashes.add(variantHash);
  }

  variantSeq(variantHash: string): number {
    return this.variantSeqs.get(variantHash) ?? 0;
  }

  acquire(issueId: string): boolean {
    if (this.pending.has(issueId)) return false;
    this.pending.add(issueId);
    this.emit();
    return true;
  }

  release(issueId: string): void {
    if (!this.pending.delete(issueId)) return;
    this.emit();
  }

  lockAuth(variantHash: string, syncSeq: number): void {
    const existing = this.authLocked.get(variantHash);
    if (existing !== undefined && existing >= syncSeq) return;
    this.authLocked.set(variantHash, syncSeq);
    this.emit();
  }

  isAuthLocked(variantHash: string, currentSyncSeq: number): boolean {
    const lockedAt = this.authLocked.get(variantHash);
    return lockedAt !== undefined && currentSyncSeq <= lockedAt;
  }

  unlockAuthIfSynced(variantHash: string, currentSyncSeq: number): void {
    const lockedAt = this.authLocked.get(variantHash);
    if (lockedAt !== undefined && currentSyncSeq > lockedAt) {
      this.authLocked.delete(variantHash);
      this.emit();
    }
  }

  lockSync(variantHash: string, variantSyncSeq: number): void {
    const existing = this.syncLocked.get(variantHash);
    if (existing !== undefined && existing >= variantSyncSeq) return;
    this.syncLocked.set(variantHash, variantSyncSeq);
    this.emit();
  }

  isSyncLocked(variantHash: string, currentVariantSyncSeq: number): boolean {
    const lockedAt = this.syncLocked.get(variantHash);
    return lockedAt !== undefined && currentVariantSyncSeq <= lockedAt;
  }

  unlockSyncIfSynced(variantHash: string, currentVariantSyncSeq: number): void {
    const lockedAt = this.syncLocked.get(variantHash);
    if (lockedAt !== undefined && currentVariantSyncSeq > lockedAt) {
      this.syncLocked.delete(variantHash);
      this.emit();
    }
  }
}

const TIMELINE_WRITE_STORES = new WeakMap<QueryClient, TimelineWriteStore>();

function timelineWriteStoreFor(queryClient: QueryClient): TimelineWriteStore {
  let store = TIMELINE_WRITE_STORES.get(queryClient);
  if (store === undefined) {
    store = new TimelineWriteStore(queryClient);
    TIMELINE_WRITE_STORES.set(queryClient, store);
  }
  return store;
}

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

  const currentVariantHash = useMemo(
    () =>
      hashKey(
        queryKey(client, "listIssues", {
          workspaceId,
          query: {
            projectId: project.id,
            ...(state.showArchived && { includeArchived: true }),
          },
        }),
      ),
    [client, project.id, state.showArchived, workspaceId],
  );
  const writeStore = useMemo(() => timelineWriteStoreFor(queryClient), [queryClient]);
  writeStore.track(currentVariantHash);
  const writeState = useSyncExternalStore(
    writeStore.subscribe,
    writeStore.getSnapshot,
    writeStore.getSnapshot,
  );
  const storeVariantSeq = writeState.variantSeqs.get(currentVariantHash) ?? 0;

  // Local confirmed overlay (same S2 contract as ProjectListView): never calls setQueriesData
  // on listIssues, preserving listIssues error states while keeping mutations responsive.
  const [confirmedIssues, setConfirmedIssues] = useState<
    ReadonlyMap<string, { issue: Issue; confirmedAfterSeq: number }>
  >(() => new Map());
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const latestSyncSeqRef = useRef(0);
  latestSyncSeqRef.current = Math.max(latestSyncSeqRef.current, issuesSyncSeq, issuesVariantSyncSeq);

  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setConfirmedIssues(new Map());
    }
  }, [project.id]);

  // Persist listIssues sync failure lock in the QueryClient store using the store's own
  // QueryClient-scoped per-variant sync sequence so leaving and returning to the route unlocks
  // on the very first valid sync after the failure.
  useEffect(() => {
    if (issuesError !== null) {
      writeStore.lockSync(currentVariantHash, writeStore.variantSeq(currentVariantHash));
    } else {
      writeStore.unlockSyncIfSynced(currentVariantHash, storeVariantSeq);
    }
  }, [currentVariantHash, issuesError, storeVariantSeq, writeStore]);

  // Clear 403/404 auth lock only once a clean listIssues sync advances the store's variant sequence.
  useEffect(() => {
    if (issuesError === null && !issuesStaleFetching) {
      writeStore.unlockAuthIfSynced(currentVariantHash, storeVariantSeq);
    }
  }, [currentVariantHash, issuesError, issuesStaleFetching, storeVariantSeq, writeStore]);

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

  const updateIssue = useApiMutation("updateIssue", {});

  const syncLockedAt = writeState.syncLockedProjects.get(currentVariantHash);
  const authLockedAt = writeState.authLockedProjects.get(currentVariantHash);
  const syncLocked =
    issuesError !== null ||
    issuesStaleFetching ||
    (syncLockedAt !== undefined && storeVariantSeq <= syncLockedAt);
  const authLocked = authLockedAt !== undefined && storeVariantSeq <= authLockedAt;
  const effectiveCanEdit = canEdit && !syncLocked && !authLocked;

  const liveGuardRef = useRef({
    canEdit,
    issuesError,
    issuesStaleFetching,
    currentVariantHash,
  });
  liveGuardRef.current = {
    canEdit,
    issuesError,
    issuesStaleFetching,
    currentVariantHash,
  };

  // Strict per-issue lock scoped to QueryClient + synchronous live permission/sync checks.
  // Never queues a second write behind an in-flight PATCH or after a 403/404/503 failure.
  const patchIssue: PatchIssueFn = useCallback(
    async (issueId: string, body: IssuePatch) => {
      const live = liveGuardRef.current;
      const liveVariantSeq = writeStore.variantSeq(live.currentVariantHash);
      if (
        !live.canEdit ||
        live.issuesError !== null ||
        live.issuesStaleFetching ||
        writeStore.isSyncLocked(live.currentVariantHash, liveVariantSeq) ||
        writeStore.isAuthLocked(live.currentVariantHash, liveVariantSeq)
      ) {
        throw new Error("Project timeline is read-only");
      }
      if (!writeStore.acquire(issueId)) {
        throw new Error("Task update already in flight");
      }
      try {
        const updated = await updateIssue.mutateAsync({ workspaceId, issueId, body });
        const confirmedAfterSeq = latestSyncSeqRef.current;
        if (isMountedRef.current) {
          setConfirmedIssues((current) => {
            const next = new Map(current);
            next.set(updated.id, { issue: updated, confirmedAfterSeq });
            return next;
          });
        }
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
        return updated;
      } catch (error) {
        if (isApiError(error)) {
          const variantHash = liveGuardRef.current.currentVariantHash;
          const lockSeq = writeStore.variantSeq(variantHash);
          if (error.status === 403 || error.status === 404) {
            writeStore.lockAuth(variantHash, lockSeq);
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
            void queryClient.invalidateQueries({
              queryKey: queryKey(client, "getMe"),
            });
          } else if (error.status === 503 || error.status >= 500) {
            writeStore.lockSync(variantHash, lockSeq);
            void queryClient.invalidateQueries({
              queryKey: prefixKey(client, { method: "listIssues", args: { workspaceId } }),
            });
          }
        }
        throw error;
      } finally {
        writeStore.release(issueId);
      }
    },
    [client, project.id, queryClient, updateIssue, workspaceId, writeStore],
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
    if (
      !effectiveCanEdit ||
      (issue.archivedAt ?? null) !== null ||
      writeState.pendingIssueIds.has(issue.id)
    ) {
      return;
    }
    try {
      await patchIssue(issue.id, { startDate: targetScheduleIso, dueDate: targetScheduleIso });
      outcome.done(t("project.timeline.scheduledDone"));
    } catch (error) {
      outcome.failed(error);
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
                                  issuePending={writeState.pendingIssueIds.has(issue.id)}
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
                  const scheduling = writeState.pendingIssueIds.has(issue.id);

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
  issuePending,
  onPatch,
}: {
  issue: Issue;
  startIso: string | null;
  dueIso: string | null;
  editable: boolean;
  issuePending: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const startInputId = useId();
  const dueInputId = useId();
  const [open, setOpen] = useState(false);
  // undefined = untouched (stays live-synced with remote issue updates); string = explicitly edited
  // (including "" for explicit clearing).
  const [editedStart, setEditedStart] = useState<string | undefined>(undefined);
  const [editedDue, setEditedDue] = useState<string | undefined>(undefined);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const busy = pending || issuePending;
  const hasInvertedRange = startIso !== null && dueIso !== null && startIso > dueIso;
  const displayStart = editedStart !== undefined ? editedStart : (startIso ?? "");
  const displayDue = editedDue !== undefined ? editedDue : (dueIso ?? "");
  const visibleError =
    rangeError ??
    (hasInvertedRange && editedStart === undefined && editedDue === undefined
      ? t("issue.dateRangeInvalid")
      : null);

  useEffect(() => {
    if (!editable) setOpen(false);
  }, [editable]);

  useEffect(() => {
    if (!open) {
      setEditedStart(undefined);
      setEditedDue(undefined);
      setRangeError(null);
    }
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (next && !editable) return;
    if (next) {
      setEditedStart(undefined);
      setEditedDue(undefined);
      setRangeError(null);
    }
    setOpen(next);
  };

  const commitPatch = async (body: IssuePatch, closeAfter: boolean) => {
    if (!editable || busy) return;
    setPending(true);
    try {
      await onPatch(issue.id, body);
      setEditedStart(undefined);
      setEditedDue(undefined);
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
    if (busy) return;
    if (hasInvertedRange) {
      setRangeError(t("issue.dateRangeInvalid"));
      return;
    }
    const body: IssuePatch = {};
    if (startIso !== null) body.startDate = shiftIsoDate(startIso, deltaDays);
    if (dueIso !== null) body.dueDate = shiftIsoDate(dueIso, deltaDays);
    if (body.startDate === undefined && body.dueDate === undefined) return;
    if (
      body.startDate !== undefined &&
      body.startDate !== null &&
      body.dueDate !== undefined &&
      body.dueDate !== null &&
      body.startDate > body.dueDate
    ) {
      setRangeError(t("issue.dateRangeInvalid"));
      return;
    }
    void commitPatch(body, false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const effectiveStart = displayStart.trim() === "" ? null : displayStart.trim();
    const effectiveDue = displayDue.trim() === "" ? null : displayDue.trim();
    if (effectiveStart !== null && effectiveDue !== null && effectiveStart > effectiveDue) {
      setRangeError(t("issue.dateRangeInvalid"));
      return;
    }

    // Send only fields explicitly edited by the user so concurrent remote edits on the untouched
    // field are never overwritten.
    const body: IssuePatch = {};
    if (editedStart !== undefined) {
      const nextStart = editedStart.trim() === "" ? null : editedStart.trim();
      if (nextStart !== startIso) body.startDate = nextStart;
    }
    if (editedDue !== undefined) {
      const nextDue = editedDue.trim() === "" ? null : editedDue.trim();
      if (nextDue !== dueIso) body.dueDate = nextDue;
    }

    setRangeError(null);
    if (body.startDate === undefined && body.dueDate === undefined) {
      setOpen(false);
      return;
    }
    void commitPatch(body, true);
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
              disabled={busy || hasInvertedRange}
              aria-label={t("project.timeline.shiftBackOf", { number: issue.number })}
              onClick={() => handleShift(-1)}
            >
              {t("project.timeline.shiftBack")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || hasInvertedRange}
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
                aria-invalid={visibleError !== null}
                value={displayStart}
                disabled={busy}
                onChange={(event) => {
                  setEditedStart(event.target.value);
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
                aria-invalid={visibleError !== null}
                value={displayDue}
                disabled={busy}
                onChange={(event) => {
                  setEditedDue(event.target.value);
                  setRangeError(null);
                }}
              />
            </div>
          </div>

          {visibleError !== null && (
            <p className="project-timeline__date-error" role="alert">
              {visibleError}
            </p>
          )}

          <div className="project-timeline__reschedule-actions">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void commitPatch({ startDate: null, dueDate: null }, true)}
            >
              {t("project.timeline.clearDates")}
            </Button>
            <Button type="submit" size="sm" variant="primary" disabled={busy} loading={busy}>
              {t("project.timeline.applyDates")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export default ProjectTimelineView;
