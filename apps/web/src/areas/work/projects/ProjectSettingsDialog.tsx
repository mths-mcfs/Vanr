// Project settings dialog: edit metadata (name, description, sector, color, visibility, default view),
// manage explicit members for private projects (D2/D5/D6), archive/restore, and delete with confirmation.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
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
  Field,
  Group,
  Input,
  Row,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { Archive, ArchiveRestore, Trash2, UserPlus } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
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

export type ProjectSettingsDialogProps = {
  workspaceId: string;
  project: Project;
  onClose: () => void;
};

export function ProjectSettingsDialog({ workspaceId, project, onClose }: ProjectSettingsDialogProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const go = useGo();
  const detailsHeadingId = useId();
  const lifecycleHeadingId = useId();

  const [saved, setSaved] = useState<Project>(project);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const [sectorId, setSectorId] = useState<string | null>(project.sectorId);
  const [color, setColor] = useState<ProjectTone>(project.color);
  const [visibility, setVisibility] = useState<ProjectVisibility>(project.visibility);
  const [defaultView, setDefaultView] = useState<ProjectViewType>(project.defaultView);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => {
    setSaved(project);
    setName(project.name);
    setDescription(project.description ?? "");
    setSectorId(project.sectorId);
    setColor(project.color);
    setVisibility(project.visibility);
    setDefaultView(project.defaultView);
  }, [project]);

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

  const invalidateProject = () => [
    { method: "listProjects" as const, args: { workspaceId } },
    { method: "getProject" as const, args: { workspaceId, projectId: saved.id } },
    { method: "listProjectMembers" as const, args: { workspaceId, projectId: saved.id } },
  ];

  const updateMeta = useApiMutation("updateProject", { invalidates: invalidateProject });
  const toggleArchive = useApiMutation("updateProject", { invalidates: invalidateProject });
  const removeProject = useApiMutation("deleteProject", {
    invalidates: () => [{ method: "listProjects" as const, args: { workspaceId } }],
  });

  const busy = updateMeta.isPending || toggleArchive.isPending || removeProject.isPending;
  const trimmedName = name.trim();
  const normalizedDescription = description.trim() === "" ? null : description.trim();
  const savedDescription =
    saved.description === null || saved.description.trim() === "" ? null : saved.description.trim();

  const dirty =
    trimmedName !== saved.name ||
    normalizedDescription !== savedDescription ||
    sectorId !== saved.sectorId ||
    color !== saved.color ||
    visibility !== saved.visibility ||
    defaultView !== saved.defaultView;

  const canSave = trimmedName !== "" && dirty && !busy;
  const transitioningToPrivate = saved.visibility !== "private" && visibility === "private";
  const archived = saved.archivedAt !== null;

  const handleSectorChange = (nextValue: string) => {
    const nextSectorId = nextValue === NO_SECTOR ? null : nextValue;
    setSectorId(nextSectorId);
    if (nextSectorId === null && visibility === "sector") {
      setVisibility("workspace");
    }
  };

  const handleVisibilityChange = (nextValue: string) => {
    const next = PROJECT_VISIBILITIES.find((each) => each === nextValue);
    if (next === undefined || (next === "sector" && sectorId === null)) return;
    setVisibility(next);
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

    updateMeta.mutate(
      { workspaceId, projectId: saved.id, body },
      {
        onSuccess: (updated) => {
          setSaved(updated);
          outcome.done(t("project.settings.saved"));
        },
      },
    );
  };

  const handleArchiveToggle = () => {
    if (busy) return;
    removeProject.reset();
    toggleArchive.mutate(
      { workspaceId, projectId: saved.id, body: { archived: !archived } },
      {
        onSuccess: (updated) => {
          setSaved(updated);
          outcome.done(t(archived ? "project.settings.restoredDone" : "project.settings.archivedDone"));
        },
      },
    );
  };

  const handleDelete = () => {
    if (busy) return;
    toggleArchive.reset();
    removeProject.mutate(
      { workspaceId, projectId: saved.id },
      {
        onSuccess: () => {
          outcome.done(t("project.settings.deletedDone"));
          onClose();
          void go("issues", { workspaceId });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="lg"
        title={t("project.settings.title")}
        closeLabel={common("action.close")}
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
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>

              <Field label={t("project.field.description")}>
                <Textarea
                  rows={3}
                  value={description}
                  maxLength={PROJECT_DESCRIPTION_MAX}
                  disabled={busy}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>

              <Field label={t("project.field.color")}>
                <TonePicker
                  label={t("project.field.color")}
                  value={color}
                  disabled={busy}
                  onChange={setColor}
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
            <ProjectMembersSection workspaceId={workspaceId} projectId={saved.id} />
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
                disabled={busy}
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
                  disabled={busy}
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
                  <Button variant="danger" size="sm" loading={removeProject.isPending} onClick={handleDelete}>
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

function ProjectMembersSection({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const headingId = useId();

  const membersQuery = useApiQuery("listProjectMembers", { workspaceId, projectId });
  const peopleQuery = useApiQuery("listMembers", { workspaceId });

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

  const memberBusy = addMember.isPending || updateMember.isPending || removeMember.isPending;
  const canAdd = candidates.some((person) => person.userId === selectedUserId) && !memberBusy;

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    if (!canAdd) return;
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
    if (memberBusy) return;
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
    if (memberBusy) return;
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
        <PartError
          title={t("project.members.failed")}
          error={membersQuery.error}
          onRetry={() => void membersQuery.refetch()}
        />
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

      {peopleQuery.data !== undefined &&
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
