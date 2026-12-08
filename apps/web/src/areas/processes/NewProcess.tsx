// Making a process: in a sector the person manages, with a name, either blank or from a draft the person asked
// for in plain words. A draft is created in the sector it was drafted for. Saving opens it in the editor.
import { useApiMutation } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, Field, Input, Tabs, TabsList, TabsTrigger } from "@vanr/ui";
import { useId, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type Draft, Drafter } from "./Drafter.tsx";
import { useManagedSectors, useSectors } from "./shared.tsx";
import { blankSpec } from "./spec.ts";

export const NAME_MAX = 200;
const WAYS = ["blank", "words"] as const;
type Way = (typeof WAYS)[number];

export function NewProcessDialog({
  workspaceId,
  sectorId: preset,
  onClose,
}: {
  workspaceId: string;
  sectorId: string | undefined;
  onClose: () => void;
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
  const offered = sectors.live.filter((sector) => access.manages(sector.id));
  const id = useId();
  const [way, setWay] = useState<Way>("blank");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string | undefined>(preset);
  const sectorId = offered.some((sector) => sector.id === picked) ? picked : offered[0]?.id;
  const create = useApiMutation("createProcess", {
    invalidates: (args) => [{ method: "listProcesses", args: { workspaceId: args.workspaceId } }],
  });

  const save = (spec: unknown, description: string, fallbackName: string, into = sectorId) => {
    if (into === undefined) return;
    const title = name.trim() === "" ? fallbackName : name.trim();
    create.mutate(
      { workspaceId, body: { sectorId: into, name: title, description, spec } },
      { onSuccess: (result) => void go("process", { workspaceId, processId: result.process.id }) },
    );
  };
  const keepDraft = (draft: Draft, description: string) => {
    const title = name.trim() === "" ? draft.spec.name : name.trim();
    save({ ...draft.spec, name: title }, description, title, draft.sectorId);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("new.title")}
        description={t("new.intro")}
        closeLabel={common("action.close")}
        size="lg"
        footer={
          way === "blank" && (
            <>
              <Button onClick={onClose}>{common("action.cancel")}</Button>
              <Button
                variant="primary"
                loading={create.isPending}
                disabled={sectorId === undefined || name.trim() === ""}
                onClick={() => save(blankSpec(name.trim()), "", name.trim())}
              >
                {t("new.create")}
              </Button>
            </>
          )
        }
      >
        <div className="processes__form">
          <Field label={t("new.sector")} controlId={`${id}-sector`}>
            <select
              id={`${id}-sector`}
              className="processes__select"
              value={sectorId ?? ""}
              onChange={(event) => setPicked(event.target.value)}
            >
              {offered.map((sector) => (
                <option key={sector.id} value={sector.id}>
                  {sector.name}
                </option>
              ))}
            </select>
          </Field>
          {sectors.query.data !== undefined && access.settled && offered.length === 0 && (
            <Callout tone="warning">{t("new.noSectors")}</Callout>
          )}
          <Field label={t("new.name")} hint={way === "words" ? t("new.name.optional") : undefined}>
            <Input value={name} maxLength={NAME_MAX} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Tabs value={way} onValueChange={(value) => setWay(WAYS.find((each) => each === value) ?? "blank")}>
            <TabsList aria-label={t("new.way")}>
              {WAYS.map((each) => (
                <TabsTrigger key={each} value={each}>
                  {t(`new.way.${each}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {way === "words" && (
            <Drafter
              workspaceId={workspaceId}
              sectorId={sectorId}
              name={name}
              keepLabel={t("new.keepDraft")}
              onKeep={keepDraft}
            />
          )}
          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
