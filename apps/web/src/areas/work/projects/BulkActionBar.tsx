// Floating bulk action bar for ProjectListView: runs atomic POST /issues/bulk updates for
// status, assignee, priority, start/due dates (validating startDate <= dueDate), moving to another
// editable active project, and archiving. Renders only when canEdit && selectedIds.size > 0.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { BulkUpdateIssuesInput, Project, ProjectStatus } from "@vanr/contract";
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
import { PartLoading } from "../parts.tsx";
import { type AssignablePerson, HUMAN_PRIORITIES } from "./TaskInlineCells.tsx";

export const BULK_MAX_SELECTION = 100;

export type BulkActionBarProps = {
  readonly workspaceId: string;
  readonly project: Project;
  readonly statuses: readonly ProjectStatus[];
  readonly selectedIds: ReadonlySet<string>;
  readonly canEdit: boolean;
  readonly assignablePeople: readonly AssignablePerson[];
  readonly assignablePeopleReady: boolean;
  readonly onClearSelection: () => void;
};

export function BulkActionBar({
  workspaceId,
  project,
  statuses,
  selectedIds,
  canEdit,
  assignablePeople,
  assignablePeopleReady,
  onClearSelection,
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

  if (!canEdit || selectedIds.size === 0) return null;

  const issueIds = [...selectedIds].slice(0, BULK_MAX_SELECTION);
  const busy = bulkUpdate.isPending;

  const runBulk = (
    body: Omit<BulkUpdateIssuesInput, "issueIds">,
    kind: "updated" | "archived" | "moved" = "updated",
    onDone?: () => void,
  ) => {
    if (busy || issueIds.length === 0) return;
    setActionError(null);
    bulkUpdate.mutate(
      { workspaceId, body: { issueIds, ...body } },
      {
        onSuccess: (result) => {
          onDone?.();
          onClearSelection();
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
        <span className="project-bulk__count">{t("project.bulk.selected", { count: selectedIds.size })}</span>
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
              disabled={busy}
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
            disabled={busy || !assignablePeopleReady}
            onValueChange={(value) => {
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
            disabled={busy}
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
              <Button size="sm" variant="secondary" icon={<Calendar size={14} />} disabled={busy}>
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
                    disabled={busy || clearStart}
                    onChange={(event) => {
                      setDateValidationError(null);
                      setStartDate(event.target.value);
                    }}
                  />
                </Field>
                <Checkbox
                  label={t("project.bulk.clearStart")}
                  checked={clearStart}
                  disabled={busy}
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
                    disabled={busy || clearDue}
                    onChange={(event) => {
                      setDateValidationError(null);
                      setDueDate(event.target.value);
                    }}
                  />
                </Field>
                <Checkbox
                  label={t("project.bulk.clearDue")}
                  checked={clearDue}
                  disabled={busy}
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
                <Button size="sm" variant="primary" loading={busy} onClick={handleApplyDates}>
                  {t("project.bulk.datesApply")}
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <Popover open={moveOpen} onOpenChange={setMoveOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="secondary" icon={<FolderOutput size={14} />} disabled={busy}>
                {t("project.bulk.moveProject")}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" aria-label={t("project.bulk.moveProject")}>
              {moveOpen && (
                <BulkMoveProjectList
                  workspaceId={workspaceId}
                  currentProjectId={project.id}
                  busy={busy}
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
            disabled={busy}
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

/** Lists active, visible projects other than the current one where the user can edit tasks. */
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
  const projectsQuery = useApiQuery("listProjects", { workspaceId });

  if (projectsQuery.isPending) return <PartLoading />;

  const candidates = (projectsQuery.data ?? [])
    .filter((each) => each.id !== currentProjectId && each.archivedAt === null)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (candidates.length === 0) {
    return <p className="project-bulk__empty">{t("project.bulk.noTargetProjects")}</p>;
  }

  return (
    <div className="project-bulk__popover">
      <ul className="project-bulk__projects" aria-label={t("project.bulk.moveProject")}>
        {candidates.map((target) =>
          target.visibility === "private" && !isAdmin ? (
            <PrivateProjectMoveOption
              key={target.id}
              workspaceId={workspaceId}
              project={target}
              myId={myId}
              busy={busy}
              onPick={() => onPick(target.id)}
            />
          ) : (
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
          ),
        )}
      </ul>
    </div>
  );
}

/** Fail-closed gate: only offers a private target project if the signed-in user is editor or manager. */
function PrivateProjectMoveOption({
  workspaceId,
  project,
  myId,
  busy,
  onPick,
}: {
  workspaceId: string;
  project: Project;
  myId: string;
  busy: boolean;
  onPick: () => void;
}) {
  const members = useApiQuery("listProjectMembers", { workspaceId, projectId: project.id });
  if (members.isPending || members.isError || members.data === undefined) return null;
  const role = members.data.find((member) => member.userId === myId)?.role ?? null;
  if (role !== "editor" && role !== "manager") return null;
  return (
    <li>
      <button type="button" className="project-bulk__project-btn" disabled={busy} onClick={onPick}>
        <span className="project-tone-dot" data-tone={project.color} aria-hidden="true" />
        <span>{project.name}</span>
      </button>
    </li>
  );
}
