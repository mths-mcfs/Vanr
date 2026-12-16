// Project settings dialog: edit metadata (name, description, sector, color, visibility, default view),
// manage explicit members for private projects (D2/D5/D6), archive/restore, and delete with confirmation.
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { prefixKey, queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  Project,
  ProjectMember,
  ProjectMemberRole,
  ProjectPatch,
  ProjectTone,
  ProjectViewType,
  ProjectVisibility,
} from "@vanr/contract";
import {
  Avatar,
  Button,
  Callout,
  Dialog,
  DialogContent,
  ErrorState,
  Field,
  Group,
  Input,
  Row,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { Archive, ArchiveRestore, Trash2, UserPlus } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { ROUTES } from "../../../routes.ts";
import { isArchived } from "../../sectors/shared.ts";
import { useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import {
  NO_SECTOR,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_VIEW_TYPES,
  PROJECT_VISIBILITIES,
  TonePicker,
} from "./NewProjectDialog.tsx";

const MEMBER_ROLES = ["viewer", "editor", "manager"] as const satisfies readonly ProjectMemberRole[];

const asMemberRole = (value: string): ProjectMemberRole =>
  MEMBER_ROLES.find((each) => each === value) ?? "editor";

const normalizeDescription = (value: string | null): string | null => {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};

type MetadataForm = {
  name: string;
  description: string;
  sectorId: string | null;
  color: ProjectTone;
  visibility: ProjectVisibility;
  defaultView: ProjectViewType;
};

export type ProjectSettingsDialogProps = {
  workspaceId: string;
  project: Project;
  onClose: () => void;
  /** Called while a visibility transition away from private is in flight, so the parent can suspend member queries. */
  onLeavingPrivateChange?: (leaving: boolean) => void;
  /** Restores focus to the trigger button when closed without deleting the project. */
  returnFocus?: () => void;
  /** Disables write actions while preserving open drafts (e.g. during transient project revalidation errors). */
  readOnly?: boolean;
};

export function ProjectSettingsDialog({
  workspaceId,
  project,
  onClose,
  onLeavingPrivateChange,
  returnFocus,
  readOnly = false,
}: ProjectSettingsDialogProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const router = useRouter();
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const detailsHeadingId = useId();
  const lifecycleHeadingId = useId();

  const [saved, setSaved] = useState<Project>(project);
  // S3 & S8: per-field draft preserves only edited fields across background `project.updated` events
  // while letting untouched fields reflect remote changes immediately.
  const [draft, setDraft] = useState<Partial<MetadataForm>>({});
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [leavingPrivate, setLeavingPrivate] = useState(false);

  const prevProjectIdRef = useRef(project.id);
  const savedVisibilityRef = useRef(project.visibility);
  savedVisibilityRef.current = saved.visibility;
  const mountedRef = useRef(true);
  const deletedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onLeavingPrivateRef = useRef(onLeavingPrivateChange);
  onLeavingPrivateRef.current = onLeavingPrivateChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedVisibilityRef.current === "private") onLeavingPrivateRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    setSaved(project);
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setDraft({});
      setConfirmingDelete(false);
      setLeavingPrivate(false);
      onLeavingPrivateRef.current?.(false);
    }
  }, [project]);

  const name = draft.name ?? saved.name;
  const description = draft.description ?? saved.description ?? "";
  const sectorId = "sectorId" in draft ? (draft.sectorId ?? null) : saved.sectorId;
  const color = draft.color ?? saved.color;
  const visibility: ProjectVisibility = draft.visibility ?? saved.visibility;
  const visibilityRequiresSector = visibility === "sector" && sectorId === null;
  const defaultView = draft.defaultView ?? saved.defaultView;

  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const sectorOptions = useMemo(() => {
    const all = sectorsQuery.data ?? [];
    const active = all.filter((sector) => !isArchived(sector));
    // Keep the project's currently assigned sector selectable if it was later archived.
    const current =
      sectorId === null ? undefined : all.find((sector) => sector.id === sectorId && isArchived(sector));
    return [...(current !== undefined ? [current] : []), ...active].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [sectorId, sectorsQuery.data]);

  const syncProjectCache = (updated: Project) => {
    queryClient.setQueryData(queryKey(client, "getProject", { workspaceId, projectId: updated.id }), updated);
    queryClient.setQueriesData<Project[]>(
      { queryKey: prefixKey(client, { method: "listProjects", args: { workspaceId } }) },
      (list) => (Array.isArray(list) ? list.map((each) => (each.id === updated.id ? updated : each)) : list),
    );
  };

  const updateMeta = useApiMutation("updateProject", {
    onSuccess: (updated) => {
      // S2: update getProject cache synchronously before invalidations so ProjectShell drops
      // private member queries immediately even if the background getProject refetch is slow.
      syncProjectCache(updated);
      if (updated.visibility !== "private") {
        queryClient.removeQueries({
          queryKey: prefixKey(client, {
            method: "listProjectMembers",
            args: { workspaceId, projectId: updated.id },
          }),
        });
      } else {
        void queryClient.invalidateQueries({
          queryKey: prefixKey(client, {
            method: "listProjectMembers",
            args: { workspaceId, projectId: updated.id },
          }),
        });
      }
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listProjects", args: { workspaceId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "getProject", args: { workspaceId, projectId: updated.id } }),
      });
      if (mountedRef.current) {
        savedVisibilityRef.current = updated.visibility;
        setSaved(updated);
        setDraft({});
        setLeavingPrivate(false);
      }
      if (updated.visibility === "private") onLeavingPrivateRef.current?.(false);
      outcome.done(t("project.settings.saved"));
    },
    onError: () => {
      if (mountedRef.current) setLeavingPrivate(false);
      onLeavingPrivateRef.current?.(false);
    },
  });

  const toggleArchive = useApiMutation("updateProject", {
    onSuccess: (updated, args) => {
      syncProjectCache(updated);
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listProjects", args: { workspaceId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "getProject", args: { workspaceId, projectId: updated.id } }),
      });
      if (mountedRef.current) setSaved(updated);
      outcome.done(t(args.body.archived ? "project.settings.archivedDone" : "project.settings.restoredDone"));
    },
  });

  // S4: live on the mutation definition so cleanup and navigation survive dialog unmount when
  // `project.deleted` arrives over realtime before the 204 response resolves, and never stall
  // behind a delayed `listProjects` refetch.
  const removeProject = useApiMutation("deleteProject", {
    onSuccess: (_result, { workspaceId: wsId, projectId }) => {
      deletedRef.current = true;
      queryClient.removeQueries({
        queryKey: prefixKey(client, { method: "getProject", args: { workspaceId: wsId, projectId } }),
      });
      queryClient.removeQueries({
        queryKey: prefixKey(client, {
          method: "listProjectMembers",
          args: { workspaceId: wsId, projectId },
        }),
      });
      queryClient.removeQueries({
        queryKey: prefixKey(client, {
          method: "listProjectStatuses",
          args: { workspaceId: wsId, projectId },
        }),
      });
      queryClient.setQueriesData<Project[]>(
        { queryKey: prefixKey(client, { method: "listProjects", args: { workspaceId: wsId } }) },
        (list) => (Array.isArray(list) ? list.filter((each) => each.id !== projectId) : list),
      );
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listProjects", args: { workspaceId: wsId } }),
      });
      outcome.done(t("project.settings.deletedDone"));
      if (mountedRef.current) onCloseRef.current();
      const stillOnProject = router.state.matches.some((match) => {
        const params = match.params as Record<string, unknown>;
        return params.workspaceId === wsId && params.projectId === projectId;
      });
      if (stillOnProject) {
        void router.navigate({
          to: ROUTES.issues.path,
          params: { workspaceId: wsId },
          replace: true,
        });
      }
    },
  });

  const busy = updateMeta.isPending || toggleArchive.isPending || removeProject.isPending;
  const trimmedName = name.trim();
  const normalizedDescription = normalizeDescription(description);
  const savedDescription = normalizeDescription(saved.description);

  const dirty =
    trimmedName !== saved.name ||
    normalizedDescription !== savedDescription ||
    sectorId !== saved.sectorId ||
    color !== saved.color ||
    visibility !== saved.visibility ||
    defaultView !== saved.defaultView;

  const canSave = !readOnly && trimmedName !== "" && dirty && !busy && !visibilityRequiresSector;
  const transitioningToPrivate = saved.visibility !== "private" && visibility === "private";
  const archived = saved.archivedAt !== null;

  const handleSectorChange = (nextValue: string) => {
    const nextSectorId = nextValue === NO_SECTOR ? null : nextValue;
    setDraft((current) => {
      const next: Partial<MetadataForm> = { ...current, sectorId: nextSectorId };
      if (nextSectorId === null && (current.visibility ?? saved.visibility) === "sector") {
        next.visibility = saved.visibility === "private" ? "private" : "workspace";
      }
      return next;
    });
  };

  const handleVisibilityChange = (nextValue: string) => {
    const next = PROJECT_VISIBILITIES.find((each) => each === nextValue);
    if (next === undefined || (next === "sector" && sectorId === null)) return;
    setDraft((current) => ({ ...current, visibility: next }));
  };

  const saveMetadata = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    const body: ProjectPatch = {};
    if (trimmedName !== saved.name) body.name = trimmedName;
    if (normalizedDescription !== savedDescription) body.description = normalizedDescription;
    if (sectorId !== saved.sectorId) body.sectorId = sectorId;
    if (color !== saved.color) body.color = color;
    if (visibility !== saved.visibility) body.visibility = visibility;
    if (defaultView !== saved.defaultView) body.defaultView = defaultView;

    if (saved.visibility === "private" && body.visibility !== undefined && body.visibility !== "private") {
      setLeavingPrivate(true);
      onLeavingPrivateRef.current?.(true);
      void queryClient.cancelQueries({
        queryKey: prefixKey(client, {
          method: "listProjectMembers",
          args: { workspaceId, projectId: saved.id },
        }),
      });
    }

    updateMeta.mutate({ workspaceId, projectId: saved.id, body });
  };

  const handleArchiveToggle = () => {
    if (busy || readOnly) return;
    removeProject.reset();
    toggleArchive.mutate({ workspaceId, projectId: saved.id, body: { archived: !archived } });
  };

  const handleDelete = () => {
    if (busy || readOnly) return;
    toggleArchive.reset();
    removeProject.mutate({ workspaceId, projectId: saved.id });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="lg"
        title={t("project.settings.title")}
        closeLabel={common("action.close")}
        {...(returnFocus !== undefined && {
          onCloseAutoFocus: (event: Event) => {
            if (deletedRef.current) return;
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
        <div className="project-settings__sections">
          {archived && <Callout tone="warning">{t("project.settings.archivedBanner")}</Callout>}

          <section className="project-settings__section" aria-labelledby={detailsHeadingId}>
            <h3 id={detailsHeadingId} className="project-settings__heading">
              {t("project.settings.details")}
            </h3>
            <form className="project-form" onSubmit={saveMetadata}>
              <Field label={t("project.field.name")} required>
                <Input
                  value={name}
                  maxLength={PROJECT_NAME_MAX}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((current) => ({ ...current, name: value }));
                  }}
                />
              </Field>

              <Field label={t("project.field.description")}>
                <Textarea
                  rows={3}
                  value={description}
                  maxLength={PROJECT_DESCRIPTION_MAX}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((current) => ({ ...current, description: value }));
                  }}
                />
              </Field>

              <Field label={t("project.field.color")}>
                <TonePicker
                  label={t("project.field.color")}
                  value={color}
                  disabled={busy}
                  onChange={(nextColor) => setDraft((current) => ({ ...current, color: nextColor }))}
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
                      {sectorOptions.map((sector) => (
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
                        if (view !== undefined) setDraft((current) => ({ ...current, defaultView: view }));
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

              {visibilityRequiresSector && (
                <Callout tone="warning" role="alert">
                  {t("project.settings.sectorRequired")}
                </Callout>
              )}

              {transitioningToPrivate && <Callout tone="info">{t("project.settings.privateNotice")}</Callout>}

              {updateMeta.isError && (
                <Callout tone="danger" role="alert">
                  {describe(updateMeta.error)}
                </Callout>
              )}

              <div className="project-settings__actions">
                <Button variant="primary" type="submit" disabled={!canSave} loading={updateMeta.isPending}>
                  {t("project.settings.save")}
                </Button>
              </div>
            </form>
          </section>

          {/* D6: member endpoints are mounted and called only when the saved project is private. */}
          {saved.visibility === "private" && (
            <ProjectMembersSection
              workspaceId={workspaceId}
              projectId={saved.id}
              suspended={leavingPrivate}
              readOnly={readOnly}
            />
          )}

          <section className="project-settings__section" aria-labelledby={lifecycleHeadingId}>
            <h3 id={lifecycleHeadingId} className="project-settings__heading">
              {t("project.settings.archiveTitle")}
            </h3>

            <div className="project-settings__danger-row">
              <div className="project-settings__danger-copy">
                <p className="project-settings__danger-title">
                  {archived ? t("project.settings.restore") : t("project.settings.archive")}
                </p>
                <p className="project-settings__danger-body">{t("project.settings.archiveBody")}</p>
              </div>
              <Button
                variant="secondary"
                icon={archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                disabled={busy || readOnly}
                loading={toggleArchive.isPending}
                onClick={handleArchiveToggle}
              >
                {archived ? t("project.settings.restore") : t("project.settings.archive")}
              </Button>
            </div>

            {toggleArchive.isError && (
              <Callout tone="danger" role="alert">
                {describe(toggleArchive.error)}
              </Callout>
            )}

            <div className="project-settings__danger-row">
              <div className="project-settings__danger-copy">
                <p className="project-settings__danger-title">{t("project.settings.deleteTitle")}</p>
                <p className="project-settings__danger-body">{t("project.settings.deleteBody")}</p>
              </div>
              {!confirmingDelete && (
                <Button
                  variant="danger"
                  icon={<Trash2 size={14} />}
                  disabled={busy || readOnly}
                  onClick={() => {
                    removeProject.reset();
                    setConfirmingDelete(true);
                  }}
                >
                  {t("project.settings.delete")}
                </Button>
              )}
            </div>

            {confirmingDelete && (
              <section className="project-settings__confirm" aria-label={t("project.settings.deleteTitle")}>
                <span>{t("project.settings.deleteConfirm", { name: saved.name })}</span>
                <div className="project-settings__actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={removeProject.isPending}
                    onClick={() => {
                      removeProject.reset();
                      setConfirmingDelete(false);
                    }}
                  >
                    {common("action.cancel")}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={readOnly}
                    loading={removeProject.isPending}
                    onClick={handleDelete}
                  >
                    {t("project.settings.deleteConfirmAction")}
                  </Button>
                </div>
              </section>
            )}

            {removeProject.isError && (
              <Callout tone="danger" role="alert">
                {describe(removeProject.error)}
              </Callout>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProjectMembersSection({
  workspaceId,
  projectId,
  suspended,
  readOnly = false,
}: {
  workspaceId: string;
  projectId: string;
  suspended: boolean;
  readOnly?: boolean;
}) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const headingId = useId();

  const membersQuery = useApiQuery("listProjectMembers", { workspaceId, projectId }, { enabled: !suspended });
  const peopleQuery = useApiQuery("listMembers", { workspaceId }, { enabled: !suspended });

  const [selectedUserId, setSelectedUserId] = useState("");
  // D2: adding a member defaults to "editor".
  const [selectedRole, setSelectedRole] = useState<ProjectMemberRole>("editor");
  const [actionError, setActionError] = useState<unknown>(null);

  const invalidates = () => [
    { method: "listProjectMembers" as const, args: { workspaceId, projectId } },
    { method: "getProject" as const, args: { workspaceId, projectId } },
    { method: "listProjects" as const, args: { workspaceId } },
  ];

  const addMember = useApiMutation("addProjectMember", { invalidates });
  const updateMember = useApiMutation("updateProjectMember", { invalidates });
  const removeMember = useApiMutation("removeProjectMember", { invalidates });

  const peopleById = useMemo(() => {
    const map = new Map<string, { name: string; handle: string }>();
    for (const person of peopleQuery.data ?? []) {
      map.set(person.userId, { name: person.name, handle: person.handle });
    }
    return map;
  }, [peopleQuery.data]);

  const members = membersQuery.data ?? [];
  const memberIds = useMemo(() => new Set(members.map((member) => member.userId)), [members]);

  const candidates = useMemo(
    () =>
      (peopleQuery.data ?? [])
        .filter((person) => !memberIds.has(person.userId))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [memberIds, peopleQuery.data],
  );

  const displayOf = (member: ProjectMember) => {
    const person = peopleById.get(member.userId);
    return {
      name: member.name ?? person?.name ?? member.userId,
      handle: member.handle ?? person?.handle,
    };
  };

  useEffect(() => {
    if (selectedUserId !== "" && memberIds.has(selectedUserId)) {
      setSelectedUserId("");
    }
  }, [memberIds, selectedUserId]);

  // S1: require fresh (non-fetching) success for both queries so cached stale lists during
  // revalidation can never offer or overwrite an already-enrolled member.
  const membersFresh = membersQuery.isSuccess && !membersQuery.isFetching;
  const peopleFresh = peopleQuery.isSuccess && !peopleQuery.isFetching;
  const readyToAdd = !suspended && !readOnly && membersFresh && peopleFresh;
  const memberBusy =
    suspended ||
    readOnly ||
    membersQuery.isFetching ||
    peopleQuery.isFetching ||
    addMember.isPending ||
    updateMember.isPending ||
    removeMember.isPending;
  const canAdd =
    readyToAdd &&
    !memberIds.has(selectedUserId) &&
    candidates.some((person) => person.userId === selectedUserId) &&
    !memberBusy;

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    if (
      suspended ||
      !membersQuery.isSuccess ||
      !peopleQuery.isSuccess ||
      membersQuery.isFetching ||
      peopleQuery.isFetching ||
      memberIds.has(selectedUserId) ||
      !canAdd
    ) {
      return;
    }
    setActionError(null);
    addMember.mutate(
      { workspaceId, projectId, body: { userId: selectedUserId, role: selectedRole } },
      {
        onSuccess: () => {
          setSelectedUserId("");
          setSelectedRole("editor");
          outcome.done(t("project.members.added"));
        },
        onError: (error) => setActionError(error),
      },
    );
  };

  const handleRoleChange = (userId: string, role: ProjectMemberRole) => {
    if (memberBusy || !membersQuery.isSuccess) return;
    setActionError(null);
    updateMember.mutate(
      { workspaceId, projectId, userId, body: { role } },
      {
        onSuccess: () => outcome.done(t("project.members.updated")),
        onError: (error) => setActionError(error),
      },
    );
  };

  const handleRemove = (userId: string) => {
    if (memberBusy || !membersQuery.isSuccess) return;
    setActionError(null);
    removeMember.mutate(
      { workspaceId, projectId, userId },
      {
        onSuccess: () => outcome.done(t("project.members.removed")),
        onError: (error) => setActionError(error),
      },
    );
  };

  return (
    <section className="project-settings__section" aria-labelledby={headingId}>
      <h3 id={headingId} className="project-settings__heading">
        {t("project.members.title")}
      </h3>

      {membersQuery.isPending ? (
        <PartLoading />
      ) : membersQuery.isError ? (
        suspended ? (
          <ErrorState title={t("project.members.failed")} description={describe(membersQuery.error)} />
        ) : (
          <PartError
            title={t("project.members.failed")}
            error={membersQuery.error}
            onRetry={() => {
              if (suspended) return;
              void membersQuery.refetch();
            }}
          />
        )
      ) : members.length === 0 ? (
        <p className="project-members__empty">{t("project.members.empty")}</p>
      ) : (
        <ul className="project-members__list" aria-label={t("project.members.title")}>
          {members.map((member) => {
            const { name, handle } = displayOf(member);
            return (
              <li key={member.userId} className="project-members__row">
                <div className="project-members__who">
                  <Avatar name={name} size="sm" />
                  <div className="project-members__identity">
                    <span className="project-members__name">{name}</span>
                    {handle !== undefined && <span className="project-members__handle">@{handle}</span>}
                  </div>
                </div>
                <div className="project-members__controls">
                  <Select
                    size="sm"
                    aria-label={t("project.members.roleOf", { name })}
                    value={member.role}
                    disabled={memberBusy}
                    onValueChange={(nextValue) => handleRoleChange(member.userId, asMemberRole(nextValue))}
                  >
                    {MEMBER_ROLES.map((role) => (
                      <SelectItem key={role} value={role}>
                        {t(`project.members.role.${role}`)}
                      </SelectItem>
                    ))}
                  </Select>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Trash2 size={14} />}
                    aria-label={t("project.members.removeOf", { name })}
                    disabled={memberBusy}
                    loading={removeMember.isPending && removeMember.variables?.userId === member.userId}
                    onClick={() => handleRemove(member.userId)}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {actionError !== null && (
        <Callout tone="danger" role="alert">
          {describe(actionError)}
        </Callout>
      )}

      {readyToAdd &&
        (candidates.length === 0 ? (
          <p className="project-members__empty">{t("project.members.everyone")}</p>
        ) : (
          <form className="project-members__add" aria-label={t("project.members.add")} onSubmit={handleAdd}>
            <div className="project-members__picker">
              <Field label={t("project.members.person")}>
                <Select
                  size="sm"
                  aria-label={t("project.members.person")}
                  value={selectedUserId}
                  disabled={memberBusy}
                  placeholder={t("project.members.personPick")}
                  onValueChange={(value) => {
                    setActionError(null);
                    setSelectedUserId(value);
                  }}
                >
                  {candidates.map((person) => (
                    <SelectItem key={person.userId} value={person.userId}>
                      {`${person.name} (@${person.handle})`}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="project-members__role">
              <Field label={t("project.members.role")}>
                <Select
                  size="sm"
                  aria-label={t("project.members.role")}
                  value={selectedRole}
                  disabled={memberBusy}
                  onValueChange={(value) => setSelectedRole(asMemberRole(value))}
                >
                  {MEMBER_ROLES.map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(`project.members.role.${role}`)}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            </div>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon={<UserPlus size={14} />}
              disabled={!canAdd}
              loading={addMember.isPending}
            >
              {t("project.members.add")}
            </Button>
          </form>
        ))}
    </section>
  );
}
