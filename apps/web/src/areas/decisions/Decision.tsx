// One item, on demand: what it is and where it came from, what it is about for its kind, the evidence, and
// the answer. An approval is approved or rejected with the hash of the effect shown; any other kind is
// answered with a note and, if the person wants, a precedent or a wiki page written in the same
// transaction. A closed item, or one the person may not answer, reads only. A 409 says the item moved
// since it was opened, with a way to reload it.

import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { Button, Callout, Chip, DecisionRailCard, ErrorState, Skeleton } from "@vanr/ui";
import { ArrowLeft } from "lucide-react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useDirectory } from "../control/cards.ts";
import { AnswerForm } from "./Answer.tsx";
import { ApprovalView } from "./Approval.tsx";
import { type Decide, reloadAfterConflict, useDecide } from "./decide.ts";
import { LinkedProposal } from "./Evidence.tsx";
import { contextShowsSummary, KindContext } from "./kinds.tsx";
import { OriginLinks } from "./links.tsx";
import { isOpen, readPayload } from "./payload.ts";
import { EffectTag, ItemTiming, SectorTag, useMayResolve, useSectors } from "./shared.tsx";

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
    <div className="page decision" aria-busy={query.isPending || undefined}>
      <BackLink workspaceId={workspaceId} />
      <h1 className="page__title">{t("item.title")}</h1>
      {query.isPending ? (
        <>
          <span className="vr-visually-hidden" role="status">
            {t("item.loading")}
          </span>
          <Skeleton shape="block" />
        </>
      ) : (
        <ErrorState
          title={isApiError(query.error) && query.error.status === 404 ? t("item.missing") : t("item.failed")}
          description={describe(query.error)}
          action={<Button onClick={() => void query.refetch()}>{t("action.retry")}</Button>}
        />
      )}
    </div>
  );
}

function BackLink({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("decisions");
  return (
    <AppLink route="decisions" params={{ workspaceId }} className="decision__back">
      <ArrowLeft size={16} aria-hidden="true" />
      {t("item.back")}
    </AppLink>
  );
}

function ItemPage({ workspaceId, item }: { workspaceId: string; item: DecisionItem }) {
  const t = useMessages("decisions");
  const sectors = useSectors(workspaceId);
  const decide = useDecide(workspaceId, item);
  const view = readPayload(item);
  const proposalId = typeof item.payload.proposalId === "string" ? item.payload.proposalId : null;

  return (
    <div className="page decision">
      <BackLink workspaceId={workspaceId} />
      <DecisionRailCard
        className="decision__card"
        data-status={item.status}
        kind={t(`kind.${item.kind}`)}
        meta={
          <>
            <SectorTag sectors={sectors} sectorId={item.sectorId} />
            <EffectTag effect={item.effect} />
            <Chip>{t(`status.${item.status}`)}</Chip>
          </>
        }
        title={<h1 className="decision__title">{item.title}</h1>}
      >
        {item.summary !== "" && !contextShowsSummary(item.kind) && (
          <p className="decision-card__summary">{item.summary}</p>
        )}
        <ItemTiming item={item} />
      </DecisionRailCard>
      <OriginLinks workspaceId={workspaceId} item={item} view={view} />
      {decide.conflict !== null && <StaleCallout workspaceId={workspaceId} item={item} decide={decide} />}
      <KindContext item={item} view={view} sectors={sectors} />
      {proposalId !== null && <LinkedProposal workspaceId={workspaceId} proposalId={proposalId} />}
      {item.kind === "action_approval" ? (
        <ApprovalView workspaceId={workspaceId} item={item} decide={decide} />
      ) : isOpen(item) ? (
        <Answerable workspaceId={workspaceId} item={item} view={view} decide={decide} />
      ) : null}
      {!isOpen(item) && <Outcome workspaceId={workspaceId} item={item} />}
    </div>
  );
}

/** Whoever may answer gets the form; anyone else reads the item. */
function Answerable({
  workspaceId,
  item,
  view,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: ReturnType<typeof readPayload>;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const may = useMayResolve(workspaceId, item);
  if (may.state === "loading")
    return (
      <p className="decision-readonly" role="status">
        {t("answer.checking")}
      </p>
    );
  if (may.state === "failed")
    return (
      <Callout
        tone="warning"
        title={t("answer.checkFailed")}
        actions={<Button onClick={may.retry}>{t("action.retry")}</Button>}
      />
    );
  if (may.state === "no") return <p className="decision-readonly">{t("answer.notYours")}</p>;
  return <AnswerForm workspaceId={workspaceId} item={item} view={view} decide={decide} />;
}

/**
 * The item moved since it was opened: nothing was written. Reloading reads again the item, the approval
 * behind it and the wiki pages an edit was drafted over, so the next attempt is made on what is there now.
 */
function StaleCallout({
  workspaceId,
  item,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const reload = () => {
    decide.clearConflict();
    for (const prefix of reloadAfterConflict(workspaceId, item))
      void queryClient.invalidateQueries({ queryKey: prefixKey(client, prefix) });
  };
  return (
    <Callout
      tone="warning"
      role="alert"
      title={t("stale.title")}
      actions={<Button onClick={reload}>{t("stale.reload")}</Button>}
    >
      {describe(decide.conflict)}
    </Callout>
  );
}

/** How a closed item ended: who, when, the answer and note, and what was written with it. */
function Outcome({ workspaceId, item }: { workspaceId: string; item: DecisionItem }) {
  const t = useMessages("decisions");
  const when = useRelativeTime();
  const directory = useDirectory(workspaceId);
  const choiceText = useChoiceText();
  const resolution = item.resolution;
  const who = item.resolvedBy === null ? null : directory.personName(item.resolvedBy);
  const closed = item.status === "pending" ? null : item.status;
  return (
    <section className="decision-section decision-outcome" aria-label={t("outcome.title")}>
      <h2 className="decision-section__title">{t("outcome.title")}</h2>
      <p className="decision-section__text">
        {closed !== null && item.resolvedAt !== null
          ? t(`outcome.by.${closed}`, { who: who ?? t("outcome.someone"), when: when(item.resolvedAt) })
          : t(`status.${item.status}`)}
      </p>
      {resolution !== null && (
        <dl className="decision-facts">
          {item.status === "resolved" && (
            <>
              <dt>{t("outcome.choice")}</dt>
              <dd>{choiceText(item, resolution.choice)}</dd>
            </>
          )}
          {resolution.note !== null && resolution.note !== "" && (
            <>
              <dt>{t("outcome.note")}</dt>
              <dd>{resolution.note}</dd>
            </>
          )}
        </dl>
      )}
      {resolution?.precedentId != null && <p className="decision-section__text">{t("outcome.precedent")}</p>}
      {resolution?.wikiPageId != null && <p className="decision-section__text">{t("outcome.wiki")}</p>}
    </section>
  );
}

/** A preset's or an approval's answer in words; anything else as the person wrote it. */
function useChoiceText(): (item: DecisionItem, choice: string) => string {
  const lookup = useLookup("decisions");
  return (item, choice) =>
    (item.kind === "action_approval" ? lookup(`outcome.approval.${choice}`) : lookup(`preset.${choice}`)) ??
    choice;
}
