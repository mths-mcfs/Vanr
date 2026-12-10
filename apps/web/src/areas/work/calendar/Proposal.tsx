// The agent's proposal of up to three times, each with a button that books that one. In the conversation the
// agent posted it to, it is a decision group: the agent's face, what it proposes and why, the times, the actions.
// Above the calendar it is one row of the proposals' group (what, when, "add to calendar") that opens to the
// reason, the other times and "dismiss". Whoever only reads it sees the times without the buttons; once someone
// picks, everyone sees which time won.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarProposal } from "@vanr/contract";
import { AgentSigil, Button, Group, GroupActions, IdentityRow, Row, Tile } from "@vanr/ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, useActors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { FreeRow } from "./GroupDialog.tsx";

/** What a proposal offers and what this person may do with it, wherever it shows. */
function useProposal(workspaceId: string, proposal: CalendarProposal, onStale?: () => void) {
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

  const pick = (index: number) => {
    setBusy(true);
    confirm.mutate({ workspaceId, proposalId: proposal.id, body: { option: index } });
  };
  const drop = () => {
    setBusy(true);
    dismiss.mutate({ workspaceId, proposalId: proposal.id });
  };
  return { busy, options, span, decides, chosen, pick, drop };
}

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
  const { busy, options, span, decides, chosen, pick, drop } = useProposal(workspaceId, proposal, onStale);
  const agent = { type: "agent" as const, id: proposal.agentId };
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
          <Button variant="quiet" disabled={busy} onClick={drop}>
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

/**
 * A pending proposal as one row above the calendar: the agent's face, what, when and "add to calendar" (several
 * times: "choose a time", which opens the row). Opened, it shows the reason, each time with its own button, and
 * "dismiss".
 */
export function ProposalRow({
  workspaceId,
  proposal,
  actors,
  onStale,
}: {
  workspaceId: string;
  proposal: CalendarProposal;
  actors: Actors;
  onStale?: () => void;
}) {
  const t = useMessages("work");
  const { busy, options, span, decides, pick, drop } = useProposal(workspaceId, proposal, onStale);
  const [open, setOpen] = useState(false);
  const agent = { type: "agent" as const, id: proposal.agentId };
  const single = options.length === 1 ? options[0] : undefined;
  return (
    <article aria-label={proposal.title} className="work-cal-proposal">
      <Row
        leading={<AgentSigil agentId={proposal.agentId} name={actors.name(agent)} size="sm" />}
        title={proposal.title}
        detail={
          // Who suggests it, in words: the face alone does not say it to everyone.
          <>
            <span>{t("prop.card", { name: actors.name(agent) })}</span>
            {" · "}
            {single === undefined ? t("prop.times", { count: options.length }) : span(single)}
          </>
        }
        trailing={
          <span className="work-cal-proposal__actions">
            {decides &&
              (single === undefined ? (
                !open && (
                  <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
                    {t("prop.chooseTime")}
                  </Button>
                )
              ) : (
                <Button size="sm" variant="primary" disabled={busy} onClick={() => pick(0)}>
                  {t("week.confirm")}
                </Button>
              ))}
            <Button
              size="sm"
              variant="ghost"
              icon={open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              aria-label={t("prop.more", { title: proposal.title })}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            />
          </span>
        }
      />
      {open && (
        <>
          {proposal.note !== null && proposal.note !== "" && (
            <Row kind="property" title={t("prop.why")} value={proposal.note} />
          )}
          {single === undefined &&
            options.map((option, index) => (
              <Row
                key={option.start}
                kind="property"
                title={span(option)}
                {...(decides && {
                  trailing: (
                    <Button
                      size="sm"
                      variant={index === 0 ? "primary" : "quiet"}
                      disabled={busy}
                      aria-label={t("prop.pick", { time: span(option) })}
                      onClick={() => pick(index)}
                    >
                      {t("prop.choose")}
                    </Button>
                  ),
                })}
              />
            ))}
          {decides ? (
            <GroupActions>
              <Button variant="quiet" disabled={busy} onClick={drop}>
                {t("week.dismiss")}
              </Button>
            </GroupActions>
          ) : (
            <FreeRow tone="muted">{t("prop.readOnly")}</FreeRow>
          )}
        </>
      )}
    </article>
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
