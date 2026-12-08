// Creating a sector: its name, what it is for and an optional monthly cap. Only an admin gets here;
// the new sector opens once the server made it.
import { useApiMutation } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, Field, Input, Textarea, useToast } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { DESCRIPTION_MAX, NAME_MAX, parseBudget } from "./shared.ts";

export function NewSectorDialog({
  workspaceId,
  onClose,
  returnFocus,
}: {
  workspaceId: string;
  onClose: () => void;
  /** Where the focus goes when the dialog closes: the button that opened it. */
  returnFocus: () => void;
}) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  const go = useGo();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [budget, setBudget] = useState("");
  const create = useApiMutation("createSector", {
    invalidates: () => [{ method: "listSectors", args: { workspaceId } }],
  });
  const cap = parseBudget(budget);
  const ready = name.trim() !== "" && cap.ok && !create.isPending;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    create.mutate(
      {
        workspaceId,
        body: { name: name.trim(), description: description.trim(), budgetPerMonthUsd: cap.value },
      },
      {
        onSuccess: (sector) => {
          toast.push({ tone: "success", title: t("create.done", { name: sector.name }) });
          onClose();
          void go("sector", { workspaceId, sectorId: sector.id });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("create.title")}
        description={t("create.intro")}
        closeLabel={common("action.close")}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="sector-new"
              disabled={!ready}
              loading={create.isPending}
            >
              {t("create.submit")}
            </Button>
          </>
        }
      >
        <form id="sector-new" className="sector-form" onSubmit={submit}>
          <Field label={t("field.name")} required>
            <Input value={name} maxLength={NAME_MAX} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t("field.description")} hint={t("field.description.hint")}>
            <Textarea
              value={description}
              maxLength={DESCRIPTION_MAX}
              rows={3}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          <Field
            label={t("field.budget")}
            hint={t("field.budget.hint")}
            {...(!cap.ok && { error: t("field.budget.invalid") })}
          >
            <Input inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value)} />
          </Field>
          {create.isError && <Callout tone="danger">{describe(create.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
