import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarEvent, RecurrenceRule } from "@vanr/contract";
import {
  Button,
  Callout,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  SwitchRow,
  Textarea,
  Tile,
} from "@vanr/ui";
import { CalendarDays } from "lucide-react";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { useSettled } from "../routines/RoutineEditor.tsx";
import {
  addDays,
  browserTimezone,
  dayKey,
  describeRule,
  fromLocalInput,
  startOfDay,
  toLocalInput,
  weekdayName,
  weekdayOf,
} from "../time.ts";
import { useRuleWords } from "./EventDialog.tsx";
import { CloseButton, FreeRow, GroupDialog } from "./GroupDialog.tsx";
import { nextStarts } from "./layout.ts";

export const EVENT_TITLE_MAX = 200;
export const LOCATION_MAX = 300;
export const NOTES_MAX = 10_000;
const PHRASE_MAX = 300;
const PHRASE_PAUSE_MS = 400;

const REPEATS = ["same", "none", "daily", "weekdays", "weekly", "phrase"] as const;
type Repeats = (typeof REPEATS)[number];
const SCOPES = ["this", "following", "all"] as const;
type Scope = (typeof SCOPES)[number];

export function ruleFor(repeats: Repeats, start: Date, timezone: string): RecurrenceRule | null {
  switch (repeats) {
    case "daily":
      return { freq: "daily", timezone };
    case "weekdays":
      return { freq: "weekly", weekdays: ["MO", "TU", "WE", "TH", "FR"], timezone };
    case "weekly":
      return { freq: "weekly", weekdays: [weekdayOf(start)], timezone };
    default:
      return null;
  }
}

const wholeDays = (event: CalendarEvent) => ({
  first: event.startDate ?? dayKey(new Date(event.start)),
  last: event.endDate ?? event.startDate ?? dayKey(new Date(event.start)),
});

export function EventFormDialog({
  workspaceId,
  day,
  at,
  event,
  onClose,
  returnFocus,
}: {
  workspaceId: string;
  day?: Date;
  at?: Date;
  event?: CalendarEvent;
  onClose: () => void;
  returnFocus?: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const { locale } = useLocale();
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const words = useRuleWords();
  const opened = at ?? day ?? new Date();
  const ten = at ?? new Date(opened.getFullYear(), opened.getMonth(), opened.getDate(), 10);
  const days = event === undefined ? undefined : wholeDays(event);
  const series = event !== undefined && event.rule !== null && event.instanceStart !== null;
  const initial = {
    title: event?.title ?? "",
    location: event?.location ?? "",
    notes: event?.description ?? "",
  };
  const [title, setTitle] = useState(initial.title);
  const [allDay, setAllDay] = useState(event?.allDay ?? false);
  const [start, setStart] = useState(toLocalInput(event === undefined ? ten : new Date(event.start)));
  const [end, setEnd] = useState(
    toLocalInput(event === undefined ? new Date(ten.getTime() + 3_600_000) : new Date(event.end)),
  );
  const [firstDay, setFirstDay] = useState(days?.first ?? dayKey(opened));
  const [lastDay, setLastDay] = useState(days?.last ?? dayKey(opened));
  const initialRepeats: Repeats = event?.rule ? "same" : "none";
  const [repeats, setRepeats] = useState<Repeats>(initialRepeats);
  const [phrase, setPhrase] = useState("");
  const [location, setLocation] = useState(initial.location);
  const [notes, setNotes] = useState(initial.notes);
  const [scope, setScope] = useState<Scope>("this");
  const timezone = browserTimezone();
  const settled = useSettled(phrase.trim(), PHRASE_PAUSE_MS);
  const parsed = useApiQuery(
    "parseRoutineRule",
    { workspaceId, body: { phrase: settled, timezone } },
    { enabled: repeats === "phrase" && settled !== "" },
  );
  const refresh = () => [
    { method: "getCalendar" as const, args: { workspaceId } },
    ...(event === undefined
      ? []
      : [{ method: "listCalendarEventChanges" as const, args: { workspaceId, eventId: event.id } }]),
  ];
  const create = useApiMutation("createCalendarEvent", { invalidates: refresh });
  const update = useApiMutation("updateCalendarEvent", { invalidates: refresh });
  const saving = create.isPending || update.isPending;
  const failure = create.isError ? create.error : update.isError ? update.error : undefined;

  // Whole days run from the first day's midnight to the midnight after the last day.
  const from = allDay ? fromLocalInput(firstDay) : fromLocalInput(start);
  const lastMidnight = fromLocalInput(lastDay);
  const to = allDay
    ? lastMidnight === undefined
      ? undefined
      : addDays(startOfDay(lastMidnight), 1)
    : fromLocalInput(end);
  const backwards = from !== undefined && to !== undefined && to <= from;
  const repeatable = !(series && scope === "this");
  // The words count once the parser read these very words; until then the form waits.
  const understood =
    settled === phrase.trim() && parsed.data?.ok === true && parsed.data.rule !== null
      ? parsed.data.rule
      : undefined;
  const rule: RecurrenceRule | null | undefined = !repeatable
    ? undefined
    : repeats === "same"
      ? event === undefined
        ? null
        : undefined
      : repeats === "phrase"
        ? understood
        : from === undefined
          ? null
          : ruleFor(repeats, from, timezone);
  const waiting = repeatable && repeats === "phrase" && understood === undefined;
  // Move event to phrase start time so saved value and previews reflect the real series time.
  const phraseTime = repeatable && repeats === "phrase" && !allDay ? understood?.times?.[0] : undefined;
  // Reject phrases with multiple times because a series keeps only one start time.
  const manyTimes = repeatable && repeats === "phrase" && !allDay && (understood?.times?.length ?? 0) > 1;
  // Skip DST gap times that do not exist on the first day.
  const phraseAt =
    phraseTime === undefined ? undefined : fromLocalInput(`${start.slice(0, 10)}T${phraseTime}`);
  const skipped = phraseAt !== undefined && toLocalInput(phraseAt).slice(11) !== phraseTime;
  useEffect(() => {
    if (phraseTime === undefined || start.slice(11) === phraseTime || skipped) return;
    const was = fromLocalInput(start);
    const moved = fromLocalInput(`${start.slice(0, 10)}T${phraseTime}`);
    if (was === undefined || moved === undefined) return;
    const ends = fromLocalInput(end);
    const length = ends !== undefined && ends > was ? ends.getTime() - was.getTime() : 3_600_000;
    setStart(toLocalInput(moved));
    setEnd(toLocalInput(new Date(moved.getTime() + length)));
  }, [phraseTime, start, end, skipped]);
  const ready =
    title.trim() !== "" &&
    from !== undefined &&
    to !== undefined &&
    !backwards &&
    !waiting &&
    !manyTimes &&
    !skipped &&
    !saving;
  const phraseWrong =
    repeats === "phrase" &&
    phrase.trim() !== "" &&
    settled === phrase.trim() &&
    parsed.data !== undefined &&
    !parsed.data.ok;
  const phraseFailed = repeats === "phrase" && settled !== "" && parsed.isError && parsed.data === undefined;

  const submit = () => {
    if (!ready || from === undefined || to === undefined) return;
    const text = {
      title: title.trim(),
      location: location.trim() === "" ? null : location.trim(),
      description: notes.trim() === "" ? null : notes.trim(),
    };
    if (event === undefined) {
      create.mutate(
        {
          workspaceId,
          body: {
            ...text,
            start: from.toISOString(),
            end: to.toISOString(),
            allDay,
            timezone,
            rule: rule ?? null,
          },
        },
        {
          onSuccess: (made) => {
            outcome.done(t("cal.created", { title: made.title }));
            onClose();
          },
        },
      );
      return;
    }
    const touched = {
      ...(title !== initial.title && { title: text.title }),
      ...(location !== initial.location && { location: text.location }),
      ...(notes !== initial.notes && { description: text.description }),
    };
    const retimed =
      allDay !== event.allDay ||
      (allDay
        ? firstDay !== days?.first || lastDay !== days?.last
        : start !== toLocalInput(new Date(event.start)) || end !== toLocalInput(new Date(event.end)));
    update.mutate(
      {
        workspaceId,
        eventId: event.id,
        body: {
          ...touched,
          ...(retimed && { start: from.toISOString(), end: to.toISOString(), allDay, timezone }),
          ...(rule !== undefined && repeats !== initialRepeats && { rule }),
          ...(series
            ? { scope, ...(event.instanceStart !== null && { instanceStart: event.instanceStart }) }
            : {
                ifStart: event.start,
                ifEnd: event.end,
                ...(event.rule === null && { ifSingle: true as const }),
              }),
        },
      },
      {
        onSuccess: (saved) => {
          outcome.done(t("cal.saved", { title: saved.title }));
          onClose();
        },
      },
    );
  };

  const repeatLabel = (choice: Repeats) =>
    choice === "weekly"
      ? t("cal.repeat.weekly", { day: from === undefined ? "" : weekdayName(weekdayOf(from), locale) })
      : choice === "same"
        ? event?.rule
          ? describeRule(event.rule, words, locale)
          : ""
        : t(`cal.repeat.${choice}`);
  const choices = REPEATS.filter((choice) => choice !== "same" || event?.rule);
  const next =
    rule && from !== undefined
      ? t("cal.repeat.next", {
          dates: new Intl.ListFormat(locale).format(
            nextStarts(rule, from).map((at) =>
              new Intl.DateTimeFormat(locale, {
                weekday: "short",
                day: "numeric",
                month: "short",
                ...(!allDay && { hour: "numeric", minute: "2-digit" }),
              }).format(at),
            ),
          ),
        })
      : undefined;

  const heading = event === undefined ? t("cal.new.title") : t("cal.edit.title");
  return (
    <GroupDialog
      title={heading}
      onClose={onClose}
      size="lg"
      onCloseAutoFocus={(close) => {
        if (returnFocus === undefined) return;
        close.preventDefault();
        returnFocus();
      }}
    >
      <form
        className="work-cal-form"
        onSubmit={(submitted) => {
          submitted.preventDefault();
          submit();
        }}
      >
        <Group>
          <IdentityRow
            tile={<Tile tone="ink" icon={CalendarDays} />}
            name={heading}
            description={t("week.field.everyone")}
            trailing={<CloseButton />}
          />
          {series && (
            <FreeRow>
              <RadioGroup
                className="work-cal-scope"
                aria-label={t("cal.editWhich")}
                value={scope}
                onValueChange={(value) => setScope(SCOPES.find((each) => each === value) ?? "this")}
              >
                {SCOPES.map((each) => (
                  <Radio key={each} value={each} label={t(`cal.scope.${each}`)} />
                ))}
              </RadioGroup>
            </FreeRow>
          )}
          <FreeRow>
            <Field label={t("cal.field.title")} required>
              <Input
                value={title}
                maxLength={EVENT_TITLE_MAX}
                autoFocus
                onChange={(changed) => setTitle(changed.target.value)}
              />
            </Field>
          </FreeRow>
          <SwitchRow title={t("cal.field.allDay")} checked={allDay} onCheckedChange={setAllDay} />
          {allDay ? (
            <FreeRow>
              <div className="work-cal-form__pair">
                <Field label={t("cal.field.startDay")}>
                  <Input
                    type="date"
                    value={firstDay}
                    onChange={(changed) => setFirstDay(changed.target.value)}
                  />
                </Field>
                <Field label={t("cal.field.endDay")} {...(backwards && { error: t("cal.endBeforeStart") })}>
                  <Input
                    type="date"
                    value={lastDay}
                    onChange={(changed) => setLastDay(changed.target.value)}
                  />
                </Field>
              </div>
            </FreeRow>
          ) : (
            <FreeRow>
              <div className="work-cal-form__pair">
                <Field label={t("cal.field.start")}>
                  <Input
                    type="datetime-local"
                    value={start}
                    onChange={(changed) => setStart(changed.target.value)}
                  />
                </Field>
                <Field label={t("cal.field.end")} {...(backwards && { error: t("cal.endBeforeStart") })}>
                  <Input
                    type="datetime-local"
                    value={end}
                    onChange={(changed) => setEnd(changed.target.value)}
                  />
                </Field>
              </div>
            </FreeRow>
          )}
          {repeatable && (
            <FreeRow>
              <Field
                label={t("cal.field.repeat")}
                {...(repeats !== "phrase" && next !== undefined && { hint: next })}
              >
                <Select
                  value={repeats}
                  onValueChange={(value) => setRepeats(REPEATS.find((each) => each === value) ?? "none")}
                >
                  {choices.map((choice) => (
                    <SelectItem key={choice} value={choice}>
                      {repeatLabel(choice)}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            </FreeRow>
          )}
          {repeatable && repeats === "phrase" && (
            <FreeRow>
              <Field
                label={t("cal.field.phrase")}
                hint={next ?? t("cal.phrase.hint")}
                {...(phraseWrong && { error: t("cal.phrase.wrong") })}
                {...(manyTimes && { error: t("cal.phrase.oneTime") })}
                {...(skipped && { error: t("cal.phrase.noSuchTime", { time: phraseTime ?? "" }) })}
              >
                <Input
                  value={phrase}
                  maxLength={PHRASE_MAX}
                  onChange={(changed) => setPhrase(changed.target.value)}
                />
              </Field>
            </FreeRow>
          )}
          {phraseFailed && (
            <FreeRow>
              <Callout tone="danger" role="alert">
                {t("cal.phrase.failed")}{" "}
                <Button size="sm" variant="ghost" onClick={() => void parsed.refetch()}>
                  {common("action.retry")}
                </Button>
              </Callout>
            </FreeRow>
          )}
          <FreeRow>
            <Field label={t("cal.field.location")}>
              <Input
                value={location}
                maxLength={LOCATION_MAX}
                onChange={(changed) => setLocation(changed.target.value)}
              />
            </Field>
          </FreeRow>
          <FreeRow>
            <Field label={t("cal.field.description")}>
              <Textarea
                rows={4}
                value={notes}
                maxLength={NOTES_MAX}
                onChange={(changed) => setNotes(changed.target.value)}
              />
            </Field>
          </FreeRow>
          {failure !== undefined && (
            <FreeRow>
              <Callout tone="danger" role="alert">
                {describe(failure)}
              </Callout>
            </FreeRow>
          )}
          <GroupActions>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" disabled={!ready} loading={saving}>
              {event === undefined ? t("cal.create") : t("cal.save")}
            </Button>
          </GroupActions>
        </Group>
      </form>
    </GroupDialog>
  );
}
