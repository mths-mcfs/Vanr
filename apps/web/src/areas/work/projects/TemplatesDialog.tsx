// Work templates gallery and save/apply flows:
// - Save project as template (captures color, default view, editable statuses, optional current tasks)
// - Save task as template (captures title, description, priority, labels, subtasks, and checklists)
// - Create project from template (gallery + D1 sector/visibility selection + navigation)
// - Create task from template (gallery + title & initial status selection inside a project)
// Enforces D7 permissions fail-closed: global templates are edited/deleted only by workspace admins;
// project templates are edited/deleted only by project managers/admins/sector-leads/creators.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  Issue,
  IssueChecklist,
  Project,
  ProjectStatus,
  ProjectTone,
  ProjectViewType,
  ProjectVisibility,
  WorkTemplate,
  WorkTemplateChecklist,
  WorkTemplatePayload,
  WorkTemplateStatus,
  WorkTemplateTask,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Group,
  Input,
  Row,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { ArrowLeft, Check, Pencil, Trash2, X } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { isArchived } from "../../sectors/shared.ts";
import { STAGES, TITLE_MAX, useColumnName, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import {
  NO_SECTOR,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_VIEW_TYPES,
  PROJECT_VISIBILITIES,
  TonePicker,
} from "./NewProjectDialog.tsx";

const MAX_TEMPLATE_TASKS = 50;
const MAX_TEMPLATE_TOTAL_ISSUES = 200;
const MAX_TEMPLATE_SUBTASKS = 30;
const MAX_TEMPLATE_LABELS = 20;
const MAX_TEMPLATE_LABEL_LEN = 40;
const MAX_TEMPLATE_STATUS_LEN = 40;
const MAX_TEMPLATE_CHECKLISTS = 20;
const MAX_TEMPLATE_CHECKLIST_TITLE_LEN = 200;
const MAX_TEMPLATE_CHECKLIST_ITEMS = 50;
const MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL = 500;
const MAX_TEMPLATE_DESC_LEN = 50_000;

export type TemplatesDialogMode =
  | {
      readonly kind: "apply-project";
      readonly initialSectorId?: string | null;
      readonly project?: Project;
      readonly canManageProject?: boolean;
    }
  | {
      readonly kind: "apply-task";
      readonly project: Project;
      readonly statuses: readonly ProjectStatus[];
      readonly canManageProject: boolean;
    }
  | {
      readonly kind: "save-project";
      readonly project: Project;
      readonly statuses: readonly ProjectStatus[];
      readonly issues: readonly Issue[];
      readonly canEditProject: boolean;
    }
  | {
      readonly kind: "save-task";
      readonly issue: Issue;
      readonly project: Project | null;
      readonly canEditProject: boolean;
    };

export type TemplatesDialogProps = {
  workspaceId: string;
  mode: TemplatesDialogMode;
  onClose: () => void;
  onProjectCreated?: (projectId: string) => void;
  returnFocus?: () => void;
};

type TemplateScope = "workspace" | "project";

function sanitizeLabels(labels: readonly string[]): string[] | undefined {
  const clean = labels
    .map((label) => label.trim())
    .filter((label) => label.length > 0 && label.length <= MAX_TEMPLATE_LABEL_LEN)
    .slice(0, MAX_TEMPLATE_LABELS);
  return clean.length > 0 ? clean : undefined;
}

function buildProjectTemplateTasks(
  issues: readonly Issue[],
  statusNameById: ReadonlyMap<string, string>,
): WorkTemplateTask[] {
  const roots = issues
    .filter((issue) => issue.parent === null && (issue.archivedAt ?? null) === null)
    .slice(0, MAX_TEMPLATE_TASKS);
  const out: WorkTemplateTask[] = [];
  let totalIssues = 0;
  for (const issue of roots) {
    if (totalIssues >= MAX_TEMPLATE_TOTAL_ISSUES) break;
    const title = issue.title.trim().slice(0, TITLE_MAX);
    if (title === "") continue;
    totalIssues += 1;
    const task: WorkTemplateTask = { title };
    if (issue.description.trim() !== "") {
      task.description = issue.description.slice(0, MAX_TEMPLATE_DESC_LEN);
    }
    if (issue.priority !== "none") {
      task.priority = issue.priority;
    }
    const labels = sanitizeLabels(issue.labels);
    if (labels !== undefined) task.labels = labels;
    const rawStatus = statusNameById.get(issue.columnId)?.trim().slice(0, MAX_TEMPLATE_STATUS_LEN);
    if (rawStatus !== undefined && rawStatus !== "") {
      task.statusName = rawStatus;
    }
    const remainingBudget = Math.max(0, MAX_TEMPLATE_TOTAL_ISSUES - totalIssues);
    const subBudget = Math.min(MAX_TEMPLATE_SUBTASKS, remainingBudget);
    const subtasks = issue.subIssues
      .map((sub) => sub.title.trim().slice(0, TITLE_MAX))
      .filter((subTitle) => subTitle !== "")
      .slice(0, subBudget)
      .map((subTitle) => ({ title: subTitle }));
    if (subtasks.length > 0) {
      task.subtasks = subtasks;
      totalIssues += subtasks.length;
    }
    out.push(task);
  }
  return out;
}

function buildTemplateChecklists(checklists: readonly IssueChecklist[]): WorkTemplateChecklist[] | undefined {
  const out: WorkTemplateChecklist[] = [];
  let totalItems = 0;
  for (const cl of checklists.slice(0, MAX_TEMPLATE_CHECKLISTS)) {
    const title = cl.title.trim().slice(0, MAX_TEMPLATE_CHECKLIST_TITLE_LEN);
    if (title === "") continue;
    const remaining = Math.max(0, MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL - totalItems);
    const items = cl.items
      .map((item) => item.title.trim().slice(0, TITLE_MAX))
      .filter((itemTitle) => itemTitle !== "")
      .slice(0, Math.min(MAX_TEMPLATE_CHECKLIST_ITEMS, remaining));
    totalItems += items.length;
    out.push({ title, items });
  }
  return out.length > 0 ? out : undefined;
}

export function TemplatesDialog({
  workspaceId,
  mode,
  onClose,
  onProjectCreated,
  returnFocus,
}: TemplatesDialogProps) {
  const navigatedRef = useRef(false);

  const handleCloseAutoFocus =
    returnFocus === undefined
      ? undefined
      : (event: Event) => {
          if (navigatedRef.current) return;
          event.preventDefault();
          returnFocus();
        };

  if (mode.kind === "save-project") {
    return (
      <SaveProjectTemplateDialog
        workspaceId={workspaceId}
        project={mode.project}
        statuses={mode.statuses}
        issues={mode.issues}
        canEditProject={mode.canEditProject}
        onClose={onClose}
        onCloseAutoFocus={handleCloseAutoFocus}
      />
    );
  }

  if (mode.kind === "save-task") {
    return (
      <SaveTaskTemplateDialog
        workspaceId={workspaceId}
        issue={mode.issue}
        project={mode.project}
        canEditProject={mode.canEditProject}
        onClose={onClose}
        onCloseAutoFocus={handleCloseAutoFocus}
      />
    );
  }

  if (mode.kind === "apply-task") {
    return (
      <ApplyTaskTemplateDialog
        workspaceId={workspaceId}
        project={mode.project}
        statuses={mode.statuses}
        canManageProject={mode.canManageProject}
        onClose={onClose}
        onCloseAutoFocus={handleCloseAutoFocus}
      />
    );
  }

  return (
    <ApplyProjectTemplateDialog
      workspaceId={workspaceId}
      initialSectorId={mode.initialSectorId ?? null}
      currentProject={mode.project ?? null}
      canManageCurrentProject={mode.canManageProject ?? false}
      onClose={onClose}
      onNavigated={() => {
        navigatedRef.current = true;
      }}
      {...(onProjectCreated !== undefined && { onProjectCreated })}
      onCloseAutoFocus={handleCloseAutoFocus}
    />
  );
}

/* ---------- Save Project as Template ---------- */

function SaveProjectTemplateDialog({
  workspaceId,
  project,
  statuses,
  issues,
  canEditProject,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  project: Project;
  statuses: readonly ProjectStatus[];
  issues: readonly Issue[];
  canEditProject: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const formId = useId();

  const rootIssues = useMemo(
    () => issues.filter((issue) => issue.parent === null && (issue.archivedAt ?? null) === null),
    [issues],
  );

  const initialStatuses = useMemo(
    () =>
      statuses.map((st) => ({
        id: st.id,
        name: columnName(st),
        stage: st.stage,
        color: st.color ?? null,
      })),
    [columnName, statuses],
  );

  const [name, setName] = useState(project.name.slice(0, PROJECT_NAME_MAX));
  const [description, setDescription] = useState(
    (project.description ?? "").slice(0, PROJECT_DESCRIPTION_MAX),
  );
  const [scope, setScope] = useState<TemplateScope>("workspace");
  const [color, setColor] = useState<ProjectTone>(project.color);
  const [defaultView, setDefaultView] = useState<ProjectViewType>(project.defaultView);
  const [statusDrafts, setStatusDrafts] = useState(initialStatuses);
  const [includeTasks, setIncludeTasks] = useState(rootIssues.length > 0);

  const create = useApiMutation("createWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
  });

  const busy = create.isPending;
  const statusesValid = statusDrafts.every((st) => st.name.trim() !== "");
  const ready = name.trim() !== "" && statusesValid && !busy;

  const submit = () => {
    if (!ready) return;
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    const coveredStages = new Set(statusDrafts.map((st) => st.stage));
    const hasAllStages = STAGES.every((stage) => coveredStages.has(stage));
    const payloadStatuses: WorkTemplateStatus[] | undefined =
      statusDrafts.length > 0 && hasAllStages
        ? statusDrafts.map((st) => ({
            name: st.name.trim().slice(0, MAX_TEMPLATE_STATUS_LEN),
            stage: st.stage,
            ...(st.color !== null && { color: st.color }),
          }))
        : undefined;

    const statusNameById = new Map(statusDrafts.map((st) => [st.id, st.name.trim()]));
    const payloadTasks = includeTasks ? buildProjectTemplateTasks(issues, statusNameById) : undefined;

    const payload: WorkTemplatePayload = {
      color,
      defaultView,
      ...(payloadStatuses !== undefined && { statuses: payloadStatuses }),
      ...(payloadTasks !== undefined && payloadTasks.length > 0 && { tasks: payloadTasks }),
    };

    create.mutate(
      {
        workspaceId,
        body: {
          kind: "project",
          name: trimmedName,
          description: trimmedDesc === "" ? null : trimmedDesc,
          projectId: scope === "project" && canEditProject ? project.id : null,
          payload,
        },
      },
      {
        onSuccess: (created) => {
          outcome.done(t("templates.saved", { name: created.name }));
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="md"
        title={t("templates.saveProject")}
        closeLabel={common("action.close")}
        {...(onCloseAutoFocus !== undefined && { onCloseAutoFocus })}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!ready} loading={busy}>
              {t("templates.save.submit")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="project-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label={t("templates.field.name")} required>
            <Input
              value={name}
              maxLength={PROJECT_NAME_MAX}
              disabled={busy}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </Field>

          <Field label={t("templates.field.description")}>
            <Textarea
              rows={2}
              value={description}
              maxLength={PROJECT_DESCRIPTION_MAX}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>

          <Field label={t("project.field.color")}>
            <TonePicker label={t("project.field.color")} value={color} disabled={busy} onChange={setColor} />
          </Field>

          <Group className="project-form__group">
            <Row
              kind="property"
              title={t("templates.scope.label")}
              detail={scope === "workspace" ? t("templates.scope.workspaceHint") : undefined}
              value={
                <Select
                  className="project-form__select"
                  aria-label={t("templates.scope.label")}
                  value={scope}
                  disabled={busy || !canEditProject}
                  onValueChange={(value) => {
                    if (value === "workspace" || (value === "project" && canEditProject)) {
                      setScope(value);
                    }
                  }}
                >
                  <SelectItem value="workspace">{t("templates.scope.workspace")}</SelectItem>
                  {canEditProject && <SelectItem value="project">{t("templates.scope.project")}</SelectItem>}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("project.field.defaultView")}
              value={
                <Select
                  className="project-form__select"
                  aria-label={t("project.field.defaultView")}
                  value={defaultView}
                  disabled={busy}
                  onValueChange={(nextValue) => {
                    const view = PROJECT_VIEW_TYPES.find((each) => each === nextValue);
                    if (view !== undefined) setDefaultView(view);
                  }}
                >
                  {PROJECT_VIEW_TYPES.map((view) => (
                    <SelectItem key={view} value={view}>
                      {t(`project.view.${view}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
          </Group>

          {statusDrafts.length > 0 && (
            <div className="templates-dialog__section">
              <p className="project-settings__heading">{t("templates.statusesPreview")}</p>
              <ul className="templates-dialog__status-list">
                {statusDrafts.map((st, index) => (
                  <li key={st.id} className="templates-dialog__status-item">
                    <span className="project-tone-dot" data-tone={st.color ?? "ink"} aria-hidden="true" />
                    <Input
                      size="sm"
                      aria-label={t("templates.statusNameOf", { index: index + 1 })}
                      value={st.name}
                      maxLength={MAX_TEMPLATE_STATUS_LEN}
                      disabled={busy}
                      onChange={(event) => {
                        const nextName = event.target.value;
                        setStatusDrafts((prev) =>
                          prev.map((item) => (item.id === st.id ? { ...item, name: nextName } : item)),
                        );
                      }}
                    />
                    <span className="templates-dialog__meta">{t(`stage.${st.stage}`)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {rootIssues.length > 0 && (
            <Checkbox
              label={t("templates.field.includeTasks", { count: rootIssues.length })}
              checked={includeTasks}
              disabled={busy}
              onCheckedChange={(checked) => setIncludeTasks(checked === true)}
            />
          )}

          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- Save Task as Template ---------- */

function SaveTaskTemplateDialog({
  workspaceId,
  issue,
  project,
  canEditProject,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  issue: Issue;
  project: Project | null;
  canEditProject: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const formId = useId();

  const checklistsQuery = useApiQuery("listIssueChecklists", { workspaceId, issueId: issue.id });
  const canUseProjectScope = project !== null && canEditProject;

  const [name, setName] = useState(issue.title.slice(0, PROJECT_NAME_MAX));
  const [description, setDescription] = useState("");
  const [taskTitle, setTaskTitle] = useState(issue.title.slice(0, TITLE_MAX));
  const [scope, setScope] = useState<TemplateScope>(canUseProjectScope ? "project" : "workspace");

  const create = useApiMutation("createWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
  });

  const busy = create.isPending;
  const loadingChecklists = checklistsQuery.isPending;
  const ready = name.trim() !== "" && taskTitle.trim() !== "" && !busy && !loadingChecklists;

  const checklists = checklistsQuery.data ?? [];

  const submit = () => {
    if (!ready) return;
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    const taskDef: WorkTemplateTask = {
      title: taskTitle.trim().slice(0, TITLE_MAX),
    };
    if (issue.description.trim() !== "") {
      taskDef.description = issue.description.slice(0, MAX_TEMPLATE_DESC_LEN);
    }
    if (issue.priority !== "none") {
      taskDef.priority = issue.priority;
    }
    const labels = sanitizeLabels(issue.labels);
    if (labels !== undefined) taskDef.labels = labels;
    const subtasks = issue.subIssues
      .map((sub) => sub.title.trim().slice(0, TITLE_MAX))
      .filter((subTitle) => subTitle !== "")
      .slice(0, MAX_TEMPLATE_SUBTASKS)
      .map((subTitle) => ({ title: subTitle }));
    if (subtasks.length > 0) taskDef.subtasks = subtasks;
    const builtChecklists = buildTemplateChecklists(checklists);
    if (builtChecklists !== undefined) taskDef.checklists = builtChecklists;

    create.mutate(
      {
        workspaceId,
        body: {
          kind: "task",
          name: trimmedName,
          description: trimmedDesc === "" ? null : trimmedDesc,
          projectId: scope === "project" && canUseProjectScope && project !== null ? project.id : null,
          payload: { task: taskDef },
        },
      },
      {
        onSuccess: (created) => {
          outcome.done(t("templates.saved", { name: created.name }));
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="md"
        title={t("templates.saveTask")}
        closeLabel={common("action.close")}
        {...(onCloseAutoFocus !== undefined && { onCloseAutoFocus })}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!ready} loading={busy}>
              {t("templates.save.submit")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="project-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label={t("templates.field.name")} required>
            <Input
              value={name}
              maxLength={PROJECT_NAME_MAX}
              disabled={busy}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </Field>

          <Field label={t("templates.field.description")}>
            <Textarea
              rows={2}
              value={description}
              maxLength={PROJECT_DESCRIPTION_MAX}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>

          <Field label={t("templates.field.taskTitle")} required>
            <Input
              value={taskTitle}
              maxLength={TITLE_MAX}
              disabled={busy}
              onChange={(event) => setTaskTitle(event.target.value)}
            />
          </Field>

          <Group className="project-form__group">
            <Row
              kind="property"
              title={t("templates.scope.label")}
              detail={scope === "workspace" ? t("templates.scope.workspaceHint") : undefined}
              value={
                <Select
                  className="project-form__select"
                  aria-label={t("templates.scope.label")}
                  value={scope}
                  disabled={busy || !canUseProjectScope}
                  onValueChange={(value) => {
                    if (value === "workspace" || (value === "project" && canUseProjectScope)) {
                      setScope(value);
                    }
                  }}
                >
                  <SelectItem value="workspace">{t("templates.scope.workspace")}</SelectItem>
                  {canUseProjectScope && (
                    <SelectItem value="project">{t("templates.scope.project")}</SelectItem>
                  )}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("templates.taskPreview")}
              value={
                <span className="templates-dialog__meta">
                  {[
                    t(`priority.${issue.priority}`),
                    ...(issue.subIssues.length > 0
                      ? [t("templates.field.subtasksSummary", { count: issue.subIssues.length })]
                      : []),
                    ...(checklists.length > 0
                      ? [t("templates.field.checklistsSummary", { count: checklists.length })]
                      : []),
                  ].join(" · ")}
                </span>
              }
            />
          </Group>

          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- Shared Gallery Row with D7 Edit & Delete ---------- */

function TemplateGalleryItem({
  template,
  summary,
  canManage,
  busy,
  onUse,
  onUpdate,
  onDelete,
}: {
  template: WorkTemplate;
  summary: string;
  canManage: boolean;
  busy: boolean;
  onUse: () => void;
  onUpdate: (patch: { name: string; description: string | null }) => Promise<void>;
  onDelete: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(template.name);
  const [descDraft, setDescDraft] = useState(template.description ?? "");

  const startEdit = () => {
    setNameDraft(template.name);
    setDescDraft(template.description ?? "");
    setEditing(true);
  };

  const saveEdit = () => {
    const trimmed = nameDraft.trim();
    if (trimmed === "" || busy) return;
    const trimmedDesc = descDraft.trim();
    void onUpdate({ name: trimmed, description: trimmedDesc === "" ? null : trimmedDesc }).then(
      () => setEditing(false),
      () => undefined,
    );
  };

  if (editing) {
    return (
      <li className="templates-dialog__card">
        <form
          className="templates-dialog__edit-form"
          onSubmit={(event) => {
            event.preventDefault();
            saveEdit();
          }}
        >
          <Input
            size="sm"
            aria-label={t("templates.field.name")}
            value={nameDraft}
            maxLength={PROJECT_NAME_MAX}
            disabled={busy}
            autoFocus
            onChange={(event) => setNameDraft(event.target.value)}
          />
          <Textarea
            rows={2}
            aria-label={t("templates.field.description")}
            value={descDraft}
            maxLength={PROJECT_DESCRIPTION_MAX}
            disabled={busy}
            onChange={(event) => setDescDraft(event.target.value)}
          />
          <div className="templates-dialog__edit-actions">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              icon={<X size={14} />}
              disabled={busy}
              onClick={() => setEditing(false)}
            >
              {common("action.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon={<Check size={14} />}
              disabled={nameDraft.trim() === ""}
              loading={busy}
            >
              {t("form.save")}
            </Button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="templates-dialog__card">
      <div className="templates-dialog__card-body">
        <div className="templates-dialog__card-head">
          {template.kind === "project" && (
            <span
              className="project-tone-dot"
              data-tone={template.payload.color ?? "cobalt"}
              aria-hidden="true"
            />
          )}
          <span className="templates-dialog__card-name">{template.name}</span>
          <span className="project-head__badge">
            {template.projectId === null ? t("templates.scope.workspace") : t("templates.scope.projectBadge")}
          </span>
        </div>
        {template.description !== null && template.description.trim() !== "" && (
          <p className="templates-dialog__card-desc">{template.description}</p>
        )}
        {summary !== "" && <p className="templates-dialog__meta">{summary}</p>}
      </div>
      <div className="templates-dialog__card-actions">
        <Button size="sm" variant="secondary" disabled={busy} onClick={onUse}>
          {t("templates.use")}
        </Button>
        {canManage && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<Pencil size={14} />}
              aria-label={t("templates.edit", { name: template.name })}
              disabled={busy}
              onClick={startEdit}
            />
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 size={14} />}
              aria-label={t("templates.delete", { name: template.name })}
              disabled={busy}
              onClick={onDelete}
            />
          </>
        )}
      </div>
    </li>
  );
}

/* ---------- Apply Project Template ---------- */

function ApplyProjectTemplateDialog({
  workspaceId,
  initialSectorId,
  currentProject,
  canManageCurrentProject,
  onClose,
  onNavigated,
  onProjectCreated,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  initialSectorId: string | null;
  currentProject: Project | null;
  canManageCurrentProject: boolean;
  onClose: () => void;
  onNavigated: () => void;
  onProjectCreated?: (projectId: string) => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const go = useGo();
  const isAdmin = useConfigures(workspaceId);
  const myId = useMyId();
  const formId = useId();

  const templatesQuery = useApiQuery("listWorkTemplates", {
    workspaceId,
    query: { kind: "project" },
  });
  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const projectsQuery = useApiQuery("listProjects", { workspaceId });

  const activeSectors = useMemo(
    () =>
      (sectorsQuery.data ?? [])
        .filter((sector) => !isArchived(sector))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [sectorsQuery.data],
  );
  const projectsById = useMemo(
    () => new Map((projectsQuery.data ?? []).map((project) => [project.id, project])),
    [projectsQuery.data],
  );

  const [selected, setSelected] = useState<WorkTemplate | null>(null);
  const [name, setName] = useState("");
  const [sectorId, setSectorId] = useState<string | null>(initialSectorId);
  const [visibility, setVisibility] = useState<ProjectVisibility>(
    initialSectorId !== null ? "sector" : "workspace",
  );
  const [visibilityTouched, setVisibilityTouched] = useState(false);

  const apply = useApiMutation("applyWorkTemplate", {
    invalidates: () => [
      { method: "listProjects", args: { workspaceId } },
      { method: "listIssues", args: { workspaceId } },
      { method: "getMyWork", args: { workspaceId } },
    ],
  });
  const update = useApiMutation("updateWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  const remove = useApiMutation("deleteWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });

  const busy = apply.isPending || update.isPending || remove.isPending;

  const canManageTemplate = (tpl: WorkTemplate): boolean => {
    if (tpl.projectId === null) return isAdmin;
    if (isAdmin) return true;
    if (currentProject !== null && tpl.projectId === currentProject.id) return canManageCurrentProject;
    const ownerProject = projectsById.get(tpl.projectId);
    if (ownerProject === undefined) return false;
    return ownerProject.visibility !== "private" && ownerProject.createdBy === myId;
  };

  const selectTemplate = (tpl: WorkTemplate) => {
    setSelected(tpl);
    setName(tpl.name.slice(0, PROJECT_NAME_MAX));
    setSectorId(initialSectorId);
    setVisibility(initialSectorId !== null ? "sector" : "workspace");
    setVisibilityTouched(false);
    apply.reset();
  };

  const handleSectorChange = (nextValue: string) => {
    const nextSectorId = nextValue === NO_SECTOR ? null : nextValue;
    setSectorId(nextSectorId);
    if (!visibilityTouched) {
      setVisibility(nextSectorId !== null ? "sector" : "workspace");
    } else if (nextSectorId === null && visibility === "sector") {
      setVisibility("workspace");
    }
  };

  const handleVisibilityChange = (nextValue: string) => {
    const next = PROJECT_VISIBILITIES.find((each) => each === nextValue);
    if (next === undefined || (next === "sector" && sectorId === null)) return;
    setVisibilityTouched(true);
    setVisibility(next);
  };

  const submitApply = () => {
    if (selected === null || name.trim() === "" || busy) return;
    const trimmedName = name.trim();
    apply.mutate(
      {
        workspaceId,
        templateId: selected.id,
        body: {
          name: trimmedName,
          sectorId,
          visibility,
        },
      },
      {
        onSuccess: (result) => {
          onNavigated();
          outcome.done(t("templates.projectApplied", { name: trimmedName }));
          onClose();
          if (result.projectId !== undefined) {
            if (onProjectCreated !== undefined) onProjectCreated(result.projectId);
            else void go("project", { workspaceId, projectId: result.projectId });
          }
        },
      },
    );
  };

  const templates = templatesQuery.data ?? [];

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="md"
        title={selected === null ? t("templates.gallery.projectTitle") : selected.name}
        closeLabel={common("action.close")}
        {...(onCloseAutoFocus !== undefined && { onCloseAutoFocus })}
        footer={
          selected === null ? (
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.close")}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                icon={<ArrowLeft size={14} />}
                disabled={busy}
                onClick={() => setSelected(null)}
              >
                {t("templates.back")}
              </Button>
              <Button
                variant="primary"
                type="submit"
                form={formId}
                disabled={name.trim() === "" || busy}
                loading={apply.isPending}
              >
                {t("templates.applyProject.submit")}
              </Button>
            </>
          )
        }
      >
        {selected === null ? (
          templatesQuery.isPending ? (
            <PartLoading />
          ) : templatesQuery.isError && templatesQuery.data === undefined ? (
            <PartError
              title={t("templates.failed")}
              error={templatesQuery.error}
              onRetry={() => void templatesQuery.refetch()}
            />
          ) : templates.length === 0 ? (
            <p className="project-members__empty">{t("templates.empty.project")}</p>
          ) : (
            <ul className="templates-dialog__list" aria-label={t("templates.gallery.projectTitle")}>
              {templates.map((tpl) => {
                const statusCount = tpl.payload.statuses?.length ?? 0;
                const taskCount = tpl.payload.tasks?.length ?? 0;
                const summary = [
                  ...(statusCount > 0 ? [t("templates.field.statusesSummary", { count: statusCount })] : []),
                  ...(taskCount > 0 ? [t("templates.field.tasksSummary", { count: taskCount })] : []),
                ].join(" · ");
                return (
                  <TemplateGalleryItem
                    key={tpl.id}
                    template={tpl}
                    summary={summary}
                    canManage={canManageTemplate(tpl)}
                    busy={busy}
                    onUse={() => selectTemplate(tpl)}
                    onUpdate={async (patch) => {
                      const updated = await update.mutateAsync({
                        workspaceId,
                        templateId: tpl.id,
                        body: patch,
                      });
                      outcome.done(t("templates.updated", { name: updated.name }));
                    }}
                    onDelete={() => {
                      remove.mutate(
                        { workspaceId, templateId: tpl.id },
                        { onSuccess: () => outcome.done(t("templates.deleted", { name: tpl.name })) },
                      );
                    }}
                  />
                );
              })}
            </ul>
          )
        ) : (
          <form
            id={formId}
            className="project-form"
            onSubmit={(event) => {
              event.preventDefault();
              submitApply();
            }}
          >
            <Field label={t("project.field.name")} required>
              <Input
                value={name}
                maxLength={PROJECT_NAME_MAX}
                disabled={busy}
                autoFocus
                onChange={(event) => setName(event.target.value)}
              />
            </Field>

            <Group className="project-form__group">
              <Row
                kind="property"
                title={t("project.field.sector")}
                value={
                  <Select
                    className="project-form__select"
                    aria-label={t("project.field.sector")}
                    value={sectorId ?? NO_SECTOR}
                    disabled={busy}
                    onValueChange={handleSectorChange}
                  >
                    <SelectItem value={NO_SECTOR}>{t("project.field.noSector")}</SelectItem>
                    {activeSectors.map((sector) => (
                      <SelectItem key={sector.id} value={sector.id}>
                        {sector.name}
                      </SelectItem>
                    ))}
                  </Select>
                }
              />
              <Row
                kind="property"
                title={t("project.field.visibility")}
                {...(sectorId === null && { detail: t("project.field.visibilitySectorHint") })}
                value={
                  <Select
                    className="project-form__select"
                    aria-label={t("project.field.visibility")}
                    value={visibility}
                    disabled={busy}
                    onValueChange={handleVisibilityChange}
                  >
                    {PROJECT_VISIBILITIES.map((option) => (
                      <SelectItem
                        key={option}
                        value={option}
                        disabled={option === "sector" && sectorId === null}
                      >
                        {t(`project.visibility.${option}`)}
                      </SelectItem>
                    ))}
                  </Select>
                }
              />
            </Group>

            {apply.isError && (
              <Callout tone="danger" role="alert">
                {describe(apply.error)}
              </Callout>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/* ---------- Apply Task Template ---------- */

function ApplyTaskTemplateDialog({
  workspaceId,
  project,
  statuses,
  canManageProject,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  project: Project;
  statuses: readonly ProjectStatus[];
  canManageProject: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const isAdmin = useConfigures(workspaceId);
  const formId = useId();

  const templatesQuery = useApiQuery("listWorkTemplates", {
    workspaceId,
    query: { projectId: project.id, kind: "task" },
  });

  const [selected, setSelected] = useState<WorkTemplate | null>(null);
  const [title, setTitle] = useState("");
  const [columnId, setColumnId] = useState("");

  const apply = useApiMutation("applyWorkTemplate", {
    invalidates: () => [
      { method: "listIssues", args: { workspaceId } },
      { method: "getProject", args: { workspaceId, projectId: project.id } },
      { method: "listProjects", args: { workspaceId } },
      { method: "getMyWork", args: { workspaceId } },
    ],
  });
  const update = useApiMutation("updateWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  const remove = useApiMutation("deleteWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });

  const busy = apply.isPending || update.isPending || remove.isPending;

  const canManageTemplate = (tpl: WorkTemplate): boolean =>
    tpl.projectId === null ? isAdmin : isAdmin || canManageProject;

  const selectTemplate = (tpl: WorkTemplate) => {
    setSelected(tpl);
    const taskDef = tpl.payload.task;
    setTitle((taskDef?.title ?? tpl.name).slice(0, TITLE_MAX));
    const defaultCol = statuses.find((st) => st.stage === "todo") ?? statuses[0];
    const matched =
      taskDef?.statusName !== undefined
        ? statuses.find((st) => st.name.trim().toLowerCase() === taskDef.statusName?.trim().toLowerCase())
        : undefined;
    setColumnId(matched?.id ?? defaultCol?.id ?? "");
    apply.reset();
  };

  const submitApply = () => {
    if (selected === null || title.trim() === "" || busy) return;
    const trimmedTitle = title.trim();
    apply.mutate(
      {
        workspaceId,
        templateId: selected.id,
        body: {
          name: trimmedTitle,
          projectId: project.id,
          ...(columnId !== "" && { columnId }),
        },
      },
      {
        onSuccess: () => {
          outcome.done(t("templates.taskApplied", { title: trimmedTitle }));
          onClose();
        },
      },
    );
  };

  const templates = templatesQuery.data ?? [];

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="md"
        title={selected === null ? t("templates.gallery.taskTitle") : selected.name}
        closeLabel={common("action.close")}
        {...(onCloseAutoFocus !== undefined && { onCloseAutoFocus })}
        footer={
          selected === null ? (
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.close")}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                icon={<ArrowLeft size={14} />}
                disabled={busy}
                onClick={() => setSelected(null)}
              >
                {t("templates.back")}
              </Button>
              <Button
                variant="primary"
                type="submit"
                form={formId}
                disabled={title.trim() === "" || busy}
                loading={apply.isPending}
              >
                {t("templates.applyTask.submit")}
              </Button>
            </>
          )
        }
      >
        {selected === null ? (
          templatesQuery.isPending ? (
            <PartLoading />
          ) : templatesQuery.isError && templatesQuery.data === undefined ? (
            <PartError
              title={t("templates.failed")}
              error={templatesQuery.error}
              onRetry={() => void templatesQuery.refetch()}
            />
          ) : templates.length === 0 ? (
            <p className="project-members__empty">{t("templates.empty.task")}</p>
          ) : (
            <ul className="templates-dialog__list" aria-label={t("templates.gallery.taskTitle")}>
              {templates.map((tpl) => {
                const taskDef = tpl.payload.task;
                const subCount = taskDef?.subtasks?.length ?? 0;
                const clCount = taskDef?.checklists?.length ?? 0;
                const summary = [
                  ...(taskDef?.priority && taskDef.priority !== "none"
                    ? [t(`priority.${taskDef.priority}`)]
                    : []),
                  ...(subCount > 0 ? [t("templates.field.subtasksSummary", { count: subCount })] : []),
                  ...(clCount > 0 ? [t("templates.field.checklistsSummary", { count: clCount })] : []),
                ].join(" · ");
                return (
                  <TemplateGalleryItem
                    key={tpl.id}
                    template={tpl}
                    summary={summary}
                    canManage={canManageTemplate(tpl)}
                    busy={busy}
                    onUse={() => selectTemplate(tpl)}
                    onUpdate={async (patch) => {
                      const updated = await update.mutateAsync({
                        workspaceId,
                        templateId: tpl.id,
                        body: patch,
                      });
                      outcome.done(t("templates.updated", { name: updated.name }));
                    }}
                    onDelete={() => {
                      remove.mutate(
                        { workspaceId, templateId: tpl.id },
                        { onSuccess: () => outcome.done(t("templates.deleted", { name: tpl.name })) },
                      );
                    }}
                  />
                );
              })}
            </ul>
          )
        ) : (
          <form
            id={formId}
            className="project-form"
            onSubmit={(event) => {
              event.preventDefault();
              submitApply();
            }}
          >
            <Field label={t("templates.field.taskTitle")} required>
              <Input
                value={title}
                maxLength={TITLE_MAX}
                disabled={busy}
                autoFocus
                onChange={(event) => setTitle(event.target.value)}
              />
            </Field>

            {statuses.length > 0 && (
              <Group className="project-form__group">
                <Row
                  kind="property"
                  title={t("templates.field.initialStatus")}
                  value={
                    <Select
                      className="project-form__select"
                      aria-label={t("templates.field.initialStatus")}
                      value={columnId}
                      disabled={busy}
                      onValueChange={setColumnId}
                    >
                      {statuses.map((st) => (
                        <SelectItem key={st.id} value={st.id}>
                          {columnName(st)}
                        </SelectItem>
                      ))}
                    </Select>
                  }
                />
              </Group>
            )}

            {apply.isError && (
              <Callout tone="danger" role="alert">
                {describe(apply.error)}
              </Callout>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
