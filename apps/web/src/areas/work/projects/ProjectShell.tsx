// One project's screen: owns the project's shared query-string state (view, search, grouping,
// sorting, archived toggle and side-peek task), filter + saved view state, fail-closed project
// permissions, and mount slots for header actions, toolbar and views loaded on demand.
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { queryKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  can,
  type Issue,
  type IssueFilter,
  type Project,
  type ProjectStatus,
  type ProjectViewType,
} from "@vanr/contract";
import {
  Button,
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
  lazy,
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
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { useLiveSession } from "../../../session/react.tsx";
import { isArchived, toneOf } from "../../sectors/shared.ts";
import { completeFilter, EMPTY_FILTER, matches, ruleCount } from "../issues/filter.ts";
import {
  ISSUES_REFRESH_MS,
  isClosed,
  SEARCH_MAX,
  useActors,
  useConfigures,
  useMyId,
} from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { ProjectListView } from "./ProjectListView.tsx";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog.tsx";
import { ProjectToolbar } from "./ProjectToolbar.tsx";
import { StatusManagerDialog } from "./StatusManagerDialog.tsx";
import type { AssignablePerson } from "./TaskInlineCells.tsx";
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

export const PROJECT_SORT_BY = ["manual", "priority", "dueDate", "updatedAt", "title"] as const;
export type ProjectSortBy = (typeof PROJECT_SORT_BY)[number];

const ProjectSearch = z.object({
  view: z.enum(PROJECT_VIEWS).optional().catch(undefined),
  q: z.string().max(SEARCH_MAX).optional().catch(undefined),
  groupBy: z.enum(PROJECT_GROUP_BY).optional().catch(undefined),
  sortBy: z
    .enum(["manual", "priority", "dueDate", "updatedAt", "updated", "title"])
    .transform((value): ProjectSortBy => (value === "updated" ? "updatedAt" : value))
    .optional()
    .catch(undefined),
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
  readonly allProjectIssues: readonly Issue[];
  readonly issuesLoading: boolean;
  readonly issuesError: unknown;
  readonly issuesSyncSeq: number;
  readonly issuesVariantSyncSeq: number;
  readonly issuesStaleFetching: boolean;
  readonly issuesTruncation: ProjectTasksTruncation;
  readonly onRetryIssues: () => void;
  readonly state: ProjectQueryState;
  readonly onUpdateState: (patch: Partial<ProjectQueryState>) => void;
  readonly onOpenTask: (issueNumber: number) => void;
  readonly onCloseTask: () => void;
  readonly canEdit: boolean;
  readonly canManage: boolean;
  readonly filter: IssueFilter;
  readonly onFilterChange: (filter: IssueFilter) => void;
  readonly activeViewId: string | null;
  readonly onActiveViewChange: (viewId: string | null) => void;
  readonly assignablePeople: readonly AssignablePerson[];
  readonly assignablePeopleReady: boolean;
  readonly hasActiveFilter: boolean;
};

export type ProjectViewEntry = {
  readonly id: ProjectViewType;
  readonly component: ComponentType<ProjectViewProps>;
};

export type ProjectShellSlots = {
  /** Header actions mounted beside the project identity. */
  readonly headerActions?: ComponentType<{
    workspaceId: string;
    project: Project;
    leavingPrivate?: boolean;
    onLeavingPrivateChange?: (leaving: boolean) => void;
    writeLocked?: boolean;
  }>;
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

const ProjectBoardView = lazy(() => import("./ProjectBoardView.tsx"));
const ProjectCalendarView = lazy(() => import("./ProjectCalendarView.tsx"));
const ProjectTimelineView = lazy(() =>
  import("./ProjectTimelineView.tsx").then((module) => ({ default: module.ProjectTimelineView })),
);

export const DEFAULT_PROJECT_VIEWS: readonly ProjectViewEntry[] = [
  { id: "list", component: ProjectListView },
  { id: "board", component: ProjectBoardView },
  { id: "calendar", component: ProjectCalendarView },
  { id: "timeline", component: ProjectTimelineView },
];

function matchesQuickSearch(issue: Issue, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle === "") return true;
  const numericNeedle = needle.startsWith("#") ? needle.slice(1) : needle;
  if (issue.title.toLowerCase().includes(needle)) return true;
  if (numericNeedle !== "" && String(issue.number).includes(numericNeedle)) return true;
  if (issue.labels.some((label) => label.toLowerCase().includes(needle))) return true;
  return false;
}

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

const REVOKED_PROJECTS = new WeakMap<object, Map<string, number>>();

function revokedProjectsFor(queryClient: object): Map<string, number> {
  let map = REVOKED_PROJECTS.get(queryClient);
  if (map === undefined) {
    map = new Map<string, number>();
    REVOKED_PROJECTS.set(queryClient, map);
  }
  return map;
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
  const session = useLiveSession();
  const isAdmin = useConfigures(workspaceId);
  const myId = useMyId();
  const actors = useActors(workspaceId);
  const address = useSearch(ProjectSearch, EMPTY_SEARCH);
  const [filter, setFilter] = useState<IssueFilter>(EMPTY_FILTER);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [leavingPrivate, setLeavingPrivate] = useState(false);

  const client = useVanrClient();
  const queryClient = useQueryClient();

  const project = useApiQuery("getProject", { workspaceId, projectId });
  useInvalidateOn("issue.created", { method: "getProject", args: { workspaceId, projectId } });
  useInvalidateOn("issue.updated", { method: "getProject", args: { workspaceId, projectId } });

  // S3: track 403/404 revocation on the QueryClient (surviving unmount/remount across navigation)
  // keyed to the cached `dataUpdatedAt`, so navigating away and returning during a subsequent 5xx
  // never resurrects revoked cached project data, while transient 5xx on a valid loaded project
  // keeps the tree mounted in read-only mode so open drafts survive Retry.
  const currentScopeKey = `${workspaceId}/${projectId}`;
  const revokedMap = revokedProjectsFor(queryClient);

  const missing =
    project.isError &&
    isApiError(project.error) &&
    (project.error.status === 404 || project.error.status === 403);
  if (missing) {
    revokedMap.set(currentScopeKey, project.dataUpdatedAt);
  } else {
    const revokedAt = revokedMap.get(currentScopeKey);
    if (
      revokedAt !== undefined &&
      project.isSuccess &&
      !project.isError &&
      !project.isFetching &&
      project.data !== undefined &&
      project.dataUpdatedAt > revokedAt
    ) {
      revokedMap.delete(currentScopeKey);
    }
  }
  const revoked = missing || revokedMap.has(currentScopeKey);

  const transientProjectError =
    project.isError && !missing && !revoked && project.data !== undefined ? project.error : null;
  const ready =
    !missing &&
    !revoked &&
    project.data !== undefined &&
    (!project.isError || transientProjectError !== null);
  useDocumentTitle(ready ? project.data.name : shell("route.project"));

  useEffect(() => {
    if (project.data?.visibility !== "private") setLeavingPrivate(false);
  }, [project.data?.visibility]);

  const sectors = useApiQuery(
    "listSectors",
    { workspaceId, query: { archived: "1" } },
    { enabled: ready && project.data.sectorId !== null },
  );

  const showArchived = address.showArchived !== undefined;
  const issuesArgs = useMemo(
    () => ({
      workspaceId,
      query: {
        projectId,
        ...(showArchived && { includeArchived: true }),
      },
    }),
    [projectId, showArchived, workspaceId],
  );
  const issuesQuery = useApiQuery("listIssues", issuesArgs, {
    enabled: ready,
    refetchInterval: ISSUES_REFRESH_MS,
    placeholderData: (previous) => previous,
  });

  // S2: monotonic counter incremented ONLY when a real (non-manual) listIssues fetch resolves cleanly,
  // tracked globally and per listIssues query variant (normal vs includeArchived).
  const globalSyncSeqRef = useRef(0);
  const variantSyncMapRef = useRef(new Map<string, number>());
  const [issuesSyncSeq, setIssuesSyncSeq] = useState(0);
  const normalIssuesHash = useMemo(
    () => hashKey(queryKey(client, "listIssues", { workspaceId, query: { projectId } })),
    [client, projectId, workspaceId],
  );
  const archivedIssuesHash = useMemo(
    () =>
      hashKey(
        queryKey(client, "listIssues", {
          workspaceId,
          query: { projectId, includeArchived: true },
        }),
      ),
    [client, projectId, workspaceId],
  );
  const currentIssuesHash = showArchived ? archivedIssuesHash : normalIssuesHash;
  useEffect(() => {
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      const hash = event.query.queryHash;
      if (hash !== normalIssuesHash && hash !== archivedIssuesHash) return;
      if (event.action.type === "success" && event.action.manual !== true) {
        globalSyncSeqRef.current += 1;
        variantSyncMapRef.current.set(hash, globalSyncSeqRef.current);
        setIssuesSyncSeq(globalSyncSeqRef.current);
      }
    });
  }, [archivedIssuesHash, normalIssuesHash, queryClient]);
  const issuesVariantSyncSeq = variantSyncMapRef.current.get(currentIssuesHash) ?? 0;
  const issuesStaleFetching =
    issuesQuery.isFetching && (issuesQuery.isStale || issuesQuery.isPlaceholderData);

  const allProjectIssues = useMemo(
    () =>
      (issuesQuery.data ?? []).filter(
        (issue) => issue.projectId === projectId && (showArchived || (issue.archivedAt ?? null) === null),
      ),
    [issuesQuery.data, projectId, showArchived],
  );

  // D6 & S2: never query project members on workspace/sector projects or while leaving private.
  // For admins on an empty private project, defer fetching until tasks exist or settings open.
  const privateMembersEnabled =
    ready &&
    project.data.visibility === "private" &&
    !leavingPrivate &&
    (!isAdmin || allProjectIssues.length > 0);
  const privateMembersQuery = useApiQuery(
    "listProjectMembers",
    { workspaceId, projectId },
    { enabled: privateMembersEnabled },
  );

  // S9: mirror work-access.ts — sector leads can manage shared views on non-private sector-linked projects.
  const isProjectCreator = ready && project.data.createdBy !== null && project.data.createdBy === myId;
  const sectorMembersEnabled =
    ready &&
    !isAdmin &&
    !isProjectCreator &&
    project.data.visibility !== "private" &&
    project.data.sectorId !== null;
  const sectorMembersQuery = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: project.data?.sectorId ?? "" },
    { enabled: sectorMembersEnabled },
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

  const q = address.q?.trim() ?? "";

  const state = useMemo<ProjectQueryState>(
    () => ({
      view: activeView,
      q,
      groupBy: address.groupBy ?? "status",
      sortBy: address.sortBy ?? "manual",
      showArchived,
      task: address.task,
    }),
    [activeView, address.groupBy, address.sortBy, address.task, q, showArchived],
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

  const completedFilter = useMemo(() => completeFilter(filter), [filter]);
  const hasActiveFilter = q !== "" || ruleCount(completedFilter) > 0;

  const filteredIssues = useMemo(
    () => allProjectIssues.filter((issue) => matchesQuickSearch(issue, q) && matches(issue, completedFilter)),
    [allProjectIssues, completedFilter, q],
  );

  const statuses = useMemo(
    () => [...(project.data?.statuses ?? [])].sort((a, b) => a.position - b.position),
    [project.data?.statuses],
  );
  const freshness = useMemo(
    () => ({ fresh: !project.isError && !project.isFetching, checking: project.isFetching }),
    [project.isError, project.isFetching],
  );

  const meReady =
    session.me !== null &&
    session.me !== undefined &&
    session.isSuccess &&
    !session.failed &&
    !session.isFetching;
  const projectFresh = project.isSuccess && !project.isError && !project.isFetching;
  const privateMembersFresh =
    !privateMembersEnabled ||
    (privateMembersQuery.isSuccess && !privateMembersQuery.isError && !privateMembersQuery.isFetching);
  const isSectorLead =
    sectorMembersEnabled &&
    sectorMembersQuery.isSuccess &&
    !sectorMembersQuery.isError &&
    !sectorMembersQuery.isFetching &&
    sectorMembersQuery.data.some((member) => member.userId === myId && member.role === "lead");

  const { assignablePeople, assignablePeopleReady } = useMemo(() => {
    if (!ready || project.data.visibility !== "private") {
      return { assignablePeople: actors.people, assignablePeopleReady: true };
    }
    if (
      !privateMembersQuery.isSuccess ||
      privateMembersQuery.isError ||
      privateMembersQuery.isFetching ||
      privateMembersQuery.data === undefined
    ) {
      return { assignablePeople: [] as AssignablePerson[], assignablePeopleReady: false };
    }
    const byId = new Map(actors.people.map((person) => [person.id, person]));
    const people = privateMembersQuery.data
      .map((member) => {
        const known = byId.get(member.userId);
        return {
          id: member.userId,
          name: member.name ?? known?.name ?? member.userId,
          handle: member.handle ?? known?.handle ?? "",
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { assignablePeople: people, assignablePeopleReady: true };
  }, [
    actors.people,
    privateMembersQuery.data,
    privateMembersQuery.isError,
    privateMembersQuery.isFetching,
    privateMembersQuery.isSuccess,
    project.data?.visibility,
    ready,
  ]);

  // S3 fail closed: separate cached reads from write authorization. Require getMe, getProject, and
  // (when enabled) listProjectMembers to be resolved cleanly without error or in-flight revalidation,
  // checked BEFORE the admin shortcut.
  const { canEdit, canManage } = useMemo(() => {
    if (!ready || !meReady || !projectFresh) return { canEdit: false, canManage: false };
    if (project.data.visibility === "private") {
      if (leavingPrivate || !privateMembersFresh) {
        return { canEdit: false, canManage: false };
      }
      if (isAdmin) return { canEdit: true, canManage: true };
      const role = privateMembersQuery.data?.find((member) => member.userId === myId)?.role ?? null;
      return {
        canEdit: role === "editor" || role === "manager",
        canManage: role === "manager",
      };
    }
    return {
      canEdit: true,
      canManage: isAdmin || isProjectCreator || isSectorLead,
    };
  }, [
    isAdmin,
    isProjectCreator,
    isSectorLead,
    leavingPrivate,
    meReady,
    myId,
    privateMembersFresh,
    privateMembersQuery.data,
    project.data?.visibility,
    projectFresh,
    ready,
  ]);

  if (project.isPending) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (missing) return <MissingProject workspaceId={workspaceId} />;
  if (revoked || (project.isError && transientProjectError === null)) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
        <ScreenError
          title={t("project.failed")}
          error={project.isError ? project.error : new Error("Project access revoked")}
          onRetry={() => void project.refetch()}
          namespace="work"
        />
      </>
    );
  }
  if (project.data === undefined) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.project")}</h1>
        <ScreenLoading />
      </>
    );
  }

  const data = project.data;
  const sector =
    data.sectorId === null
      ? null
      : (sectors.data?.find((each) => each.id === data.sectorId && !isArchived(each)) ?? null);
  const openCount =
    data.openIssueCount ??
    allProjectIssues.filter((issue) => (issue.archivedAt ?? null) === null && !isClosed(issue.status)).length;
  const totalFetchedIssues = issuesQuery.data?.length ?? 0;
  const issuesTruncation: ProjectTasksTruncation =
    issuesQuery.isPending || issuesQuery.isError
      ? null
      : totalFetchedIssues >= WORKSPACE_ISSUE_LIMIT
        ? "limit"
        : state.q === "" && (data.openIssueCount ?? 0) > 0 && allProjectIssues.length === 0
          ? "incomplete"
          : null;
  const HeaderActions = slots?.headerActions ?? DefaultProjectHeaderActions;
  const Toolbar = slots?.toolbar ?? ProjectToolbar;
  const ActiveView = mountedViews.find((entry) => entry.id === activeView)?.component;
  const peeking = state.task !== undefined;

  const viewProps: ProjectViewProps = {
    workspaceId,
    project: data,
    statuses,
    issues: filteredIssues,
    allProjectIssues,
    issuesLoading: issuesQuery.isPending,
    issuesError: issuesQuery.isError ? issuesQuery.error : null,
    issuesSyncSeq,
    issuesVariantSyncSeq,
    issuesStaleFetching,
    issuesTruncation,
    onRetryIssues: () => void issuesQuery.refetch(),
    state,
    onUpdateState: updateState,
    onOpenTask: openTask,
    onCloseTask: closeTask,
    canEdit,
    canManage,
    filter,
    onFilterChange: setFilter,
    activeViewId,
    onActiveViewChange: setActiveViewId,
    assignablePeople,
    assignablePeopleReady,
    hasActiveFilter,
  };

  return (
    <ProjectShellContext.Provider value={viewProps}>
      <ProjectFreshnessContext.Provider value={freshness}>
        <Screen
          width={
            activeView === "board" || activeView === "timeline" || activeView === "calendar"
              ? "full"
              : activeView === "list"
                ? peeking
                  ? "full"
                  : "wide"
                : peeking
                  ? "wide"
                  : "default"
          }
          className="project-screen"
        >
          <Group className="project-head">
            <IdentityRow
              tile={<Tile tone={data.color} icon={FolderKanban} />}
              name={data.name}
              nameAs="h1"
              {...(data.description !== null &&
                data.description.trim() !== "" && { description: data.description })}
              trailing={
                <HeaderActions
                  workspaceId={workspaceId}
                  project={data}
                  leavingPrivate={leavingPrivate}
                  onLeavingPrivateChange={setLeavingPrivate}
                  writeLocked={
                    !ready ||
                    !meReady ||
                    !projectFresh ||
                    (data.visibility === "private" && (leavingPrivate || !privateMembersFresh))
                  }
                />
              }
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

          {transientProjectError !== null && (
            <PartError
              title={t("project.failed")}
              error={transientProjectError}
              onRetry={() => void project.refetch()}
            />
          )}

          <Toolbar {...viewProps} />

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
  leavingPrivate: controlledLeaving,
  onLeavingPrivateChange,
  writeLocked = false,
}: {
  workspaceId: string;
  project: Project;
  leavingPrivate?: boolean;
  onLeavingPrivateChange?: (leaving: boolean) => void;
  writeLocked?: boolean;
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
  const [localLeavingPrivate, setLocalLeavingPrivate] = useState(false);
  const templatesTrigger = useRef<HTMLButtonElement>(null);
  const statusesTrigger = useRef<HTMLButtonElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);

  const leavingPrivate = controlledLeaving ?? localLeavingPrivate;
  const setLeavingPrivate = (next: boolean) => {
    setLocalLeavingPrivate(next);
    onLeavingPrivateChange?.(next);
  };

  useEffect(() => {
    if (project.visibility !== "private") setLocalLeavingPrivate(false);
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

  const actionsDisabled = writeLocked || !canManage;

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
      {(canManage || dialog !== null) && (
        <>
          <Button
            ref={statusesTrigger}
            variant="secondary"
            size="sm"
            disabled={actionsDisabled}
            icon={<Icon icon={SlidersHorizontal} size="sm" />}
            onClick={() => {
              if (!actionsDisabled) setDialog("statuses");
            }}
          >
            {t("project.statuses.action")}
          </Button>
          <Button
            ref={settingsTrigger}
            variant="secondary"
            size="sm"
            disabled={actionsDisabled}
            icon={<Icon icon={Settings} size="sm" />}
            onClick={() => {
              if (!actionsDisabled) setDialog("settings");
            }}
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
          readOnly={actionsDisabled}
          onClose={() => setDialog(null)}
          returnFocus={() => statusesTrigger.current?.focus()}
        />
      )}
      {dialog === "settings" && (
        <ProjectSettingsDialog
          workspaceId={workspaceId}
          project={project}
          readOnly={actionsDisabled}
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
