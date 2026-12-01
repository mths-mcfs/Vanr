// One occurrence of an event: when, how it repeats, where, the notes, who it is for and who added it, and its
// history (who changed what). Whoever added it, its participants and whoever sets the workspace up may change or
// delete it; in a series they pick this occurrence, it and the ones after it, or every one. An agent's change is
// undone from the history.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarEvent, CalendarEventChange } from "@vanr/contract";
import { Button, Dialog, DialogContent, Radio, RadioGroup } from "@vanr/ui";
import { useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { RichText } from "../RichText.tsx";
import { describeRule, type RuleWords } from "../time.ts";
import { EventFormDialog } from "./NewEvent.tsx";

const SCOPES = ["this", "following", "all"] as const;
type Scope = (typeof SCOPES)[number];

/** A repeating rule in the reader's words. */
export function useRuleWords(): RuleWords {
  const t = useMessages("work");
  return {
    daily: (count) => t("rule.daily", { count }),
    dailyOn: (count, days) => t("rule.dailyOn", { count, days }),
    weekdays: () => t("rule.weekdays"),
    weekly: (count, days) => t("rule.weekly", { count, days }),
    hourly: (count) => t("rule.hourly", { count }),
    minutely: (count) => t("rule.minutely", { count }),
    monthly: (count, days) => t("rule.monthly", { count, days }),
    yearly: () => t("rule.yearly"),
    at: (rule, times) => t("rule.at", { rule, times }),
  };
}

export function EventDialog({
  workspaceId,
  event,
  actors,
  onClose,
}: {
  workspaceId: string;
  event: CalendarEvent;
  actors: Actors;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const { locale } = useLocale();
  const me = useMyId();
  const configures = useConfigures(workspaceId);
  const outcome = useOutcome();
  const words = useRuleWords();
  const [scope, setScope] = useState<Scope>("this");
  const [editing, setEditing] = useState(false);
  const remove = useApiMutation("deleteCalendarEvent", {
    invalidates: () => [{ method: "getCalendar", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  const mayDelete =
    (event.createdBy.type === "person" && event.createdBy.id === me) ||
    event.participants.some((each) => each.type === "person" && each.id === me) ||
    configures;
  const series = event.rule !== null && event.instanceStart !== null;
  const when = event.allDay
    ? new Intl.DateTimeFormat(locale, { dateStyle: "full" }).formatRange(
        new Date(`${event.startDate}T12:00:00`),
        new Date(`${event.endDate ?? event.startDate}T12:00:00`),
      )
    : new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short" }).formatRange(
        new Date(event.start),
        new Date(event.end),
      );

  const confirm = () =>
    remove.mutate(
      {
        workspaceId,
        eventId: event.id,
        ...(series && {
          query: { scope, ...(event.instanceStart !== null && { instanceStart: event.instanceStart }) },
        }),
      },
      {
        onSuccess: () => {
          outcome.done(t("cal.deleted"));
          onClose();
        },
      },
    );

  if (editing) return <EventFormDialog workspaceId={workspaceId} event={event} onClose={onClose} />;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={event.title}
        closeLabel={common("action.close")}
        footer={
          mayDelete ? (
            <>
              <Button variant="secondary" onClick={() => setEditing(true)}>
                {t("cal.edit")}
              </Button>
              <Button variant="danger" loading={remove.isPending} onClick={confirm}>
                {t("cal.delete")}
              </Button>
            </>
          ) : undefined
        }
      >
        <dl className="work-facts">
          <dt>{t("cal.when")}</dt>
          <dd>{when}</dd>
          {event.rule !== null && (
            <>
              <dt>{t("cal.field.repeat")}</dt>
              <dd>{describeRule(event.rule, words, locale)}</dd>
            </>
          )}
          {event.location !== null && event.location !== "" && (
            <>
              <dt>{t("cal.field.location")}</dt>
              <dd>{event.location}</dd>
            </>
          )}
          <dt>{t("cal.participants")}</dt>
          <dd>
            {event.participants.length === 0
              ? t("cal.everyone")
              : new Intl.ListFormat(locale).format(event.participants.map((each) => actors.name(each)))}
          </dd>
        </dl>
        {event.description !== null && event.description !== "" && <RichText text={event.description} />}
        <p className="page__muted">{t("cal.createdBy", { name: actors.name(event.createdBy) })}</p>
        <History workspaceId={workspaceId} eventId={event.id} actors={actors} onUndone={onClose} />
        {mayDelete && series && (
          <RadioGroup
            className="work-scope"
            aria-label={t("cal.deleteWhich")}
            value={scope}
            onValueChange={(value) => setScope(SCOPES.find((each) => each === value) ?? "this")}
          >
            {SCOPES.map((each) => (
              <Radio key={each} value={each} label={t(`cal.scope.${each}`)} />
            ))}
          </RadioGroup>
        )}
      </DialogContent>
    </Dialog>
  );
}

function History({
  workspaceId,
  eventId,
  actors,
  onUndone,
}: {
  workspaceId: string;
  eventId: string;
  actors: Actors;
  onUndone: () => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const changes = useApiQuery("listCalendarEventChanges", { workspaceId, eventId });
  const undo = useApiMutation("undoAction", {
    invalidates: () => [
      { method: "getCalendar", args: { workspaceId } },
      { method: "listCalendarEventChanges", args: { workspaceId, eventId } },
    ],
    onSuccess: () => {
      outcome.done(t("cal.change.undoDone"));
      onUndone();
    },
    onError: (error) => outcome.failed(error),
  });
  if (changes.isPending) return <PartLoading />;
  if (changes.isError && changes.data === undefined)
    return (
      <PartError
        title={t("cal.history.failed")}
        error={changes.error}
        onRetry={() => void changes.refetch()}
      />
    );
  if (changes.data.length === 0) return null;
  const at = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const span = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const what = (change: CalendarEventChange) => {
    const before = change.before;
    const after = change.after;
    if (before === null || after === null) return null;
    const lines: string[] = [];
    if (before.title !== undefined && after.title !== undefined && before.title !== after.title)
      lines.push(t("cal.change.renamed", { from: before.title, to: after.title }));
    if (before.start !== undefined && after.start !== undefined && before.start !== after.start)
      lines.push(
        t("cal.change.moved", {
          from: span.format(new Date(before.start)),
          to: span.format(new Date(after.start)),
        }),
      );
    return lines.length === 0 ? null : lines.join(" ");
  };
  return (
    <section className="work-section" aria-label={t("cal.history")}>
      <h3 className="work-subhead">{t("cal.history")}</h3>
      <ol className="work-history">
        {changes.data.map((change) => {
          const detail = what(change);
          return (
            <li key={change.id} className="work-history__item" data-actor={change.actor.type}>
              <p>
                {t(`cal.change.${change.kind}`, { name: actors.name(change.actor) })}{" "}
                <time className="page__muted" dateTime={change.at}>
                  {at.format(new Date(change.at))}
                </time>
              </p>
              {detail !== null && <p className="page__muted">{detail}</p>}
              {change.actionId !== null &&
                (change.undone ? (
                  <span className="work-history__undone">{t("cal.change.wasUndone")}</span>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={undo.isPending}
                    onClick={() => undo.mutate({ workspaceId, actionId: change.actionId ?? "" })}
                  >
                    {t("cal.change.undo")}
                  </Button>
                ))}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
