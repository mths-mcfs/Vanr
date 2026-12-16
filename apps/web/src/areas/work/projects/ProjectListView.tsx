// ClickUp-style project task list view: grouping (status/assignee/priority/dueDate/none) with
// collapsible groups, deduplicated subtask nesting up to 3 levels (keeping orphan subtasks visible
// with a subtle parent indicator when filtered), inline editable cells, archived badge + restore,
// quick-add at the end of each group inheriting the group's field, multi-select checkboxes (100 max)
// with floating BulkActionBar, and fail-closed read-only mode when !canEdit or list sync fails.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  Issue,
  IssueInput,
  IssuePatch,
  IssuePriority,
  ProjectStatus,
  ProjectTone,
  WorkTag,
} from "@vanr/contract";
import { Button, Callout, Checkbox, EmptyState, Input, useToast } from "@vanr/ui";
import { ArchiveRestore, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { type Actors, TITLE_MAX, useActors, useColumnName, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { BULK_MAX_SELECTION, BulkActionBar } from "./BulkActionBar.tsx";
import type { ProjectSortBy, ProjectViewProps } from "./ProjectShell.tsx";
import {
  type AssignablePerson,
  HUMAN_PRIORITIES,
  type PatchIssueFn,
  statusTone,
  TaskAssigneeCell,
  TaskDateCell,
  TaskInlineTagsCell,
  TaskPriorityCell,
  TaskStatusCell,
  useTaskRowDates,
} from "./TaskInlineCells.tsx";

const WORKSPACE_ISSUE_LIMIT = 1_000;
const MAX_SUBTASK_DEPTH = 3;

const PRIORITY_RANK: Record<IssuePriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

const PRIORITY_TONE: Record<IssuePriority, ProjectTone> = {
  urgent: "rose",
  high: "amber",
  medium: "cobalt",
  low: "teal",
  none: "ink",
};

const DUE_BUCKET_TONE = {
  overdue: "rose",
  today: "amber",
  upcoming: "cobalt",
  noDate: "ink",
} as const satisfies Record<"overdue" | "today" | "upcoming" | "noDate", ProjectTone>;

function toLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDaysIso(baseDate: Date, days: number): string {
  const shifted = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + days);
  return toLocalIsoDate(shifted);
}

function compareTasks(a: Issue, b: Issue, sortBy: ProjectSortBy): number {
  switch (sortBy) {
    case "priority":
      return (
        PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
        a.boardPosition - b.boardPosition ||
        b.number - a.number
      );
    case "dueDate": {
      const ad = a.dueDate ? a.dueDate.slice(0, 10) : null;
      const bd = b.dueDate ? b.dueDate.slice(0, 10) : null;
      if (ad !== null && bd !== null && ad !== bd) return ad.localeCompare(bd);
      if (ad !== null && bd === null) return -1;
      if (ad === null && bd !== null) return 1;
      return a.boardPosition - b.boardPosition || b.number - a.number;
    }
    case "updatedAt":
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
    case "title":
      return a.title.localeCompare(b.title) || a.number - b.number;
    default:
      return a.boardPosition - b.boardPosition || b.number - a.number;
  }
}

function compareSubtasks(a: Issue, b: Issue): number {
  const ap = a.subtaskPosition ?? Number.MAX_SAFE_INTEGER;
  const bp = b.subtaskPosition ?? Number.MAX_SAFE_INTEGER;
  return ap - bp || a.number - b.number || a.id.localeCompare(b.id);
}

type TreeRow = {
  readonly issue: Issue;
  readonly depth: number;
  readonly directChildCount: number;
  readonly isOrphanSubtask: boolean;
};

/**
 * Builds deduplicated tree rows for one group:
 * - Subtasks whose parent is in the same group nest beneath their parent (ordered by subtaskPosition,
 *   then number, then id) and never duplicate at the group root.
 * - Subtasks whose parent is filtered out or in another group stay visible at root with
 *   `isOrphanSubtask: true`.
 * - Collapsing a parent hides its nested subtree while keeping the parent row and its count visible.
 */
function buildGroupRows(
  groupIssues: readonly Issue[],
  sortBy: ProjectSortBy,
  collapsedParents: ReadonlySet<string>,
): TreeRow[] {
  const byId = new Map<string, Issue>();
  for (const issue of groupIssues) byId.set(issue.id, issue);

  const childrenByParent = new Map<string, Issue[]>();
  const nestedIds = new Set<string>();

  for (const issue of groupIssues) {
    const parentId = issue.parent?.id ?? null;
    if (parentId === null || parentId === issue.id || !byId.has(parentId)) continue;
    // Cycle guard before attaching so corrupted cycles never drop every node to nestedIds.
    let cursor: string | null = parentId;
    let cyclic = false;
    const seen = new Set<string>([issue.id]);
    while (cursor !== null) {
      if (seen.has(cursor)) {
        cyclic = true;
        break;
      }
      seen.add(cursor);
      const ancestor = byId.get(cursor);
      cursor = ancestor?.parent?.id ?? null;
      if (cursor !== null && !byId.has(cursor)) break;
    }
    if (cyclic) continue;

    nestedIds.add(issue.id);
    const list = childrenByParent.get(parentId);
    if (list === undefined) childrenByParent.set(parentId, [issue]);
    else list.push(issue);
  }

  for (const list of childrenByParent.values()) list.sort(compareSubtasks);

  const roots = groupIssues
    .filter((issue) => !nestedIds.has(issue.id))
    .sort((a, b) => compareTasks(a, b, sortBy));

  const result: TreeRow[] = [];
  const emitted = new Set<string>();

  const walk = (issue: Issue, depth: number) => {
    if (emitted.has(issue.id)) return;
    emitted.add(issue.id);
    const children = childrenByParent.get(issue.id) ?? [];
    const clampedDepth = Math.min(depth, MAX_SUBTASK_DEPTH);
    result.push({
      issue,
      depth: clampedDepth,
      directChildCount: children.length,
      isOrphanSubtask: depth === 0 && issue.parent !== null,
    });
    if (children.length > 0 && !collapsedParents.has(issue.id)) {
      for (const child of children) walk(child, depth + 1);
    }
  };

  for (const root of roots) walk(root, 0);
  return result;
}

type TaskGroup = {
  readonly id: string;
  readonly label: string;
  readonly tone?: ProjectTone;
  readonly items: readonly Issue[];
  readonly quickAddDefaults: Partial<IssueInput>;
  readonly allowQuickAdd: boolean;
  readonly collapsible: boolean;
};

export function ProjectListView({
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
  assignablePeople,
  assignablePeopleReady,
  hasActiveFilter,
}: ProjectViewProps) {
  const t = useMessages("work");
  const clock = useClock();
  const toast = useToast();
  const actors = useActors(workspaceId);
  const columnName = useColumnName();
  const outcome = useOutcome();
  const queryClient = useQueryClient();
  const client = useVanrClient();

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedParents, setCollapsedParents] = useState<ReadonlySet<string>>(() => new Set());
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(() => new Set());
  // S2: keep confirmed PATCH results in a local overlay (never calling setQueriesData on listIssues,
  // which would erase listIssues's error state) and serialize PATCHes per issueId so out-of-order
  // responses can never overwrite newer confirmed fields.
  const [confirmedIssues, setConfirmedIssues] = useState<
    ReadonlyMap<string, { issue: Issue; confirmedAfterSeq: number }>
  >(() => new Map());
  const latestSyncSeqRef = useRef(0);
  latestSyncSeqRef.current = Math.max(latestSyncSeqRef.current, issuesSyncSeq, issuesVariantSyncSeq);
  const issuePatchQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const pendingPatchCountsRef = useRef<Map<string, number>>(new Map());
  const [syncLockSeq, setSyncLockSeq] = useState<number | null>(null);

  // Reset selection and local confirmed overlays when switching projects.
  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setSelectedIds(new Set());
      setConfirmedIssues(new Map());
      setSyncLockSeq(null);
    }
  }, [project.id]);

  // S2: explicit sync lock engages on listIssues error and clears ONLY when a real successful
  // fetch of the active listIssues variant completes (`issuesError === null` and `issuesVariantSyncSeq` advances).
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
      const inFlight = (pendingPatchCountsRef.current.get(issue.id) ?? 0) > 0;
      return inFlight || issuesVariantSyncSeq <= entry.confirmedAfterSeq ? entry.issue : issue;
    },
    [confirmedIssues, issuesVariantSyncSeq],
  );

  const effectiveAllProjectIssues = useMemo(
    () => (confirmedIssues.size === 0 ? allProjectIssues : allProjectIssues.map(resolveIssue)),
    [allProjectIssues, confirmedIssues.size, resolveIssue],
  );

  const effectiveIssues = useMemo(
    () => (confirmedIssues.size === 0 ? issues : issues.map(resolveIssue)),
    [confirmedIssues.size, issues, resolveIssue],
  );

  // S1: intersect selection with current project & includeArchived scope (`allProjectIssues`),
  // dropping tasks that left the project or were hidden when Archived was turned off, while
  // preserving selection across local search and FilterBuilder narrowing.
  const validProjectIssueIds = useMemo(
    () => new Set(effectiveAllProjectIssues.map((issue) => issue.id)),
    [effectiveAllProjectIssues],
  );

  useEffect(() => {
    if (issuesLoading) return;
    setSelectedIds((current) => {
      let changed = false;
      for (const id of current) {
        if (!validProjectIssueIds.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return current;
      const next = new Set<string>();
      for (const id of current) {
        if (validProjectIssueIds.has(id)) next.add(id);
      }
      return next;
    });
  }, [issuesLoading, validProjectIssueIds]);

  const effectiveSelectedIds = useMemo(() => {
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (validProjectIssueIds.has(id)) next.add(id);
    }
    return next;
  }, [selectedIds, validProjectIssueIds]);

  const selectedIssues = useMemo(
    () => effectiveAllProjectIssues.filter((issue) => effectiveSelectedIds.has(issue.id)),
    [effectiveAllProjectIssues, effectiveSelectedIds],
  );

  // Fetch work tags once at list level so rows don't open N subscriptions.
  const tagsQuery = useApiQuery("listWorkTags", {
    workspaceId,
    query: { projectId: project.id },
  });
  useInvalidateOn("work_tag.list_updated", { method: "listWorkTags", args: { workspaceId } });

  const scopedTags = useMemo(
    () => (tagsQuery.data ?? []).filter((tag) => tag.projectId === null || tag.projectId === project.id),
    [project.id, tagsQuery.data],
  );

  // S2: never call setQueriesData on listIssues (so a mutation never clears listIssues's error state).
  // Instead store the confirmed response in `confirmedIssues` and invalidate queries afterward.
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
  });

  const createIssue = useApiMutation("createIssue", {
    invalidates: () => [
      { method: "listIssues", args: { workspaceId } },
      { method: "getProject", args: { workspaceId, projectId: project.id } },
      { method: "listProjects", args: { workspaceId } },
    ],
  });

  // S2: serialize PATCHes per issueId so two edits on the same task never race or settle out of order.
  const patchIssue: PatchIssueFn = useCallback(
    (issueId: string, body: IssuePatch) => {
      const prev = issuePatchQueuesRef.current.get(issueId) ?? Promise.resolve();
      pendingPatchCountsRef.current.set(issueId, (pendingPatchCountsRef.current.get(issueId) ?? 0) + 1);
      const task = prev
        .catch(() => {})
        .then(() => updateIssue.mutateAsync({ workspaceId, issueId, body }))
        .finally(() => {
          const left = (pendingPatchCountsRef.current.get(issueId) ?? 1) - 1;
          if (left <= 0) pendingPatchCountsRef.current.delete(issueId);
          else pendingPatchCountsRef.current.set(issueId, left);
        });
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

  // S2: block stale writes when listIssues sync failed or when a stale listIssues variant
  // (e.g. toggling includeArchived) is refreshing its cached data.
  const syncLocked = issuesError !== null || syncLockSeq !== null || issuesStaleFetching;
  const effectiveCanEdit = canEdit && !syncLocked;

  const defaultColumnId = useMemo(
    () => statuses.find((status) => status.stage === "todo")?.id ?? statuses[0]?.id,
    [statuses],
  );

  const assignableIds = useMemo(
    () => new Set(assignablePeople.map((person) => person.id)),
    [assignablePeople],
  );

  const statusCounts = useMemo(() => {
    const counts = new Map<string, number>();
    const known = new Set(statuses.map((status) => status.id));
    for (const issue of effectiveIssues) {
      const targetId = known.has(issue.columnId)
        ? issue.columnId
        : (statuses.find((status) => status.stage === issue.status)?.id ?? statuses[0]?.id);
      if (targetId === undefined) continue;
      counts.set(targetId, (counts.get(targetId) ?? 0) + 1);
    }
    return counts;
  }, [effectiveIssues, statuses]);

  const nowDate = new Date(clock.now());
  const todayIso = toLocalIsoDate(nowDate);
  const yesterdayIso = addDaysIso(nowDate, -1);
  const tomorrowIso = addDaysIso(nowDate, 1);

  const groups = useMemo<TaskGroup[]>(() => {
    if (state.groupBy === "none") {
      return [
        {
          id: "flat",
          label: project.name,
          items: effectiveIssues,
          quickAddDefaults: { ...(defaultColumnId !== undefined && { columnId: defaultColumnId }) },
          allowQuickAdd: true,
          collapsible: false,
        },
      ];
    }

    if (state.groupBy === "status") {
      const byStatus = new Map<string, Issue[]>();
      const known = new Set(statuses.map((status) => status.id));
      for (const issue of effectiveIssues) {
        const targetId = known.has(issue.columnId)
          ? issue.columnId
          : (statuses.find((status) => status.stage === issue.status)?.id ?? statuses[0]?.id);
        if (targetId === undefined) continue;
        const list = byStatus.get(targetId);
        if (list === undefined) byStatus.set(targetId, [issue]);
        else list.push(issue);
      }
      return statuses
        .map((status) => ({
          id: `status:${status.id}`,
          label: columnName(status),
          tone: statusTone(status),
          items: byStatus.get(status.id) ?? [],
          quickAddDefaults: { columnId: status.id },
          allowQuickAdd: true,
          collapsible: true,
        }))
        .filter((group) => !hasActiveFilter || group.items.length > 0);
    }

    if (state.groupBy === "assignee") {
      const byAssignee = new Map<string, { label: string; personId: string | null; items: Issue[] }>();
      for (const issue of effectiveIssues) {
        if (issue.assignee?.type === "person") {
          const personId = issue.assignee.id;
          const existing = byAssignee.get(personId);
          if (existing !== undefined) {
            existing.items.push(issue);
          } else {
            const name =
              assignablePeople.find((person) => person.id === personId)?.name ?? actors.name(issue.assignee);
            byAssignee.set(personId, { label: name, personId, items: [issue] });
          }
        } else {
          const existing = byAssignee.get("__unassigned");
          if (existing !== undefined) existing.items.push(issue);
          else byAssignee.set("__unassigned", { label: t("nobody"), personId: null, items: [issue] });
        }
      }
      const entries = [...byAssignee.values()].sort((a, b) => {
        if (a.personId === null) return 1;
        if (b.personId === null) return -1;
        return a.label.localeCompare(b.label);
      });
      return entries.map((entry) => {
        // S5: never allow quick-add to assign a new task to a former private-project member.
        const isAssignableMember =
          entry.personId === null || (assignablePeopleReady && assignableIds.has(entry.personId));
        return {
          id: `assignee:${entry.personId ?? "unassigned"}`,
          label: entry.label,
          items: entry.items,
          quickAddDefaults: {
            ...(defaultColumnId !== undefined && { columnId: defaultColumnId }),
            assignee:
              entry.personId !== null && isAssignableMember ? { type: "person", id: entry.personId } : null,
          },
          allowQuickAdd: isAssignableMember,
          collapsible: true,
        };
      });
    }

    if (state.groupBy === "priority") {
      const byPriority = new Map<IssuePriority, Issue[]>();
      for (const issue of effectiveIssues) {
        const list = byPriority.get(issue.priority);
        if (list === undefined) byPriority.set(issue.priority, [issue]);
        else list.push(issue);
      }
      return HUMAN_PRIORITIES.map((priority) => ({
        id: `priority:${priority}`,
        label: t(`priority.${priority}`),
        tone: PRIORITY_TONE[priority],
        items: byPriority.get(priority) ?? [],
        quickAddDefaults: {
          ...(defaultColumnId !== undefined && { columnId: defaultColumnId }),
          priority,
        },
        allowQuickAdd: true,
        collapsible: true,
      })).filter((group) => group.items.length > 0);
    }

    // groupBy === "dueDate"
    const buckets: Record<"overdue" | "today" | "upcoming" | "noDate", Issue[]> = {
      overdue: [],
      today: [],
      upcoming: [],
      noDate: [],
    };
    for (const issue of effectiveIssues) {
      const due = issue.dueDate ? issue.dueDate.slice(0, 10) : null;
      if (due === null) buckets.noDate.push(issue);
      else if (due < todayIso) buckets.overdue.push(issue);
      else if (due === todayIso) buckets.today.push(issue);
      else buckets.upcoming.push(issue);
    }
    const order = [
      { key: "overdue", defaultDueDate: yesterdayIso },
      { key: "today", defaultDueDate: todayIso },
      { key: "upcoming", defaultDueDate: tomorrowIso },
      { key: "noDate", defaultDueDate: null },
    ] as const;
    return order
      .map(({ key, defaultDueDate }) => ({
        id: `dueDate:${key}`,
        label: t(`project.list.due.${key}`),
        tone: DUE_BUCKET_TONE[key],
        items: buckets[key],
        quickAddDefaults: {
          ...(defaultColumnId !== undefined && { columnId: defaultColumnId }),
          dueDate: defaultDueDate,
        },
        allowQuickAdd: true,
        collapsible: true,
      }))
      .filter((group) => group.items.length > 0);
  }, [
    actors,
    assignableIds,
    assignablePeople,
    assignablePeopleReady,
    columnName,
    defaultColumnId,
    effectiveIssues,
    hasActiveFilter,
    project.name,
    state.groupBy,
    statuses,
    t,
    todayIso,
    tomorrowIso,
    yesterdayIso,
  ]);

  const toggleGroupCollapse = (groupId: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const toggleParentCollapse = (issueId: string) => {
    setCollapsedParents((current) => {
      const next = new Set(current);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  };

  const toggleSelectOne = (issueId: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set<string>();
      for (const id of current) {
        if (validProjectIssueIds.has(id)) next.add(id);
      }
      if (checked) {
        if (next.size >= BULK_MAX_SELECTION && !next.has(issueId)) {
          toast.push({ tone: "warning", title: t("project.bulk.limit", { max: BULK_MAX_SELECTION }) });
          return current;
        }
        next.add(issueId);
      } else {
        next.delete(issueId);
      }
      return next;
    });
  };

  const toggleSelectBatch = (ids: readonly string[], select: boolean) => {
    let capped = false;
    setSelectedIds((current) => {
      const next = new Set<string>();
      for (const id of current) {
        if (validProjectIssueIds.has(id)) next.add(id);
      }
      if (select) {
        for (const id of ids) {
          if (next.size >= BULK_MAX_SELECTION && !next.has(id)) {
            capped = true;
            break;
          }
          next.add(id);
        }
      } else {
        for (const id of ids) next.delete(id);
      }
      return next;
    });
    if (capped) {
      toast.push({ tone: "warning", title: t("project.bulk.limit", { max: BULK_MAX_SELECTION }) });
    }
  };

  const removeFromSelection = useCallback((ids: readonly string[]) => {
    const processed = new Set(ids);
    setSelectedIds((current) => {
      const next = new Set<string>();
      for (const id of current) {
        if (!processed.has(id)) next.add(id);
      }
      return next;
    });
  }, []);

  // S6: use per-issue queued mutateAsync + try/finally so concurrent edits on other rows never
  // hijack the observer callback and leave a row stuck in restoring state.
  const handleRestore = async (issue: Issue) => {
    if (!effectiveCanEdit || restoringIds.has(issue.id)) return;
    setRestoringIds((current) => new Set(current).add(issue.id));
    try {
      await patchIssue(issue.id, { archived: false });
      outcome.done(t("issue.restoredDone"));
    } catch (error) {
      outcome.failed(error);
    } finally {
      setRestoringIds((current) => {
        if (!current.has(issue.id)) return current;
        const next = new Set(current);
        next.delete(issue.id);
        return next;
      });
    }
  };

  const handleQuickCreate = async (title: string, defaults: Partial<IssueInput>) => {
    // S5 defense-in-depth: never send an assignee outside assignablePeople on private projects.
    const safeDefaults: Partial<IssueInput> =
      project.visibility === "private" &&
      defaults.assignee !== undefined &&
      defaults.assignee !== null &&
      !assignableIds.has(defaults.assignee.id)
        ? { ...defaults, assignee: null }
        : defaults;

    const created = await createIssue.mutateAsync({
      workspaceId,
      body: {
        title,
        projectId: project.id,
        ...safeDefaults,
      },
    });
    outcome.done(t("new.created", { number: created.number }));
    return created;
  };

  const canQuickAdd = effectiveCanEdit && project.archivedAt === null;

  return (
    <div className="project-overview">
      {statuses.length > 0 && (
        <ul className="project-statuses" aria-label={t("project.statuses.label")}>
          {statuses.map((status) => (
            <li key={status.id} className="project-status">
              <span className="project-tone-dot" data-tone={statusTone(status)} aria-hidden="true" />
              <span>{columnName(status)}</span>
              <span className="project-status__count">{statusCounts.get(status.id) ?? 0}</span>
            </li>
          ))}
        </ul>
      )}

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
          <div className="project-list">
            <EmptyState title={t("project.tasks.empty.title")} description={t("project.tasks.empty.body")} />
            <div className="project-list__group">
              <QuickAddFooter
                groupLabel={project.name}
                canQuickAdd={canQuickAdd}
                defaults={defaultColumnId !== undefined ? { columnId: defaultColumnId } : {}}
                onCreate={handleQuickCreate}
              />
            </div>
          </div>
        )
      ) : issues.length === 0 ? (
        <EmptyState title={t("tracker.none.title")} description={t("tracker.none.body")} />
      ) : (
        <section className="project-list" aria-label={t("project.list.label")}>
          {groups.map((group) => {
            const collapsed = group.collapsible && collapsedGroups.has(group.id);
            const rows = buildGroupRows(group.items, state.sortBy, collapsedParents);
            const groupIds = group.items.map((item) => item.id);
            const selectedInGroup = groupIds.filter((id) => effectiveSelectedIds.has(id)).length;
            const groupCheckState =
              groupIds.length > 0 && selectedInGroup === groupIds.length
                ? true
                : selectedInGroup > 0
                  ? "indeterminate"
                  : false;

            return (
              <section key={group.id} className="project-list__group" aria-label={group.label}>
                {group.collapsible && (
                  <div className="project-list__group-head">
                    {effectiveCanEdit && groupIds.length > 0 && (
                      <div className="project-list__check">
                        <Checkbox
                          label={
                            <span className="vr-visually-hidden">
                              {t("project.list.selectGroup", { name: group.label })}
                            </span>
                          }
                          checked={groupCheckState}
                          onCheckedChange={(checked) => toggleSelectBatch(groupIds, checked === true)}
                        />
                      </div>
                    )}
                    <button
                      type="button"
                      className="project-list__group-toggle"
                      aria-expanded={!collapsed}
                      aria-label={t("project.list.toggleGroup", { name: group.label })}
                      onClick={() => toggleGroupCollapse(group.id)}
                    >
                      {collapsed ? (
                        <ChevronRight size={14} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={14} aria-hidden="true" />
                      )}
                      {group.tone !== undefined && (
                        <span className="project-tone-dot" data-tone={group.tone} aria-hidden="true" />
                      )}
                      <span>{group.label}</span>
                      <span className="project-list__group-count">{group.items.length}</span>
                    </button>
                  </div>
                )}

                {!collapsed && (
                  <>
                    <div
                      className="project-list__columns"
                      aria-hidden={!group.collapsible && effectiveCanEdit ? undefined : true}
                    >
                      <div className="project-list__task-cell">
                        {!group.collapsible && effectiveCanEdit && groupIds.length > 0 && (
                          <div className="project-list__check">
                            <Checkbox
                              label={
                                <span className="vr-visually-hidden">{t("project.list.selectAll")}</span>
                              }
                              checked={groupCheckState}
                              onCheckedChange={(checked) => toggleSelectBatch(groupIds, checked === true)}
                            />
                          </div>
                        )}
                        <span>{t("project.list.colTask")}</span>
                      </div>
                      <span>{t("project.list.colStatus")}</span>
                      <span>{t("project.list.colAssignee")}</span>
                      <span>{t("project.list.colPriority")}</span>
                      <span>{t("project.list.colStartDate")}</span>
                      <span>{t("project.list.colDueDate")}</span>
                      <span>{t("project.list.colTags")}</span>
                    </div>

                    {rows.length > 0 && (
                      <ul className="project-list__rows" aria-label={group.label}>
                        {rows.map((row) => (
                          <ProjectListTaskRow
                            key={row.issue.id}
                            row={row}
                            statuses={statuses}
                            actors={actors}
                            assignablePeople={assignablePeople}
                            assignablePeopleReady={assignablePeopleReady}
                            workTags={scopedTags}
                            canEdit={effectiveCanEdit}
                            selected={effectiveSelectedIds.has(row.issue.id)}
                            expanded={!collapsedParents.has(row.issue.id)}
                            restoring={restoringIds.has(row.issue.id)}
                            onToggleSelect={(checked) => toggleSelectOne(row.issue.id, checked)}
                            onToggleExpand={() => toggleParentCollapse(row.issue.id)}
                            onOpen={() => onOpenTask(row.issue.number)}
                            onPatch={patchIssue}
                            onRestore={() => void handleRestore(row.issue)}
                          />
                        ))}
                      </ul>
                    )}

                    <QuickAddFooter
                      groupLabel={group.label}
                      canQuickAdd={canQuickAdd && group.allowQuickAdd}
                      defaults={group.quickAddDefaults}
                      onCreate={handleQuickCreate}
                    />
                  </>
                )}
              </section>
            );
          })}
        </section>
      )}

      <BulkActionBar
        workspaceId={workspaceId}
        project={project}
        statuses={statuses}
        selectedIssues={selectedIssues}
        canEdit={effectiveCanEdit}
        assignablePeople={assignablePeople}
        assignablePeopleReady={assignablePeopleReady}
        onClearSelection={() => setSelectedIds(new Set())}
        onRemoveFromSelection={removeFromSelection}
      />
    </div>
  );
}

function ProjectListTaskRow({
  row,
  statuses,
  actors,
  assignablePeople,
  assignablePeopleReady,
  workTags,
  canEdit,
  selected,
  expanded,
  restoring,
  onToggleSelect,
  onToggleExpand,
  onOpen,
  onPatch,
  onRestore,
}: {
  row: TreeRow;
  statuses: readonly ProjectStatus[];
  actors: Actors;
  assignablePeople: readonly AssignablePerson[];
  assignablePeopleReady: boolean;
  workTags: readonly WorkTag[];
  canEdit: boolean;
  selected: boolean;
  expanded: boolean;
  restoring: boolean;
  onToggleSelect: (checked: boolean) => void;
  onToggleExpand: () => void;
  onOpen: () => void;
  onPatch: PatchIssueFn;
  onRestore: () => void;
}) {
  const t = useMessages("work");
  const { issue, depth, directChildCount, isOrphanSubtask } = row;
  const archived = (issue.archivedAt ?? null) !== null;
  const totalSubCount = Math.max(directChildCount, issue.subIssues.length);
  const dates = useTaskRowDates(issue, onPatch);

  return (
    <li className="project-list__item">
      <div
        className="project-list__row"
        data-selected={selected ? "true" : undefined}
        data-archived={archived ? "true" : undefined}
        data-depth={depth}
      >
        <div className="project-list__task-cell" data-depth={depth}>
          {canEdit && (
            <div className="project-list__check">
              <Checkbox
                label={
                  <span className="vr-visually-hidden">
                    {t("project.list.selectTask", { number: issue.number, title: issue.title })}
                  </span>
                }
                checked={selected}
                onCheckedChange={(checked) => onToggleSelect(checked === true)}
              />
            </div>
          )}

          {directChildCount > 0 && (
            <button
              type="button"
              className="project-list__expand"
              aria-expanded={expanded}
              aria-label={
                expanded
                  ? t("project.list.collapseSubtasks", { number: issue.number })
                  : t("project.list.expandSubtasks", { number: issue.number })
              }
              onClick={onToggleExpand}
            >
              {expanded ? (
                <ChevronDown size={14} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} aria-hidden="true" />
              )}
            </button>
          )}

          <div className="project-list__title-wrap">
            <div className="project-list__title-line">
              <button type="button" className="project-list__title-btn" onClick={onOpen}>
                <span className="work-row__number">#{issue.number}</span> <span>{issue.title}</span>
              </button>
              {totalSubCount > 0 && (
                <span
                  className="project-list__sub-badge"
                  title={t("project.list.subtaskCount", { count: totalSubCount })}
                >
                  {totalSubCount}
                </span>
              )}
              {archived && (
                <>
                  <span className="project-list__archived-badge">{t("project.archived")}</span>
                  {canEdit && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<ArchiveRestore size={12} />}
                      aria-label={t("project.list.restoreOf", { number: issue.number })}
                      loading={restoring}
                      onClick={onRestore}
                    >
                      {t("project.list.restore")}
                    </Button>
                  )}
                </>
              )}
            </div>
            {isOrphanSubtask && issue.parent !== null && (
              <span className="project-list__parent-ref">
                {t("project.list.parentRef", {
                  number: issue.parent.number,
                  title: issue.parent.title,
                })}
              </span>
            )}
          </div>
        </div>

        <TaskStatusCell
          issue={issue}
          statuses={statuses}
          canEdit={canEdit}
          archived={archived}
          onPatch={onPatch}
        />

        <TaskAssigneeCell
          issue={issue}
          actors={actors}
          assignablePeople={assignablePeople}
          assignablePeopleReady={assignablePeopleReady}
          canEdit={canEdit}
          archived={archived}
          onPatch={onPatch}
        />

        <TaskPriorityCell issue={issue} canEdit={canEdit} archived={archived} onPatch={onPatch} />

        <TaskDateCell issue={issue} kind="startDate" dates={dates} canEdit={canEdit} archived={archived} />

        <TaskDateCell issue={issue} kind="dueDate" dates={dates} canEdit={canEdit} archived={archived} />

        <TaskInlineTagsCell
          issue={issue}
          workTags={workTags}
          canEdit={canEdit}
          archived={archived}
          onPatch={onPatch}
        />
      </div>
    </li>
  );
}

/**
 * Inline quick-add footer at the end of a group: Enter creates a task inheriting the group's field.
 * Stays mounted while open so typed drafts survive transient permission revalidation locks (S3).
 */
function QuickAddFooter({
  groupLabel,
  canQuickAdd,
  defaults,
  onCreate,
}: {
  groupLabel: string;
  canQuickAdd: boolean;
  defaults: Partial<IssueInput>;
  onCreate: (title: string, defaults: Partial<IssueInput>) => Promise<Issue>;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  if (!open) {
    if (!canQuickAdd) return null;
    return (
      <div className="project-list__quick-add">
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size={14} />}
          aria-label={t("project.list.quickAddIn", { name: groupLabel })}
          onClick={() => setOpen(true)}
        >
          {t("project.list.quickAdd")}
        </Button>
      </div>
    );
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!canQuickAdd || trimmed === "" || creating) return;
    setCreating(true);
    void onCreate(trimmed, defaults)
      .then(() => {
        setTitle("");
        inputRef.current?.focus();
      })
      .catch((error) => {
        outcome.failed(error);
      })
      .finally(() => {
        setCreating(false);
      });
  };

  return (
    <form className="project-list__quick-add" onSubmit={handleSubmit}>
      <Input
        ref={inputRef}
        autoFocus
        size="sm"
        className="project-list__quick-add-input"
        aria-label={t("project.list.quickAddIn", { name: groupLabel })}
        placeholder={t("project.list.quickAddPlaceholder")}
        value={title}
        maxLength={TITLE_MAX}
        disabled={creating || !canQuickAdd}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !creating) {
            event.preventDefault();
            setTitle("");
            setOpen(false);
          }
        }}
      />
      <Button
        type="submit"
        size="sm"
        variant="primary"
        disabled={!canQuickAdd || title.trim() === "" || creating}
        loading={creating}
      >
        {t("form.add")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={creating}
        onClick={() => {
          setTitle("");
          setOpen(false);
        }}
      >
        {common("action.cancel")}
      </Button>
    </form>
  );
}
