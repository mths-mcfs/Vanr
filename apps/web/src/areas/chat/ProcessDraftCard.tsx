import { useApiQuery } from "@vanr/client/react";
import type { MessageMeta } from "@vanr/contract";
import { Group, IdentityRow, Row, Tile } from "@vanr/ui";
import { Workflow } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { sectorTone } from "./sector.tsx";

export type ProcessDraft = NonNullable<MessageMeta["processDraft"]>;

const STEPS_SHOWN = 5;

const addressable = (id: string) => id.trim() !== "" && id !== "." && id !== "..";

export function ProcessDraftCard({ workspaceId, draft }: { workspaceId: string; draft: ProcessDraft }) {
  const t = useMessages("chat");
  const sector = useApiQuery("listSectors", { workspaceId, query: {} }).data?.find(
    (each) => each.id === draft.sectorId,
  );
  const shown = draft.steps.slice(0, STEPS_SHOWN);
  const more = draft.stepCount - shown.length;
  const state =
    draft.version === null ? t("processDraft.new") : t("processDraft.over", { version: draft.version });
  return (
    <section className="chat-process" aria-label={draft.name}>
      <Group>
        <IdentityRow
          tile={<Tile tone={sector === undefined ? "ink" : sectorTone(sector.id)} icon={Workflow} />}
          name={draft.name}
          nameAs="h3"
          description={sector === undefined ? state : `${sector.name} · ${state}`}
          value={t("processDraft.steps", { count: draft.stepCount })}
          link={
            addressable(draft.processId) ? (
              <AppLink
                route="process"
                params={{ workspaceId, processId: draft.processId }}
                aria-label={t("processDraft.open", { name: draft.name })}
              />
            ) : undefined
          }
        />
        {shown.map((step, index) => (
          <Row
            key={step.id}
            kind="property"
            leading={<span className="chat-process__n">{index + 1}</span>}
            title={step.title}
          />
        ))}
        {more > 0 && (
          <Row
            kind="property"
            title={<span className="chat-process__quiet">{t("processDraft.more", { count: more })}</span>}
          />
        )}
        {draft.dryRunSummary != null && draft.dryRunSummary !== "" && (
          <Row kind="property" title={t("processDraft.dryRun", { summary: draft.dryRunSummary })} />
        )}
      </Group>
    </section>
  );
}
