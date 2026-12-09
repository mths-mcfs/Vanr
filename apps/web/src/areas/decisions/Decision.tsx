// One item, on demand: the same head as in the queue (identity, evidence, why it stopped), then what the head
// can only hint at as groups of their own (an approval's exact effect and the run's evidence, the sectors at
// a debate, every page a promotion conflicts with), then the answer. An approval is approved or refused with
// the hash of the effect shown; any other kind is answered with a note and, if the person wants, a precedent
// or a wiki page written in the same transaction. A closed item reads only, with its outcome. A 409 says the
// item moved since it was opened, with a way to reload it.
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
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
import { DecisionHead, StaleNote } from "./DecisionGroup.tsx";
import { useDecide } from "./decide.ts";
import { LinkedProposal } from "./Evidence.tsx";
import { KindEvidence } from "./kinds.tsx";
import { isOpen, readPayload } from "./payload.ts";
import { useProcesses, useSectors } from "./shared.tsx";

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
  // Until the item arrives (or when it can't), the page still says what it is.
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
          result={approval.data?.status === "approved" ? <ApprovalResult approval={approval.data} /> : null}
        />
      )}
    </Screen>
  );
}

/** How a closed item ended: who, when, the answer and note, what was written with it, and how the action ran. */
function Outcome({
  workspaceId,
  item,
  result,
}: {
  workspaceId: string;
  item: DecisionItem;
  /** How an approved action ran. */
  result: ReactNode;
}) {
  const t = useMessages("decisions");
  const when = useRelativeTime();
  const directory = useDirectory(workspaceId);
  const choiceText = useChoiceText();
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
      {result}
    </Group>
  );
}

/** A preset's or an approval's answer in words; anything else as the person wrote it. */
function useChoiceText(): (item: DecisionItem, choice: string) => string {
  const lookup = useLookup("decisions");
  return (item, choice) =>
    (item.kind === "action_approval" ? lookup(`outcome.approval.${choice}`) : lookup(`preset.${choice}`)) ??
    choice;
}
