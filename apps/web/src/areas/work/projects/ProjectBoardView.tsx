// Project Kanban board view: columns per custom project status (in position order) synchronized with
// ProjectShell state, @dnd-kit/react pointer drag + localized keyboard carry + accessible move menu,
// manual reordering via updateIssue({ columnId, after }) restricted to status-only changes when an
// explicit sort is active, column quick-add footers inheriting columnId, and fail-closed locking with
// optimistic rollback and 403/404 permission invalidation.
import "../../../styles/projects-board.css";
import { Accessibility, Feedback, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider, type DragMoveEvent, useDroppable } from "@dnd-kit/react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  Issue,
  IssueChecklist,
  IssueInput,
  IssuePatch,
  IssuePriority,
  IssueStage,
  ProjectStatus,
} from "@vanr/contract";
import { Button, Callout, EmptyState, Input } from "@vanr/ui";
import { Plus } from "lucide-react";
import {
  type ComponentProps,
  type FormEvent,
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
import { useClock } from "../../../platform/clock.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { positionBetween, TITLE_MAX, useActors, useColumnName, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { BoardCard, type CardProgress } from "./BoardCard.tsx";
import type { ProjectSortBy, ProjectViewProps } from "./ProjectShell.tsx";
import { statusTone } from "./TaskInlineCells.tsx";

const WORKSPACE_ISSUE_LIMIT = 1_000;
const ANY_COLUMN = "project-board-card";
const CHECKLIST_STALE_MS = 30_000;

const PRIORITY_RANK: Record<IssuePriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

export type BoardPlaces = readonly (readonly string[])[];
export type BoardArrow = "up" | "down" | "left" | "right";

const ARROWS: Readonly<Record<string, BoardArrow>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** The places with one card put at an index of a column; unchanged if already there. */
export function placeCard(places: BoardPlaces, id: string, column: number, index: number): BoardPlaces {
  if (places[column] === undefined) return places;
  const at = Math.min(Math.max(index, 0), places[column].filter((each) => each !== id).length);
  if (places[column][at] === id) return places;
  return places.map((ids, each) => {
    const rest = ids.filter((other) => other !== id);
    return each === column ? rest.toSpliced(at, 0, id) : rest;
  });
}

/** The places after one keyboard arrow step: up/down within the column, left/right across columns. */
export function stepCard(
  places: BoardPlaces,
  id: string,
  arrow: BoardArrow,
  can: { across: boolean; within: boolean },
): BoardPlaces {
  const column = places.findIndex((ids) => ids.includes(id));
  if (column < 0) return places;
  const index = places[column]?.indexOf(id) ?? -1;
  if (arrow === "up" || arrow === "down") {
    return can.within ? placeCard(places, id, column, index + (arrow === "up" ? -1 : 1)) : places;
  }
  const beside = column + (arrow === "left" ? -1 : 1);
  if (!can.across || places[beside] === undefined) return places;
  return placeCard(places, id, beside, can.within ? index : 0);
}

function compareBoardTasks(a: Issue, b: Issue, sortBy: ProjectSortBy): number {
  switch (sortBy) {
    case "priority":
      return (
        PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
        a.boardPosition - b.boardPosition ||
        b.number - a.number ||
        a.id.localeCompare(b.id)
      );
    case "dueDate": {
      const ad = a.dueDate ? a.dueDate.slice(0, 10) : null;
      const bd = b.dueDate ? b.dueDate.slice(0, 10) : null;
      if (ad !== null && bd !== null && ad !== bd) return ad.localeCompare(bd);
      if (ad !== null && bd === null) return -1;
      if (ad === null && bd !== null) return 1;
      return a.boardPosition - b.boardPosition || b.number - a.number || a.id.localeCompare(b.id);
    }
    case "updatedAt":
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number || a.id.localeCompare(b.id);
    case "title":
      return a.title.localeCompare(b.title) || a.number - b.number || a.id.localeCompare(b.id);
    default:
      return a.boardPosition - b.boardPosition || b.number - a.number || a.id.localeCompare(b.id);
  }
}

function toLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const SENSORS = [
  PointerSensor.configure({
    preventActivation: (event) =>
      event.target instanceof Element &&
      event.target.closest("select, input, textarea, a, [data-no-drag]") !== null,
    activationConstraints: (event) =>
      event.pointerType === "touch"
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })],
  }),
];

type Plugins = Exclude<ComponentProps<typeof DragDropProvider>["plugins"], undefined>;
const PLUGINS: Plugins = (defaults) =>
  defaults.flatMap((plugin) =>
    plugin === Accessibility
      ? []
      : [plugin === Feedback ? Feedback.configure({ dropAnimation: null }) : plugin],
  );

const columnDropId = (statusId: string) => `status:${statusId}`;

type ColumnMidpoints = { mids: number[]; monotonic: boolean };
type MidpointCache = {
  places: BoardPlaces;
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

const BoardColumn = memo(function BoardColumn({
  id,
  accept,
  label,
  disabled,
  children,
}: {
  id: string;
  accept: string;
  label: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const { ref, isDropTarget } = useDroppable({ id, accept, disabled });
  return (
    <section
      ref={ref}
      className="project-board__column"
      aria-label={label}
      data-column={id}
      data-over={isDropTarget ? "true" : undefined}
    >
      {children}
    </section>
  );
});

type OptimisticMove = {
  readonly token: number;
  readonly columnId: string;
  readonly status: IssueStage;
  readonly boardPosition: number;
};

export function ProjectBoardView({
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
  hasActiveFilter,
}: ProjectViewProps) {
  const t = useMessages("work");
  const clock = useClock();
  const actors = useActors(workspaceId);
  const columnName = useColumnName();
  const outcome = useOutcome();
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const helpId = useId();
  const boardRef = useRef<HTMLElement>(null);

  const [confirmedIssues, setConfirmedIssues] = useState<
    ReadonlyMap<string, { issue: Issue; confirmedAfterSeq: number }>
  >(() => new Map());
  const [optimisticMoves, setOptimisticMoves] = useState<ReadonlyMap<string, OptimisticMove>>(
    () => new Map(),
  );
  const [syncLockSeq, setSyncLockSeq] = useState<number | null>(null);

  const latestSyncSeqRef = useRef(0);
  latestSyncSeqRef.current = Math.max(latestSyncSeqRef.current, issuesSyncSeq, issuesVariantSyncSeq);
  const issuePatchQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const issueQueueGenRef = useRef<Map<string, number>>(new Map());
  const moveTokenRef = useRef(0);

  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      for (const [id, gen] of issueQueueGenRef.current.entries()) {
        issueQueueGenRef.current.set(id, gen + 1);
      }
      setConfirmedIssues(new Map());
      setOptimisticMoves(new Map());
      setSyncLockSeq(null);
      setHeld(null);
      setMoved(null);
    }
  }, [project.id]);

  // S2: lock writes on listIssues error until a real successful fetch of the active variant completes.
  useEffect(() => {
    if (issuesError !== null) {
      setSyncLockSeq((current) => current ?? issuesVariantSyncSeq);
    } else if (syncLockSeq !== null && issuesVariantSyncSeq > syncLockSeq) {
      setSyncLockSeq(null);
    }
  }, [issuesError, issuesVariantSyncSeq, syncLockSeq]);

  const tagsQuery = useApiQuery("listWorkTags", {
    workspaceId,
    query: { projectId: project.id },
  });
  useInvalidateOn("work_tag.list_updated", { method: "listWorkTags", args: { workspaceId } });

  const scopedTags = useMemo(
    () => (tagsQuery.data ?? []).filter((tag) => tag.projectId === null || tag.projectId === project.id),
    [project.id, tagsQuery.data],
  );

  const syncLocked = issuesError !== null || syncLockSeq !== null || issuesStaleFetching;
  const effectiveCanEdit = canEdit && !syncLocked;
  const canQuickAdd = effectiveCanEdit && project.archivedAt === null;
  const within = state.sortBy === "manual";
  const across = effectiveCanEdit && statuses.length > 1;
  const allowWithin = effectiveCanEdit && within;

  // Always reflect live edit/sync/project guards when queued moves wake up to dispatch.
  const mountedRef = useRef(true);
  const liveGuardRef = useRef({ effectiveCanEdit, projectId: project.id });
  liveGuardRef.current = { effectiveCanEdit, projectId: project.id };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const [id, gen] of issueQueueGenRef.current) {
        issueQueueGenRef.current.set(id, gen + 1);
      }
    };
  }, []);

  const resolveIssue = useCallback(
    (issue: Issue): Issue => {
      const confirmed = confirmedIssues.get(issue.id);
      const base =
        confirmed !== undefined && issuesVariantSyncSeq <= confirmed.confirmedAfterSeq
          ? confirmed.issue
          : issue;
      const pending = optimisticMoves.get(issue.id);
      if (pending === undefined) return base;
      return {
        ...base,
        columnId: pending.columnId,
        status: pending.status,
        boardPosition: pending.boardPosition,
      };
    },
    [confirmedIssues, issuesVariantSyncSeq, optimisticMoves],
  );

  const effectiveIssues = useMemo(
    () => (confirmedIssues.size === 0 && optimisticMoves.size === 0 ? issues : issues.map(resolveIssue)),
    [confirmedIssues.size, issues, optimisticMoves.size, resolveIssue],
  );

  const effectiveAllProjectIssues = useMemo(
    () =>
      confirmedIssues.size === 0 && optimisticMoves.size === 0
        ? allProjectIssues
        : allProjectIssues.map(resolveIssue),
    [allProjectIssues, confirmedIssues.size, optimisticMoves.size, resolveIssue],
  );

  const issuesById = useMemo(
    () => new Map(effectiveIssues.map((issue) => [issue.id, issue])),
    [effectiveIssues],
  );

  const subtaskProgressById = useMemo(() => {
    const childrenByParent = new Map<string, Issue[]>();
    for (const issue of effectiveAllProjectIssues) {
      const parentId = issue.parent?.id ?? null;
      if (parentId === null || parentId === issue.id) continue;
      const list = childrenByParent.get(parentId);
      if (list === undefined) childrenByParent.set(parentId, [issue]);
      else list.push(issue);
    }
    const map = new Map<string, CardProgress>();
    for (const issue of effectiveIssues) {
      if (issue.subIssues.length > 0) {
        const done = issue.subIssues.filter((sub) => sub.status === "done").length;
        map.set(issue.id, { done, total: issue.subIssues.length });
      } else {
        const children = childrenByParent.get(issue.id);
        if (children !== undefined && children.length > 0) {
          const done = children.filter((child) => child.status === "done").length;
          map.set(issue.id, { done, total: children.length });
        }
      }
    }
    return map;
  }, [effectiveAllProjectIssues, effectiveIssues]);

  // Load checklists for visible board tasks on cold cache, failing safe to [] on 403/404.
  const checklistQueries = useQueries({
    queries: effectiveIssues.map((issue) => ({
      queryKey: queryKey(client, "listIssueChecklists", { workspaceId, issueId: issue.id }),
      queryFn: async () => {
        try {
          return await client.api.listIssueChecklists({ workspaceId, issueId: issue.id });
        } catch (error) {
          if (isApiError(error) && (error.status === 403 || error.status === 404)) {
            return [] as IssueChecklist[];
          }
          throw error;
        }
      },
      staleTime: CHECKLIST_STALE_MS,
      retry: false,
      enabled: !issuesLoading && issuesError === null,
    })),
  });

  const checklistProgressById = useMemo(() => {
    const map = new Map<string, CardProgress>();
    for (let i = 0; i < effectiveIssues.length; i += 1) {
      const issue = effectiveIssues[i];
      const lists = checklistQueries[i]?.data;
      if (issue === undefined || lists === undefined || lists.length === 0) continue;
      let total = 0;
      let done = 0;
      for (const list of lists) {
        for (const item of list.items) {
          total += 1;
          if (item.done) done += 1;
        }
      }
      if (total > 0) map.set(issue.id, { done, total });
    }
    return map;
  }, [checklistQueries, effectiveIssues]);

  const statusById = useMemo(() => new Map(statuses.map((status) => [status.id, status])), [statuses]);

  const columnsData = useMemo(() => {
    const buckets = new Map<string, Issue[]>(statuses.map((status) => [status.id, []]));
    for (const issue of effectiveIssues) {
      const targetId = statusById.has(issue.columnId)
        ? issue.columnId
        : (statuses.find((status) => status.stage === issue.status)?.id ?? statuses[0]?.id);
      if (targetId === undefined) continue;
      buckets.get(targetId)?.push(issue);
    }
    return statuses.map((status) => ({
      status,
      items: (buckets.get(status.id) ?? []).toSorted((a, b) => compareBoardTasks(a, b, state.sortBy)),
    }));
  }, [effectiveIssues, state.sortBy, statusById, statuses]);

  const saved = useMemo<BoardPlaces>(
    () => columnsData.map((col) => col.items.map((issue) => issue.id)),
    [columnsData],
  );

  const savedColumnById = useMemo(() => {
    const map = new Map<string, number>();
    for (const [colIndex, ids] of saved.entries()) {
      for (const id of ids) map.set(id, colIndex);
    }
    return map;
  }, [saved]);

  const columnsKey = useMemo(() => statuses.map((status) => status.id).join("\n"), [statuses]);
  const [moved, setMoved] = useState<{ columnsKey: string; places: BoardPlaces } | null>(null);
  const setMoving = useCallback(
    (places: BoardPlaces | null) => setMoved(places === null ? null : { columnsKey, places }),
    [columnsKey],
  );
  const [held, setHeld] = useState<string | null>(null);
  const [said, setSaid] = useState("");

  // Drop active carry if editing locks or if the held card leaves the board.
  useEffect(() => {
    if (!effectiveCanEdit || (held !== null && !issuesById.has(held))) {
      setHeld(null);
      setMoving(null);
    }
  }, [effectiveCanEdit, held, issuesById, setMoving]);

  const places = moved?.columnsKey === columnsKey ? moved.places : saved;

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

  const invalidateOnAuthFailure = useCallback(() => {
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
  }, [client, project.id, queryClient, workspaceId]);

  const sendMove = useCallback(
    (issue: Issue, targetStatus: ProjectStatus, body: IssuePatch, optimisticBoardPosition: number) => {
      if (!effectiveCanEdit || (issue.archivedAt ?? null) !== null) return;
      moveTokenRef.current += 1;
      const token = moveTokenRef.current;
      const myGen = issueQueueGenRef.current.get(issue.id) ?? 0;
      const enqueueProjectId = project.id;

      setOptimisticMoves((current) => {
        const next = new Map(current);
        next.set(issue.id, {
          token,
          columnId: targetStatus.id,
          status: targetStatus.stage,
          boardPosition: optimisticBoardPosition,
        });
        return next;
      });

      const prev = issuePatchQueuesRef.current.get(issue.id) ?? Promise.resolve();
      const task = prev
        .catch(() => {})
        .then(async () => {
          const currentGen = issueQueueGenRef.current.get(issue.id) ?? 0;
          if (!mountedRef.current || currentGen !== myGen) {
            if (mountedRef.current) {
              setOptimisticMoves((current) => {
                if (current.get(issue.id)?.token !== token) return current;
                const next = new Map(current);
                next.delete(issue.id);
                return next;
              });
            }
            return;
          }
          // Re-check live permission & sync state immediately before dispatching.
          if (!liveGuardRef.current.effectiveCanEdit || liveGuardRef.current.projectId !== enqueueProjectId) {
            issueQueueGenRef.current.set(issue.id, currentGen + 1);
            if (mountedRef.current) {
              setOptimisticMoves((current) => {
                if (!current.has(issue.id)) return current;
                const next = new Map(current);
                next.delete(issue.id);
                return next;
              });
            }
            return;
          }
          await updateIssue.mutateAsync({ workspaceId, issueId: issue.id, body });
          if (mountedRef.current) {
            setOptimisticMoves((current) => {
              if (current.get(issue.id)?.token !== token) return current;
              const next = new Map(current);
              next.delete(issue.id);
              return next;
            });
          }
        })
        .catch((error) => {
          // Abort any dependent queued moves for this issue and roll back optimistic state immediately.
          issueQueueGenRef.current.set(issue.id, myGen + 1);
          setOptimisticMoves((current) => {
            if (!current.has(issue.id)) return current;
            const next = new Map(current);
            next.delete(issue.id);
            return next;
          });
          if (isApiError(error) && (error.status === 403 || error.status === 404)) {
            setConfirmedIssues((current) => {
              if (!current.has(issue.id)) return current;
              const next = new Map(current);
              next.delete(issue.id);
              return next;
            });
            invalidateOnAuthFailure();
          }
          outcome.failed(error, t("board.moveFailed", { number: issue.number }));
        });
      const tail = task.then(
        () => {},
        () => {},
      );
      issuePatchQueuesRef.current.set(issue.id, tail);
      void tail.finally(() => {
        if (issuePatchQueuesRef.current.get(issue.id) === tail) {
          issuePatchQueuesRef.current.delete(issue.id);
        }
      });
    },
    [effectiveCanEdit, invalidateOnAuthFailure, outcome, project.id, t, updateIssue, workspaceId],
  );

  const commitPlacement = useCallback(
    (id: string, at: BoardPlaces) => {
      if (!effectiveCanEdit) {
        setMoving(null);
        return;
      }
      const issue = issuesById.get(id);
      const columnIndex = at.findIndex((ids) => ids.includes(id));
      const targetStatus = statuses[columnIndex];
      const fromColumnIndex = saved.findIndex((ids) => ids.includes(id));
      const destIds = at[columnIndex] ?? [];
      const cardIndex = destIds.indexOf(id);
      const crossed = columnIndex !== fromColumnIndex;
      const reordered = !crossed && within && saved[fromColumnIndex]?.[cardIndex] !== id;

      setMoving(null);
      if (issue === undefined || targetStatus === undefined || (!crossed && !reordered)) return;

      if (!within) {
        // Explicit sort is active: only update columnId, never send `after`.
        if (!crossed) return;
        sendMove(issue, targetStatus, { columnId: targetStatus.id }, issue.boardPosition);
        return;
      }

      const prevId = cardIndex > 0 ? (destIds[cardIndex - 1] ?? null) : null;
      const nextId = destIds[cardIndex + 1];
      const prevIssue = prevId !== null ? issuesById.get(prevId) : undefined;
      const nextIssue = nextId !== undefined ? issuesById.get(nextId) : undefined;
      const optimisticPos = positionBetween(prevIssue?.boardPosition, nextIssue?.boardPosition);

      const patch: IssuePatch = {
        ...(crossed && { columnId: targetStatus.id }),
        after: prevId,
      };
      sendMove(issue, targetStatus, patch, optimisticPos);
    },
    [effectiveCanEdit, issuesById, saved, sendMove, setMoving, statuses, within],
  );

  const handleMoveToStatus = useCallback(
    (issue: Issue, targetStatusId: string) => {
      if (!effectiveCanEdit || (issue.archivedAt ?? null) !== null) return;
      const targetIndex = statuses.findIndex((status) => status.id === targetStatusId);
      const targetStatus = statuses[targetIndex];
      if (targetStatus === undefined || targetStatus.id === issue.columnId) return;
      const firstId = saved[targetIndex]?.[0];
      const firstIssue = firstId !== undefined ? issuesById.get(firstId) : undefined;
      const optimisticPos = within
        ? positionBetween(undefined, firstIssue?.boardPosition)
        : issue.boardPosition;
      // Menu status change moves across columns without sending `after` when sorted explicitly.
      const patch: IssuePatch = within
        ? { columnId: targetStatus.id, after: null }
        : { columnId: targetStatus.id };
      sendMove(issue, targetStatus, patch, optimisticPos);
      setSaid(
        t(within ? "board.dropped" : "project.board.droppedSorted", {
          number: issue.number,
          column: columnName(targetStatus),
          position: 1,
          total: (saved[targetIndex]?.length ?? 0) + 1,
        }),
      );
    },
    [columnName, effectiveCanEdit, issuesById, saved, sendMove, statuses, t, within],
  );

  const handleStepPosition = useCallback(
    (issue: Issue, delta: -1 | 1) => {
      if (!effectiveCanEdit || !within || (issue.archivedAt ?? null) !== null) return;
      const colIndex = savedColumnById.get(issue.id);
      if (colIndex === undefined) return;
      const ids = saved[colIndex] ?? [];
      const currentIndex = ids.indexOf(issue.id);
      const targetIndex = currentIndex + delta;
      if (currentIndex < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
      const nextPlaces = placeCard(saved, issue.id, colIndex, targetIndex);
      commitPlacement(issue.id, nextPlaces);
      const colStatus = statuses[colIndex];
      if (colStatus !== undefined) {
        setSaid(
          t("board.dropped", {
            number: issue.number,
            column: columnName(colStatus),
            position: targetIndex + 1,
            total: ids.length,
          }),
        );
      }
    },
    [columnName, commitPlacement, effectiveCanEdit, saved, savedColumnById, statuses, t, within],
  );

  // ---------- Keyboard carry ----------

  const gripRef = useRef<string | null>(null);
  const gripOf = (id: string) =>
    boardRef.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(id)}"] [data-grip]`) ?? null;

  useLayoutEffect(() => {
    if (gripRef.current !== null && document.activeElement === document.body) {
      gripOf(gripRef.current)?.focus();
    }
  });

  const where = (at: BoardPlaces, id: string) => {
    const colIndex = at.findIndex((ids) => ids.includes(id));
    const ids = at[colIndex] ?? [];
    const issue = issuesById.get(id);
    const status = statuses[colIndex];
    return {
      number: issue?.number ?? 0,
      column: status !== undefined ? columnName(status) : "",
      position: ids.indexOf(id) + 1,
      total: ids.length,
    };
  };

  const putBack = (id: string) => {
    const fromCol = savedColumnById.get(id);
    const home = fromCol !== undefined ? statuses[fromCol] : undefined;
    const issue = issuesById.get(id);
    setHeld(null);
    setMoving(null);
    setSaid(
      t("board.cancelled", {
        number: issue?.number ?? 0,
        column: home !== undefined ? columnName(home) : "",
      }),
    );
  };

  const toggleHold = (id: string) => {
    if (!effectiveCanEdit) return;
    gripRef.current = id;
    if (held === id) {
      const target = places;
      setHeld(null);
      setSaid(t(within ? "board.dropped" : "project.board.droppedSorted", where(target, id)));
      commitPlacement(id, target);
    } else {
      setHeld(id);
      setMoving(saved);
      setSaid(t(within ? "board.picked" : "project.board.pickedSorted", where(saved, id)));
    }
  };

  const keyStep = (id: string, event: KeyboardEvent) => {
    if (!effectiveCanEdit) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      toggleHold(id);
      return;
    }
    if (held !== id) return;
    const arrow = ARROWS[event.key];
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      putBack(id);
      return;
    }
    if (arrow !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      const next = stepCard(places, id, arrow, { across, within: allowWithin });
      if (next !== places) {
        setMoving(next);
        setSaid(t(within ? "board.moving" : "project.board.movingSorted", where(next, id)));
      }
    }
  };

  const leaveHold = (id: string) => {
    setTimeout(() => {
      if (gripRef.current !== id || !document.hasFocus() || document.activeElement === gripOf(id)) return;
      gripRef.current = null;
      if (held === id) putBack(id);
    });
  };

  const keyboardActions = useRef({ toggleHold, keyStep, leaveHold });
  useLayoutEffect(() => {
    keyboardActions.current = { toggleHold, keyStep, leaveHold };
  });
  const onToggleHold = useCallback((id: string) => keyboardActions.current.toggleHold(id), []);
  const onKeyStep = useCallback(
    (id: string, event: KeyboardEvent) => keyboardActions.current.keyStep(id, event),
    [],
  );
  const onLeaveHold = useCallback((id: string) => keyboardActions.current.leaveHold(id), []);

  // ---------- Pointer drag (@dnd-kit/react) ----------

  const midpointCache = useRef<MidpointCache | null>(null);
  useLayoutEffect(() => {
    if (midpointCache.current?.places !== places) {
      midpointCache.current = null;
    }
  }, [places]);

  useEffect(() => {
    const invalidate = () => {
      midpointCache.current = null;
    };
    const boardEl = boardRef.current;
    window.addEventListener("scroll", invalidate, { capture: true, passive: true });
    window.addEventListener("resize", invalidate, { passive: true });
    boardEl?.addEventListener("scroll", invalidate, { passive: true });
    const observer =
      boardEl !== null && typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidate) : null;
    if (boardEl !== null) observer?.observe(boardEl);
    return () => {
      window.removeEventListener("scroll", invalidate, { capture: true });
      window.removeEventListener("resize", invalidate);
      boardEl?.removeEventListener("scroll", invalidate);
      observer?.disconnect();
    };
  }, []);

  const under = (
    id: string,
    { x, y }: { x: number; y: number },
    fallbackTargetId?: string | number | null,
  ): BoardPlaces => {
    const boardEl = boardRef.current;
    let column = -1;
    if (boardEl !== null && typeof document.elementsFromPoint === "function") {
      const hit = document.elementsFromPoint(x, y).find((each) => each.parentElement === boardEl);
      if (hit !== undefined) {
        const { children } = boardEl;
        for (let i = 0; i < children.length; i += 1) {
          if (children[i] === hit) {
            column = i;
            break;
          }
        }
      }
    }
    if (column < 0 && typeof fallbackTargetId === "string" && fallbackTargetId.startsWith("status:")) {
      const targetStatusId = fallbackTargetId.slice("status:".length);
      column = statuses.findIndex((status) => status.id === targetStatusId);
    }

    const home = savedColumnById.get(id) ?? -1;
    if (column < 0 || (column !== home && !across) || (column === home && !allowWithin)) return saved;
    if (!allowWithin) {
      return placeCard(places, id, column, 0);
    }

    let cache = midpointCache.current;
    if (cache === null || cache.places !== places || cache.draggedId !== id) {
      cache = { places, draggedId: id, columns: new Map() };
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

  const follow = (operation: DragMoveEvent["operation"], at: { x: number; y: number }) => {
    if (!effectiveCanEdit || typeof operation.source?.id !== "string") return null;
    const next = under(operation.source.id, at, operation.target?.id ?? null);
    if (next !== places) setMoving(next);
    return { id: operation.source.id, next };
  };

  const handleQuickCreate = useCallback(
    async (title: string, defaults: Partial<IssueInput>) => {
      if (!canQuickAdd) throw new Error("Read-only board");
      try {
        const created = await createIssue.mutateAsync({
          workspaceId,
          body: {
            title,
            projectId: project.id,
            ...defaults,
          },
        });
        outcome.done(t("new.created", { number: created.number }));
        return created;
      } catch (error) {
        if (isApiError(error) && (error.status === 403 || error.status === 404)) {
          invalidateOnAuthFailure();
        }
        throw error;
      }
    },
    [canQuickAdd, createIssue, invalidateOnAuthFailure, outcome, project.id, t, workspaceId],
  );

  const todayIso = toLocalIsoDate(new Date(clock.now()));

  return (
    <div className="project-board-wrap">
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
      ) : statuses.length === 0 ? (
        <EmptyState title={t("project.tasks.empty.title")} description={t("project.tasks.empty.body")} />
      ) : hasActiveFilter && issues.length === 0 ? (
        <EmptyState title={t("tracker.none.title")} description={t("tracker.none.body")} />
      ) : (
        <>
          {!within && effectiveCanEdit && (
            <p className="project-board__notice">
              {t("project.board.sortedNotice", {
                sort: t(`project.toolbar.sort.${state.sortBy}`),
              })}
            </p>
          )}
          <p id={helpId} className="vr-visually-hidden">
            {t(within ? "project.board.grabHint" : "project.board.grabHintSorted")}
          </p>
          <p className="vr-visually-hidden" role="status" aria-live="assertive">
            {said}
          </p>
          <DragDropProvider
            sensors={SENSORS}
            plugins={PLUGINS}
            onDragStart={() => {
              if (!effectiveCanEdit) return;
              midpointCache.current = null;
              setMoving(saved);
            }}
            onDragMove={({ operation, to }) => void follow(operation, to ?? operation.position.current)}
            onDragOver={({ operation }) => void follow(operation, operation.position.current)}
            onDragEnd={({ operation, canceled }) => {
              midpointCache.current = null;
              const last =
                canceled || !effectiveCanEdit ? null : follow(operation, operation.position.current);
              midpointCache.current = null;
              if (last === null) setMoving(null);
              else commitPlacement(last.id, last.next);
            }}
          >
            <section ref={boardRef} className="project-board" aria-label={t("project.board.label")}>
              {statuses.map((status, colIndex) => {
                const colIds = places[colIndex] ?? [];
                const name = columnName(status);
                const tone = statusTone(status);
                const dropId = columnDropId(status.id);

                return (
                  <BoardColumn
                    key={status.id}
                    id={dropId}
                    accept={across ? ANY_COLUMN : dropId}
                    label={t("board.column", { name, count: colIds.length })}
                    disabled={!effectiveCanEdit}
                  >
                    <header className="project-board__column-head">
                      <span className="project-board__column-pill" data-tone={tone}>
                        <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                        <span className="project-board__column-name">{name}</span>
                      </span>
                      <span className="project-board__column-count" aria-hidden="true">
                        {colIds.length}
                      </span>
                    </header>

                    {colIds.length === 0 ? (
                      <p className="project-board__empty">{t("board.emptyColumn")}</p>
                    ) : (
                      <ol className="project-board__cards" aria-label={name}>
                        {colIds.map((cardId, cardIndex) => {
                          const issue = issuesById.get(cardId);
                          if (issue === undefined) return null;
                          const subtasks = subtaskProgressById.get(issue.id);
                          const checklist = checklistProgressById.get(issue.id);
                          return (
                            <BoardCard
                              key={issue.id}
                              issue={issue}
                              currentStatusId={status.id}
                              statuses={statuses}
                              actors={actors}
                              assignablePeople={assignablePeople}
                              workTags={scopedTags}
                              todayIso={todayIso}
                              {...(subtasks !== undefined && { subtasks })}
                              {...(checklist !== undefined && { checklist })}
                              canMove={effectiveCanEdit}
                              allowReorder={allowWithin}
                              canMoveUp={cardIndex > 0}
                              canMoveDown={cardIndex < colIds.length - 1}
                              held={held === issue.id}
                              dragType={across ? ANY_COLUMN : dropId}
                              helpId={helpId}
                              onOpen={onOpenTask}
                              onToggleHold={onToggleHold}
                              onKeyStep={onKeyStep}
                              onLeaveHold={onLeaveHold}
                              onMoveToStatus={handleMoveToStatus}
                              onStepPosition={handleStepPosition}
                            />
                          );
                        })}
                      </ol>
                    )}

                    <ColumnQuickAddFooter
                      statusId={status.id}
                      statusLabel={name}
                      canQuickAdd={canQuickAdd}
                      onCreate={handleQuickCreate}
                    />
                  </BoardColumn>
                );
              })}
            </section>
          </DragDropProvider>
        </>
      )}
    </div>
  );
}

/**
 * Column quick-add footer inheriting columnId. Keeps open drafts mounted across transient revalidation locks.
 */
function ColumnQuickAddFooter({
  statusId,
  statusLabel,
  canQuickAdd,
  onCreate,
}: {
  statusId: string;
  statusLabel: string;
  canQuickAdd: boolean;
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
      <div className="project-board__quick-add">
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size={14} />}
          aria-label={t("project.list.quickAddIn", { name: statusLabel })}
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
    void onCreate(trimmed, { columnId: statusId })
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
    <form className="project-board__quick-add" onSubmit={handleSubmit}>
      <Input
        ref={inputRef}
        autoFocus
        size="sm"
        aria-label={t("project.list.quickAddIn", { name: statusLabel })}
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
      <div className="project-board__quick-add-actions">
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
      </div>
    </form>
  );
}

export default ProjectBoardView;
