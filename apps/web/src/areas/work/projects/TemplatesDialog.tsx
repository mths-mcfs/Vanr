// Work templates gallery and save/apply flows:
// - Save project as template (fetches full paginated project issues + checklists independent of
//   ProjectShell filters, validates unique normalized status names and server task/checklist limits)
// - Save task as template (captures title, description, priority, labels, subtasks, and checklists;
//   blocks save with Retry if checklists fail to load)
// - Create project from template (gallery + D1 sector/visibility selection + navigation)
// - Create task from template (gallery + title & initial status selection inside a project)
// Enforces live fail-closed D7 permissions: never freezes access flags in modal state and never
// silently widens a selected project scope to global (`projectId: null`).
import { useQuery } from "@tanstack/react-query";
import { shouldRetry, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  can,
  type Issue,
  type IssueChecklist,
  type Project,
  type ProjectStatus,
  type ProjectTone,
  type ProjectViewType,
  type ProjectVisibility,
  type WorkTemplate,
  type WorkTemplateChecklist,
  type WorkTemplatePayload,
  type WorkTemplateStatus,
  type WorkTemplateTask,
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
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useLiveSession } from "../../../session/react.tsx";
import { isArchived } from "../../sectors/shared.ts";
import { STAGES, TITLE_MAX, useColumnName, useOutcome } from "../issues/shared.tsx";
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
const PROJECT_ISSUES_PAGE_SIZE = 200;
const PROJECT_ISSUES_MAX_SCAN = 2_000;

export type TemplatesDialogMode =
  | {
      readonly kind: "apply-project";
      readonly initialSectorId?: string | null;
      readonly project?: Project;
    }
  | {
      readonly kind: "apply-task";
      readonly project: Project;
      readonly statuses: readonly ProjectStatus[];
    }
  | {
      readonly kind: "save-project";
      readonly project: Project;
      readonly statuses: readonly ProjectStatus[];
    }
  | {
      readonly kind: "save-task";
      readonly issue: Issue;
      readonly project: Project | null;
    };

export type TemplatesDialogProps = {
  workspaceId: string;
  mode: TemplatesDialogMode;
  /** Live write permission on the source project/task (S1/S2 — never frozen inside mode). */
  canEditSource?: boolean;
  /** Live D7 project-template management permission on the current project (S2). */
  canManageProject?: boolean;
  onClose: () => void;
  onProjectCreated?: (projectId: string) => void;
  returnFocus?: () => void;
};

type TemplateScope = "workspace" | "project";

/** S1 & S2: live fail-closed session snapshot — never trusts cached admin during getMe revalidation or error. */
function useLiveTemplateSession(workspaceId: string) {
  const liveSession = useLiveSession();
  const sessionLive =
    liveSession.isSuccess && !liveSession.failed && !liveSession.isFetching && liveSession.me != null;
  const liveRole = sessionLive
    ? (liveSession.me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? null)
    : null;
  const myLiveId = sessionLive ? (liveSession.me?.user.id ?? "") : "";
  const isAdminLive = sessionLive && liveRole !== null && can(liveRole, "configure");
  return { sessionLive, myLiveId, isAdminLive };
}

function sanitizeLabels(labels: readonly string[]): string[] | undefined {
  const clean = labels
    .map((label) => label.trim())
    .filter((label) => label.length > 0 && label.length <= MAX_TEMPLATE_LABEL_LEN)
    .slice(0, MAX_TEMPLATE_LABELS);
  return clean.length > 0 ? clean : undefined;
}

function normalizeChecklists(checklists: readonly IssueChecklist[]): {
  built: WorkTemplateChecklist[];
  totalItems: number;
  exceedsPerTask: boolean;
  exceedsPerChecklist: boolean;
} {
  const validLists = checklists.filter((cl) => cl.title.trim() !== "");
  const exceedsPerTask = validLists.length > MAX_TEMPLATE_CHECKLISTS;
  let exceedsPerChecklist = false;
  let totalItems = 0;
  const built: WorkTemplateChecklist[] = [];
  for (const cl of validLists) {
    const title = cl.title.trim().slice(0, MAX_TEMPLATE_CHECKLIST_TITLE_LEN);
    const items = cl.items
      .map((item) => item.title.trim().slice(0, TITLE_MAX))
      .filter((itemTitle) => itemTitle !== "");
    if (items.length > MAX_TEMPLATE_CHECKLIST_ITEMS) exceedsPerChecklist = true;
    totalItems += items.length;
    built.push({ title, items });
  }
  return { built, totalItems, exceedsPerTask, exceedsPerChecklist };
}

function buildProjectTemplateTasks(
  rootIssues: readonly Issue[],
  statusNameById: ReadonlyMap<string, string>,
  checklistsByIssueId: ReadonlyMap<string, readonly IssueChecklist[]>,
): WorkTemplateTask[] {
  const out: WorkTemplateTask[] = [];
  for (const issue of rootIssues) {
    const title = issue.title.trim().slice(0, TITLE_MAX);
    if (title === "") continue;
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
    const subtasks = issue.subIssues
      .map((sub) => sub.title.trim().slice(0, TITLE_MAX))
      .filter((subTitle) => subTitle !== "")
      .map((subTitle) => ({ title: subTitle }));
    if (subtasks.length > 0) {
      task.subtasks = subtasks;
    }
    const issueChecklists = checklistsByIssueId.get(issue.id);
    if (issueChecklists !== undefined && issueChecklists.length > 0) {
      const { built } = normalizeChecklists(issueChecklists);
      if (built.length > 0) task.checklists = built;
    }
    out.push(task);
  }
  return out;
}

function findDuplicateStatusKeys(statuses: readonly { name: string }[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const status of statuses) {
    const normalized = status.name.trim().toLowerCase();
    if (normalized === "") continue;
    if (seen.has(normalized)) duplicates.add(normalized);
    else seen.add(normalized);
  }
  return duplicates;
}

export function TemplatesDialog({
  workspaceId,
  mode,
  canEditSource = false,
  canManageProject = false,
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
        key={`${workspaceId}/${mode.project.id}`}
        workspaceId={workspaceId}
        project={mode.project}
        statuses={mode.statuses}
        canEditSource={canEditSource}
        onClose={onClose}
        onCloseAutoFocus={handleCloseAutoFocus}
      />
    );
  }

  if (mode.kind === "save-task") {
    return (
      <SaveTaskTemplateDialog
        key={`${workspaceId}/${mode.issue.id}/${mode.project?.id ?? "none"}`}
        workspaceId={workspaceId}
        issue={mode.issue}
        project={mode.project}
        canEditSource={canEditSource}
        onClose={onClose}
        onCloseAutoFocus={handleCloseAutoFocus}
      />
    );
  }

  if (mode.kind === "apply-task") {
    return (
      <ApplyTaskTemplateDialog
        key={`${workspaceId}/${mode.project.id}`}
        workspaceId={workspaceId}
        project={mode.project}
        statuses={mode.statuses}
        canEditSource={canEditSource}
        canManageProject={canManageProject}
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
      canManageCurrentProject={canManageProject}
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
  canEditSource,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  project: Project;
  statuses: readonly ProjectStatus[];
  canEditSource: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const client = useVanrClient();
  const { sessionLive } = useLiveTemplateSession(workspaceId);
  const formId = useId();
  const effectiveCanEdit = canEditSource && sessionLive;

  // S4: fetch the full project task list independently of ProjectShell's ?q= / active filters,
  // paginating cleanly across listIssues pages and probing past PROJECT_ISSUES_MAX_SCAN to detect truncation.
  const projectIssuesQuery = useQuery({
    queryKey: ["workTemplateSourceIssues", workspaceId, project.id],
    queryFn: async ({ signal }) => {
      const collected: Issue[] = [];
      const seen = new Set<string>();
      let offset = 0;
      let hitLimit = false;
      while (offset < PROJECT_ISSUES_MAX_SCAN) {
        const page = await client.api.listIssues(
          {
            workspaceId,
            query: {
              projectId: project.id,
              includeArchived: false,
              limit: PROJECT_ISSUES_PAGE_SIZE,
              offset,
            },
          },
          { signal },
        );
        let added = 0;
        for (const issue of page) {
          if (!seen.has(issue.id)) {
            seen.add(issue.id);
            collected.push(issue);
            added += 1;
          }
        }
        if (page.length < PROJECT_ISSUES_PAGE_SIZE || added === 0) break;
        offset += page.length;
        if (offset >= PROJECT_ISSUES_MAX_SCAN) hitLimit = true;
      }
      let truncated = false;
      if (hitLimit) {
        const probe = await client.api.listIssues(
          {
            workspaceId,
            query: {
              projectId: project.id,
              includeArchived: false,
              limit: 1,
              offset,
            },
          },
          { signal },
        );
        truncated = probe.some((issue) => !seen.has(issue.id));
      }
      return { issues: collected, truncated };
    },
    retry: shouldRetry,
  });

  const allProjectIssues = useMemo(
    () =>
      (projectIssuesQuery.data?.issues ?? []).filter(
        (issue) => issue.projectId === project.id && (issue.archivedAt ?? null) === null,
      ),
    [project.id, projectIssuesQuery.data?.issues],
  );

  const rootIssues = useMemo(
    () => allProjectIssues.filter((issue) => issue.parent === null),
    [allProjectIssues],
  );

  const hasIncompleteScan = projectIssuesQuery.data?.truncated === true;
  const hasDeepSubtasks = useMemo(() => {
    const byId = new Map(allProjectIssues.map((issue) => [issue.id, issue]));
    return allProjectIssues.some(
      (issue) =>
        issue.parent !== null &&
        (issue.subIssues.length > 0 || (byId.get(issue.parent.id)?.parent ?? null) !== null),
    );
  }, [allProjectIssues]);

  const rootCount = rootIssues.length;
  const subtaskCount = useMemo(
    () => rootIssues.reduce((sum, issue) => sum + issue.subIssues.length, 0),
    [rootIssues],
  );
  const totalIssuesCount = rootCount + subtaskCount;
  const subtasksExceeded = useMemo(
    () => rootIssues.some((issue) => issue.subIssues.length > MAX_TEMPLATE_SUBTASKS),
    [rootIssues],
  );
  const tasksExceeded = rootCount > MAX_TEMPLATE_TASKS || totalIssuesCount > MAX_TEMPLATE_TOTAL_ISSUES;
  const tasksWithinLimits = !tasksExceeded && !subtasksExceeded;
  const tasksRepresentable = tasksWithinLimits && !hasIncompleteScan && !hasDeepSubtasks;

  const issuesPending = projectIssuesQuery.isPending || projectIssuesQuery.isFetching;
  const issuesError = projectIssuesQuery.isError;
  const issuesReady = projectIssuesQuery.isSuccess && !issuesPending && !issuesError;

  // S4: never treat loading or failed listIssues as "no tasks" — only skip task verification when
  // the user explicitly unchecks including tasks.
  const [includeTasksChoice, setIncludeTasksChoice] = useState<boolean | null>(null);
  const userOptedOut = includeTasksChoice === false;
  const includeTasks = userOptedOut
    ? false
    : issuesReady
      ? rootCount > 0 || hasIncompleteScan || hasDeepSubtasks
      : true;

  // S3: load checklists for every included root task so project templates preserve checklists round-trip.
  const rootIssueIds = useMemo(() => rootIssues.map((issue) => issue.id), [rootIssues]);
  const shouldLoadChecklists = includeTasks && issuesReady && tasksRepresentable && rootIssueIds.length > 0;

  const projectChecklistsQuery = useQuery({
    queryKey: ["workTemplateSourceChecklists", workspaceId, project.id, rootIssueIds],
    enabled: shouldLoadChecklists,
    queryFn: async ({ signal }) => {
      const entries = await Promise.all(
        rootIssueIds.map(async (issueId) => {
          const list = await client.api.listIssueChecklists({ workspaceId, issueId }, { signal });
          return [issueId, list] as const;
        }),
      );
      return new Map<string, readonly IssueChecklist[]>(entries);
    },
    retry: shouldRetry,
  });

  const checklistStats = useMemo(() => {
    const map = projectChecklistsQuery.data;
    if (map === undefined) {
      return { totalChecklists: 0, totalItems: 0, exceeded: false };
    }
    let totalChecklists = 0;
    let totalItems = 0;
    let exceeded = false;
    for (const list of map.values()) {
      const normalized = normalizeChecklists(list);
      totalChecklists += normalized.built.length;
      totalItems += normalized.totalItems;
      if (normalized.exceedsPerTask || normalized.exceedsPerChecklist) exceeded = true;
    }
    if (totalItems > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL) exceeded = true;
    return { totalChecklists, totalItems, exceeded };
  }, [projectChecklistsQuery.data]);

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

  const create = useApiMutation("createWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
  });

  // S6: reject duplicate normalized status names matching work-templates.ts case-insensitive lookup.
  const duplicateStatusKeys = useMemo(() => findDuplicateStatusKeys(statusDrafts), [statusDrafts]);
  const hasDuplicateStatuses = duplicateStatusKeys.size > 0;
  const statusesValid = statusDrafts.every((st) => st.name.trim() !== "") && !hasDuplicateStatuses;

  const checklistsPending =
    shouldLoadChecklists && (projectChecklistsQuery.isPending || projectChecklistsQuery.isFetching);
  const checklistsError = shouldLoadChecklists && projectChecklistsQuery.isError;
  const includeTasksReady =
    userOptedOut ||
    (issuesReady && tasksRepresentable && !checklistsPending && !checklistsError && !checklistStats.exceeded);

  const busy = create.isPending;
  const ready = effectiveCanEdit && name.trim() !== "" && statusesValid && includeTasksReady && !busy;

  const submit = () => {
    if (!ready) return;
    // S1: never widen a selected project scope to global (`projectId: null`).
    if (scope === "project" && !effectiveCanEdit) return;
    const targetProjectId = scope === "project" ? project.id : null;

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
    const checklistsByIssueId = projectChecklistsQuery.data ?? new Map<string, readonly IssueChecklist[]>();
    const payloadTasks = includeTasks
      ? buildProjectTemplateTasks(rootIssues, statusNameById, checklistsByIssueId)
      : undefined;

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
          projectId: targetProjectId,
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
                  disabled={busy || !effectiveCanEdit}
                  onValueChange={(value) => {
                    if (value === "workspace" || (value === "project" && effectiveCanEdit)) {
                      setScope(value);
                    }
                  }}
                >
                  <SelectItem value="workspace">{t("templates.scope.workspace")}</SelectItem>
                  {effectiveCanEdit && (
                    <SelectItem value="project">{t("templates.scope.project")}</SelectItem>
                  )}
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
                {statusDrafts.map((st, index) => {
                  const isDup = duplicateStatusKeys.has(st.name.trim().toLowerCase());
                  return (
                    <li key={st.id} className="templates-dialog__status-item">
                      <span className="project-tone-dot" data-tone={st.color ?? "ink"} aria-hidden="true" />
                      <Input
                        size="sm"
                        aria-label={t("templates.statusNameOf", { index: index + 1 })}
                        aria-invalid={isDup || undefined}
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
                  );
                })}
              </ul>
              {hasDuplicateStatuses && (
                <Callout tone="danger" role="alert">
                  {t("templates.duplicateStatusError")}
                </Callout>
              )}
            </div>
          )}

          {issuesPending ? (
            <div className="templates-dialog__section">
              <PartLoading />
              <Checkbox
                label={t("templates.field.includeTasksUnknown")}
                checked={includeTasks}
                disabled={busy}
                onCheckedChange={(checked) => setIncludeTasksChoice(checked === true)}
              />
            </div>
          ) : issuesError ? (
            <div className="templates-dialog__section">
              <PartError
                title={t("project.tasks.failed")}
                error={projectIssuesQuery.error}
                onRetry={() => void projectIssuesQuery.refetch()}
              />
              <Checkbox
                label={t("templates.field.includeTasksUnknown")}
                checked={includeTasks}
                disabled={busy}
                onCheckedChange={(checked) => setIncludeTasksChoice(checked === true)}
              />
            </div>
          ) : (
            (rootCount > 0 || hasIncompleteScan || hasDeepSubtasks) && (
              <div className="templates-dialog__section">
                <Checkbox
                  label={
                    hasIncompleteScan
                      ? t("templates.field.includeTasksUnknown")
                      : t("templates.field.includeTasks", { count: rootCount })
                  }
                  checked={includeTasks}
                  disabled={busy}
                  onCheckedChange={(checked) => setIncludeTasksChoice(checked === true)}
                />
                {includeTasks && hasIncompleteScan && (
                  <Callout tone="danger" role="alert">
                    {t("templates.limits.scanTruncated", { limit: PROJECT_ISSUES_MAX_SCAN })}
                  </Callout>
                )}
                {includeTasks && !hasIncompleteScan && hasDeepSubtasks && (
                  <Callout tone="danger" role="alert">
                    {t("templates.limits.deepSubtasks")}
                  </Callout>
                )}
                {includeTasks && tasksRepresentable && checklistsPending && <PartLoading />}
                {includeTasks && tasksRepresentable && checklistsError && (
                  <PartError
                    title={t("checklists.failed")}
                    error={projectChecklistsQuery.error}
                    onRetry={() => void projectChecklistsQuery.refetch()}
                  />
                )}
                {includeTasks && tasksRepresentable && !checklistsPending && !checklistsError && (
                  <p className="templates-dialog__meta">
                    {t("templates.field.includeTasksSummary", {
                      roots: rootCount,
                      subtasks: subtaskCount,
                      checklists: checklistStats.totalChecklists,
                    })}
                  </p>
                )}
                {includeTasks && !hasIncompleteScan && !hasDeepSubtasks && tasksExceeded && (
                  <Callout tone="danger" role="alert">
                    {t("templates.limits.tasksExceeded", {
                      roots: rootCount,
                      total: totalIssuesCount,
                      maxRoots: MAX_TEMPLATE_TASKS,
                      maxTotal: MAX_TEMPLATE_TOTAL_ISSUES,
                    })}
                  </Callout>
                )}
                {includeTasks &&
                  !hasIncompleteScan &&
                  !hasDeepSubtasks &&
                  !tasksExceeded &&
                  subtasksExceeded && (
                    <Callout tone="danger" role="alert">
                      {t("templates.limits.subtasksExceeded", { maxSubtasks: MAX_TEMPLATE_SUBTASKS })}
                    </Callout>
                  )}
                {includeTasks && tasksRepresentable && checklistStats.exceeded && (
                  <Callout tone="danger" role="alert">
                    {t("templates.limits.checklistsExceeded", {
                      maxChecklists: MAX_TEMPLATE_CHECKLISTS,
                      maxItems: MAX_TEMPLATE_CHECKLIST_ITEMS,
                      maxTotalItems: MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL,
                    })}
                  </Callout>
                )}
              </div>
            )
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
  canEditSource,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  issue: Issue;
  project: Project | null;
  canEditSource: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const { sessionLive } = useLiveTemplateSession(workspaceId);
  const formId = useId();
  const effectiveCanEdit = canEditSource && sessionLive;

  const checklistsQuery = useApiQuery("listIssueChecklists", { workspaceId, issueId: issue.id });
  const canUseProjectScope = project !== null && effectiveCanEdit;

  const [name, setName] = useState(issue.title.slice(0, PROJECT_NAME_MAX));
  const [description, setDescription] = useState("");
  const [taskTitle, setTaskTitle] = useState(issue.title.slice(0, TITLE_MAX));
  const [scope, setScope] = useState<TemplateScope>(canUseProjectScope ? "project" : "workspace");

  const create = useApiMutation("createWorkTemplate", {
    invalidates: () => [{ method: "listWorkTemplates", args: { workspaceId } }],
  });

  // S3: block saving when checklists fail to load instead of silently saving an empty list.
  const checklistsError = checklistsQuery.isError;
  const checklistsLoading =
    checklistsQuery.isPending || checklistsQuery.isFetching || checklistsQuery.data === undefined;
  const checklists = checklistsQuery.data ?? [];

  const checklistStats = useMemo(() => normalizeChecklists(checklists), [checklists]);
  const taskLimitsExceeded =
    issue.subIssues.length > MAX_TEMPLATE_SUBTASKS ||
    checklistStats.exceedsPerTask ||
    checklistStats.exceedsPerChecklist ||
    checklistStats.totalItems > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL;

  const busy = create.isPending;
  const scopeValid = scope === "workspace" || (project !== null && effectiveCanEdit);
  const ready =
    effectiveCanEdit &&
    scopeValid &&
    name.trim() !== "" &&
    taskTitle.trim() !== "" &&
    !busy &&
    !checklistsError &&
    !checklistsLoading &&
    !taskLimitsExceeded;

  const submit = () => {
    if (!ready) return;
    // S1: never convert a selected project scope into global (`projectId: null`).
    if (scope === "project" && (project === null || !effectiveCanEdit)) return;
    const targetProjectId = scope === "project" && project !== null ? project.id : null;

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
      .map((subTitle) => ({ title: subTitle }));
    if (subtasks.length > 0) taskDef.subtasks = subtasks;
    if (checklistStats.built.length > 0) taskDef.checklists = checklistStats.built;

    create.mutate(
      {
        workspaceId,
        body: {
          kind: "task",
          name: trimmedName,
          description: trimmedDesc === "" ? null : trimmedDesc,
          projectId: targetProjectId,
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
                    ...(!checklistsError && checklists.length > 0
                      ? [t("templates.field.checklistsSummary", { count: checklists.length })]
                      : []),
                  ].join(" · ")}
                </span>
              }
            />
          </Group>

          {checklistsError && (
            <PartError
              title={t("checklists.failed")}
              error={checklistsQuery.error}
              onRetry={() => void checklistsQuery.refetch()}
            />
          )}

          {!checklistsError && taskLimitsExceeded && (
            <Callout tone="danger" role="alert">
              {t("templates.limits.taskExceeded", {
                maxSubtasks: MAX_TEMPLATE_SUBTASKS,
                maxChecklists: MAX_TEMPLATE_CHECKLISTS,
                maxItems: MAX_TEMPLATE_CHECKLIST_ITEMS,
                maxTotalItems: MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL,
              })}
            </Callout>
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

/* ---------- Shared Gallery Row with Live D7 Edit & Delete ---------- */

function TemplateGalleryItem({
  template,
  summary,
  canManage,
  canUse,
  busy,
  onUse,
  onUpdate,
  onDelete,
}: {
  template: WorkTemplate;
  summary: string;
  canManage: boolean;
  canUse: boolean;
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

  // S2: close any open inline editor immediately if live D7 permission drops or revalidates.
  useEffect(() => {
    if (editing && !canManage) setEditing(false);
  }, [canManage, editing]);

  const startEdit = () => {
    if (!canManage || busy) return;
    setNameDraft(template.name);
    setDescDraft(template.description ?? "");
    setEditing(true);
  };

  const saveEdit = () => {
    const trimmed = nameDraft.trim();
    if (!canManage || trimmed === "" || busy) return;
    const trimmedDesc = descDraft.trim();
    void onUpdate({ name: trimmed, description: trimmedDesc === "" ? null : trimmedDesc }).then(
      () => setEditing(false),
      () => undefined,
    );
  };

  if (editing && canManage) {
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
              disabled={nameDraft.trim() === "" || !canManage}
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
        <Button size="sm" variant="secondary" disabled={busy || !canUse} onClick={onUse}>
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
              onClick={() => {
                if (canManage && !busy) onDelete();
              }}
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
  const { sessionLive, myLiveId, isAdminLive } = useLiveTemplateSession(workspaceId);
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

  // S2: derive D7 management permissions live on every render, fail-closed during errors or refetches.
  const projectsFresh =
    !projectsQuery.isPending &&
    !projectsQuery.isError &&
    !projectsQuery.isFetching &&
    projectsQuery.data !== undefined;
  const canManageTemplate = (tpl: WorkTemplate): boolean => {
    if (!sessionLive) return false;
    if (tpl.projectId === null) return isAdminLive;
    if (isAdminLive) return true;
    if (currentProject !== null && tpl.projectId === currentProject.id) return canManageCurrentProject;
    if (!projectsFresh) return false;
    const ownerProject = projectsById.get(tpl.projectId);
    if (ownerProject === undefined) return false;
    return ownerProject.visibility !== "private" && ownerProject.createdBy === myLiveId;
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
          ) : templatesQuery.isError ? (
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
                    canUse
                    busy={busy}
                    onUse={() => selectTemplate(tpl)}
                    onUpdate={async (patch) => {
                      if (!canManageTemplate(tpl)) return;
                      const updated = await update.mutateAsync({
                        workspaceId,
                        templateId: tpl.id,
                        body: patch,
                      });
                      outcome.done(t("templates.updated", { name: updated.name }));
                    }}
                    onDelete={() => {
                      if (!canManageTemplate(tpl)) return;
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
  canEditSource,
  canManageProject,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  project: Project;
  statuses: readonly ProjectStatus[];
  canEditSource: boolean;
  canManageProject: boolean;
  onClose: () => void;
  onCloseAutoFocus: ((event: Event) => void) | undefined;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const { sessionLive, isAdminLive } = useLiveTemplateSession(workspaceId);
  const formId = useId();
  const effectiveCanEdit = canEditSource && sessionLive;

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

  // S2: live D7 check derived from settled, error-free session & live project management access.
  const canManageTemplate = (tpl: WorkTemplate): boolean => {
    if (!sessionLive) return false;
    return tpl.projectId === null ? isAdminLive : isAdminLive || canManageProject;
  };

  const selectTemplate = (tpl: WorkTemplate) => {
    if (!effectiveCanEdit) return;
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
    if (!effectiveCanEdit || selected === null || title.trim() === "" || busy) return;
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
                disabled={!effectiveCanEdit || title.trim() === "" || busy}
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
          ) : templatesQuery.isError ? (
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
                    canUse={effectiveCanEdit}
                    busy={busy}
                    onUse={() => selectTemplate(tpl)}
                    onUpdate={async (patch) => {
                      if (!canManageTemplate(tpl)) return;
                      const updated = await update.mutateAsync({
                        workspaceId,
                        templateId: tpl.id,
                        body: patch,
                      });
                      outcome.done(t("templates.updated", { name: updated.name }));
                    }}
                    onDelete={() => {
                      if (!canManageTemplate(tpl)) return;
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
