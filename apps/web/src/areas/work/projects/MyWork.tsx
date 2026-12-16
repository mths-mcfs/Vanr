// My Work screen: open human tasks assigned to the signed-in user, grouped into Overdue,
// Today, Upcoming and No date, with 1-click completion, inline due date & priority editing,
// project badges, and the shared TaskPeek side panel.
import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Issue, IssuePatch, IssuePriority, MyWorkResponse, Project } from "@vanr/contract";
import { Button, EmptyState, Group, Input, Screen, Select, SelectItem } from "@vanr/ui";
import { Check } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";
import { useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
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

function localToday(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
  const outcome = useOutcome();
  const address = useSearch(MyWorkSearch, EMPTY_SEARCH);
  const today = useMemo(() => localToday(), []);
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
      setUpdatingIds((prev) => new Set(prev).add(issue.id));
      try {
        await updateIssue.mutateAsync({ workspaceId, issueId: issue.id, body });
        outcome.done(t("issue.saved"));
      } catch (error) {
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
    [outcome, t, updateIssue, workspaceId],
  );

  const completeTask = useCallback(
    async (issue: Issue) => {
      if (completingIds.has(issue.id)) return;
      setCompletingIds((prev) => new Set(prev).add(issue.id));
      try {
        let doneColumnId: string | undefined;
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
        await updateIssue.mutateAsync({
          workspaceId,
          issueId: issue.id,
          body: { columnId: doneColumnId },
        });
        outcome.done(t("myWork.completed", { number: issue.number }));
      } catch (error) {
        outcome.failed(error);
      } finally {
        setCompletingIds((prev) => {
          const next = new Set(prev);
          next.delete(issue.id);
          return next;
        });
      }
    },
    [client.api, completingIds, globalColumnsQuery.data, outcome, projectsById, t, updateIssue, workspaceId],
  );

  if (myWork.isPending) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("myWork.title")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (myWork.isError && myWork.data === undefined) {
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
    if (busy) return;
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
          disabled={updating}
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
          disabled={busy}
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
          disabled={busy}
          onValueChange={(value) => {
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
