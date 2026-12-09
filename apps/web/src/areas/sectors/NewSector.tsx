// Creating a sector, at `/sectors?new=1`: one group of fields (its name, what it is for, an optional
// monthly cap) that ends in its buttons, and under it the other way in, asking the Principal Agent to build
// one. Only an admin gets here; the new sector opens once the server made it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import { Button, Callout, Field, Group, GroupActions, Input, Screen, Textarea, useToast } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { AppLink, useGo } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { DESCRIPTION_MAX, NAME_MAX, parseBudget } from "./shared.ts";

export function NewSector({ workspaceId }: { workspaceId: string }) {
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
  useDocumentTitle(t("create.title"));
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
          void go("sector", { workspaceId, sectorId: sector.id }, { replace: true });
        },
      },
    );
  };

  return (
    <Screen width="narrow" className="sector-new">
      {/* The screen's heading, for assistive tech and the outline: the group's label is all that shows. */}
      <h1 className="vr-visually-hidden">{t("create.title")}</h1>
      <form onSubmit={submit}>
        <Group label={t("create.title")} list={false}>
          <div className="sector-new__field">
            <Field label={t("field.name")} required>
              <Input
                value={name}
                maxLength={NAME_MAX}
                // The form is the whole screen: its first field is where the person starts.
                autoFocus
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
          </div>
          <div className="sector-new__field">
            <Field label={t("field.description")} hint={t("field.description.hint")}>
              <Textarea
                value={description}
                maxLength={DESCRIPTION_MAX}
                rows={3}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
          </div>
          <div className="sector-new__field">
            <Field
              label={t("field.budget")}
              hint={t("field.budget.hint")}
              {...(!cap.ok && { error: t("field.budget.invalid") })}
            >
              <Input inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value)} />
            </Field>
          </div>
          {create.isError && (
            <div className="sector-new__field">
              <Callout tone="danger">{describe(create.error)}</Callout>
            </div>
          )}
          <GroupActions>
            <Button variant="quiet" onClick={() => void go("sectors", { workspaceId })}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" disabled={!ready} loading={create.isPending}>
              {t("create.submit")}
            </Button>
          </GroupActions>
        </Group>
      </form>
      <AskTheAgent workspaceId={workspaceId} />
    </Screen>
  );
}

/** The other way to a sector: the Principal Agent builds one from a sentence. By its name once it is known. */
function AskTheAgent({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("sectors");
  const principal = useApiQuery("getPrincipalAgent", { workspaceId });
  const agent = principal.data?.name ?? t("create.agent");
  return (
    <p className="sector-new__ask">
      {t("create.ask", { agent })}{" "}
      <AppLink className="app-link" route="principal" params={{ workspaceId }}>
        {t("create.askLink", { agent })}
      </AppLink>
    </p>
  );
}
