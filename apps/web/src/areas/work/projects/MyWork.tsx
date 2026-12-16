// My Work screen: open human tasks assigned to the signed-in user, grouped into Overdue,
// Today, Upcoming and No date, with 1-click completion, inline due date & priority editing,
// project badges, live fail-closed per-project write permissions, midnight/visibility date
// rollover, and the shared TaskPeek side panel.
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import {
  prefixKey,
  queryKey,
  shouldRetry,
  useApiMutation,
  useApiQuery,
  useVanrClient,
} from "@vanr/client/react";
import {
  can,
  type Issue,
  type IssuePatch,
  type IssuePriority,
  type Me,
  type MyWorkResponse,
  type Project,
  type ProjectMember,
} from "@vanr/contract";
import { Button, EmptyState, Group, Input, Screen, Select, SelectItem } from "@vanr/ui";
import { Check } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { useRuntime } from "../../../app/context.tsx";
import { useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useLiveSession } from "../../../session/react.tsx";
import { ISSUES_REFRESH_MS, PRIORITIES, useOutcome } from "../issues/shared.tsx";
import { TaskPeek } from "./TaskPeek.tsx";

const MY_WORK_BUCKETS = ["overdue", "today", "upcoming", "noDate"] as const;
type MyWorkBucket = (typeof MY_WORK_BUCKETS)[number];

const HUMAN_PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const satisfies readonly IssuePriority[];

const MyWorkSearch = z.object({
  task: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .optional()
    .catch(undefined),
});
type MyWorkSearchValue = z.infer<typeof MyWorkSearch>;
const EMPTY_SEARCH: MyWorkSearchValue = {};

function localToday(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function msUntilNextLocalMidnight(now = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 100);
  return Math.max(1_000, nextMidnight.getTime() - now.getTime());
}

/** S7: keeps local YYYY-MM-DD current across midnight rollovers and tab focus/visibility resume. */
function useLocalToday(): string {
  const [today, setToday] = useState(() => localToday());

  useEffect(() => {
    const sync = () => {
      const next = localToday();
      setToday((current) => (current === next ? current : next));
    };

    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => {
        sync();
        arm();
      }, msUntilNextLocalMidnight());
    };
    arm();

    const onVisibility = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", sync);

    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", sync);
    };
  }, []);

  return today;
}

export function MyWorkScreen() {
  const { workspaceId } = useRouteParams("myWork");
  return <MyWorkView key={workspaceId} workspaceId={workspaceId} />;
}

function MyWorkView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const go = useGo();
  const client = useVanrClient();
  const { session: sessionHandle } = useRuntime();
  const queryClient = useQueryClient();
  const outcome = useOutcome();
  const liveSession = useLiveSession();
  const sessionLive =
    liveSession.isSuccess && !liveSession.failed && !liveSession.isFetching && liveSession.me != null;
  const liveRole = sessionLive
    ? (liveSession.me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? null)
    : null;
  const myId = sessionLive ? (liveSession.me?.user.id ?? "") : "";
  const isAdminLive = sessionLive && liveRole !== null && can(liveRole, "configure");
  const address = useSearch(MyWorkSearch, EMPTY_SEARCH);
  const today = useLocalToday();
  useDocumentTitle(shell("route.myWork"));

  const myWork = useApiQuery(
    "getMyWork",
    { workspaceId, query: { today } },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  const projectsQuery = useApiQuery("listProjects", { workspaceId });
  const globalColumnsQuery = useApiQuery("listIssueColumns", { workspaceId });

  const [completingIds, setCompletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set());

  const projectsById = useMemo(
    () => new Map((projectsQuery.data ?? []).map((project) => [project.id, project])),
    [projectsQuery.data],
  );

  // S5: query membership for every distinct private project referenced by My Work tasks (D6-safe:
  // never queries members on workspace/sector projects or for confirmed live admins).
  const privateProjectIds = useMemo(() => {
    if (
      !sessionLive ||
      isAdminLive ||
      myWork.isError ||
      myWork.data === undefined ||
      projectsQuery.data === undefined
    ) {
      return [] as string[];
    }
    const ids = new Set<string>();
    for (const bucket of MY_WORK_BUCKETS) {
      for (const issue of myWork.data[bucket]) {
        if (issue.projectId === null || issue.projectId === undefined) continue;
        const proj = projectsById.get(issue.projectId);
        if (proj?.visibility === "private") ids.add(proj.id);
      }
    }
    return [...ids].sort();
  }, [isAdminLive, myWork.data, myWork.isError, projectsById, projectsQuery.data, sessionLive]);

  const privateMemberQueries = useQueries({
    queries: privateProjectIds.map((projectId) => ({
      queryKey: queryKey(client, "listProjectMembers", { workspaceId, projectId }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.api.listProjectMembers({ workspaceId, projectId }, { signal }),
      retry: shouldRetry,
    })),
  });

  // Map projectId -> live write access (fail-closed while pending, fetching, or errored).
  const privateWriteAccess = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const [index, projectId] of privateProjectIds.entries()) {
      const q = privateMemberQueries[index];
      if (q === undefined || q.isPending || q.isError || q.isFetching || q.data === undefined) {
        map.set(projectId, false);
        continue;
      }
      const role = q.data.find((member) => member.userId === myId)?.role ?? null;
      map.set(projectId, role === "editor" || role === "manager");
    }
    return map;
  }, [myId, privateMemberQueries, privateProjectIds]);

  const projectsFresh =
    !projectsQuery.isPending &&
    !projectsQuery.isError &&
    !projectsQuery.isFetching &&
    projectsQuery.data !== undefined;

  const canEditIssue = useCallback(
    (issue: Issue): boolean => {
      if (!sessionLive) return false;
      const projectId = issue.projectId ?? null;
      if (projectId === null) return true;
      if (isAdminLive) return true;
      if (!projectsFresh) return false;
      const project = projectsById.get(projectId);
      if (project === undefined) return false;
      if (project.visibility !== "private") return true;
      return privateWriteAccess.get(projectId) ?? false;
    },
    [isAdminLive, privateWriteAccess, projectsById, projectsFresh, sessionLive],
  );

  // S5: synchronous QueryClient-backed access check so async handlers never rely on a
  // stale React render closure after awaiting status/project/column queries.
  const canEditIssueNow = useCallback(
    (issue: Issue, fetchedProject?: Project): boolean => {
      const sessionState = queryClient.getQueryState<Me | null>(sessionHandle.options.queryKey);
      if (
        sessionState === undefined ||
        sessionState.status !== "success" ||
        sessionState.fetchStatus !== "idle" ||
        sessionState.data === null ||
        sessionState.data === undefined
      ) {
        return false;
      }
      const liveMe = sessionState.data;
      const liveWorkspaceRole =
        liveMe.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? null;
      const liveIsAdminNow = liveWorkspaceRole !== null && can(liveWorkspaceRole, "configure");
      const projectId = issue.projectId ?? null;
      if (projectId === null || liveIsAdminNow) return true;

      const projectsState = queryClient.getQueryState<readonly Project[]>(
        queryKey(client, "listProjects", { workspaceId }),
      );
      if (
        projectsState === undefined ||
        projectsState.status !== "success" ||
        projectsState.fetchStatus !== "idle" ||
        projectsState.data === undefined
      ) {
        return false;
      }
      const listProject = projectsState.data.find((project) => project.id === projectId);
      if (listProject === undefined && fetchedProject === undefined) return false;

      const cachedDetailState = queryClient.getQueryState<Project>(
        queryKey(client, "getProject", { workspaceId, projectId }),
      );
      if (cachedDetailState?.status === "error") return false;

      const isPrivateNow =
        fetchedProject?.visibility === "private" ||
        listProject?.visibility === "private" ||
        cachedDetailState?.data?.visibility === "private";
      if (!isPrivateNow) return true;

      const membersState = queryClient.getQueryState<readonly ProjectMember[]>(
        queryKey(client, "listProjectMembers", { workspaceId, projectId }),
      );
      if (
        membersState === undefined ||
        membersState.status !== "success" ||
        membersState.fetchStatus !== "idle" ||
        membersState.data === undefined
      ) {
        return false;
      }
      const memberRole = membersState.data.find((member) => member.userId === liveMe.user.id)?.role ?? null;
      return memberRole === "editor" || memberRole === "manager";
    },
    [client, queryClient, sessionHandle.options.queryKey, workspaceId],
  );

  // S5: after a denied write (403/404), revalidate session, rows, and affected project permissions immediately.
  const invalidateOnDenied = useCallback(
    (issue: Issue) => {
      void queryClient.invalidateQueries({ queryKey: sessionHandle.options.queryKey });
      const prefixes = [
        prefixKey(client, { method: "getMyWork", args: { workspaceId } }),
        prefixKey(client, { method: "listProjects", args: { workspaceId } }),
        prefixKey(client, { method: "listIssues", args: { workspaceId } }),
        prefixKey(client, {
          method: "getIssueBySeq",
          args: { workspaceId, issueSeq: String(issue.number) },
        }),
        ...(issue.projectId !== null && issue.projectId !== undefined
          ? [
              prefixKey(client, {
                method: "getProject",
                args: { workspaceId, projectId: issue.projectId },
              }),
              prefixKey(client, {
                method: "listProjectMembers",
                args: { workspaceId, projectId: issue.projectId },
              }),
              prefixKey(client, {
                method: "listProjectStatuses",
                args: { workspaceId, projectId: issue.projectId },
              }),
            ]
          : []),
      ];
      for (const key of prefixes) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    [client, queryClient, sessionHandle.options.queryKey, workspaceId],
  );

  const updateIssue = useApiMutation("updateIssue", {
    invalidates: (_args, updated) => [
      { method: "getMyWork", args: { workspaceId } },
      { method: "listIssues", args: { workspaceId } },
      { method: "listProjects", args: { workspaceId } },
      { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(updated.number) } },
      ...(updated.projectId !== null && updated.projectId !== undefined
        ? [{ method: "getProject" as const, args: { workspaceId, projectId: updated.projectId } }]
        : []),
    ],
  });

  const openTask = useCallback(
    (issueNumber: number) => {
      void go("myWork", { workspaceId }, { search: { task: String(issueNumber) } });
    },
    [go, workspaceId],
  );

  const closeTask = useCallback(() => {
    void go("myWork", { workspaceId }, { search: { task: undefined } });
  }, [go, workspaceId]);

  const patchTask = useCallback(
    async (issue: Issue, body: IssuePatch) => {
      if (!canEditIssue(issue) || !canEditIssueNow(issue)) return;
      setUpdatingIds((prev) => new Set(prev).add(issue.id));
      try {
        await updateIssue.mutateAsync({ workspaceId, issueId: issue.id, body });
        outcome.done(t("issue.saved"));
      } catch (error) {
        if (isApiError(error) && (error.status === 403 || error.status === 404)) {
          invalidateOnDenied(issue);
        }
        outcome.failed(error);
        throw error;
      } finally {
        setUpdatingIds((prev) => {
          const next = new Set(prev);
          next.delete(issue.id);
          return next;
        });
      }
    },
    [canEditIssue, canEditIssueNow, invalidateOnDenied, outcome, t, updateIssue, workspaceId],
  );

  const completeTask = useCallback(
    async (issue: Issue) => {
      if (!canEditIssue(issue) || !canEditIssueNow(issue) || completingIds.has(issue.id)) return;
      setCompletingIds((prev) => new Set(prev).add(issue.id));
      try {
        let doneColumnId: string | undefined;
        let fetchedProject: Project | undefined;
        const projectId = issue.projectId ?? null;
        if (projectId !== null) {
          const cached = projectsById.get(projectId)?.statuses;
          let statuses =
            cached && cached.length > 0
              ? cached
              : await client.api.listProjectStatuses({ workspaceId, projectId });
          let sorted = [...statuses].sort((a, b) => a.position - b.position);
          doneColumnId = sorted.find((col) => col.stage === "done")?.id;
          if (doneColumnId === undefined) {
            const detail = await client.api.getProject({ workspaceId, projectId });
            fetchedProject = detail;
            statuses = detail.statuses ?? [];
            sorted = [...statuses].sort((a, b) => a.position - b.position);
            doneColumnId = sorted.find((col) => col.stage === "done")?.id;
          }
        } else {
          const columns =
            globalColumnsQuery.data && globalColumnsQuery.data.length > 0
              ? globalColumnsQuery.data
              : await client.api.listIssueColumns({ workspaceId });
          const sorted = [...columns].sort((a, b) => a.position - b.position);
          doneColumnId = sorted.find((col) => col.stage === "done")?.id;
        }
        if (doneColumnId === undefined) {
          outcome.failed(new Error(t("myWork.noDoneStatus")), t("myWork.noDoneStatus"));
          return;
        }
        // S5: re-verify live session, project visibility, and private membership directly from
        // QueryClient state before firing the mutation (even before React re-renders).
        if (!canEditIssueNow(issue, fetchedProject)) {
          return;
        }
        await updateIssue.mutateAsync({
          workspaceId,
          issueId: issue.id,
          body: { columnId: doneColumnId },
        });
        outcome.done(t("myWork.completed", { number: issue.number }));
      } catch (error) {
        if (isApiError(error) && (error.status === 403 || error.status === 404)) {
          invalidateOnDenied(issue);
        }
        outcome.failed(error);
      } finally {
        setCompletingIds((prev) => {
          const next = new Set(prev);
          next.delete(issue.id);
          return next;
        });
      }
    },
    [
      canEditIssue,
      canEditIssueNow,
      client.api,
      completingIds,
      globalColumnsQuery.data,
      invalidateOnDenied,
      outcome,
      projectsById,
      t,
      updateIssue,
      workspaceId,
    ],
  );

  if (myWork.isPending) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("myWork.title")}</h1>
        <ScreenLoading />
      </>
    );
  }
  // S5: an error or access refusal on refresh always wins over stale cached rows.
  if (myWork.isError) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("myWork.title")}</h1>
        <ScreenError
          title={t("myWork.failed")}
          error={myWork.error}
          onRetry={() => void myWork.refetch()}
          namespace="work"
        />
      </>
    );
  }

  const data: MyWorkResponse = myWork.data;
  const totalCount = MY_WORK_BUCKETS.reduce((sum, bucket) => sum + data[bucket].length, 0);
  const peeking = address.task !== undefined;

  return (
    <Screen width={peeking ? "wide" : "default"} className="my-work">
      <header className="my-work__head">
        <h1 className="my-work__title">{t("myWork.title")}</h1>
      </header>

      <div className={peeking ? "work-split is-peeking" : "work-split"}>
        <div className="work-split__main my-work__buckets">
          {totalCount === 0 ? (
            <EmptyState title={t("myWork.empty.title")} description={t("myWork.empty.body")} />
          ) : (
            MY_WORK_BUCKETS.map((bucket) => {
              const items = data[bucket];
              if (items.length === 0) return null;
              return (
                <section key={bucket} className="my-work__bucket" data-bucket={bucket}>
                  <Group
                    list
                    label={
                      <span className="my-work__bucket-label">
                        <span>{t(`myWork.bucket.${bucket}`)}</span>
                        <span className="my-work__bucket-count">{items.length}</span>
                      </span>
                    }
                  >
                    {items.map((issue) => (
                      <MyWorkRow
                        key={issue.id}
                        issue={issue}
                        bucket={bucket}
                        project={issue.projectId ? (projectsById.get(issue.projectId) ?? null) : null}
                        selected={address.task === String(issue.number)}
                        canEdit={canEditIssue(issue)}
                        completing={completingIds.has(issue.id)}
                        updating={updatingIds.has(issue.id)}
                        onComplete={() => void completeTask(issue)}
                        onOpen={() => openTask(issue.number)}
                        onPatch={(body) => patchTask(issue, body)}
                      />
                    ))}
                  </Group>
                </section>
              );
            })
          )}
        </div>
        {address.task !== undefined && (
          <TaskPeek workspaceId={workspaceId} issueSeq={address.task} onClose={closeTask} />
        )}
      </div>
    </Screen>
  );
}

function MyWorkRow({
  issue,
  bucket,
  project,
  selected,
  canEdit,
  completing,
  updating,
  onComplete,
  onOpen,
  onPatch,
}: {
  issue: Issue;
  bucket: MyWorkBucket;
  project: Project | null;
  selected: boolean;
  canEdit: boolean;
  completing: boolean;
  updating: boolean;
  onComplete: () => void;
  onOpen: () => void;
  onPatch: (body: IssuePatch) => Promise<void>;
}) {
  const t = useMessages("work");
  const savedDue = issue.dueDate ?? "";
  const [dueDraft, setDueDraft] = useState(savedDue);
  const [prevSavedDue, setPrevSavedDue] = useState(savedDue);
  if (savedDue !== prevSavedDue) {
    setPrevSavedDue(savedDue);
    setDueDraft(savedDue);
  }

  const busy = completing || updating;

  const commitDue = () => {
    if (busy || !canEdit) return;
    const nextDue = dueDraft.trim() === "" ? null : dueDraft.trim();
    if (nextDue === (issue.dueDate ?? null)) return;
    void onPatch({ dueDate: nextDue }).catch(() => {
      setDueDraft(issue.dueDate ?? "");
    });
  };

  return (
    <li className={selected ? "my-work__item is-selected" : "my-work__item"} data-bucket={bucket}>
      <div className="my-work__item-main">
        <Button
          variant="ghost"
          size="sm"
          className="my-work__check"
          icon={<Check size={14} />}
          aria-label={t("myWork.complete", { number: issue.number, title: issue.title })}
          loading={completing}
          disabled={updating || !canEdit}
          onClick={onComplete}
        />
        <button
          type="button"
          className="my-work__open"
          aria-label={t("myWork.openTask", { number: issue.number, title: issue.title })}
          onClick={onOpen}
        >
          <span className="work-row__number">#{issue.number}</span>
          <span className="my-work__item-title">{issue.title}</span>
        </button>
        {project !== null && (
          <span className="my-work__project-badge">
            <span className="project-tone-dot" data-tone={project.color} aria-hidden="true" />
            <span>{project.name}</span>
          </span>
        )}
      </div>

      <div className="my-work__item-controls">
        <Input
          size="sm"
          type="date"
          className="my-work__due"
          aria-label={t("myWork.dueFor", { number: issue.number, title: issue.title })}
          value={dueDraft}
          disabled={busy || !canEdit}
          onChange={(event) => setDueDraft(event.target.value)}
          onBlur={commitDue}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
        <Select
          size="sm"
          className="my-work__priority"
          aria-label={t("myWork.priorityFor", { number: issue.number, title: issue.title })}
          value={issue.priority}
          disabled={busy || !canEdit}
          onValueChange={(value) => {
            if (!canEdit) return;
            const priority = PRIORITIES.find((level) => level === value);
            if (priority !== undefined && priority !== issue.priority) {
              void onPatch({ priority }).catch(() => undefined);
            }
          }}
        >
          {HUMAN_PRIORITIES.map((level) => (
            <SelectItem key={level} value={level}>
              {t(`priority.${level}`)}
            </SelectItem>
          ))}
        </Select>
      </div>
    </li>
  );
}
