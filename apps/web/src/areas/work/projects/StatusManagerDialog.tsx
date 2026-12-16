// Project custom statuses manager: list, create, rename/recolor/change stage, reorder within a stage
// (preventing concurrent reorder mutations), and delete with inline moveTo reassignment.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { IssueStage, ProjectStatus, ProjectTone } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  Field,
  Input,
  SECTOR_TONES,
  Select,
  SelectItem,
} from "@vanr/ui";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { STAGES, useColumnName, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";

const STATUS_NAME_MAX = 40;

const STAGE_DEFAULT_TONE: Record<IssueStage, ProjectTone> = {
  todo: "ink",
  in_progress: "cobalt",
  reviewing: "amber",
  done: "moss",
  canceled: "clay",
};

const toneOfStatus = (status: Pick<ProjectStatus, "color" | "stage">): ProjectTone =>
  status.color ?? STAGE_DEFAULT_TONE[status.stage];

const asStage = (value: string): IssueStage => STAGES.find((each) => each === value) ?? "todo";
const asTone = (value: string): ProjectTone => SECTOR_TONES.find((each) => each === value) ?? "cobalt";

export type StatusManagerDialogProps = {
  workspaceId: string;
  projectId: string;
  initialStatuses?: readonly ProjectStatus[];
  onClose: () => void;
  /** Restores focus to the trigger button when the dialog closes. */
  returnFocus?: () => void;
  /** Disables write actions while preserving open drafts (e.g. during transient project revalidation errors). */
  readOnly?: boolean;
};

export function StatusManagerDialog({
  workspaceId,
  projectId,
  initialStatuses,
  onClose,
  returnFocus,
  readOnly = false,
}: StatusManagerDialogProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const columnName = useColumnName();
  const outcome = useOutcome();

  const statusesQuery = useApiQuery("listProjectStatuses", { workspaceId, projectId });
  const statuses = useMemo(
    () => [...(statusesQuery.data ?? initialStatuses ?? [])].sort((a, b) => a.position - b.position),
    [initialStatuses, statusesQuery.data],
  );

  const [newName, setNewName] = useState("");
  const [newStage, setNewStage] = useState<IssueStage>("todo");
  const [newColor, setNewColor] = useState<ProjectTone>(STAGE_DEFAULT_TONE.todo);
  const [colorTouched, setColorTouched] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [moveToId, setMoveToId] = useState("");
  const [actionError, setActionError] = useState<unknown>(null);

  const invalidates = () => [
    { method: "getProject" as const, args: { workspaceId, projectId } },
    { method: "listProjectStatuses" as const, args: { workspaceId, projectId } },
    { method: "listIssues" as const, args: { workspaceId } },
    { method: "getIssueBySeq" as const, args: { workspaceId } },
    { method: "listProjects" as const, args: { workspaceId } },
  ];

  const createStatus = useApiMutation("createProjectStatus", { invalidates });
  const updateStatus = useApiMutation("updateProjectStatus", { invalidates });
  const deleteStatus = useApiMutation("deleteProjectStatus", { invalidates });

  const busy = createStatus.isPending || updateStatus.isPending || deleteStatus.isPending;
  const writeLocked = busy || readOnly;

  const openDelete = (status: ProjectStatus) => {
    if (writeLocked) return;
    setActionError(null);
    const candidates = statuses.filter((each) => each.id !== status.id);
    const preferred = candidates.find((each) => each.stage === status.stage) ?? candidates[0];
    setDeletingId(status.id);
    setMoveToId(preferred?.id ?? "");
  };

  const handleCreate = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (trimmed === "" || writeLocked) return;
    setActionError(null);
    createStatus.mutate(
      { workspaceId, projectId, body: { name: trimmed, stage: newStage, color: newColor } },
      {
        onSuccess: () => {
          setNewName("");
          setColorTouched(false);
          outcome.done(t("project.statuses.created", { name: trimmed }));
        },
        onError: (error) => setActionError(error),
      },
    );
  };

  const handleUpdate = (
    statusId: string,
    body: { name?: string; stage?: IssueStage; color?: ProjectTone; index?: number },
    onError?: () => void,
  ) => {
    if (writeLocked) return;
    setActionError(null);
    updateStatus.mutate(
      { workspaceId, projectId, statusId, body },
      {
        onSuccess: () => outcome.done(t("project.statuses.updated")),
        onError: (error) => {
          setActionError(error);
          onError?.();
        },
      },
    );
  };

  const handleConfirmDelete = (statusId: string) => {
    if (writeLocked) return;
    setActionError(null);
    deleteStatus.mutate(
      {
        workspaceId,
        projectId,
        statusId,
        ...(moveToId !== "" && { query: { moveTo: moveToId } }),
      },
      {
        onSuccess: () => {
          setDeletingId(null);
          setMoveToId("");
          outcome.done(t("project.statuses.deleted"));
        },
        onError: (error) => setActionError(error),
      },
    );
  };

  const showInitialLoading = statusesQuery.isPending && statuses.length === 0;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="lg"
        title={t("project.statuses.title")}
        closeLabel={common("action.close")}
        {...(returnFocus !== undefined && {
          onCloseAutoFocus: (event: Event) => {
            event.preventDefault();
            returnFocus();
          },
        })}
        footer={
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {common("action.close")}
          </Button>
        }
      >
        {showInitialLoading ? (
          <PartLoading />
        ) : statusesQuery.isError && statuses.length === 0 ? (
          <PartError
            title={t("project.statuses.failed")}
            error={statusesQuery.error}
            onRetry={() => void statusesQuery.refetch()}
          />
        ) : (
          <>
            <ul className="project-status-list" aria-label={t("project.statuses.label")}>
              {statuses.map((status, index) => {
                const displayName = columnName(status);
                const canMoveUp = index > 0 && statuses[index - 1]?.stage === status.stage;
                const canMoveDown =
                  index < statuses.length - 1 && statuses[index + 1]?.stage === status.stage;
                const targets = statuses.filter((each) => each.id !== status.id);

                return (
                  <StatusRow
                    key={status.id}
                    status={status}
                    displayName={displayName}
                    canMoveUp={canMoveUp}
                    canMoveDown={canMoveDown}
                    canDelete={statuses.length > 1}
                    deleting={deletingId === status.id}
                    moveToId={moveToId}
                    targets={targets}
                    busy={writeLocked}
                    deletingPending={deleteStatus.isPending && deleteStatus.variables?.statusId === status.id}
                    onRename={(nextName, revert) => handleUpdate(status.id, { name: nextName }, revert)}
                    onStageChange={(stage) => handleUpdate(status.id, { stage })}
                    onColorChange={(color) => handleUpdate(status.id, { color })}
                    onMoveUp={() => handleUpdate(status.id, { index: index - 1 })}
                    onMoveDown={() => handleUpdate(status.id, { index: index + 1 })}
                    onRequestDelete={() => openDelete(status)}
                    onMoveToChange={setMoveToId}
                    onCancelDelete={() => {
                      setActionError(null);
                      setDeletingId(null);
                      setMoveToId("");
                    }}
                    onConfirmDelete={() => handleConfirmDelete(status.id)}
                  />
                );
              })}
            </ul>

            {actionError !== null && (
              <Callout tone="danger" role="alert">
                {describe(actionError)}
              </Callout>
            )}

            <form
              className="project-status-add"
              aria-label={t("project.statuses.add")}
              onSubmit={handleCreate}
            >
              <div className="project-status-add__name">
                <Field label={t("project.statuses.name")}>
                  <Input
                    size="sm"
                    value={newName}
                    maxLength={STATUS_NAME_MAX}
                    disabled={busy}
                    onChange={(event) => setNewName(event.target.value)}
                  />
                </Field>
              </div>
              <div className="project-status-add__stage">
                <Field label={t("project.statuses.stage")}>
                  <Select
                    size="sm"
                    aria-label={t("project.statuses.stage")}
                    value={newStage}
                    disabled={writeLocked}
                    onValueChange={(value) => {
                      const nextStage = asStage(value);
                      setNewStage(nextStage);
                      if (!colorTouched) setNewColor(STAGE_DEFAULT_TONE[nextStage]);
                    }}
                  >
                    {STAGES.map((stage) => (
                      <SelectItem key={stage} value={stage}>
                        {t(`stage.${stage}`)}
                      </SelectItem>
                    ))}
                  </Select>
                </Field>
              </div>
              <div className="project-status-add__color">
                <Field label={t("project.statuses.color")}>
                  <Select
                    size="sm"
                    aria-label={t("project.statuses.color")}
                    value={newColor}
                    disabled={writeLocked}
                    onValueChange={(value) => {
                      setColorTouched(true);
                      setNewColor(asTone(value));
                    }}
                  >
                    {SECTOR_TONES.map((tone) => (
                      <SelectItem key={tone} value={tone}>
                        {t(`project.tone.${tone}`)}
                      </SelectItem>
                    ))}
                  </Select>
                </Field>
              </div>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                icon={<Plus size={14} />}
                disabled={newName.trim() === "" || writeLocked}
                loading={createStatus.isPending}
              >
                {t("project.statuses.add")}
              </Button>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function StatusRow({
  status,
  displayName,
  canMoveUp,
  canMoveDown,
  canDelete,
  deleting,
  moveToId,
  targets,
  busy,
  deletingPending,
  onRename,
  onStageChange,
  onColorChange,
  onMoveUp,
  onMoveDown,
  onRequestDelete,
  onMoveToChange,
  onCancelDelete,
  onConfirmDelete,
}: {
  status: ProjectStatus;
  displayName: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDelete: boolean;
  deleting: boolean;
  moveToId: string;
  targets: readonly ProjectStatus[];
  busy: boolean;
  deletingPending: boolean;
  onRename: (name: string, revert: () => void) => void;
  onStageChange: (stage: IssueStage) => void;
  onColorChange: (color: ProjectTone) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRequestDelete: () => void;
  onMoveToChange: (statusId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const columnName = useColumnName();
  const [draftName, setDraftName] = useState(displayName);
  const tone = toneOfStatus(status);

  useEffect(() => {
    setDraftName(displayName);
  }, [displayName]);

  const commitName = () => {
    const trimmed = draftName.trim();
    if (trimmed === "") {
      setDraftName(displayName);
      return;
    }
    if (trimmed !== displayName) onRename(trimmed, () => setDraftName(displayName));
  };

  return (
    <li className="project-status-item">
      <div className="project-status-item__main">
        <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
        <div className="project-status-item__name">
          <Input
            size="sm"
            aria-label={t("project.statuses.nameOf", { name: displayName })}
            value={draftName}
            maxLength={STATUS_NAME_MAX}
            disabled={busy}
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitName();
              }
            }}
          />
        </div>
        <div className="project-status-item__stage">
          <Select
            size="sm"
            aria-label={t("project.statuses.stageOf", { name: displayName })}
            value={status.stage}
            disabled={busy}
            onValueChange={(value) => {
              const next = asStage(value);
              if (next !== status.stage) onStageChange(next);
            }}
          >
            {STAGES.map((stage) => (
              <SelectItem key={stage} value={stage}>
                {t(`stage.${stage}`)}
              </SelectItem>
            ))}
          </Select>
        </div>
        <div className="project-status-item__color">
          <Select
            size="sm"
            aria-label={t("project.statuses.colorOf", { name: displayName })}
            value={tone}
            disabled={busy}
            onValueChange={(value) => {
              const next = asTone(value);
              if (next !== tone) onColorChange(next);
            }}
          >
            {SECTOR_TONES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`project.tone.${option}`)}
              </SelectItem>
            ))}
          </Select>
        </div>
        <div className="project-status-item__tools">
          <Button
            size="sm"
            variant="ghost"
            icon={<ArrowUp size={14} />}
            aria-label={t("project.statuses.moveUp", { name: displayName })}
            disabled={!canMoveUp || busy}
            onClick={onMoveUp}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={<ArrowDown size={14} />}
            aria-label={t("project.statuses.moveDown", { name: displayName })}
            disabled={!canMoveDown || busy}
            onClick={onMoveDown}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 size={14} />}
            aria-label={t("project.statuses.deleteOf", { name: displayName })}
            disabled={!canDelete || busy}
            onClick={onRequestDelete}
          />
        </div>
      </div>

      {deleting && targets.length > 0 && (
        <div className="project-status-item__delete">
          <div className="project-status-item__move">
            <Field label={t("project.statuses.moveTo")}>
              <Select
                size="sm"
                aria-label={t("project.statuses.moveTo")}
                value={moveToId}
                disabled={busy}
                onValueChange={onMoveToChange}
              >
                {targets.map((target) => (
                  <SelectItem key={target.id} value={target.id}>
                    {columnName(target)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          </div>
          <Button size="sm" variant="secondary" disabled={busy} onClick={onCancelDelete}>
            {common("action.cancel")}
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={moveToId === "" || busy}
            loading={deletingPending}
            onClick={onConfirmDelete}
          >
            {t("project.statuses.confirmDelete")}
          </Button>
        </div>
      )}
    </li>
  );
}
