// One item, on demand: what it is and where it came from, what it is about for its kind, the evidence, and
// the answer. An approval is approved or rejected with the hash of the effect shown; any other kind is
// answered with a note and, if the person wants, a precedent or a wiki page written in the same
// transaction. A closed item, or one the person may not answer, reads only. A 409 says the item moved
// since it was opened, with a way to reload it.
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { Button, Callout, Chip, DecisionRailCard } from "@vanr/ui";
import { ArrowLeft } from "lucide-react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useDirectory } from "../control/cards.ts";
import { AnswerForm } from "./Answer.tsx";
import { ApprovalView } from "./Approval.tsx";
import { type Decide, useDecide } from "./decide.ts";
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
  const query = useApiQuery("getDecision", { workspaceId, decisionId });
  useDocumentTitle(query.data?.title ?? t("item.title"));
  if (query.isPending) return <ScreenLoading />;
  if (query.data === undefined)
    return (
      <ScreenError
        title={isApiError(query.error) && query.error.status === 404 ? t("item.missing") : t("item.failed")}
        error={query.error}
        onRetry={() => void query.refetch()}
        namespace="decisions"
      />
    );
  return <ItemPage workspaceId={workspaceId} item={query.data} reload={() => query.refetch()} />;
}

function ItemPage({
  workspaceId,
  item,
  reload,
}: {
  workspaceId: string;
  item: DecisionItem;
  reload: () => Promise<unknown>;
}) {
  const t = useMessages("decisions");
  const sectors = useSectors(workspaceId);
  const decide = useDecide(workspaceId, item);
  const view = readPayload(item);
  const proposalId = typeof item.payload.proposalId === "string" ? item.payload.proposalId : null;

  return (
    <div className="page decision">
      <AppLink route="decisions" params={{ workspaceId }} className="decision__back">
        <ArrowLeft size={16} aria-hidden="true" />
        {t("item.back")}
      </AppLink>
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
      {decide.conflict !== null && <StaleCallout decide={decide} reload={reload} />}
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
  if (!may) return <p className="decision-readonly">{t("answer.notYours")}</p>;
  return <AnswerForm workspaceId={workspaceId} item={item} view={view} decide={decide} />;
}

/** The item moved since it was opened: nothing was written, and reloading shows it as it is now. */
function StaleCallout({ decide, reload }: { decide: Decide; reload: () => Promise<unknown> }) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  return (
    <Callout
      tone="warning"
      role="alert"
      title={t("stale.title")}
      actions={
        <Button
          onClick={() => {
            decide.clearConflict();
            void reload();
          }}
        >
          {t("stale.reload")}
        </Button>
      }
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
