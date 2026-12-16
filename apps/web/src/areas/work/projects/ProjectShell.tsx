// One project's screen: owns the project's shared query-string state (view, search, grouping,
// sorting, archived toggle and side-peek task) and exposes mount slots for header actions,
// toolbar and views loaded on demand.
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import {
  can,
  type Issue,
  type IssueStage,
  type Project,
  type ProjectStatus,
  type ProjectTone,
  type ProjectViewType,
} from "@vanr/contract";
import {
  Button,
  Callout,
  EmptyState,
  Group,
  Icon,
  IdentityRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  SectorBadge,
  Tabs,
  TabsList,
  TabsTrigger,
  Tile,
} from "@vanr/ui";
import { FolderKanban, LayoutTemplate, Lock, Settings, SlidersHorizontal } from "lucide-react";
import {
  type ComponentType,
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { useLiveSession } from "../../../session/react.tsx";
import { isArchived, toneOf } from "../../sectors/shared.ts";
import {
  ISSUES_REFRESH_MS,
  isClosed,
  SEARCH_MAX,
  useActors,
  useColumnName,
  useConfigures,
  useMyId,
} from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog.tsx";
import { StatusManagerDialog } from "./StatusManagerDialog.tsx";
import { TaskPeek } from "./TaskPeek.tsx";
import { TemplatesDialog, type TemplatesDialogMode } from "./TemplatesDialog.tsx";

export const PROJECT_VIEWS = [
  "list",
  "board",
  "calendar",
  "timeline",
] as const satisfies readonly ProjectViewType[];

export const PROJECT_GROUP_BY = ["status", "assignee", "priority", "dueDate", "none"] as const;
export type ProjectGroupBy = (typeof PROJECT_GROUP_BY)[number];

export const PROJECT_SORT_BY = ["manual", "priority", "dueDate", "updated", "number", "title"] as const;
export type ProjectSortBy = (typeof PROJECT_SORT_BY)[number];

const ProjectSearch = z.object({
  view: z.enum(PROJECT_VIEWS).optional().catch(undefined),
  q: z.string().max(SEARCH_MAX).optional().catch(undefined),
  groupBy: z.enum(PROJECT_GROUP_BY).optional().catch(undefined),
  sortBy: z.enum(PROJECT_SORT_BY).optional().catch(undefined),
  showArchived: z.enum(["1", "true"]).optional().catch(undefined),
  task: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .optional()
    .catch(undefined),
});
type ProjectSearchValue = z.infer<typeof ProjectSearch>;
const EMPTY_SEARCH: ProjectSearchValue = {};

export type ProjectQueryState = {
  readonly view: ProjectViewType;
  readonly q: string;
  readonly groupBy: ProjectGroupBy;
  readonly sortBy: ProjectSortBy;
  readonly showArchived: boolean;
  readonly task: string | undefined;
};

const WORKSPACE_ISSUE_LIMIT = 1_000;

export type ProjectTasksTruncation = "limit" | "incomplete" | null;

export type ProjectViewProps = {
  readonly workspaceId: string;
  readonly project: Project;
  readonly statuses: readonly ProjectStatus[];
  readonly issues: readonly Issue[];
  readonly issuesLoading: boolean;
  readonly issuesError: unknown;
  readonly issuesTruncation: ProjectTasksTruncation;
  readonly onRetryIssues: () => void;
  readonly state: ProjectQueryState;
  readonly onUpdateState: (patch: Partial<ProjectQueryState>) => void;
  readonly onOpenTask: (issueNumber: number) => void;
  readonly onCloseTask: () => void;
};

export type ProjectViewEntry = {
  readonly id: ProjectViewType;
  readonly component: ComponentType<ProjectViewProps>;
};

export type ProjectShellSlots = {
  /** Header actions mounted beside the project identity. */
  readonly headerActions?: ComponentType<{ workspaceId: string; project: Project }>;
  /** Toolbar mounted between the view switcher and the active view. */
  readonly toolbar?: ComponentType<ProjectViewProps>;
  /** Mounted project views, in tab order. Only mounted views appear in the view switcher. */
  readonly views?: readonly ProjectViewEntry[];
};

export const ProjectShellContext = createContext<ProjectViewProps | null>(null);
const ProjectFreshnessContext = createContext<{ fresh: boolean; checking: boolean }>({
  fresh: true,
  checking: false,
});

export function useProjectShell(): ProjectViewProps {
  const value = useContext(ProjectShellContext);
  if (value === null) throw new Error("useProjectShell must be used inside ProjectShell");
  return value;
}

const STAGE_TONE: Record<IssueStage, ProjectTone> = {
  todo: "ink",
  in_progress: "cobalt",
  reviewing: "amber",
  done: "moss",
  canceled: "clay",
};

function statusTone(status: Pick<ProjectStatus, "color" | "stage">): ProjectTone {
  return status.color ?? STAGE_TONE[status.stage];
}

export const DEFAULT_PROJECT_VIEWS: readonly ProjectViewEntry[] = [
  { id: "list", component: ProjectOverviewList },
];

export function ProjectShellScreen() {
  const { workspaceId, projectId } = useRouteParams("project");
  return <ProjectShell key={`${workspaceId}/${projectId}`} workspaceId={workspaceId} projectId={projectId} />;
}

function MissingProject({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  return (
    <Screen width="narrow" className="project-screen">
      <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
      <div className="work-issue__missing">
        <p className="work-issue__lead">{t("project.missing.title")}</p>
        <p className="work-issue__quiet">{t("project.missing.body")}</p>
      </div>
      <Group>
        <Row title={t("issue.back")} link={<AppLink route="issues" params={{ workspaceId }} />} />
      </Group>
    </Screen>
  );
}

export function ProjectShell({
  workspaceId,
  projectId,
  slots,
}: {
  workspaceId: string;
  projectId: string;
  slots?: ProjectShellSlots;
}) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const go = useGo();
  const address = useSearch(ProjectSearch, EMPTY_SEARCH);
  const project = useApiQuery("getProject", { workspaceId, projectId });
  useInvalidateOn("issue.created", { method: "getProject", args: { workspaceId, projectId } });
  useInvalidateOn("issue.updated", { method: "getProject", args: { workspaceId, projectId } });
  const missing =
    project.isError &&
    isApiError(project.error) &&
    (project.error.status === 404 || project.error.status === 403);
  const ready = !project.isError && project.data !== undefined;
  useDocumentTitle(ready ? project.data.name : shell("route.project"));

  const sectors = useApiQuery(
    "listSectors",
    { workspaceId, query: { archived: "1" } },
    { enabled: ready && project.data.sectorId !== null },
  );
  const q = address.q?.trim() ?? "";
  const issuesQuery = useApiQuery(
    "listIssues",
    { workspaceId, ...(q !== "" && { query: { q } }) },
    {
      enabled: ready,
      refetchInterval: ISSUES_REFRESH_MS,
      placeholderData: (previous) => previous,
    },
  );

  const mountedViews = slots?.views ?? DEFAULT_PROJECT_VIEWS;
  const fallbackView = useMemo<ProjectViewType>(() => {
    const preferred = project.data?.defaultView;
    if (preferred !== undefined && mountedViews.some((entry) => entry.id === preferred)) return preferred;
    return mountedViews[0]?.id ?? "list";
  }, [mountedViews, project.data?.defaultView]);

  const activeView = useMemo<ProjectViewType>(() => {
    if (address.view !== undefined && mountedViews.some((entry) => entry.id === address.view)) {
      return address.view;
    }
    return fallbackView;
  }, [address.view, fallbackView, mountedViews]);

  const state = useMemo<ProjectQueryState>(
    () => ({
      view: activeView,
      q,
      groupBy: address.groupBy ?? "status",
      sortBy: address.sortBy ?? "manual",
      showArchived: address.showArchived !== undefined,
      task: address.task,
    }),
    [activeView, address.groupBy, address.showArchived, address.sortBy, address.task, q],
  );

  const updateState = useCallback(
    (patch: Partial<ProjectQueryState>) => {
      const next: ProjectQueryState = { ...state, ...patch };
      const search: Record<string, string | undefined> = {
        view: next.view === fallbackView ? undefined : next.view,
        q: next.q.trim() === "" ? undefined : next.q.trim(),
        groupBy: next.groupBy === "status" ? undefined : next.groupBy,
        sortBy: next.sortBy === "manual" ? undefined : next.sortBy,
        showArchived: next.showArchived ? "1" : undefined,
        task: next.task,
      };
      const searchOnly = patch.q !== undefined && Object.keys(patch).length === 1;
      void go("project", { workspaceId, projectId }, { search, replace: searchOnly });
    },
    [fallbackView, go, projectId, state, workspaceId],
  );

  const openTask = useCallback(
    (issueNumber: number) => updateState({ task: String(issueNumber) }),
    [updateState],
  );
  const closeTask = useCallback(() => updateState({ task: undefined }), [updateState]);

  const projectIssues = useMemo(
    () =>
      (issuesQuery.data ?? []).filter(
        (issue) =>
          issue.projectId === projectId && (state.showArchived || (issue.archivedAt ?? null) === null),
      ),
    [issuesQuery.data, projectId, state.showArchived],
  );

  const statuses = useMemo(
    () => [...(project.data?.statuses ?? [])].sort((a, b) => a.position - b.position),
    [project.data?.statuses],
  );
  const freshness = useMemo(
    () => ({ fresh: !project.isError && !project.isFetching, checking: project.isFetching }),
    [project.isError, project.isFetching],
  );

  if (project.isPending) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (missing) return <MissingProject workspaceId={workspaceId} />;
  if (project.isError) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
        <ScreenError
          title={t("project.failed")}
          error={project.error}
          onRetry={() => void project.refetch()}
          namespace="work"
        />
      </>
    );
  }

  const data = project.data;
  const sector =
    data.sectorId === null
      ? null
      : (sectors.data?.find((each) => each.id === data.sectorId && !isArchived(each)) ?? null);
  const openCount = data.openIssueCount ?? projectIssues.filter((issue) => !isClosed(issue.status)).length;
  const totalFetchedIssues = issuesQuery.data?.length ?? 0;
  const issuesTruncation: ProjectTasksTruncation =
    issuesQuery.isPending || issuesQuery.isError
      ? null
      : totalFetchedIssues >= WORKSPACE_ISSUE_LIMIT
        ? "limit"
        : state.q === "" && (data.openIssueCount ?? 0) > 0 && projectIssues.length === 0
          ? "incomplete"
          : null;
  const HeaderActions = slots?.headerActions ?? DefaultProjectHeaderActions;
  const Toolbar = slots?.toolbar;
  const ActiveView = mountedViews.find((entry) => entry.id === activeView)?.component;
  const peeking = state.task !== undefined;

  const viewProps: ProjectViewProps = {
    workspaceId,
    project: data,
    statuses,
    issues: projectIssues,
    issuesLoading: issuesQuery.isPending,
    issuesError: issuesQuery.isError ? issuesQuery.error : null,
    issuesTruncation,
    onRetryIssues: () => void issuesQuery.refetch(),
    state,
    onUpdateState: updateState,
    onOpenTask: openTask,
    onCloseTask: closeTask,
  };

  return (
    <ProjectShellContext.Provider value={viewProps}>
      <ProjectFreshnessContext.Provider value={freshness}>
        <Screen
          width={activeView === "board" || activeView === "timeline" ? "full" : peeking ? "wide" : "default"}
          className="project-screen"
        >
          <Group className="project-head">
            <IdentityRow
              tile={<Tile tone={data.color} icon={FolderKanban} />}
              name={data.name}
              nameAs="h1"
              {...(data.description !== null &&
                data.description.trim() !== "" && { description: data.description })}
              trailing={<HeaderActions workspaceId={workspaceId} project={data} />}
            />
            <div className="project-head__meta">
              {sector !== null && (
                <AppLink
                  className="project-head__sector"
                  route="sector"
                  params={{ workspaceId, sectorId: sector.id }}
                >
                  <SectorBadge name={sector.name} tone={toneOf(sector.id)} />
                </AppLink>
              )}
              <span className="project-head__badge">
                {data.visibility === "private" && <Lock size={12} aria-hidden="true" />}
                {t(`project.visibility.${data.visibility}`)}
              </span>
              {data.archivedAt !== null && (
                <span className="project-head__badge project-head__badge--archived">
                  {t("project.archived")}
                </span>
              )}
              <span className="project-head__count">{t("project.openCount", { count: openCount })}</span>
            </div>
          </Group>

          {mountedViews.length > 0 && (
            <div className="project-bar">
              <Tabs
                value={activeView}
                onValueChange={(next) => {
                  const view = PROJECT_VIEWS.find((each) => each === next);
                  if (view !== undefined) updateState({ view });
                }}
              >
                <TabsList aria-label={t("project.views.label")}>
                  {mountedViews.map((entry) => (
                    <TabsTrigger key={entry.id} value={entry.id}>
                      {t(`project.view.${entry.id}`)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
          )}

          {Toolbar !== undefined && <Toolbar {...viewProps} />}

          <div className={peeking ? "work-split is-peeking" : "work-split"}>
            <div className="work-split__main">
              <Suspense fallback={<PartLoading />}>
                {ActiveView !== undefined && <ActiveView {...viewProps} />}
              </Suspense>
            </div>
            {state.task !== undefined && (
              <TaskPeek
                workspaceId={workspaceId}
                issueSeq={state.task}
                columns={statuses}
                onClose={closeTask}
              />
            )}
          </div>
        </Screen>
      </ProjectFreshnessContext.Provider>
    </ProjectShellContext.Provider>
  );
}

/** Default header actions for managing a project's statuses, settings (D3), and templates (D7). */
export function DefaultProjectHeaderActions({
  workspaceId,
  project,
}: {
  workspaceId: string;
  project: Project;
}) {
  const t = useMessages("work");
  const shellContext = useContext(ProjectShellContext);
  const { fresh: projectFresh, checking: projectChecking } = useContext(ProjectFreshnessContext);
  const isAdmin = useConfigures(workspaceId);
  const myId = useMyId();
  const liveSession = useLiveSession();
  const sessionLive =
    liveSession.isSuccess && !liveSession.failed && !liveSession.isFetching && liveSession.me != null;
  const sessionErrored =
    liveSession.failed || (!liveSession.isLoading && !liveSession.isFetching && liveSession.me === null);
  const liveRole = sessionLive
    ? (liveSession.me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? null)
    : null;
  const myLiveId = sessionLive ? (liveSession.me?.user.id ?? "") : "";
  const isAdminLive = sessionLive && liveRole !== null && can(liveRole, "configure");
  const [dialog, setDialog] = useState<"settings" | "statuses" | null>(null);
  const [templateDialog, setTemplateDialog] = useState<
    "apply-task" | "save-project" | "apply-project" | null
  >(null);
  const [leavingPrivate, setLeavingPrivate] = useState(false);
  const templatesTrigger = useRef<HTMLButtonElement>(null);
  const statusesTrigger = useRef<HTMLButtonElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (project.visibility !== "private") setLeavingPrivate(false);
  }, [project.visibility]);

  // D6 & S2: never query project members on workspace/sector projects or while leaving private.
  const needsPrivateMembers = project.visibility === "private" && !isAdmin && !leavingPrivate;
  const members = useApiQuery(
    "listProjectMembers",
    { workspaceId, projectId: project.id },
    { enabled: needsPrivateMembers },
  );
  const isProjectCreatorLive = sessionLive && project.createdBy !== null && project.createdBy === myLiveId;
  const needsSectorMembers =
    sessionLive &&
    !isAdminLive &&
    !isProjectCreatorLive &&
    project.visibility !== "private" &&
    project.sectorId !== null;
  const sectorMembers = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: project.sectorId ?? "" },
    { enabled: needsSectorMembers },
  );
  const isSectorLeadLive =
    sessionLive &&
    !sectorMembers.isError &&
    !sectorMembers.isFetching &&
    (sectorMembers.data?.some((member) => member.userId === myLiveId && member.role === "lead") ?? false);

  const privateMembersFresh =
    !needsPrivateMembers ||
    (!members.isPending && !members.isError && !members.isFetching && members.data !== undefined);
  const privateMembersChecking = needsPrivateMembers && (members.isPending || members.isFetching);
  const privateMembersErrored = needsPrivateMembers && members.isError;

  const privateRole =
    project.visibility === "private" && privateMembersFresh
      ? (members.data?.find((member) => member.userId === myId)?.role ?? null)
      : null;
  const privateRoleLive =
    sessionLive && project.visibility === "private" && privateMembersFresh
      ? (members.data?.find((member) => member.userId === myLiveId)?.role ?? null)
      : null;

  // For private projects, non-admins see management actions only when their explicit role is manager.
  // For workspace/sector projects, the Project contract does not expose a canManage flag (sector leads
  // can also manage), so we show the buttons and surface 403 clearly inside the dialogs if denied.
  const canManage =
    isAdmin || leavingPrivate || project.visibility !== "private" || privateRole === "manager";

  // S1 & S2: live fail-closed template permissions requiring settled, error-free session & queries.
  const canEditLive =
    sessionLive &&
    projectFresh &&
    (isAdminLive ||
      leavingPrivate ||
      (project.visibility !== "private"
        ? true
        : privateMembersFresh && (privateRoleLive === "manager" || privateRoleLive === "editor")));
  const canManageTemplatesLive =
    sessionLive &&
    projectFresh &&
    (isAdminLive ||
      (project.visibility === "private"
        ? privateMembersFresh && privateRoleLive === "manager"
        : isProjectCreatorLive || isSectorLeadLive));

  // S1 & S2: close save/apply-task dialogs automatically if session errors or source edit permission is lost.
  const prevProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setTemplateDialog(null);
      return;
    }
    if (templateDialog !== "save-project" && templateDialog !== "apply-task") return;
    if (
      sessionErrored ||
      privateMembersErrored ||
      (!liveSession.isFetching && !projectChecking && !privateMembersChecking && !canEditLive)
    ) {
      setTemplateDialog(null);
    }
  }, [
    canEditLive,
    liveSession.isFetching,
    privateMembersChecking,
    privateMembersErrored,
    project.id,
    projectChecking,
    sessionErrored,
    templateDialog,
  ]);

  const statuses = shellContext?.statuses ?? project.statuses ?? [];
  const liveTemplateMode: TemplatesDialogMode | null =
    templateDialog === null
      ? null
      : templateDialog === "apply-task"
        ? { kind: "apply-task", project, statuses }
        : templateDialog === "save-project"
          ? { kind: "save-project", project, statuses }
          : { kind: "apply-project", initialSectorId: project.sectorId, project };

  return (
    <div className="project-head__actions">
      <Menu>
        <MenuTrigger asChild>
          <Button
            ref={templatesTrigger}
            variant="secondary"
            size="sm"
            icon={<Icon icon={LayoutTemplate} size="sm" />}
          >
            {t("templates.action")}
          </Button>
        </MenuTrigger>
        <MenuContent align="end">
          {canEditLive && (
            <MenuItem onSelect={() => setTemplateDialog("apply-task")}>
              {t("templates.newTaskFromTemplate")}
            </MenuItem>
          )}
          {canEditLive && (
            <MenuItem onSelect={() => setTemplateDialog("save-project")}>
              {t("templates.saveProject")}
            </MenuItem>
          )}
          <MenuItem onSelect={() => setTemplateDialog("apply-project")}>
            {t("templates.newProjectFromTemplate")}
          </MenuItem>
        </MenuContent>
      </Menu>
      {canManage && (
        <>
          <Button
            ref={statusesTrigger}
            variant="secondary"
            size="sm"
            icon={<Icon icon={SlidersHorizontal} size="sm" />}
            onClick={() => setDialog("statuses")}
          >
            {t("project.statuses.action")}
          </Button>
          <Button
            ref={settingsTrigger}
            variant="secondary"
            size="sm"
            icon={<Icon icon={Settings} size="sm" />}
            onClick={() => setDialog("settings")}
          >
            {t("project.settings.action")}
          </Button>
        </>
      )}
      {liveTemplateMode !== null && (
        <TemplatesDialog
          workspaceId={workspaceId}
          mode={liveTemplateMode}
          canEditSource={canEditLive}
          canManageProject={canManageTemplatesLive}
          onClose={() => setTemplateDialog(null)}
          returnFocus={() => templatesTrigger.current?.focus()}
        />
      )}
      {dialog === "statuses" && (
        <StatusManagerDialog
          workspaceId={workspaceId}
          projectId={project.id}
          {...(project.statuses !== undefined && { initialStatuses: project.statuses })}
          onClose={() => setDialog(null)}
          returnFocus={() => statusesTrigger.current?.focus()}
        />
      )}
      {dialog === "settings" && (
        <ProjectSettingsDialog
          workspaceId={workspaceId}
          project={project}
          onClose={() => {
            setLeavingPrivate(false);
            setDialog(null);
          }}
          onLeavingPrivateChange={setLeavingPrivate}
          returnFocus={() => settingsTrigger.current?.focus()}
        />
      )}
    </div>
  );
}

/** Read-only overview of the project's statuses and tasks. */
function ProjectOverviewList({
  workspaceId,
  statuses,
  issues,
  issuesLoading,
  issuesError,
  issuesTruncation,
  onRetryIssues,
  onOpenTask,
}: ProjectViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const actors = useActors(workspaceId);
  const columnName = useColumnName();

  const grouped = useMemo(() => {
    const byStatus = new Map<string, Issue[]>();
    const known = new Set(statuses.map((status) => status.id));
    for (const issue of issues) {
      const targetId = known.has(issue.columnId)
        ? issue.columnId
        : (statuses.find((status) => status.stage === issue.status)?.id ?? statuses[0]?.id);
      if (targetId === undefined) continue;
      const list = byStatus.get(targetId);
      if (list === undefined) byStatus.set(targetId, [issue]);
      else list.push(issue);
    }
    for (const list of byStatus.values()) {
      list.sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
    }
    return statuses.map((status) => ({
      status,
      items: byStatus.get(status.id) ?? [],
    }));
  }, [issues, statuses]);

  const formatDue = (dueDate: string | null) =>
    dueDate === null
      ? null
      : new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
          new Date(`${dueDate.slice(0, 10)}T12:00:00`),
        );

  return (
    <div className="project-overview">
      {statuses.length > 0 && (
        <ul className="project-statuses" aria-label={t("project.statuses.label")}>
          {grouped.map(({ status, items }) => (
            <li key={status.id} className="project-status">
              <span className="project-tone-dot" data-tone={statusTone(status)} aria-hidden="true" />
              <span>{columnName(status)}</span>
              <span className="project-status__count">{items.length}</span>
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

      {issuesLoading ? (
        <PartLoading />
      ) : issuesError !== null && issues.length === 0 ? (
        <PartError title={t("project.tasks.failed")} error={issuesError} onRetry={onRetryIssues} />
      ) : issues.length === 0 ? (
        issuesTruncation !== null ? null : (
          <EmptyState title={t("project.tasks.empty.title")} description={t("project.tasks.empty.body")} />
        )
      ) : statuses.length === 0 ? (
        <Group list>
          {issues.map((issue) => (
            <ProjectTaskRow
              key={issue.id}
              issue={issue}
              assignee={issue.assignee === null ? t("nobody") : actors.name(issue.assignee)}
              due={formatDue(issue.dueDate)}
              onOpen={() => onOpenTask(issue.number)}
            />
          ))}
        </Group>
      ) : (
        grouped
          .filter((group) => group.items.length > 0)
          .map(({ status, items }) => (
            <Group
              key={status.id}
              label={
                <span className="project-status-group__label">
                  <span className="project-tone-dot" data-tone={statusTone(status)} aria-hidden="true" />
                  <span>{columnName(status)}</span>
                </span>
              }
              list
            >
              {items.map((issue) => (
                <ProjectTaskRow
                  key={issue.id}
                  issue={issue}
                  assignee={issue.assignee === null ? t("nobody") : actors.name(issue.assignee)}
                  due={formatDue(issue.dueDate)}
                  onOpen={() => onOpenTask(issue.number)}
                />
              ))}
            </Group>
          ))
      )}
    </div>
  );
}

function ProjectTaskRow({
  issue,
  assignee,
  due,
  onOpen,
}: {
  issue: Issue;
  assignee: string;
  due: string | null;
  onOpen: () => void;
}) {
  const t = useMessages("work");
  return (
    <Row
      title={
        <>
          <span className="work-row__number">#{issue.number}</span> {issue.title}
        </>
      }
      detail={assignee}
      value={
        due !== null
          ? t("list.due", { date: due })
          : issue.priority === "none"
            ? ""
            : t(`priority.${issue.priority}`)
      }
      onClick={onOpen}
    />
  );
}
