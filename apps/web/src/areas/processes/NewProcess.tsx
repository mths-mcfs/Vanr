// Making a process, at `?new=1` of the list: in a sector the person manages, either drafted by the Principal
// Agent from plain words, the way offered first, or blank with a name. A draft is created in the sector it was
// drafted for. Saving opens the process in the editor.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import {
  Button,
  Callout,
  Field,
  Group,
  GroupActions,
  GroupLabel,
  Input,
  Screen,
  Select,
  SelectItem,
} from "@vanr/ui";
import { useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type Draft, Drafter } from "./Drafter.tsx";
import { useManagedSectors, useSectors } from "./shared.tsx";
import { blankSpec } from "./spec.ts";

export const NAME_MAX = 200;

/** The page's one level-1 heading, for screen readers and the shell: no screen shows a title. */
export function PageTitle({ children }: { children: string }) {
  return <h1 className="vr-visually-hidden">{children}</h1>;
}

export function NewProcess({
  workspaceId,
  preset,
  onCancel,
}: {
  workspaceId: string;
  /** The sector picked first, when the person may make processes in it. */
  preset: string | undefined;
  onCancel: () => void;
}) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const describe = useErrorMessage("processes");
  const go = useGo();
  const sectors = useSectors(workspaceId);
  const access = useManagedSectors(
    workspaceId,
    sectors.live.map((sector) => sector.id),
  );
  const principal = useApiQuery("getPrincipalAgent", { workspaceId });
  const offered = sectors.live.filter((sector) => access.manages(sector.id));
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string | undefined>(preset);
  const sectorId = offered.some((sector) => sector.id === picked) ? picked : offered[0]?.id;
  const create = useApiMutation("createProcess", {
    invalidates: (args) => [{ method: "listProcesses", args: { workspaceId: args.workspaceId } }],
  });
  useDocumentTitle(t("new.title"));

  const save = (spec: unknown, description: string, title: string, into = sectorId) => {
    if (into === undefined) return;
    create.mutate(
      { workspaceId, body: { sectorId: into, name: title, description, spec } },
      { onSuccess: (result) => void go("process", { workspaceId, processId: result.process.id }) },
    );
  };
  const keepDraft = (draft: Draft, description: string) => {
    const title = name.trim() === "" ? draft.spec.name : name.trim();
    save({ ...draft.spec, name: title }, description, title, draft.sectorId);
  };

  if (sectorId === undefined)
    return (
      <Screen width="narrow" className="processes-new">
        <PageTitle>{t("new.title")}</PageTitle>
        <p className="processes__note">{t("new.noSectors")}</p>
      </Screen>
    );

  const sectorName = sectors.name(sectorId);
  return (
    <Screen width="narrow" className="processes-new">
      <GroupLabel>
        {principal.data === undefined ? t("new.ask.fallback") : t("new.ask", { agent: principal.data.name })}
      </GroupLabel>
      <Drafter
        workspaceId={workspaceId}
        sectorId={sectorId}
        name={name}
        keepLabel={t("new.keepDraft")}
        onKeep={keepDraft}
        controls={
          <Select aria-label={t("new.sector")} value={sectorId} onValueChange={setPicked}>
            {offered.map((sector) => (
              <SelectItem key={sector.id} value={sector.id}>
                {sector.name}
              </SelectItem>
            ))}
          </Select>
        }
      />

      <Group label={t("new.blank")}>
        <div className="processes-new__field">
          <Field label={t("new.name")}>
            <Input value={name} maxLength={NAME_MAX} onChange={(event) => setName(event.target.value)} />
          </Field>
        </div>
        <GroupActions>
          <span className="processes-new__note">{t("new.blank.hint", { sector: sectorName })}</span>
          <Button variant="quiet" onClick={onCancel}>
            {common("action.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={create.isPending}
            disabled={name.trim() === ""}
            onClick={() => save(blankSpec(name.trim()), "", name.trim())}
          >
            {t("new.create")}
          </Button>
        </GroupActions>
      </Group>
      {create.isError && (
        <Callout tone="danger" role="alert" className="processes-new__error">
          {describe(create.error)}
        </Callout>
      )}
      {/* Last, so the label above the composer stays the first block of the column. */}
      <PageTitle>{t("new.title")}</PageTitle>
    </Screen>
  );
}
