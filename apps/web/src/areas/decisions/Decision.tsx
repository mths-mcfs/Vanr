import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem, DecisionResolution } from "@vanr/contract";
import { Button, ErrorState, Group, IdentityRow, Row, Screen, Skeleton, Tile } from "@vanr/ui";
import { Scale } from "lucide-react";
import type { ReactNode } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useDirectory } from "../control/cards.ts";
import { AnswerGroups } from "./Answer.tsx";
import { ApprovalPage, ApprovalResult, useApproval } from "./Approval.tsx";
import { DecisionBriefCard } from "./DecisionBriefCard.tsx";
import { DecisionHead, StaleNote } from "./DecisionGroup.tsx";
import { DecisionOutcomes } from "./DecisionOutcomes.tsx";
import { useDecide } from "./decide.ts";
import { LinkedProposal } from "./Evidence.tsx";
import { KindEvidence } from "./kinds.tsx";
import { isOpen, readPayload } from "./payload.ts";
import { type Processes, useProcesses, useSectors } from "./shared.tsx";

export function DecisionScreen() {
  const { workspaceId, decisionId } = useRouteParams("decision");
  return (
    <DecisionView key={`${workspaceId}/${decisionId}`} workspaceId={workspaceId} decisionId={decisionId} />
  );
}

function DecisionView({ workspaceId, decisionId }: { workspaceId: string; decisionId: string }) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const query = useApiQuery("getDecision", { workspaceId, decisionId });
  useDocumentTitle(query.data?.title ?? t("item.title"));
  if (query.data !== undefined) return <ItemPage workspaceId={workspaceId} item={query.data} />;
  return (
    <Screen width="narrow" className="decision-page" aria-busy={query.isPending || undefined}>
      <Group>
        <IdentityRow tile={<Tile tone="ink" icon={Scale} />} name={t("item.title")} nameAs="h1" />
      </Group>
      {query.isPending ? (
        <>
          <span className="vr-visually-hidden" role="status">
            {t("item.loading")}
          </span>
          <Skeleton shape="block" className="decisions-skeleton" />
        </>
      ) : (
        <ErrorState
          title={isApiError(query.error) && query.error.status === 404 ? t("item.missing") : t("item.failed")}
          description={describe(query.error)}
          action={<Button onClick={() => void query.refetch()}>{t("action.retry")}</Button>}
        />
      )}
    </Screen>
  );
}

function ItemPage({ workspaceId, item }: { workspaceId: string; item: DecisionItem }) {
  const sectors = useSectors(workspaceId);
  const processes = useProcesses(workspaceId);
  const decide = useDecide(workspaceId, item);
  const approval = useApproval(workspaceId, item);
  const view = readPayload(item);
  const proposalId = typeof item.payload.proposalId === "string" ? item.payload.proposalId : null;

  return (
    <Screen width="narrow" className="decision-page">
      <Group>
        <DecisionHead
          workspaceId={workspaceId}
          item={item}
          approval={approval.data}
          sectors={sectors}
          processes={processes}
          onPage
        />
        {decide.conflict !== null && <StaleNote workspaceId={workspaceId} item={item} decide={decide} />}
      </Group>
      <DecisionBriefCard workspaceId={workspaceId} item={item} />
      <KindEvidence view={view} sectors={sectors} />
      {proposalId !== null && <LinkedProposal workspaceId={workspaceId} proposalId={proposalId} />}
      {item.kind === "action_approval" ? (
        <ApprovalPage workspaceId={workspaceId} item={item} approval={approval} decide={decide} />
      ) : (
        isOpen(item) && <AnswerGroups workspaceId={workspaceId} item={item} view={view} decide={decide} />
      )}
      {!isOpen(item) && (
        <Outcome
          workspaceId={workspaceId}
          item={item}
          processes={processes}
          result={approval.data?.status === "approved" ? <ApprovalResult approval={approval.data} /> : null}
        />
      )}
    </Screen>
  );
}

function Outcome({
  workspaceId,
  item,
  processes,
  result,
}: {
  workspaceId: string;
  item: DecisionItem;
  processes: Processes;
  result: ReactNode;
}) {
  const t = useMessages("decisions");
  const when = useRelativeTime();
  const directory = useDirectory(workspaceId);
  const choiceText = useChoiceText();
  const outcomesQuery = useApiQuery(
    "getDecisionOutcomes",
    { workspaceId, decisionId: item.id },
    { retry: false },
  );
  const outcomes = outcomesQuery.data ?? [];
  const resolution = item.resolution;
  const who = item.resolvedBy === null ? null : directory.personName(item.resolvedBy);
  const closed = item.status === "pending" ? null : item.status;
  return (
    <Group label={t("outcome.title")} list={false}>
      <p className="decision-note">
        {closed !== null && item.resolvedAt !== null
          ? t(`outcome.by.${closed}`, { who: who ?? t("outcome.someone"), when: when(item.resolvedAt) })
          : t(`status.${item.status}`)}
      </p>
      {resolution !== null && item.status === "resolved" && (
        <Row
          kind="property"
          className="decision-fact"
          title={t("outcome.choice")}
          value={choiceText(item, resolution.choice)}
        />
      )}
      {resolution !== null && resolution.note !== null && resolution.note !== "" && (
        <Row
          kind="property"
          className="decision-fact"
          title={t("outcome.note")}
          value={<span className="decision-fact__value">{resolution.note}</span>}
        />
      )}
      {resolution?.precedentId != null && <p className="decision-note">{t("outcome.precedent")}</p>}
      {resolution?.wikiPageId != null && <p className="decision-note">{t("outcome.wiki")}</p>}
      <DecisionOutcomes workspaceId={workspaceId} item={item} processes={processes} outcomes={outcomes} />
      {resolution !== null && <DeskOutcome resolution={resolution} />}
      {result}
    </Group>
  );
}

function DeskOutcome({ resolution }: { resolution: DecisionResolution }) {
  const t = useMessages("decisions");
  const actions = resolution.deskActions;
  if (actions == null) return null;
  const reply = actions.replyCustomer?.text;
  const knowledge =
    actions.knowledgeAction === "faq_external"
      ? resolution.wikiPromotion === "failed"
        ? t("outcome.desk.wiki.failed")
        : t(`outcome.desk.faq.${resolution.wikiPromotion ?? "draft"}`)
      : actions.knowledgeAction === "base_record"
        ? actions.baseRecord?.summary || t("outcome.desk.base")
        : actions.knowledgeAction === "policy"
          ? t("outcome.desk.policy")
          : null;
  const facts = [
    { title: t("outcome.desk.reply"), value: reply },
    {
      title:
        actions.knowledgeAction === "base_record" ? t("outcome.desk.baseTitle") : t("outcome.desk.knowledge"),
      value: knowledge,
    },
    {
      title: t("outcome.desk.resume"),
      value: actions.resumeAi === true ? t("outcome.desk.resume.on") : null,
    },
  ];
  return facts.map(
    ({ title, value }) =>
      value && (
        <Row
          key={title}
          kind="property"
          className="decision-fact"
          title={title}
          value={<span className="decision-fact__value">{value}</span>}
        />
      ),
  );
}

function useChoiceText(): (item: DecisionItem, choice: string) => string {
  const lookup = useLookup("decisions");
  return (item, choice) =>
    (item.kind === "action_approval" ? lookup(`outcome.approval.${choice}`) : lookup(`preset.${choice}`)) ??
    choice;
}
