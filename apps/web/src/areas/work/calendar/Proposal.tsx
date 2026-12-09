// The agent's proposal, as a decision group: the agent's face, what it proposes and why, then up to three times,
// each with a button that books that one. The same group sits above the calendar and in the conversation the
// agent posted it to. Whoever only reads the conversation sees the times without the buttons; once someone picks,
// everyone sees which time won.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarProposal } from "@vanr/contract";
import { AgentSigil, Button, Group, GroupActions, IdentityRow, Row, Tile } from "@vanr/ui";
import { useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, useActors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { FreeRow } from "./GroupDialog.tsx";

export function ProposalCard({
  workspaceId,
  proposal,
  actors,
  onStale,
}: {
  workspaceId: string;
  proposal: CalendarProposal;
  actors: Actors;
  /** A proposal answered elsewhere (409): whoever shows it reads again. */
  onStale?: () => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const me = useMyId();
  const outcome = useOutcome();
  // Pending is kept per card: a mutation's own state follows only its latest call.
  const [busy, setBusy] = useState(false);
  const refresh = () => [
    { method: "getCalendar" as const, args: { workspaceId } },
    { method: "getCalendarProposal" as const, args: { workspaceId, proposalId: proposal.id } },
  ];
  const failed = (error: unknown) => {
    outcome.failed(error);
    if (isApiError(error) && error.status === 409) onStale?.();
  };
  const confirm = useApiMutation("confirmCalendarProposal", {
    invalidates: refresh,
    onSuccess: () => outcome.done(t("prop.picked", { title: proposal.title })),
    onError: failed,
    onSettled: () => setBusy(false),
  });
  const dismiss = useApiMutation("dismissCalendarProposal", {
    invalidates: refresh,
    onSuccess: () => outcome.done(t("week.dismissed")),
    onError: failed,
    onSettled: () => setBusy(false),
  });
  const when = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const span = (option: { start: string; end: string }) =>
    when.formatRange(new Date(option.start), new Date(option.end));
  const options =
    proposal.options.length > 0 ? proposal.options : [{ start: proposal.start, end: proposal.end }];
  const invited = proposal.participants.some((each) => each.type === "person" && each.id === me);
  // As the server decides: who it is for, or an admin who reads it (the card is only shown to its readers).
  const configures = useConfigures(workspaceId);
  const decides = invited || configures;
  // One confirmed before options existed has no `chosen`: its own time is the one booked.
  const chosen = (proposal.chosen === null ? undefined : options[proposal.chosen]) ?? options[0];

  const agent = { type: "agent" as const, id: proposal.agentId };
  const pick = (index: number) => {
    setBusy(true);
    confirm.mutate({ workspaceId, proposalId: proposal.id, body: { option: index } });
  };
  const pending = proposal.status === "pending";
  return (
    <Group role="article" aria-label={proposal.title} className="work-cal-proposal">
      <IdentityRow
        tile={
          <Tile>
            <AgentSigil agentId={proposal.agentId} name={actors.name(agent)} />
          </Tile>
        }
        name={proposal.title}
        nameAs="h3"
        description={t("prop.card", { name: actors.name(agent) })}
        {...(!pending && {
          value:
            proposal.status === "confirmed" && chosen !== undefined
              ? t("prop.state.confirmed", { time: span(chosen) })
              : t("prop.state.dismissed"),
        })}
      />
      {proposal.note !== null && proposal.note !== "" && (
        <Row kind="property" title={t("prop.why")} value={proposal.note} />
      )}
      {pending &&
        (decides && options.length > 1
          ? options.map((option, index) => (
              <Row
                key={option.start}
                kind="property"
                title={span(option)}
                trailing={
                  <Button
                    size="sm"
                    variant={index === 0 ? "primary" : "quiet"}
                    disabled={busy}
                    aria-label={t("prop.pick", { time: span(option) })}
                    onClick={() => pick(index)}
                  >
                    {t("prop.choose")}
                  </Button>
                }
              />
            ))
          : options.map((option) =>
              options.length === 1 ? (
                <Row key={option.start} kind="property" title={t("cal.when")} value={span(option)} />
              ) : (
                <Row key={option.start} kind="property" title={span(option)} />
              ),
            ))}
      {pending && !decides && <FreeRow tone="muted">{t("prop.readOnly")}</FreeRow>}
      {pending && decides && (
        <GroupActions>
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              dismiss.mutate({ workspaceId, proposalId: proposal.id });
            }}
          >
            {t("week.dismiss")}
          </Button>
          {options.length === 1 && (
            <Button variant="primary" disabled={busy} onClick={() => pick(0)}>
              {t("week.confirm")}
            </Button>
          )}
        </GroupActions>
      )}
    </Group>
  );
}

/** The card in a conversation: read by its id, so whoever reads the conversation sees its latest state. */
export function ChatCalendarProposal({
  workspaceId,
  proposalId,
}: {
  workspaceId: string;
  proposalId: string;
}) {
  const t = useMessages("work");
  const actors = useActors(workspaceId);
  const proposal = useApiQuery("getCalendarProposal", { workspaceId, proposalId });
  if (proposal.isPending) return <PartLoading />;
  if (proposal.isError && proposal.data === undefined)
    return (
      <PartError title={t("prop.failed")} error={proposal.error} onRetry={() => void proposal.refetch()} />
    );
  return (
    <ProposalCard
      workspaceId={workspaceId}
      proposal={proposal.data}
      actors={actors}
      onStale={() => void proposal.refetch()}
    />
  );
}
