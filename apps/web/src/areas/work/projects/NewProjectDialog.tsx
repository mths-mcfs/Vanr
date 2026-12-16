// Create a new project: name, optional description, sector (or General), color tone,
// visibility (defaulting to sector when a sector is chosen, workspace otherwise — D1)
// and default view. Navigates to the new project on success unless onCreated overrides it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Project, ProjectTone, ProjectViewType, ProjectVisibility } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  Field,
  Group,
  Input,
  Row,
  SECTOR_TONES,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { LayoutTemplate } from "lucide-react";
import { lazy, Suspense, useId, useMemo, useRef, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { isArchived } from "../../sectors/shared.ts";
import { useOutcome } from "../issues/shared.tsx";

export const PROJECT_NAME_MAX = 120;
export const PROJECT_DESCRIPTION_MAX = 4000;
export const NO_SECTOR = "__none";

export const PROJECT_VISIBILITIES = [
  "workspace",
  "sector",
  "private",
] as const satisfies readonly ProjectVisibility[];

export const PROJECT_VIEW_TYPES = [
  "list",
  "board",
  "calendar",
  "timeline",
] as const satisfies readonly ProjectViewType[];

export function TonePicker({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: ProjectTone;
  disabled?: boolean;
  onChange: (tone: ProjectTone) => void;
}) {
  const t = useMessages("work");
  return (
    <fieldset className="project-tone-picker" aria-label={label}>
      {SECTOR_TONES.map((tone) => (
        <button
          key={tone}
          type="button"
          className="project-tone-swatch"
          data-tone={tone}
          aria-label={t(`project.tone.${tone}`)}
          aria-pressed={value === tone}
          disabled={disabled}
          onClick={() => onChange(tone)}
        >
          <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
        </button>
      ))}
    </fieldset>
  );
}

const LazyTemplatesDialog = lazy(() =>
  import("./TemplatesDialog.tsx").then((module) => ({ default: module.TemplatesDialog })),
);

export type NewProjectDialogProps = {
  workspaceId: string;
  initialSectorId?: string | null;
  onClose: () => void;
  onCreated?: (project: Project) => void;
  /** Restores focus to the trigger button when closed without creating a project. */
  returnFocus?: () => void;
};

export function NewProjectDialog({
  workspaceId,
  initialSectorId = null,
  onClose,
  onCreated,
  returnFocus,
}: NewProjectDialogProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const go = useGo();
  const formId = useId();
  const createdRef = useRef(false);

  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const activeSectors = useMemo(
    () =>
      (sectorsQuery.data ?? [])
        .filter((sector) => !isArchived(sector))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [sectorsQuery.data],
  );

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sectorId, setSectorId] = useState<string | null>(initialSectorId);
  const [color, setColor] = useState<ProjectTone>("cobalt");
  const [visibility, setVisibility] = useState<ProjectVisibility>(
    initialSectorId !== null ? "sector" : "workspace",
  );
  const [visibilityTouched, setVisibilityTouched] = useState(false);
  const [defaultView, setDefaultView] = useState<ProjectViewType>("list");
  const [fromTemplate, setFromTemplate] = useState(false);

  const create = useApiMutation("createProject", {
    invalidates: () => [{ method: "listProjects", args: { workspaceId } }],
  });

  const busy = create.isPending;
  const ready = name.trim() !== "" && !busy;

  const handleSectorChange = (nextValue: string) => {
    const nextSectorId = nextValue === NO_SECTOR ? null : nextValue;
    setSectorId(nextSectorId);
    // D1: visibility tracks sector selection automatically until explicitly overridden;
    // clearing the sector always drops an invalid "sector" visibility back to "workspace".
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

  const submit = () => {
    if (!ready) return;
    const trimmedDescription = description.trim();
    create.mutate(
      {
        workspaceId,
        body: {
          name: name.trim(),
          ...(trimmedDescription !== "" && { description: trimmedDescription }),
          sectorId,
          color,
          visibility,
          defaultView,
        },
      },
      {
        onSuccess: (created) => {
          createdRef.current = true;
          outcome.done(t("project.created", { name: created.name }));
          onClose();
          if (onCreated !== undefined) onCreated(created);
          else void go("project", { workspaceId, projectId: created.id });
        },
      },
    );
  };

  if (fromTemplate) {
    return (
      <Suspense fallback={null}>
        <LazyTemplatesDialog
          workspaceId={workspaceId}
          mode={{ kind: "apply-project", initialSectorId: sectorId }}
          onClose={onClose}
          {...(returnFocus !== undefined && { returnFocus })}
        />
      </Suspense>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="md"
        title={t("project.new.title")}
        closeLabel={common("action.close")}
        {...(returnFocus !== undefined && {
          onCloseAutoFocus: (event: Event) => {
            if (createdRef.current) return;
            event.preventDefault();
            returnFocus();
          },
        })}
        footer={
          <>
            <Button
              variant="quiet"
              icon={<LayoutTemplate size={14} />}
              disabled={busy}
              onClick={() => setFromTemplate(true)}
            >
              {t("templates.useTemplate")}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!ready} loading={busy}>
              {t("project.new.submit")}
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
          <Field label={t("project.field.name")} required>
            <Input
              value={name}
              maxLength={PROJECT_NAME_MAX}
              disabled={busy}
              autoFocus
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
            <TonePicker label={t("project.field.color")} value={color} disabled={busy} onChange={setColor} />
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
