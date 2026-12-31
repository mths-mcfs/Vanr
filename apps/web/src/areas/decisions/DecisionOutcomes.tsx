import type { DecisionItem, DecisionOutcomeRecord } from "@vanr/contract";
import { Row } from "@vanr/ui";
import type { ReactElement } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import type { Processes } from "./shared.tsx";

const PROCESS_DETAIL = /^([^\s(]+)(?:\s*\(([\s\S]+)\))?$/;

function parseProcessDetail(detail: string | null): { processId: string | null; error: string | null } {
  if (detail === null) return { processId: null, error: null };
  const trimmed = detail.trim();
  if (trimmed === "") return { processId: null, error: null };
  const match = trimmed.match(PROCESS_DETAIL);
  if (!match) return { processId: null, error: trimmed };
  return { processId: match[1] ?? null, error: match[2]?.trim() || null };
}

function outcomeLink(
  workspaceId: string,
  item: Pick<DecisionItem, "payload">,
  outcome: DecisionOutcomeRecord,
): ReactElement | undefined {
  if (outcome.targetId === null || outcome.targetId === "") return undefined;
  switch (outcome.targetKind) {
    case "wiki_page":
      return <AppLink route="wikiPage" params={{ workspaceId, pageId: outcome.targetId }} />;
    case "desk_conversation":
      return <AppLink route="deskConversation" params={{ workspaceId, conversationId: outcome.targetId }} />;
    case "process_run": {
      const parsed = parseProcessDetail(outcome.detail);
      const processId =
        parsed.processId ??
        (typeof item.payload.processId === "string" && item.payload.processId !== ""
          ? item.payload.processId
          : null);
      return processId !== null ? (
        <AppLink route="processRun" params={{ workspaceId, processId, runId: outcome.targetId }} />
      ) : (
        <AppLink route="processes" params={{ workspaceId }} />
      );
    }
    default:
      return undefined;
  }
}

export function DecisionOutcomes({
  workspaceId,
  item,
  processes,
  outcomes,
}: {
  workspaceId: string;
  item: DecisionItem;
  processes: Processes;
  outcomes: readonly DecisionOutcomeRecord[];
}) {
  const t = useMessages("decisions");
  const lookup = useLookup("decisions");
  if (outcomes.length === 0) return null;

  const formatDetail = (outcome: DecisionOutcomeRecord): string | undefined => {
    if (outcome.effectKind === "wiki_write") {
      if (outcome.targetId === null && outcome.detail === null) return t("outcome.wiki.hidden");
      return outcome.detail ?? undefined;
    }
    if (outcome.effectKind === "precedent_write") {
      if (outcome.targetId === null && outcome.detail === null) {
        return outcome.status === "failed" ? t("outcome.precedent.missing") : t("outcome.precedent.hidden");
      }
      return outcome.detail ?? undefined;
    }
    if (outcome.effectKind === "desk_reply" || outcome.effectKind === "desk_resume") {
      if (outcome.targetId === null && outcome.detail === null) return t("outcome.desk.hidden");
      if (outcome.detail === null && outcome.status === "pending") {
        return outcome.effectKind === "desk_resume"
          ? t("outcome.desk.resume_pending")
          : t("outcome.desk.pending");
      }
      if (outcome.detail !== null) {
        return lookup(`outcome.desk.${outcome.detail}`) ?? outcome.detail;
      }
      return undefined;
    }
    if (outcome.effectKind === "process_resume") {
      const parsed = parseProcessDetail(outcome.detail);
      const name = processes.byId(parsed.processId) ?? parsed.processId;
      if (name !== null && parsed.error !== null) return `${name}: ${parsed.error}`;
      return name ?? parsed.error ?? undefined;
    }
    return outcome.detail ?? undefined;
  };

  return (
    <div className="decision-outcomes">
      {outcomes.map((outcome) => {
        const title = lookup(`outcome.effect.${outcome.effectKind}`) ?? outcome.effectKind;
        const detail = formatDetail(outcome);
        const link = outcomeLink(workspaceId, item, outcome);
        return (
          <Row
            key={outcome.id}
            className="decision-outcome"
            title={title}
            {...(detail !== undefined && { detail })}
            value={
              <span className="decision-outcome__status" data-status={outcome.status}>
                {t(`outcome.status.${outcome.status}`)}
              </span>
            }
            {...(link !== undefined && { link })}
          />
        );
      })}
    </div>
  );
}
