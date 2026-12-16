// Floating bulk action bar for ProjectListView: runs atomic POST /issues/bulk updates for
// status, assignee, priority, start/due dates (validating startDate <= dueDate against each
// selected task's retained dates), moving to another editable active project (resolved cleanly
// without stale cache on error/revalidation), and archiving. On success removes only the IDs
// processed in that batch so tasks checked while a request is in flight stay selected.
import { useQueries } from "@tanstack/react-query";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { BulkUpdateIssuesInput, Issue, Project, ProjectStatus } from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Field,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectItem,
} from "@vanr/ui";
import { Archive, Calendar, FolderOutput, X } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { NOBODY, useColumnName, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { type AssignablePerson, HUMAN_PRIORITIES } from "./TaskInlineCells.tsx";

export const BULK_MAX_SELECTION = 100;

export type BulkActionBarProps = {
  readonly workspaceId: string;
  readonly project: Project;
  readonly statuses: readonly ProjectStatus[];
  readonly selectedIssues: readonly Issue[];
  readonly canEdit: boolean;
  readonly assignablePeople: readonly AssignablePerson[];
  readonly assignablePeopleReady: boolean;
  readonly onClearSelection: () => void;
  readonly onRemoveFromSelection: (ids: readonly string[]) => void;
};

export function BulkActionBar({
  workspaceId,
  project,
  statuses,
  selectedIssues,
  canEdit,
  assignablePeople,
  assignablePeopleReady,
  onClearSelection,
  onRemoveFromSelection,
}: BulkActionBarProps) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const columnName = useColumnName();
  const outcome = useOutcome();
  const [actionError, setActionError] = useState<unknown>(null);
  const [datesOpen, setDatesOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [clearStart, setClearStart] = useState(false);
  const [clearDue, setClearDue] = useState(false);
  const [dateValidationError, setDateValidationError] = useState<string | null>(null);

  const bulkUpdate = useApiMutation("bulkUpdateIssues", {
    invalidates: () => [
      { method: "listIssues", args: { workspaceId } },
      { method: "getProject", args: { workspaceId } },
      { method: "listProjects", args: { workspaceId } },
    ],
  });

  // Preserve open popover drafts during transient permission revalidation (S3), while locking all writes.
  if (selectedIssues.length === 0) return null;
  if (!canEdit && !datesOpen && !moveOpen) return null;

  const batchIssues = selectedIssues.slice(0, BULK_MAX_SELECTION);
  const issueIds = batchIssues.map((issue) => issue.id);
  const busy = bulkUpdate.isPending;
  const actionsDisabled = busy || !canEdit;

  const runBulk = (
    body: Omit<BulkUpdateIssuesInput, "issueIds">,
    kind: "updated" | "archived" | "moved" = "updated",
    onDone?: () => void,
  ) => {
    if (actionsDisabled || issueIds.length === 0) return;
    setActionError(null);
    const sentIds = [...issueIds];
    bulkUpdate.mutate(
      { workspaceId, body: { issueIds: sentIds, ...body } },
      {
        onSuccess: (result) => {
          onDone?.();
          // S8: remove only the IDs processed in this batch so concurrent selections stay intact.
          onRemoveFromSelection(result.updatedIds.length > 0 ? result.updatedIds : sentIds);
          outcome.done(t(`project.bulk.${kind}`, { count: result.updatedIds.length }));
        },
        onError: (error) => {
          setActionError(error);
          outcome.failed(error);
        },
      },
    );
  };

  const resetDateDraft = () => {
    setStartDate("");
    setDueDate("");
    setClearStart(false);
    setClearDue(false);
    setDateValidationError(null);
  };

  const handleApplyDates = () => {
    if (actionsDisabled) return;
    const nextStart = clearStart ? null : startDate.trim() !== "" ? startDate.trim() : undefined;
    const nextDue = clearDue ? null : dueDate.trim() !== "" ? dueDate.trim() : undefined;
    if (nextStart === undefined && nextDue === undefined) {
      setDatesOpen(false);
      return;
    }
    if (
      nextStart !== undefined &&
      nextStart !== null &&
      nextDue !== undefined &&
      nextDue !== null &&
      nextStart > nextDue
    ) {
      setDateValidationError(t("issue.dateRangeInvalid"));
      return;
    }
    // S7: validate against each selected task's retained startDate/dueDate before sending POST.
    for (const issue of batchIssues) {
      const effectiveStart =
        nextStart !== undefined ? nextStart : issue.startDate ? issue.startDate.slice(0, 10) : null;
      const effectiveDue =
        nextDue !== undefined ? nextDue : issue.dueDate ? issue.dueDate.slice(0, 10) : null;
      if (effectiveStart !== null && effectiveDue !== null && effectiveStart > effectiveDue) {
        setDateValidationError(t("issue.dateRangeInvalid"));
        return;
      }
    }
    setDateValidationError(null);
    runBulk(
      {
        ...(nextStart !== undefined && { startDate: nextStart }),
        ...(nextDue !== undefined && { dueDate: nextDue }),
      },
      "updated",
      () => {
        resetDateDraft();
        setDatesOpen(false);
      },
    );
  };

  return (
    <section className="project-bulk" aria-label={t("project.bulk.label")}>
      <div className="project-bulk__row">
        <span className="project-bulk__count">
          {t("project.bulk.selected", { count: selectedIssues.length })}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={<X size={14} />}
          disabled={busy}
          onClick={() => {
            setActionError(null);
            onClearSelection();
          }}
        >
          {t("project.bulk.clear")}
        </Button>

        <div className="project-bulk__controls">
          {statuses.length > 0 && (
            <Select
              size="sm"
              className="project-bulk__select"
              aria-label={t("project.bulk.status")}
              placeholder={t("project.bulk.status")}
              value=""
              disabled={actionsDisabled}
              onValueChange={(columnId) => {
                if (!statuses.some((status) => status.id === columnId)) return;
                runBulk({ columnId }, "updated");
              }}
            >
              {statuses.map((status) => (
                <SelectItem key={status.id} value={status.id}>
                  {columnName(status)}
                </SelectItem>
              ))}
            </Select>
          )}

          <Select
            size="sm"
            className="project-bulk__select"
            aria-label={t("project.bulk.assignee")}
            placeholder={t("project.bulk.assignee")}
            value=""
            disabled={actionsDisabled || !assignablePeopleReady}
            onValueChange={(value) => {
              if (value !== NOBODY && !assignablePeople.some((person) => person.id === value)) return;
              runBulk({ assigneeId: value === NOBODY ? null : value }, "updated");
            }}
          >
            <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
            {assignablePeople.map((person) => (
              <SelectItem key={person.id} value={person.id}>
                {person.name}
              </SelectItem>
            ))}
          </Select>

          <Select
            size="sm"
            className="project-bulk__select"
            aria-label={t("project.bulk.priority")}
            placeholder={t("project.bulk.priority")}
            value=""
            disabled={actionsDisabled}
            onValueChange={(value) => {
              const priority = HUMAN_PRIORITIES.find((each) => each === value);
              if (priority !== undefined) runBulk({ priority }, "updated");
            }}
          >
            {HUMAN_PRIORITIES.map((priority) => (
              <SelectItem key={priority} value={priority}>
                {t(`priority.${priority}`)}
              </SelectItem>
            ))}
          </Select>

          <Popover
            open={datesOpen}
            onOpenChange={(next) => {
              setDatesOpen(next);
              if (!next) resetDateDraft();
            }}
          >
            <PopoverTrigger asChild>
              <Button size="sm" variant="secondary" icon={<Calendar size={14} />} disabled={actionsDisabled}>
                {t("project.bulk.dates")}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" aria-label={t("project.bulk.dates")}>
              <div className="project-bulk__popover">
                <Field label={t("issue.start")}>
                  <Input
                    size="sm"
                    type="date"
                    aria-label={t("issue.start")}
                    value={startDate}
                    disabled={actionsDisabled || clearStart}
                    onChange={(event) => {
                      setDateValidationError(null);
                      setStartDate(event.target.value);
                    }}
                  />
                </Field>
                <Checkbox
                  label={t("project.bulk.clearStart")}
                  checked={clearStart}
                  disabled={actionsDisabled}
                  onCheckedChange={(checked) => {
                    setDateValidationError(null);
                    setClearStart(checked === true);
                  }}
                />
                <Field label={t("issue.due")}>
                  <Input
                    size="sm"
                    type="date"
                    aria-label={t("issue.due")}
                    value={dueDate}
                    disabled={actionsDisabled || clearDue}
                    onChange={(event) => {
                      setDateValidationError(null);
                      setDueDate(event.target.value);
                    }}
                  />
                </Field>
                <Checkbox
                  label={t("project.bulk.clearDue")}
                  checked={clearDue}
                  disabled={actionsDisabled}
                  onCheckedChange={(checked) => {
                    setDateValidationError(null);
                    setClearDue(checked === true);
                  }}
                />
                {dateValidationError !== null && (
                  <Callout tone="danger" role="alert">
                    {dateValidationError}
                  </Callout>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={actionsDisabled}
                  loading={busy}
                  onClick={handleApplyDates}
                >
                  {t("project.bulk.datesApply")}
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <Popover open={moveOpen} onOpenChange={setMoveOpen}>
            <PopoverTrigger asChild>
              <Button
                size="sm"
                variant="secondary"
                icon={<FolderOutput size={14} />}
                disabled={actionsDisabled}
              >
                {t("project.bulk.moveProject")}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" aria-label={t("project.bulk.moveProject")}>
              {moveOpen && (
                <BulkMoveProjectList
                  workspaceId={workspaceId}
                  currentProjectId={project.id}
                  busy={actionsDisabled}
                  onPick={(targetProjectId) =>
                    runBulk({ projectId: targetProjectId }, "moved", () => setMoveOpen(false))
                  }
                />
              )}
            </PopoverContent>
          </Popover>

          <Button
            size="sm"
            variant="danger"
            icon={<Archive size={14} />}
            loading={busy && bulkUpdate.variables?.body.archived === true}
            disabled={actionsDisabled}
            onClick={() => runBulk({ archived: true }, "archived")}
          >
            {t("project.bulk.archive")}
          </Button>
        </div>
      </div>

      {actionError !== null && (
        <Callout tone="danger" role="alert">
          {describe(actionError)}
        </Callout>
      )}
    </section>
  );
}

/**
 * Lists active, visible projects other than the current one where the user can edit tasks (S4).
 * Requires listProjects and every private project's listProjectMembers to be resolved cleanly
 * without error or in-flight revalidation before enabling targets or showing the empty state.
 */
function BulkMoveProjectList({
  workspaceId,
  currentProjectId,
  busy,
  onPick,
}: {
  workspaceId: string;
  currentProjectId: string;
  busy: boolean;
  onPick: (projectId: string) => void;
}) {
  const t = useMessages("work");
  const isAdmin = useConfigures(workspaceId);
  const myId = useMyId();
  const client = useVanrClient();
  const projectsQuery = useApiQuery("listProjects", { workspaceId });

  const projectsFresh =
    projectsQuery.isSuccess &&
    !projectsQuery.isError &&
    !projectsQuery.isFetching &&
    projectsQuery.data !== undefined;

  const candidates = projectsFresh
    ? projectsQuery.data
        .filter((each) => each.id !== currentProjectId && each.archivedAt === null)
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];

  const privateCandidates = isAdmin ? [] : candidates.filter((each) => each.visibility === "private");

  const memberQueries = useQueries({
    queries: privateCandidates.map((target) => ({
      queryKey: queryKey(client, "listProjectMembers", { workspaceId, projectId: target.id }),
      queryFn: () => client.api.listProjectMembers({ workspaceId, projectId: target.id }),
      enabled: projectsFresh,
    })),
  });

  if (projectsQuery.isPending || projectsQuery.isFetching) return <PartLoading />;
  if (projectsQuery.isError || !projectsFresh) {
    return (
      <PartError
        title={t("project.bulk.moveFailed")}
        error={projectsQuery.error}
        onRetry={() => void projectsQuery.refetch()}
      />
    );
  }

  const anyMembersLoading = memberQueries.some((query) => query.isPending || query.isFetching);
  if (anyMembersLoading) return <PartLoading />;

  const failedMemberQueries = memberQueries.filter((query) => query.isError);
  const memberByProjectId = new Map(
    privateCandidates.map((target, index) => [target.id, memberQueries[index]]),
  );

  const editableTargets = candidates.filter((target) => {
    if (isAdmin || target.visibility !== "private") return true;
    const query = memberByProjectId.get(target.id);
    if (
      query === undefined ||
      !query.isSuccess ||
      query.isError ||
      query.isFetching ||
      query.data === undefined
    ) {
      return false;
    }
    const role = query.data.find((member) => member.userId === myId)?.role ?? null;
    return role === "editor" || role === "manager";
  });

  const retryFailedMembers = () => {
    for (const query of failedMemberQueries) void query.refetch();
  };

  if (editableTargets.length === 0 && failedMemberQueries.length > 0) {
    return (
      <PartError
        title={t("project.bulk.moveFailed")}
        error={failedMemberQueries[0]?.error}
        onRetry={retryFailedMembers}
      />
    );
  }

  if (editableTargets.length === 0) {
    return <p className="project-bulk__empty">{t("project.bulk.noTargetProjects")}</p>;
  }

  return (
    <div className="project-bulk__popover">
      <ul className="project-bulk__projects" aria-label={t("project.bulk.moveProject")}>
        {editableTargets.map((target) => (
          <li key={target.id}>
            <button
              type="button"
              className="project-bulk__project-btn"
              disabled={busy}
              onClick={() => onPick(target.id)}
            >
              <span className="project-tone-dot" data-tone={target.color} aria-hidden="true" />
              <span>{target.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {failedMemberQueries.length > 0 && (
        <PartError
          title={t("project.bulk.moveFailed")}
          error={failedMemberQueries[0]?.error}
          onRetry={retryFailedMembers}
        />
      )}
    </div>
  );
}
