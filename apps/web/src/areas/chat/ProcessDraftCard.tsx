// A process draft the Principal Agent wrote or changed, in place in the conversation: its name, its
// sector, whether it is new or drafted over a published version, its steps, what the dry run found, and
// the way into the process editor, where it is changed and published.
import { useApiQuery } from "@vanr/client/react";
import type { MessageMeta } from "@vanr/contract";
import { Icon, SectorBadge } from "@vanr/ui";
import { Workflow } from "lucide-react";
import { useId } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { sectorTone } from "./sector.tsx";

export type ProcessDraft = NonNullable<MessageMeta["processDraft"]>;

/** Steps named on the card; the rest are counted. */
const STEPS_SHOWN = 5;

/** An id that makes an address of its own: not blank, and not a dot segment the browser would resolve away. */
const addressable = (id: string) => id.trim() !== "" && id !== "." && id !== "..";

export function ProcessDraftCard({ workspaceId, draft }: { workspaceId: string; draft: ProcessDraft }) {
  const t = useMessages("chat");
  const title = useId();
  const sector = useApiQuery("listSectors", { workspaceId, query: {} }).data?.find(
    (each) => each.id === draft.sectorId,
  );
  const shown = draft.steps.slice(0, STEPS_SHOWN);
  const more = draft.stepCount - shown.length;
  return (
    <section className="chat-process" aria-labelledby={title}>
      <header className="chat-process__head">
        <Icon icon={Workflow} size="sm" />
        <span className="chat-process__kind">{t("processDraft.label")}</span>
        {sector !== undefined && <SectorBadge name={sector.name} tone={sectorTone(sector.id)} />}
      </header>
      <h3 className="chat-process__name" id={title}>
        {draft.name}
      </h3>
      <p className="chat-process__facts">
        <span>
          {draft.version === null
            ? t("processDraft.new")
            : t("processDraft.over", { version: draft.version })}
        </span>
        <span>{t("processDraft.steps", { count: draft.stepCount })}</span>
      </p>
      {shown.length > 0 && (
        <ol className="chat-process__steps" aria-label={t("processDraft.stepList", { name: draft.name })}>
          {shown.map((step) => (
            <li key={step.id}>{step.title}</li>
          ))}
        </ol>
      )}
      {more > 0 && <p className="chat-process__more">{t("processDraft.more", { count: more })}</p>}
      {draft.dryRunSummary != null && draft.dryRunSummary !== "" && (
        <p className="chat-process__dry">{t("processDraft.dryRun", { summary: draft.dryRunSummary })}</p>
      )}
      {addressable(draft.processId) && (
        <AppLink
          className="chat-process__open"
          route="process"
          params={{ workspaceId, processId: draft.processId }}
        >
          {t("processDraft.open")}
        </AppLink>
      )}
    </section>
  );
}
