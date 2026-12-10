// The calendar people share with the Principal Agent: a day by the hour, a week of day columns, a month, or a
// two-week agenda, switched by one compact control beside previous, today and next. Each day lists events, busy
// time from the person's other calendars, issues due, routine runs and the agent's open sessions; a marker says
// who does an entry (a sector's tone, or the agent's face). The agent's proposals wait above as decisions. In the
// day view an empty hour opens a new event at that hour. An event moves to another day, or in the day view to
// another hour, by dragging it (with an Undo); its dialog sets the exact time and keeps its history. Connecting
// other calendars is a sub-view with its own address. The calendar is read on opening, on every change pushed to
// the page, and every minute.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarEvent, CalendarRange, CalendarRoutineRun } from "@vanr/contract";
import {
  Button,
  Group,
  GroupLabel,
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Row,
  Screen,
  useToast,
} from "@vanr/ui";
import { CalendarPlus, ChevronDown, ChevronLeft, ChevronRight, Ellipsis, Plus, Repeat } from "lucide-react";
import { type DragEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { type Actors, useActors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { addDays, dayKey } from "../time.ts";
import { ConnectView } from "./Connect.tsx";
import { DayEntry, EntryMark, markOf, type SectorOf, useSectorOf } from "./Entry.tsx";
import { EventDialog } from "./EventDialog.tsx";
import {
  type Day,
  dayParts,
  draggable,
  type Entry,
  hoursOf,
  movedTo,
  rangeOf,
  stepOf,
  VIEWS,
  type View,
} from "./layout.ts";
import { EventFormDialog } from "./NewEvent.tsx";
import { ProposalRow } from "./Proposal.tsx";
import { RunDialog } from "./RunDialog.tsx";

/** How often the calendar is read again, for the proposals and routine times that have no event of their own. */
const CALENDAR_REFRESH_MS = 60_000;
/** Lines a month's cell shows before "more". */
const CELL_LINES = 3;

/** `connect=1` opens the sub-view that connects other calendars; `google` is the mark Google's consent sends back. */
const SEARCH = z.object({
  connect: z.literal("1").optional(),
  google: z.enum(["connected", "denied", "failed"]).optional(),
});
const NO_SEARCH: z.infer<typeof SEARCH> = {};

export function CalendarScreen() {
  const { workspaceId } = useRouteParams("calendar");
  return <CalendarView key={workspaceId} workspaceId={workspaceId} />;
}

function CalendarView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const { locale } = useLocale();
  const clock = useClock();
  const go = useGo();
  const actors = useActors(workspaceId);
  const { connect } = useSearch(SEARCH, NO_SEARCH);
  const [view, setView] = useState<View>("week");
  const [anchor, setAnchor] = useState(() => new Date(clock.now()));
  const [creating, setCreating] = useState<{ day: Date; at?: Date } | null>(null);
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  const [run, setRun] = useState<CalendarRoutineRun | null>(null);
  // The button that opened the new-event form gets the focus back when it closes.
  const opener = useRef<HTMLElement | null>(null);
  const create = (day: Date, at?: Date) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCreating(at === undefined ? { day } : { day, at });
  };
  useDocumentTitle(shell("route.calendar"));
  useGoogleReturn(workspaceId);

  const { from, to, days } = rangeOf(view, anchor);
  const range = useApiQuery(
    "getCalendar",
    { workspaceId, query: { from: from.toISOString(), to: to.toISOString() } },
    { refetchInterval: CALENDAR_REFRESH_MS, placeholderData: (previous) => previous },
  );
  const sectorOf = useSectorOf(workspaceId, range.data?.routines ?? []);
  const move = useMove(workspaceId);

  if (connect !== undefined) return <ConnectView workspaceId={workspaceId} />;

  const short = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
  const shortWithYear = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
  const title =
    view === "month"
      ? new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(anchor)
      : view === "day"
        ? new Intl.DateTimeFormat(locale, { dateStyle: "full" }).format(from)
        : t("week.range", { from: short.format(from), to: shortWithYear.format(addDays(to, -1)) });

  const bar = (
    <div className="work-cal__bar">
      <div className="work-cal__nav">
        <Button
          variant="ghost"
          icon={<ChevronLeft size={16} />}
          aria-label={t(`cal.previous.${view}`)}
          onClick={() => setAnchor(stepOf(view, anchor, -1))}
        />
        <Button variant="quiet" onClick={() => setAnchor(new Date(clock.now()))}>
          {t("cal.today")}
        </Button>
        <Button
          variant="ghost"
          icon={<ChevronRight size={16} />}
          aria-label={t(`cal.next.${view}`)}
          onClick={() => setAnchor(stepOf(view, anchor, 1))}
        />
        <p className="work-cal__range" aria-live="polite">
          {title}
        </p>
      </div>
      <div className="work-cal__actions">
        <ViewMenu value={view} onChange={setView} />
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" icon={<Ellipsis size={16} />} aria-label={t("cal.moreActions")} />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem
              icon={<CalendarPlus size={16} />}
              onSelect={() => void go("calendar", { workspaceId }, { search: { connect: "1" } })}
            >
              {t("cal.connect")}
            </MenuItem>
          </MenuContent>
        </Menu>
        <Button variant="primary" icon={<Plus size={16} />} onClick={() => create(new Date(clock.now()))}>
          {t("week.new")}
        </Button>
      </div>
    </div>
  );

  let body: ReactNode;
  if (range.isPending) body = <PartLoading />;
  else if (range.isError && range.data === undefined) {
    body = <PartError title={t("week.failed")} error={range.error} onRetry={() => void range.refetch()} />;
  } else {
    const parts = dayParts(range.data, days);
    const nothing = [...parts.values()].every((day) => day.length === 0);
    const props = {
      workspaceId,
      days,
      parts,
      sectorOf,
      today: dayKey(new Date(clock.now())),
      onOpen: setOpen,
      onRun: setRun,
      onCreate: create,
      onMove: move,
    };
    body = (
      <>
        <Proposals
          workspaceId={workspaceId}
          range={range.data}
          actors={actors}
          onStale={() => void range.refetch()}
        />
        {nothing && <p className="work-cal__empty">{t("cal.empty")}</p>}
        {view === "day" ? (
          <DayView {...props} />
        ) : view === "week" ? (
          <Week {...props} />
        ) : view === "month" ? (
          <Month
            {...props}
            month={anchor.getMonth()}
            onDay={(day) => {
              setAnchor(day);
              setView("day");
            }}
          />
        ) : (
          <Agenda {...props} />
        )}
        <OnEvent workspaceId={workspaceId} range={range.data} />
      </>
    );
  }

  return (
    <Screen width="full" className="work-cal">
      <h1 className="vr-visually-hidden">{shell("route.calendar")}</h1>
      {bar}
      {body}
      {creating !== null && (
        <EventFormDialog
          workspaceId={workspaceId}
          day={creating.day}
          {...(creating.at !== undefined && { at: creating.at })}
          onClose={() => setCreating(null)}
          returnFocus={() => opener.current?.focus()}
        />
      )}
      {open !== null && (
        <EventDialog workspaceId={workspaceId} event={open} actors={actors} onClose={() => setOpen(null)} />
      )}
      {run !== null && (
        <RunDialog
          workspaceId={workspaceId}
          run={run}
          sectorOf={sectorOf}
          actors={actors}
          onClose={() => setRun(null)}
        />
      )}
    </Screen>
  );
}

/** The views of the calendar, in one menu button that shows the open one. */
function ViewMenu({ value, onChange }: { value: View; onChange: (next: View) => void }) {
  const t = useMessages("work");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="quiet" aria-label={t("cal.viewIs", { view: t(`cal.view.${value}`) })}>
          {t(`cal.view.${value}`)}
          <ChevronDown size={14} aria-hidden="true" className="work-cal__caret" />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" aria-label={t("cal.view")}>
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(VIEWS.find((each) => each === next) ?? value)}
        >
          {VIEWS.map((option) => (
            <MenuRadioItem key={option} value={option}>
              {t(`cal.view.${option}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** Back from Google's consent screen: say how it went once, and drop the mark from the address. */
function useGoogleReturn(workspaceId: string) {
  const t = useMessages("work");
  const toast = useToast();
  const go = useGo();
  const { google } = useSearch(SEARCH, NO_SEARCH);
  useEffect(() => {
    if (google === undefined) return;
    toast.push({ tone: google === "connected" ? "success" : "danger", title: t(`google.back.${google}`) });
    void go("calendar", { workspaceId }, { replace: true });
  }, [google, go, t, toast, workspaceId]);
}

/** Moving an occurrence to another day or hour, with an Undo that puts it back. */
function useMove(workspaceId: string) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const toast = useToast();
  const outcome = useOutcome();
  const update = useApiMutation("updateCalendarEvent", {
    invalidates: () => [{ method: "getCalendar", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  return (event: CalendarEvent, day: Date, hour?: number) => {
    const to = movedTo(event, day, hour);
    if (to.start === event.start) return;
    const back = { start: event.start, end: event.end };
    update.mutate(
      // Only while it is still single and where this screen shows it: a move someone made meanwhile stays, and one
      // that became a series meanwhile isn't moved whole.
      {
        workspaceId,
        eventId: event.id,
        body: { ...to, ifStart: event.start, ifEnd: event.end, ifSingle: true },
      },
      {
        onSuccess: () =>
          toast.push({
            tone: "success",
            title: t("cal.moved", {
              title: event.title,
              day: new Intl.DateTimeFormat(locale, {
                weekday: "long",
                day: "numeric",
                month: "long",
                ...(hour !== undefined && { hour: "2-digit", minute: "2-digit" }),
              }).format(new Date(to.start)),
            }),
            action: {
              label: t("cal.undo"),
              altText: t("cal.undoMove"),
              onAction: () =>
                update.mutate(
                  // Only while it is still where this move put it: a later move by someone else stays.
                  {
                    workspaceId,
                    eventId: event.id,
                    body: { ...back, ifStart: to.start, ifEnd: to.end, ifSingle: true },
                  },
                  { onSuccess: () => outcome.done(t("cal.movedBack", { title: event.title })) },
                ),
            },
          }),
      },
    );
  };
}

interface ViewProps {
  workspaceId: string;
  days: Date[];
  parts: Map<string, Day>;
  sectorOf: SectorOf;
  today: string;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  /** A new event on a day, or at an hour of it. */
  onCreate: (day: Date, at?: Date) => void;
  onMove: (event: CalendarEvent, day: Date, hour?: number) => void;
}

type Drag = {
  can: (event: CalendarEvent) => boolean;
  start: (event: CalendarEvent) => void;
  end: () => void;
};

/** Whether the person may move this event: who added it, who takes part, or whoever sets the workspace up. */
function useMayEdit(workspaceId: string) {
  const me = useMyId();
  const configures = useConfigures(workspaceId);
  return (event: CalendarEvent) =>
    configures ||
    (event.createdBy.type === "person" && event.createdBy.id === me) ||
    event.participants.some((each) => each.type === "person" && each.id === me);
}

/** What is being dragged and where it would land: the same moves in every view, for whoever may change it. */
function useDrag<Over>(workspaceId: string) {
  const mayEdit = useMayEdit(workspaceId);
  const dragged = useRef<CalendarEvent | null>(null);
  const [over, setOver] = useState<Over | null>(null);
  const drag: Drag = {
    can: (event) => draggable(event) && mayEdit(event),
    start: (event) => {
      dragged.current = event;
    },
    end: () => {
      dragged.current = null;
      setOver(null);
    },
  };
  /** The handlers of a place an event lands on. */
  const target = (place: Over, land: (event: CalendarEvent) => void) => ({
    onDragOver: (event: DragEvent) => {
      if (dragged.current === null) return;
      event.preventDefault();
      setOver(place);
    },
    onDragLeave: () => setOver((now) => (now === place ? null : now)),
    onDrop: (event: DragEvent) => {
      event.preventDefault();
      setOver(null);
      const moving = dragged.current;
      dragged.current = null;
      if (moving !== null) land(moving);
    },
  });
  return { drag, over, target };
}

function Week({ workspaceId, days, parts, sectorOf, today, onOpen, onRun, onCreate, onMove }: ViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const { drag, over, target } = useDrag<string>(workspaceId);
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  return (
    <div className="work-cal-week">
      {days.map((day) => {
        const key = dayKey(day);
        const label = dayName.format(day);
        return (
          <section
            key={key}
            className="work-cal-col"
            data-today={key === today || undefined}
            data-drop={over === key || undefined}
            aria-label={label}
            aria-current={key === today ? "date" : undefined}
            {...target(key, (event) => onMove(event, day))}
          >
            <header className="work-cal-col__head">
              <span className="work-cal-col__weekday" aria-hidden="true">
                {weekday.format(day)}
              </span>
              <span className="work-cal-date" aria-hidden="true">
                {day.getDate()}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="work-cal-add"
                icon={<Plus size={14} />}
                aria-label={t("week.addOn", { day: label })}
                onClick={() => onCreate(day)}
              />
            </header>
            <Entries
              workspaceId={workspaceId}
              entries={parts.get(key) ?? []}
              sectorOf={sectorOf}
              onOpen={onOpen}
              onRun={onRun}
              drag={drag}
            />
          </section>
        );
      })}
    </div>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** One day by the hour: an event dropped on an hour starts on it, keeping its length. */
function DayView({ workspaceId, days, parts, sectorOf, today, onOpen, onRun, onCreate, onMove }: ViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const { drag, over, target } = useDrag<number>(workspaceId);
  const day = days[0] ?? new Date();
  const key = dayKey(day);
  const label = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(
    day,
  );
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  const { whole, hours } = hoursOf(parts.get(key) ?? []);
  return (
    <section
      className="work-cal-dayview"
      aria-label={label}
      data-today={key === today || undefined}
      aria-current={key === today ? "date" : undefined}
    >
      {whole.length > 0 && (
        <div className="work-cal-dayview__head">
          <Entries
            workspaceId={workspaceId}
            entries={whole}
            sectorOf={sectorOf}
            onOpen={onOpen}
            onRun={onRun}
          />
        </div>
      )}
      <div className="work-cal-hours">
        {HOURS.map((hour) => {
          const slot = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
          const at = time.format(slot);
          return (
            // biome-ignore lint/a11y/useSemanticElements: an hour is a drop target, not a form's fieldset.
            <div
              key={hour}
              role="group"
              aria-label={at}
              className="work-cal-hour"
              data-drop={over === hour || undefined}
              {...target(hour, (event) => onMove(event, day, hour))}
            >
              <button
                type="button"
                className="work-cal-hour__time"
                aria-label={t("cal.addAt", { time: at })}
                onClick={() => onCreate(day, slot)}
              >
                {at}
              </button>
              <Entries
                workspaceId={workspaceId}
                entries={hours.get(hour) ?? []}
                sectorOf={sectorOf}
                onOpen={onOpen}
                onRun={onRun}
                drag={drag}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Entries({
  workspaceId,
  entries,
  sectorOf,
  onOpen,
  onRun,
  drag,
  compact = false,
}: {
  workspaceId: string;
  entries: Entry[];
  sectorOf: SectorOf;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  drag?: Drag;
  compact?: boolean;
}) {
  if (entries.length === 0) return null;
  return (
    <ul className="work-cal-entries">
      {entries.map((entry) => (
        <li key={entry.key}>
          <DayEntry
            workspaceId={workspaceId}
            entry={entry}
            sectorOf={sectorOf}
            onOpen={onOpen}
            onRun={onRun}
            compact={compact}
            {...(drag !== undefined && { drag })}
          />
        </li>
      ))}
    </ul>
  );
}

function Month({
  workspaceId,
  days,
  parts,
  sectorOf,
  today,
  month,
  onOpen,
  onRun,
  onDay,
}: ViewProps & { month: number; onDay: (day: Date) => void }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  return (
    <div className="work-cal-month">
      {days.slice(0, 7).map((day) => (
        <span key={`head:${dayKey(day)}`} className="work-cal-month__weekday" aria-hidden="true">
          {weekday.format(day)}
        </span>
      ))}
      {days.map((day) => {
        const key = dayKey(day);
        const all = parts.get(key) ?? [];
        return (
          <section
            key={key}
            className="work-cal-cell"
            data-today={key === today || undefined}
            data-outside={day.getMonth() !== month || undefined}
            aria-label={dayName.format(day)}
            aria-current={key === today ? "date" : undefined}
          >
            <button type="button" className="work-cal-date" onClick={() => onDay(day)}>
              {day.getDate()}
            </button>
            <Entries
              workspaceId={workspaceId}
              entries={all.slice(0, CELL_LINES)}
              sectorOf={sectorOf}
              onOpen={onOpen}
              onRun={onRun}
              compact
            />
            {all.length > 0 && <span className="work-cal-cell__dot" aria-hidden="true" />}
            {all.length > CELL_LINES && (
              <button type="button" className="work-cal-cell__more" onClick={() => onDay(day)}>
                {t("cal.more", { count: all.length - CELL_LINES })}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** Two weeks as a list: each day with something in it is a group of rows under its name. */
function Agenda({ workspaceId, days, parts, sectorOf, today, onOpen, onRun }: ViewProps) {
  const { locale } = useLocale();
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
  const filled = days.filter((day) => (parts.get(dayKey(day)) ?? []).length > 0);
  return (
    <div className="work-cal-agenda">
      {filled.map((day) => {
        const key = dayKey(day);
        const label = dayName.format(day);
        return (
          <section key={key} aria-label={label} data-today={key === today || undefined}>
            <GroupLabel>{label}</GroupLabel>
            <Group list>
              {(parts.get(key) ?? []).map((entry) => (
                <AgendaRow
                  key={entry.key}
                  workspaceId={workspaceId}
                  entry={entry}
                  sectorOf={sectorOf}
                  onOpen={onOpen}
                  onRun={onRun}
                />
              ))}
            </Group>
          </section>
        );
      })}
    </div>
  );
}

/** One entry of the agenda as a row: what it is, and its time on the right. */
function AgendaRow({
  workspaceId,
  entry,
  sectorOf,
  onOpen,
  onRun,
}: {
  workspaceId: string;
  entry: Entry;
  sectorOf: SectorOf;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const actors = useActors(workspaceId);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  const leading =
    markOf(entry, sectorOf) === null ? undefined : (
      <EntryMark workspaceId={workspaceId} entry={entry} sectorOf={sectorOf} />
    );
  switch (entry.kind) {
    case "due": {
      const { due } = entry;
      const agent = due.delegate?.type === "agent" ? due.delegate.id : undefined;
      return (
        <Row
          {...(leading !== undefined && { leading })}
          title={
            agent === undefined
              ? t("week.dueOn", { number: due.number, title: due.title })
              : t("cal.dueBy", {
                  number: due.number,
                  title: due.title,
                  agent: actors.name({ type: "agent", id: agent }),
                })
          }
          link={<AppLink route="issue" params={{ workspaceId, issueSeq: String(due.number) }} />}
        />
      );
    }
    case "busy":
      return <Row kind="property" title={t("cal.busy")} value={time.formatRange(entry.at, entry.end)} />;
    case "run": {
      const { run } = entry;
      const skipped = run.skipped === true;
      return (
        <Row
          className={skipped ? "work-cal-row--skipped" : undefined}
          {...(leading !== undefined && { leading })}
          title={skipped ? t("cal.runSkipped", { name: run.name }) : t("week.routineAt", { name: run.name })}
          value={time.format(entry.at)}
          onClick={() => onRun(run)}
        />
      );
    }
    case "session": {
      const { session } = entry;
      const state = session.state;
      return (
        <Row
          {...(leading !== undefined && { leading })}
          title={t("cal.session", {
            agent: actors.name({ type: "agent", id: session.agentId }),
            number: session.number,
            title: session.title,
          })}
          {...((state === "active" || state === "pending" || state === "awaiting_input") && {
            value: t(`cal.session.${state}`),
          })}
          link={<AppLink route="issue" params={{ workspaceId, issueSeq: String(session.number) }} />}
        />
      );
    }
    case "event": {
      const { event } = entry;
      return (
        <Row
          {...(leading !== undefined && { leading })}
          title={event.title}
          value={
            <>
              {event.rule !== null && <Repeat size={14} aria-hidden="true" />}
              {entry.allDay ? t("week.allDay") : time.format(entry.at)}
            </>
          }
          onClick={() => onOpen(event)}
        />
      );
    }
  }
}

/** The routines with no time: they run when an email, a workspace event or a webhook call comes. */
function OnEvent({ workspaceId, range }: { workspaceId: string; range: CalendarRange }) {
  const t = useMessages("work");
  const actors = useActors(workspaceId);
  if (range.eventRoutines.length === 0) return null;
  return (
    <div className="work-cal-onevent">
      <Group label={t("cal.onEvent")}>
        {range.eventRoutines.map((each) => (
          <Row
            key={`${each.routineId}:${each.kind}`}
            kind="property"
            title={t(`cal.onEvent.${each.kind}`, { name: each.name })}
            {...(each.agentId !== null && {
              value: actors.name({ type: "agent", id: each.agentId }),
            })}
          />
        ))}
      </Group>
    </div>
  );
}

function Proposals({
  workspaceId,
  range,
  actors,
  onStale,
}: {
  workspaceId: string;
  range: CalendarRange;
  actors: Actors;
  onStale: () => void;
}) {
  const t = useMessages("work");
  const pending = range.proposals.filter((proposal) => proposal.status === "pending");
  if (pending.length === 0) return null;
  return (
    <Group label={t("week.proposals")} list={false} className="work-cal-proposals">
      {pending.map((proposal) => (
        <ProposalRow
          key={proposal.id}
          workspaceId={workspaceId}
          proposal={proposal}
          actors={actors}
          onStale={onStale}
        />
      ))}
    </Group>
  );
}
