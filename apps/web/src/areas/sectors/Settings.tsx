// A sector's settings: its name and what it is for (its lead or an admin), its monthly cap (an admin),
// and, for an admin, archiving or deleting it. Only a sector with no history can be deleted; the server
// answers 409 `sector.has_history` for any other, and the person is offered to archive it instead. An
// archived sector takes no change, so it shows none of this.
import { isApiError } from "@vanr/client";
import { useApiMutation } from "@vanr/client/react";
import type { SectorPatch } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, Field, Input, Surface, Textarea, useToast } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type SectorTabProps, sectorChanged } from "./access.ts";
import { DESCRIPTION_MAX, isArchived, NAME_MAX, parseBudget } from "./shared.ts";

export function SectorSettings(props: SectorTabProps) {
  const { access, sector } = props;
  if (!access.manage || isArchived(sector)) return null;
  return (
    <>
      <SettingsForm {...props} />
      {access.admin && <DangerZone {...props} />}
    </>
  );
}

/** What the person typed and not saved yet; a field left out shows the sector as the server has it. */
type Draft = { name?: string; description?: string; budget?: string };

const budgetText = (usd: number | null) => (usd === null ? "" : String(usd));

function SettingsForm({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  // A change from elsewhere (a pause, another person's rename) shows in the fields not being edited and
  // never wipes what is being typed.
  const [draft, setDraft] = useState<Draft>({});
  const name = draft.name ?? sector.name;
  const description = draft.description ?? sector.description;
  const budget = draft.budget ?? budgetText(sector.budgetPerMonthUsd);
  const edit = (field: keyof Draft) => (value: string) => setDraft((was) => ({ ...was, [field]: value }));
  const update = useApiMutation("updateSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const cap = parseBudget(budget);
  const patch: SectorPatch = {
    ...(name.trim() !== sector.name && { name: name.trim() }),
    ...(description.trim() !== sector.description && { description: description.trim() }),
    ...(access.admin && cap.ok && cap.value !== sector.budgetPerMonthUsd && { budgetPerMonthUsd: cap.value }),
  };
  const ready = name.trim() !== "" && cap.ok && Object.keys(patch).length > 0 && !update.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    update.mutate(
      { workspaceId, sectorId: sector.id, body: patch },
      {
        onSuccess: () => {
          setDraft({});
          toast.push({ tone: "success", title: t("settings.saved") });
        },
      },
    );
  };
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("settings.title")}>
      <h2 className="sector-block__title">{t("settings.title")}</h2>
      <form className="sector-form" onSubmit={submit}>
        <Field label={t("field.name")} required>
          <Input value={name} maxLength={NAME_MAX} onChange={(event) => edit("name")(event.target.value)} />
        </Field>
        <Field label={t("field.description")}>
          <Textarea
            value={description}
            maxLength={DESCRIPTION_MAX}
            rows={3}
            onChange={(event) => edit("description")(event.target.value)}
          />
        </Field>
        {access.admin && (
          <Field
            label={t("field.budget")}
            hint={t("field.budget.hint")}
            {...(!cap.ok && { error: t("field.budget.invalid") })}
          >
            <Input
              inputMode="decimal"
              value={budget}
              onChange={(event) => edit("budget")(event.target.value)}
            />
          </Field>
        )}
        {update.isError && <Callout tone="danger">{describe(update.error)}</Callout>}
        <div className="sector-form__actions">
          <Button variant="primary" type="submit" disabled={!ready} loading={update.isPending}>
            {t("settings.save")}
          </Button>
        </div>
      </form>
    </Surface>
  );
}

function DangerZone({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  const go = useGo();
  const [asking, setAsking] = useState<"archive" | "delete" | null>(null);
  const [hasHistory, setHasHistory] = useState(false);
  const archive = useApiMutation("archiveSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const remove = useApiMutation("deleteSector", {
    invalidates: () => [{ method: "listSectors", args: { workspaceId } }],
  });
  const doArchive = () =>
    archive.mutate(
      { workspaceId, sectorId: sector.id },
      {
        onSettled: () => setAsking(null),
        onSuccess: () => toast.push({ tone: "success", title: t("archive.done", { name: sector.name }) }),
      },
    );
  const doDelete = () =>
    remove.mutate(
      { workspaceId, sectorId: sector.id },
      {
        onSettled: () => setAsking(null),
        onSuccess: () => {
          toast.push({ tone: "success", title: t("delete.done", { name: sector.name }) });
          void go("sectors", { workspaceId });
        },
        onError: (error) => {
          if (isApiError(error) && error.status === 409 && error.rawCode === "sector.has_history")
            setHasHistory(true);
        },
      },
    );
  const failure = archive.error ?? (hasHistory ? null : remove.error);

  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("danger.title")}>
      <h2 className="sector-block__title">{t("danger.title")}</h2>
      <p className="sector-block__intro">{t("danger.intro")}</p>
      {hasHistory && (
        <Callout
          tone="warning"
          title={t("delete.hasHistory.title")}
          actions={
            <Button onClick={() => setAsking("archive")} loading={archive.isPending}>
              {t("archive.action")}
            </Button>
          }
        >
          {t("delete.hasHistory.body")}
        </Callout>
      )}
      {failure !== null && <Callout tone="danger">{describe(failure)}</Callout>}
      <div className="sector-form__actions">
        <Button onClick={() => setAsking("archive")}>{t("archive.action")}</Button>
        <Button variant="danger" onClick={() => setAsking("delete")} disabled={hasHistory}>
          {t("delete.action")}
        </Button>
      </div>
      <ConfirmDialog
        open={asking === "archive"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("archive.title", { name: sector.name })}
        description={t("archive.body")}
        confirmLabel={t("archive.action")}
        cancelLabel={common("action.cancel")}
        confirming={archive.isPending}
        onConfirm={doArchive}
      />
      <ConfirmDialog
        open={asking === "delete"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("delete.title", { name: sector.name })}
        description={t("delete.body")}
        confirmLabel={t("delete.action")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={remove.isPending}
        onConfirm={doDelete}
      />
    </Surface>
  );
}
