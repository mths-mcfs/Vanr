// One task, as a calm human-first column of groups: its identity (project/sector tile, inline-editable title,
// its number and who opened it, status control and actions menu), an archived banner if archived, inline-editable
// Markdown description, human properties (project, human assignee, priority, start/due dates with range check,
// structured tags, sector, custom typed fields), named checklists, inline subtasks & bidirectional dependencies,
// an optional Delegation & AI drawer (closed by default so technical AI controls stay out of the way), and the
// activity log with the comment box. The same detail opens in the board/project side-peek.
import { useIsFetching } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  can,
  type Issue,
  type IssueActivity,
  type IssueColumn,
  type IssuePatch,
  type IssuePriority,
  type ProjectMember,
  type ProjectVisibility,
  type Sector,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Chip,
  Group,
  IdentityRow,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  SECTOR_TONES,
  type SectorTone,
  Select,
  SelectItem,
  Textarea,
  Tile,
} from "@vanr/ui";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  Check,
  CircleDot,
  LayoutTemplate,
  MoreHorizontal,
  Pencil,
  Settings2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useLiveSession } from "../../../session/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { TemplatesDialog } from "../projects/TemplatesDialog.tsx";
import { RichText } from "../RichText.tsx";
import { FieldsDialog, IssueFields } from "./Fields.tsx";
import { Relations } from "./Relations.tsx";
import {
  type Actors,
  DESCRIPTION_MAX,
  ISSUES_REFRESH_MS,
  NOBODY,
  Part,
  PartLevel,
  PRIORITIES,
  STAGES,
  TITLE_MAX,
  useActors,
  useColumnName,
  useConfigures,
  useMyId,
  useOutcome,
} from "./shared.tsx";
import { CommentAttachments, TaskAttachments } from "./TaskAttachments.tsx";
import { TaskChecklists } from "./TaskChecklists.tsx";
import { TaskCommentComposer } from "./TaskCommentComposer.tsx";
import { type DelegationAiAccess, TaskDelegationDrawer } from "./TaskDelegationDrawer.tsx";
import { TaskLinksPanel } from "./TaskLinksPanel.tsx";
import { TaskTagsPicker } from "./TaskTagsPicker.tsx";

const NUMBER = /^[1-9][0-9]{0,9}$/;
const NO_PROJECT = "__none";
const HUMAN_PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const satisfies readonly IssuePriority[];

export function IssueScreen() {
  const { workspaceId, issueSeq } = useRouteParams("issue");
  return <IssueView key={`${workspaceId}/${issueSeq}`} workspaceId={workspaceId} issueSeq={issueSeq} />;
}

/** No issue at this number for this person: what that means, in one sentence, and the way back. */
function Missing({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  return (
    <Screen width="narrow" className="work-issue">
      <h1 className="vr-visually-hidden">{shell("route.issue")}</h1>
      <div className="work-issue__missing">
        <p className="work-issue__lead">{t("issue.missing.title")}</p>
        <p className="work-issue__quiet">{t("issue.missing.body")}</p>
      </div>
      <Group>
        <Row title={t("issue.back")} link={<AppLink route="issues" params={{ workspaceId }} />} />
      </Group>
    </Screen>
  );
}

function IssueView({ workspaceId, issueSeq }: { workspaceId: string; issueSeq: string }) {
  const t = useMessages("work");
  const valid = NUMBER.test(issueSeq);
  const issue = useApiQuery(
    "getIssueBySeq",
    { workspaceId, issueSeq },
    { enabled: valid, refetchInterval: ISSUES_REFRESH_MS },
  );
  const shell = useMessages("shell");
  useDocumentTitle(
    issue.data === undefined ? shell("route.issue") : `#${issue.data.number} ${issue.data.title}`,
  );
  if (!valid) return <Missing workspaceId={workspaceId} />;
  if (issue.isPending) return <ScreenLoading />;
  // A 404/403 on a later read (the issue went, or access was revoked) wins over what was read before.
  if (issue.isError && isApiError(issue.error) && (issue.error.status === 404 || issue.error.status === 403))
    return <Missing workspaceId={workspaceId} />;
  if (issue.isError && issue.data === undefined) {
    return (
      <ScreenError
        title={t("issue.failed")}
        error={issue.error}
        onRetry={() => void issue.refetch()}
        namespace="work"
      />
    );
  }
  return (
    <Screen width="narrow" className="work-issue">
      <IssueDetail
        workspaceId={workspaceId}
        issue={issue.data}
        sourceFetching={issue.isFetching}
        sourceError={issue.isError ? issue.error : null}
      />
    </Screen>
  );
}

/** A sector's tone, the same on every screen: picked from its id. */
function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/**
 * The sector a task belongs to: derived from its project's sector when linked to a sector project,
 * otherwise from the channel it was opened in. Null for none or unknown.
 */
function useIssueSector(
  workspaceId: string,
  projectSectorId: string | null,
  channelId: string | null,
): Sector | null {
  const channels = useApiQuery(
    "listChannels",
    { workspaceId },
    { enabled: projectSectorId === null && channelId !== null },
  );
  const sectorId =
    projectSectorId ?? channels.data?.find((channel) => channel.id === channelId)?.sectorId ?? null;
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} }, { enabled: sectorId !== null });
  if (sectorId === null) return null;
  return sectors.data?.find((sector) => sector.id === sectorId) ?? null;
}

/** An issue as a whole, on its page and in the board/project peek (where it also has "open" and "close"). */
export function IssueDetail({
  workspaceId,
  issue,
  columns: providedColumns,
  peek,
  onClose,
  sourceFetching = false,
  sourceError = null,
}: {
  workspaceId: string;
  issue: Issue;
  columns?: readonly IssueColumn[];
  peek?: boolean;
  onClose?: () => void;
  sourceFetching?: boolean;
  sourceError?: unknown;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const client = useVanrClient();
  const actors = useActors(workspaceId);
  const session = useLiveSession();
  const liveSession = session;
  const sessionLive =
    liveSession.isSuccess && !liveSession.failed && !liveSession.isFetching && liveSession.me != null;
  const sessionErrored =
    liveSession.failed || (!liveSession.isLoading && !liveSession.isFetching && liveSession.me === null);
  const liveRole = sessionLive
    ? (liveSession.me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? null)
    : null;
  const isAdminLive = sessionLive && liveRole !== null && can(liveRole, "configure");
  const isAdmin = useConfigures(workspaceId);
  const myId = useMyId();

  // S2: only reuse caller-provided columns when they actually contain this task's columnId;
  // otherwise fetch the task's own project statuses or workspace columns.
  const providedMatches = providedColumns?.some((column) => column.id === issue.columnId) ?? false;
  const projectId = issue.projectId ?? null;
  const workspaceColumns = useApiQuery(
    "listIssueColumns",
    { workspaceId },
    { enabled: !providedMatches && projectId === null },
  );
  const projectColumns = useApiQuery(
    "listProjectStatuses",
    { workspaceId, projectId: projectId ?? "" },
    { enabled: !providedMatches && projectId !== null },
  );
  const columnsQuery = projectId !== null ? projectColumns : workspaceColumns;
  const columnsList = providedMatches ? providedColumns : columnsQuery.data;
  const resolvedMatches = columnsList?.some((column) => column.id === issue.columnId) ?? false;
  const mutableColumns = resolvedMatches && columnsList !== undefined ? [...columnsList] : [];

  const currentProjectQuery = useApiQuery(
    "getProject",
    { workspaceId, projectId: projectId ?? "" },
    { enabled: projectId !== null },
  );
  const projectsQuery = useApiQuery("listProjects", { workspaceId, query: { includeArchived: true } });
  // S1: an error on getProject takes precedence over stale cached project data on revalidation.
  const currentProject =
    projectId === null || currentProjectQuery.isError ? null : (currentProjectQuery.data ?? null);
  const selectableProjects = useMemo(() => {
    const all = projectsQuery.data ?? [];
    const list = all.filter((each) => each.archivedAt === null || each.id === projectId);
    if (currentProject !== null && !list.some((each) => each.id === currentProject.id)) {
      return [currentProject, ...list];
    }
    return list;
  }, [currentProject, projectId, projectsQuery.data]);

  // D6: only query project members when the task belongs to a private project and the user isn't admin.
  const privateMembers = useApiQuery(
    "listProjectMembers",
    { workspaceId, projectId: projectId ?? "" },
    { enabled: projectId !== null && currentProject?.visibility === "private" && !isAdmin },
  );
  const isProjectCreator =
    currentProject !== null && currentProject.createdBy !== null && currentProject.createdBy === myId;
  // S4 / D7: sector leads manage tags on their sector's projects alongside admins and project creators.
  const sectorMembers = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: currentProject?.sectorId ?? "" },
    {
      enabled:
        !isAdmin &&
        !isProjectCreator &&
        currentProject !== null &&
        currentProject.visibility !== "private" &&
        currentProject.sectorId !== null,
    },
  );
  const isSectorLead =
    sectorMembers.data?.some((member) => member.userId === myId && member.role === "lead") ?? false;

  // S1 / S3: fail closed whenever permission-bearing queries (`getMe`, `getProject`, or private
  // `listProjectMembers`) are loading, revalidating (`isFetching`), or errored — errors always take
  // precedence over stale cached data on revalidation.
  const sessionStable = session.isSuccess && !session.failed && !session.isFetching && session.me != null;
  let canEdit = false;
  let canComment = false;
  let canManageProject = false;
  let aiAccess: DelegationAiAccess = "allowed";
  let permissionsError: unknown = null;
  if (session.failed) {
    aiAccess = projectId !== null && currentProjectQuery.isError ? "error" : "loading";
    permissionsError = session.error;
  } else if (!sessionStable) {
    aiAccess = projectId === null ? "allowed" : "loading";
  } else if (projectId === null) {
    canEdit = true;
    canComment = true;
    aiAccess = "allowed";
  } else if (currentProjectQuery.isError) {
    aiAccess = "error";
    permissionsError = currentProjectQuery.error;
  } else if (!currentProjectQuery.isSuccess || currentProjectQuery.isFetching || currentProject === null) {
    aiAccess = "loading";
  } else if (currentProject.visibility === "private") {
    aiAccess = "private";
    if (isAdmin) {
      canEdit = true;
      canComment = true;
      canManageProject = true;
    } else if (privateMembers.isError) {
      permissionsError = privateMembers.error;
    } else if (privateMembers.isSuccess && !privateMembers.isFetching && privateMembers.data !== undefined) {
      const privateRole = privateMembers.data.find((member) => member.userId === myId)?.role ?? null;
      canEdit = privateRole === "editor" || privateRole === "manager";
      canComment = canEdit;
      canManageProject = privateRole === "manager";
    }
  } else {
    aiAccess = "allowed";
    canEdit = true;
    canComment = true;
    canManageProject = isAdmin || isProjectCreator || isSectorLead;
  }

  const retryPermissions = () => {
    if (session.failed) session.retry();
    if (projectId !== null && currentProjectQuery.isError) void currentProjectQuery.refetch();
    if (currentProject?.visibility === "private" && !isAdmin && privateMembers.isError) {
      void privateMembers.refetch();
    }
  };

  const fields = useApiQuery("listIssueFields", { workspaceId });
  const sector = useIssueSector(workspaceId, currentProject?.sectorId ?? null, issue.channelId);
  const outcome = useOutcome();
  const [managing, setManaging] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(issue.title);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(issue.description);

  // S1: require live, settled session + source issue + project/member queries before allowing Save as template
  // (cached admin role cannot unlock saving during getMe or getIssueBySeq revalidation or error).
  const permissionsChecking =
    liveSession.isFetching ||
    sourceFetching ||
    (projectId !== null && currentProjectQuery.isFetching) ||
    (projectId !== null &&
      currentProject?.visibility === "private" &&
      !isAdminLive &&
      privateMembers.isFetching);
  const canEditLive =
    sessionLive &&
    sourceError === null &&
    !sourceFetching &&
    canEdit &&
    !permissionsChecking &&
    (projectId === null ||
      currentProject?.visibility !== "private" ||
      isAdminLive ||
      (!privateMembers.isPending && !privateMembers.isError && privateMembers.data !== undefined));

  useEffect(() => {
    if (!canEdit) {
      setEditingTitle(false);
      setEditingDesc(false);
    }
  }, [canEdit]);

  // S1: close Save as template dialog if session, source issue, or source edit permission is lost or errored.
  useEffect(() => {
    if (!savingTemplate) return;
    if (
      sessionErrored ||
      sourceError !== null ||
      permissionsError !== null ||
      (!permissionsChecking && !canEditLive)
    ) {
      setSavingTemplate(false);
    }
  }, [canEditLive, permissionsChecking, permissionsError, savingTemplate, sessionErrored, sourceError]);

  const prevTemplateSourceRef = useRef(`${issue.id}:${projectId ?? ""}`);
  useEffect(() => {
    const key = `${issue.id}:${projectId ?? ""}`;
    if (prevTemplateSourceRef.current !== key) {
      prevTemplateSourceRef.current = key;
      setSavingTemplate(false);
    }
  }, [issue.id, projectId]);

  const refreshes = (args: { body: IssuePatch }, updated: Issue) => {
    const targetProjectId =
      "projectId" in args.body ? (args.body.projectId ?? null) : (updated.projectId ?? projectId);
    const projectIds = new Set<string>(
      [projectId, targetProjectId].filter((id): id is string => id !== null),
    );
    return [
      { method: "getIssueBySeq" as const, args: { workspaceId, issueSeq: String(issue.number) } },
      { method: "getIssueActivity" as const, args: { workspaceId, issueId: issue.id } },
      { method: "listIssueSessions" as const, args: { workspaceId, issueId: issue.id } },
      { method: "listIssues" as const, args: { workspaceId } },
      ...(projectIds.size > 0
        ? [
            { method: "listProjects" as const, args: { workspaceId } },
            ...[...projectIds].flatMap((id) => [
              { method: "getProject" as const, args: { workspaceId, projectId: id } },
              { method: "listProjectStatuses" as const, args: { workspaceId, projectId: id } },
            ]),
          ]
        : []),
    ];
  };

  const update = useApiMutation("updateIssue", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const patch = (body: IssuePatch, toastMessage?: string) =>
    update.mutate(
      { workspaceId, issueId: issue.id, body },
      { onSuccess: () => outcome.done(toastMessage ?? t("issue.saved")) },
    );

  // S3: rely on useApiMutation's awaited invalidation/refetch of getIssueBySeq instead of
  // overwriting the cache with the older PATCH response, which could clobber concurrent remote edits.
  const patchLabelsAsync = async (labels: string[]): Promise<Issue> => {
    const updated = await update.mutateAsync({ workspaceId, issueId: issue.id, body: { labels } });
    outcome.done(t("issue.saved"));
    return updated;
  };

  const patchFilesAsync = async (body: Pick<IssuePatch, "addFileIds" | "removeFileIds">): Promise<Issue> => {
    return update.mutateAsync({ workspaceId, issueId: issue.id, body });
  };

  const issueFetching =
    useIsFetching({
      queryKey: queryKey(client, "getIssueBySeq", { workspaceId, issueSeq: String(issue.number) }),
    }) > 0;
  const scopeBusy =
    (update.isPending && update.variables?.body.projectId !== undefined) ||
    issueFetching ||
    (projectId !== null && (currentProjectQuery.isPending || currentProjectQuery.isFetching));

  const columnName = useColumnName();
  const ago = useRelativeTime();
  const busy = update.isPending;
  const archived = (issue.archivedAt ?? null) !== null;

  const startEditTitle = () => {
    if (!canEdit || busy) return;
    setTitleDraft(issue.title);
    setEditingTitle(true);
  };

  const saveTitle = () => {
    if (!canEdit || busy) return;
    const trimmed = titleDraft.trim();
    if (trimmed === "" || trimmed === issue.title) {
      setEditingTitle(false);
      setTitleDraft(issue.title);
      return;
    }
    update.mutate(
      { workspaceId, issueId: issue.id, body: { title: trimmed } },
      {
        onSuccess: () => {
          setEditingTitle(false);
          outcome.done(t("issue.saved"));
        },
      },
    );
  };

  const startEditDesc = () => {
    if (!canEdit || busy) return;
    setDescDraft(issue.description);
    setEditingDesc(true);
  };

  const saveDesc = () => {
    if (!canEdit || busy) return;
    if (descDraft === issue.description) {
      setEditingDesc(false);
      return;
    }
    // Keep human Markdown descriptions intact: never split bullet lines into AI verification criteria.
    update.mutate(
      { workspaceId, issueId: issue.id, body: { description: descDraft } },
      {
        onSuccess: () => {
          setEditingDesc(false);
          outcome.done(t("issue.saved"));
        },
      },
    );
  };

  const toggleArchive = () => {
    if (!canEdit || busy) return;
    patch({ archived: !archived }, archived ? t("issue.restoredDone") : t("issue.archivedDone"));
  };

  const tileTone: SectorTone =
    currentProject !== null ? currentProject.color : sector === null ? "ink" : sectorTone(sector.id);

  return (
    <PartLevel.Provider value={peek ? "h3" : "h2"}>
      <div className={peek ? "work-detail work-detail--peek" : "work-detail"}>
        {peek && (
          <div className="work-detail__actions">
            <AppLink
              className="app-link"
              route="issue"
              params={{ workspaceId, issueSeq: String(issue.number) }}
            >
              {t("peek.open")}
            </AppLink>
            <Button
              size="sm"
              variant="ghost"
              icon={<X size={14} />}
              aria-label={common("action.close")}
              onClick={onClose}
            />
          </div>
        )}
        <Group>
          <IdentityRow
            className="work-issue__identity"
            tile={<Tile tone={tileTone} icon={CircleDot} />}
            name={
              editingTitle ? (
                <form
                  className="work-issue__title-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    saveTitle();
                  }}
                >
                  <Input
                    size="sm"
                    aria-label={t("new.issueTitle")}
                    value={titleDraft}
                    maxLength={TITLE_MAX}
                    disabled={busy}
                    autoFocus
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setEditingTitle(false);
                        setTitleDraft(issue.title);
                      }
                    }}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    icon={<Check size={14} />}
                    aria-label={t("form.save")}
                    disabled={titleDraft.trim() === ""}
                    loading={busy}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    icon={<X size={14} />}
                    aria-label={common("action.cancel")}
                    disabled={busy}
                    onClick={() => {
                      setEditingTitle(false);
                      setTitleDraft(issue.title);
                    }}
                  />
                </form>
              ) : canEdit ? (
                <button type="button" className="work-issue__title-btn" onClick={startEditTitle}>
                  {issue.title}
                </button>
              ) : (
                issue.title
              )
            }
            nameAs={peek ? "h2" : "h1"}
            // The stage is the column control's; the sentence says what the page says nowhere else.
            description={t("issue.sentence", {
              number: issue.number,
              name: actors.name(issue.createdBy),
              when: ago(issue.createdAt),
            })}
            trailing={
              <>
                {!editingTitle && canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Pencil size={14} />}
                    aria-label={t("issue.editTitle")}
                    disabled={busy}
                    onClick={startEditTitle}
                  />
                )}
                {columnsList !== undefined &&
                  (resolvedMatches ? (
                    <Select
                      size="sm"
                      className="work-issue__state"
                      aria-label={t("issue.column")}
                      value={issue.columnId}
                      disabled={busy || !canEdit}
                      onValueChange={(columnId) => patch({ columnId })}
                    >
                      {columnsList.map((each: IssueColumn) => (
                        <SelectItem key={each.id} value={each.id}>
                          {columnName(each)}
                        </SelectItem>
                      ))}
                    </Select>
                  ) : (
                    <Chip className="work-pill">{t(`stage.${issue.status}`)}</Chip>
                  ))}
                <Menu>
                  <MenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<MoreHorizontal size={16} />}
                      aria-label={t("issue.more")}
                    />
                  </MenuTrigger>
                  <MenuContent align="end">
                    {canEdit && (
                      <MenuItem
                        icon={archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                        disabled={busy}
                        onSelect={toggleArchive}
                      >
                        {archived ? t("issue.restore") : t("issue.archive")}
                      </MenuItem>
                    )}
                    {canEditLive && (
                      <MenuItem icon={<LayoutTemplate size={14} />} onSelect={() => setSavingTemplate(true)}>
                        {t("templates.saveTask")}
                      </MenuItem>
                    )}
                    <MenuItem icon={<Settings2 size={14} />} onSelect={() => setManaging(true)}>
                      {t("fields.manage")}
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </>
            }
          />
        </Group>
        {archived && (
          <Callout tone="warning" className="work-issue__archived">
            <div className="work-issue__archived-row">
              <span>{t("issue.archivedBanner")}</span>
              {canEdit && (
                <Button size="sm" variant="secondary" disabled={busy} onClick={toggleArchive}>
                  {t("issue.restore")}
                </Button>
              )}
            </div>
          </Callout>
        )}
        {permissionsError !== null && (
          <PartError
            title={t("issue.permissionsFailed")}
            error={permissionsError}
            onRetry={retryPermissions}
          />
        )}
        {!providedMatches && columnsQuery.isError && columnsQuery.data === undefined && (
          <PartError
            title={t("issue.columnsFailed")}
            error={columnsQuery.error}
            onRetry={() => void columnsQuery.refetch()}
          />
        )}
        <div className="work-issue__description">
          {editingDesc ? (
            <form
              className="work-issue__desc-form"
              onSubmit={(event) => {
                event.preventDefault();
                saveDesc();
              }}
            >
              <Textarea
                rows={6}
                aria-label={t("new.description")}
                value={descDraft}
                maxLength={DESCRIPTION_MAX}
                disabled={busy}
                autoFocus
                onChange={(event) => setDescDraft(event.target.value)}
              />
              <div className="work-issue__desc-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  disabled={busy}
                  onClick={() => {
                    setEditingDesc(false);
                    setDescDraft(issue.description);
                  }}
                >
                  {common("action.cancel")}
                </Button>
                <Button type="submit" size="sm" variant="primary" loading={busy}>
                  {t("form.save")}
                </Button>
              </div>
            </form>
          ) : (
            <div className="work-issue__desc-view">
              {issue.description.trim() === "" ? (
                <p className="work-issue__quiet">{t("issue.noDescription")}</p>
              ) : (
                <RichText text={issue.description} />
              )}
              {canEdit && (
                <div className="work-issue__desc-bar">
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<Pencil size={14} />}
                    disabled={busy}
                    onClick={startEditDesc}
                  >
                    {issue.description.trim() === "" ? t("issue.addDescription") : t("issue.editDescription")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        <Part label={t("issue.details")}>
          <Group>
            <Row
              kind="property"
              className="work-issue__edit"
              title={t("issue.project")}
              value={
                <Select
                  size="sm"
                  aria-label={t("issue.project")}
                  value={projectId ?? NO_PROJECT}
                  disabled={busy || !canEdit || projectsQuery.isPending || projectsQuery.isError}
                  onValueChange={(value) => patch({ projectId: value === NO_PROJECT ? null : value })}
                >
                  <SelectItem value={NO_PROJECT}>{t("issue.noProject")}</SelectItem>
                  {selectableProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              className="work-issue__edit"
              title={t("issue.assignee")}
              value={
                <Select
                  size="sm"
                  aria-label={t("issue.assignee")}
                  value={issue.assignee === null ? NOBODY : issue.assignee.id}
                  disabled={busy || !canEdit}
                  onValueChange={(value) =>
                    patch({ assignee: value === NOBODY ? null : { type: "person", id: value } })
                  }
                >
                  <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
                  {issue.assignee !== null &&
                    !actors.people.some((person) => person.id === issue.assignee?.id) && (
                      <SelectItem value={issue.assignee.id}>{actors.name(issue.assignee)}</SelectItem>
                    )}
                  {actors.people.map((person) => (
                    <SelectItem key={person.id} value={person.id}>
                      {person.name}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              className="work-issue__edit"
              title={t("issue.priority")}
              value={
                <Select
                  size="sm"
                  aria-label={t("issue.priority")}
                  value={issue.priority}
                  disabled={busy || !canEdit}
                  onValueChange={(value) => {
                    const priority: IssuePriority | undefined = PRIORITIES.find((level) => level === value);
                    if (priority !== undefined) patch({ priority });
                  }}
                >
                  {HUMAN_PRIORITIES.map((level) => (
                    <SelectItem key={level} value={level}>
                      {t(`priority.${level}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <IssueDates
              key={`${issue.startDate ?? ""}|${issue.dueDate ?? ""}`}
              savedStart={issue.startDate ?? null}
              savedDue={issue.dueDate}
              disabled={busy || !canEdit}
              onSave={(body) => patch(body)}
            />
            <Row
              kind="property"
              className="work-issue__tags-row"
              title={t("issue.tags")}
              value={
                <TaskTagsPicker
                  workspaceId={workspaceId}
                  issue={issue}
                  projectId={projectId}
                  canEdit={canEdit}
                  canManageProject={canManageProject}
                  busy={busy}
                  onPatchLabels={patchLabelsAsync}
                />
              }
            />
            {sector === null ? (
              <Row kind="property" title={t("issue.sector")} value={t("issue.noSector")} />
            ) : (
              <Row
                kind="property"
                title={t("issue.sector")}
                value={sector.name}
                link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
              />
            )}
            <IssueFields
              issue={issue}
              fields={fields.data ?? []}
              actors={actors}
              busy={busy || !canEdit}
              onPatch={(body) => patch(body)}
            />
          </Group>
        </Part>
        <TaskChecklists workspaceId={workspaceId} issue={issue} actors={actors} canEdit={canEdit} />
        <Relations workspaceId={workspaceId} issue={issue} columns={mutableColumns} canEdit={canEdit} />
        <TaskAttachments
          workspaceId={workspaceId}
          issue={issue}
          canEdit={canEdit}
          busy={busy}
          scopeBusy={scopeBusy}
          onPatchFiles={patchFilesAsync}
        />
        <TaskLinksPanel workspaceId={workspaceId} issue={issue} canEdit={canEdit} />
        <TaskDelegationDrawer
          workspaceId={workspaceId}
          issue={issue}
          aiAccess={aiAccess}
          permissionsError={permissionsError}
          onRetryPermissions={retryPermissions}
          columns={mutableColumns}
          actors={actors}
          busy={busy}
          canEdit={canEdit}
          onPatch={(body) => patch(body)}
        />
        <Activity
          workspaceId={workspaceId}
          issue={issue}
          projectVisibility={currentProject?.visibility ?? null}
          privateProjectMembers={
            projectId !== null && currentProject?.visibility === "private" && !isAdmin
              ? privateMembers.isError
                ? null
                : (privateMembers.data ?? null)
              : undefined
          }
          actors={actors}
          canEdit={canEdit}
          canComment={canComment}
          scopeBusy={scopeBusy}
        />
        {managing && (
          <FieldsDialog
            workspaceId={workspaceId}
            fields={fields.data ?? []}
            onClose={() => setManaging(false)}
          />
        )}
        {savingTemplate && (
          <TemplatesDialog
            workspaceId={workspaceId}
            mode={{
              kind: "save-task",
              issue,
              project: currentProject,
            }}
            canEditSource={canEditLive}
            onClose={() => setSavingTemplate(false)}
          />
        )}
      </div>
    </PartLevel.Provider>
  );
}

/** Start and due dates, saved on blur with inline range validation (startDate <= dueDate). */
function IssueDates({
  savedStart,
  savedDue,
  disabled,
  onSave,
}: {
  savedStart: string | null;
  savedDue: string | null;
  disabled: boolean;
  onSave: (body: Pick<IssuePatch, "startDate" | "dueDate">) => void;
}) {
  const t = useMessages("work");
  const [start, setStart] = useState(savedStart ?? "");
  const [due, setDue] = useState(savedDue ?? "");
  const invalid = start !== "" && due !== "" && start > due;

  const commit = (which: "start" | "due") => {
    if (invalid) return;
    const nextStart = start === "" ? null : start;
    const nextDue = due === "" ? null : due;
    const startChanged = nextStart !== savedStart;
    const dueChanged = nextDue !== savedDue;
    if (which === "start") {
      if (!startChanged) return;
      onSave(dueChanged ? { startDate: nextStart, dueDate: nextDue } : { startDate: nextStart });
    } else {
      if (!dueChanged) return;
      onSave(startChanged ? { startDate: nextStart, dueDate: nextDue } : { dueDate: nextDue });
    }
  };

  return (
    <>
      <Row
        kind="property"
        className="work-issue__edit"
        title={t("issue.start")}
        detail={
          invalid ? (
            <span className="work-error" role="alert">
              {t("issue.dateRangeInvalid")}
            </span>
          ) : undefined
        }
        value={
          <Input
            size="sm"
            type="date"
            aria-label={t("issue.start")}
            aria-invalid={invalid || undefined}
            value={start}
            disabled={disabled}
            onChange={(event) => setStart(event.target.value)}
            onBlur={() => commit("start")}
          />
        }
      />
      <Row
        kind="property"
        className="work-issue__edit"
        title={t("issue.due")}
        value={
          <Input
            size="sm"
            type="date"
            aria-label={t("issue.due")}
            aria-invalid={invalid || undefined}
            value={due}
            disabled={disabled}
            onChange={(event) => setDue(event.target.value)}
            onBlur={() => commit("due")}
          />
        }
      />
    </>
  );
}

/** What happened on the issue as a calm log: events as quiet lines, comments as conversation, then the box. */
function Activity({
  workspaceId,
  issue,
  projectVisibility,
  privateProjectMembers,
  actors,
  canEdit,
  canComment,
  scopeBusy,
}: {
  workspaceId: string;
  issue: Issue;
  projectVisibility: ProjectVisibility | null;
  privateProjectMembers?: readonly ProjectMember[] | null;
  actors: Actors;
  canEdit: boolean;
  canComment: boolean;
  scopeBusy: boolean;
}) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const me = useMyId();
  const activity = useApiQuery(
    "getIssueActivity",
    { workspaceId, issueId: issue.id },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  const line = useActivityLine(actors);

  return (
    <Part label={t("issue.activity")}>
      {activity.isPending ? (
        <PartLoading />
      ) : activity.isError ? (
        <PartError
          title={t("issue.activityFailed")}
          error={activity.error}
          onRetry={() => void activity.refetch()}
        />
      ) : (activity.data?.length ?? 0) === 0 ? (
        <p className="work-issue__quiet">{t("issue.noActivity")}</p>
      ) : (
        <ol className="work-log">
          {activity.data.map((entry) =>
            entry.kind === "comment" ? (
              <li
                key={entry.id}
                className={
                  entry.author.type === "person" && entry.author.id === me
                    ? "work-log__comment is-mine"
                    : "work-log__comment"
                }
              >
                <p className="work-log__who">
                  <span>{actors.name(entry.author)}</span>
                  <time dateTime={entry.createdAt}>{ago(entry.createdAt)}</time>
                </p>
                <div className="work-log__text">
                  <RichText text={entry.text} highlightMentions />
                </div>
                {entry.pageRefs !== undefined && entry.pageRefs.length > 0 && (
                  <ul className="work-page-refs" aria-label={t("composer.commentPageRefs")}>
                    {entry.pageRefs.map((ref) => {
                      const slug = ref.slug?.trim();
                      return (
                        <li key={ref.pageId}>
                          {slug ? (
                            <AppLink
                              className="work-page-ref"
                              route="wikiPage"
                              params={{ workspaceId, pageId: slug }}
                            >
                              <BookOpen size={12} aria-hidden="true" />
                              <span>{ref.title}</span>
                            </AppLink>
                          ) : (
                            <span className="work-page-ref is-disabled">
                              <BookOpen size={12} aria-hidden="true" />
                              <span>{ref.title}</span>
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {entry.attachments.length > 0 && (
                  <CommentAttachments
                    workspaceId={workspaceId}
                    issueId={issue.id}
                    activityId={entry.id}
                    fileIds={entry.attachments}
                    canUnlink={
                      canComment && ((entry.author.type === "person" && entry.author.id === me) || canEdit)
                    }
                  />
                )}
              </li>
            ) : (
              <li key={entry.id} className="work-log__event">
                <Check size={14} aria-hidden="true" />
                <span>{line(entry)}</span>
                <time dateTime={entry.createdAt}>{ago(entry.createdAt)}</time>
              </li>
            ),
          )}
        </ol>
      )}
      <TaskCommentComposer
        key={issue.id}
        workspaceId={workspaceId}
        issue={issue}
        projectVisibility={projectVisibility}
        privateProjectMembers={privateProjectMembers}
        actors={actors}
        canComment={canComment}
        scopeBusy={scopeBusy}
      />
    </Part>
  );
}

/** A timeline event in the reader's language: the stages, priorities and people named, not coded. */
function useActivityLine(actors: Actors) {
  const t = useMessages("work");
  const stage = (value: unknown) => {
    const known = STAGES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`stage.${known}`);
  };
  const priority = (value: unknown) => {
    const known = PRIORITIES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`priority.${known}`);
  };
  return (entry: IssueActivity): string => {
    const who = actors.name(entry.author);
    const vars = entry.textVars ?? {};
    const text = (name: string) => String(vars[name] ?? "");
    switch (entry.event) {
      case "created":
        return t("event.created", { who });
      case "title":
        return t("event.title", { who, to: text("to") });
      case "description":
        return t("event.description", { who });
      case "status":
        return t("event.status", { who, from: stage(vars.from), to: stage(vars.to) });
      case "column":
        // A column with no name of its own is saved under its stage.
        return t("event.column", { who, column: stage(vars.column) });
      case "assigned": {
        const type = vars.type === "agent" ? "agent" : "person";
        return t("event.assigned", { who, to: actors.name({ type, id: text("id") }) });
      }
      case "unassigned":
        return t("event.unassigned", { who });
      case "priority":
        return t("event.priority", { who, from: priority(vars.from), to: priority(vars.to) });
      case "start_date":
        return text("date") === ""
          ? t("event.startDateCleared", { who })
          : t("event.startDate", { who, date: text("date") });
      case "due":
        return text("date") === ""
          ? t("event.dueCleared", { who })
          : t("event.due", { who, date: text("date") });
      case "labels":
        return t("event.labels", { who });
      case "criterion_done":
        return t("event.criterion_done", { who, text: text("text") });
      case "criterion_undone":
        return t("event.criterion_undone", { who, text: text("text") });
      case "delegated":
        return t("event.delegated", { who, to: actors.name({ type: "agent", id: text("id") }) });
      case "undelegated":
        return t("event.undelegated", { who });
      case "delegation":
        return t("event.delegation", { who });
      case "delegated_sector":
        return t("event.delegatedSector", { who });
      case "undelegated_sector":
        return t("event.undelegatedSector", { who });
      case "archived":
        return t("event.archived", { who });
      case "restored":
        return t("event.restored", { who });
      case "field":
        return t("event.field", { who, name: text("name") });
      case "session_cap":
        return text("value") === ""
          ? t("event.sessionCapCleared", { who })
          : t("event.sessionCap", { who, value: text("value") });
      case "parent":
        return t("event.parent", { who });
      case "unparent":
        return t("event.unparent", { who });
      // A blocker kept to a channel this issue isn't comes without its number.
      case "blocked_by":
        return text("number") === ""
          ? t("event.blocked_by_private", { who })
          : t("event.blocked_by", { who, number: text("number") });
      case "unblocked_by":
        return text("number") === ""
          ? t("event.unblocked_by_private", { who })
          : t("event.unblocked_by", { who, number: text("number") });
      case "criteria":
        return t("event.criteria", { who });
      case "evidence":
        return t("event.evidence", { who, text: text("text") });
      case "criteria_checked":
        return t("event.criteria_checked", { who, passed: text("passed"), total: text("total") });
      case "triage_accepted":
        return t("event.triage_accepted", { who });
      case "triage_dismissed":
        return t("event.triage_dismissed", { who });
      default:
        return t("event.other", { who, text: entry.text });
    }
  };
}
