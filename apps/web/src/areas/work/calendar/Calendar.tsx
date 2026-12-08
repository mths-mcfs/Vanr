// The calendar shared by people and their agents: a day by the hour, a week of day columns, a month, or a
// two-week agenda. Each
// day shows people's things first (events, busy time from their other calendars, due issues) and then, under an
// "Agents" rule, one lane per agent in its own color, what the agents will do: routine runs with their cost and
// "skip this run", open sessions, the issues an agent carries. The agents' proposals wait above. In the day view an
// empty hour opens a new event at that hour. An event moves to another day, or in the day view to another hour, by
// dragging it (with an Undo); its dialog sets the exact time and keeps its history. The calendar is read on opening, on every
// change pushed to the page, and every minute.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CalendarEvent, CalendarRange, CalendarRoutineRun } from "@vanr/contract";
import { type AgentLook, Button, normalizeLook, useToast } from "@vanr/ui";
import { CalendarPlus, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { type Actors, useActors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { addDays, dayKey, startOfDay } from "../time.ts";
import { ConnectDialog } from "./Connect.tsx";
import { DayEntry, type Tones } from "./Entry.tsx";
import { EventDialog } from "./EventDialog.tsx";
import {
  type Day,
  dayParts,
  draggable,
  type Entry,
  hoursOf,
  lanesOf,
  movedTo,
  rangeOf,
  stepOf,
  VIEWS,
  type View,
  WHO,
  type Who,
} from "./layout.ts";
import { EventFormDialog } from "./NewEvent.tsx";
import { ProposalCard } from "./Proposal.tsx";
import { RunDialog } from "./RunDialog.tsx";

/** How often the calendar is read again, for the proposals and routine times that have no event of their own. */
const CALENDAR_REFRESH_MS = 60_000;
/** Lines a month's cell shows before "more". */
const CELL_LINES = 3;

const BACK = z.object({ google: z.enum(["connected", "denied", "failed"]).optional() });

export function CalendarScreen() {
  const { workspaceId } = useRouteParams("calendar");
  return <CalendarView key={workspaceId} workspaceId={workspaceId} />;
}

function CalendarView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const { locale } = useLocale();
  const clock = useClock();
  const actors = useActors(workspaceId);
  const tones = useTones(workspaceId);
  const [view, setView] = useState<View>("week");
  const [who, setWho] = useState<Who>("all");
  const [anchor, setAnchor] = useState(() => new Date(clock.now()));
  const [creating, setCreating] = useState<{ day: Date; at?: Date } | null>(null);
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  const [run, setRun] = useState<CalendarRoutineRun | null>(null);
  const [connecting, setConnecting] = useState(false);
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
  const move = useMove(workspaceId);

  const short = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
  const shortWithYear = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
  const title =
    view === "month"
      ? new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(anchor)
      : view === "day"
        ? new Intl.DateTimeFormat(locale, { dateStyle: "full" }).format(from)
        : t("week.range", { from: short.format(from), to: shortWithYear.format(addDays(to, -1)) });

  const header = (
    <header className="work__head work-cal__head">
      <div>
        <h1 className="page__title">{shell("route.calendar")}</h1>
        <p className="page__muted" aria-live="polite">
          {title}
        </p>
      </div>
      <div className="work-cal__nav">
        <Button
          variant="ghost"
          icon={<ChevronLeft size={16} />}
          aria-label={t(`cal.previous.${view}`)}
          onClick={() => setAnchor(stepOf(view, anchor, -1))}
        />
        <Button onClick={() => setAnchor(new Date(clock.now()))}>{t("cal.today")}</Button>
        <Button
          variant="ghost"
          icon={<ChevronRight size={16} />}
          aria-label={t(`cal.next.${view}`)}
          onClick={() => setAnchor(stepOf(view, anchor, 1))}
        />
        <Button icon={<CalendarPlus size={16} />} onClick={() => setConnecting(true)}>
          {t("cal.connect")}
        </Button>
        <Button variant="primary" icon={<Plus size={16} />} onClick={() => create(new Date(clock.now()))}>
          {t("week.new")}
        </Button>
      </div>
    </header>
  );

  const toolbar = (
    <div className="work-cal__bar">
      <Choice
        label={t("cal.view")}
        options={VIEWS}
        value={view}
        onChange={setView}
        name={(v) => t(`cal.view.${v}`)}
      />
      <Choice
        label={t("cal.who")}
        options={WHO}
        value={who}
        onChange={setWho}
        name={(w) => t(`cal.who.${w}`)}
      />
    </div>
  );

  let body: ReactNode;
  if (range.isPending) body = <PartLoading />;
  else if (range.isError && range.data === undefined) {
    body = <PartError title={t("week.failed")} error={range.error} onRetry={() => void range.refetch()} />;
  } else {
    const parts = dayParts(range.data, days, who);
    const nothing = [...parts.values()].every((day) => day.people.length + day.agents.length === 0);
    const props = {
      workspaceId,
      days,
      parts,
      tones,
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
        {who !== "people" && <OnEvent range={range.data} tones={tones} />}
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
      </>
    );
  }

  return (
    <div className="page page--wide work">
      {header}
      {toolbar}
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
        <RunDialog workspaceId={workspaceId} run={run} actors={actors} onClose={() => setRun(null)} />
      )}
      {connecting && <ConnectDialog workspaceId={workspaceId} onClose={() => setConnecting(false)} />}
    </div>
  );
}

/** A row of pressed/unpressed buttons: one choice among a few, each always visible. */
function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
  name,
}: {
  label: string;
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
  name: (option: T) => string;
}) {
  return (
    <fieldset className="work-choice" aria-label={label}>
      {options.map((option) => (
        <button
          key={option}
          type="button"
          className="work-choice__option"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
        >
          {name(option)}
        </button>
      ))}
    </fieldset>
  );
}

/** The calendar's tone for each tile color: the tiles of one hue share it. */
const TONES: Record<AgentLook["color"], string> = {
  lavanda: "violet",
  violeta: "violet",
  rosa: "rose",
  coral: "clay",
  ambar: "amber",
  lima: "moss",
  menta: "teal",
  ceu: "cobalt",
  pessego: "clay",
  neve: "ink",
  noite: "ink",
};

/** Each agent's color, as its face has it. */
function useTones(workspaceId: string): Tones {
  const agents = useApiQuery("listAgents", { workspaceId });
  return useMemo(() => {
    const byId = new Map(
      (agents.data ?? []).map((agent) => [agent.id, TONES[normalizeLook(agent.appearance).color]]),
    );
    return (agentId) => (agentId === null ? undefined : byId.get(agentId));
  }, [agents.data]);
}

/** Back from Google's consent screen: say how it went once, and drop the mark from the address. */
function useGoogleReturn(workspaceId: string) {
  const t = useMessages("work");
  const toast = useToast();
  const go = useGo();
  const { google } = useSearch(BACK, {});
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
  tones: Tones;
  today: string;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  /** A new event on a day, or at an hour of it. */
  onCreate: (day: Date, at?: Date) => void;
  onMove: (event: CalendarEvent, day: Date, hour?: number) => void;
}

/** Whether the person may move this event: who added it, who takes part, or whoever sets the workspace up. */
function useMayEdit(workspaceId: string) {
  const me = useMyId();
  const configures = useConfigures(workspaceId);
  return (event: CalendarEvent) =>
    configures ||
    (event.createdBy.type === "person" && event.createdBy.id === me) ||
    event.participants.some((each) => each.type === "person" && each.id === me);
}

function Week({ workspaceId, days, parts, tones, today, onOpen, onRun, onCreate, onMove }: ViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const mayEdit = useMayEdit(workspaceId);
  const dragged = useRef<CalendarEvent | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  // The same moves in both parts: an event an agent made moves too, for whoever may change it.
  const drag = {
    can: (event: CalendarEvent) => draggable(event) && mayEdit(event),
    start: (event: CalendarEvent) => {
      dragged.current = event;
    },
    end: () => {
      dragged.current = null;
      setOver(null);
    },
  };
  return (
    <div className="work-week">
      {days.map((day) => {
        const key = dayKey(day);
        const label = dayName.format(day);
        const { people, agents } = parts.get(key) ?? { people: [], agents: [] };
        return (
          <section
            key={key}
            className="work-day"
            data-today={key === today || undefined}
            data-drop={over === key || undefined}
            aria-label={label}
            aria-current={key === today ? "date" : undefined}
            onDragOver={(event) => {
              if (dragged.current === null) return;
              event.preventDefault();
              setOver(key);
            }}
            onDragLeave={() => setOver((now) => (now === key ? null : now))}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              const moving = dragged.current;
              dragged.current = null;
              if (moving !== null) onMove(moving, day);
            }}
          >
            <header className="work-day__head">
              <h2 className="work-day__name">
                <span className="work-day__weekday">{weekday.format(day)}</span>
                <span className="work-day__date">{day.getDate()}</span>
              </h2>
              {key === today && <span className="work-day__today">{t("week.todayMark")}</span>}
              <Button
                variant="ghost"
                size="sm"
                icon={<Plus size={14} />}
                aria-label={t("week.addOn", { day: label })}
                onClick={() => onCreate(day)}
              />
            </header>
            <Entries
              workspaceId={workspaceId}
              entries={people}
              tones={tones}
              onOpen={onOpen}
              onRun={onRun}
              drag={drag}
            />
            <AgentLanes
              workspaceId={workspaceId}
              entries={agents}
              tones={tones}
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
function DayView({ workspaceId, days, parts, tones, today, onOpen, onRun, onCreate, onMove }: ViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const mayEdit = useMayEdit(workspaceId);
  const dragged = useRef<CalendarEvent | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const day = days[0] ?? new Date();
  const key = dayKey(day);
  const label = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(
    day,
  );
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  const { people, agents } = parts.get(key) ?? { people: [], agents: [] };
  // People's things by the hour; the agents' in their lanes below.
  const { whole, hours } = hoursOf({ people, agents: [] });
  const drag = {
    can: (event: CalendarEvent) => draggable(event) && mayEdit(event),
    start: (event: CalendarEvent) => {
      dragged.current = event;
    },
    end: () => {
      dragged.current = null;
      setOver(null);
    },
  };
  return (
    <section
      className="work-dayview"
      aria-label={label}
      data-today={key === today || undefined}
      aria-current={key === today ? "date" : undefined}
    >
      <header className="work-day__head">
        <Button
          variant="ghost"
          size="sm"
          icon={<Plus size={14} />}
          aria-label={t("week.addOn", { day: label })}
          onClick={() => onCreate(day)}
        />
      </header>
      <Entries workspaceId={workspaceId} entries={whole} tones={tones} onOpen={onOpen} onRun={onRun} />
      <div className="work-dayview__hours">
        {HOURS.map((hour) => {
          const slot = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
          const at = time.format(slot);
          return (
            // biome-ignore lint/a11y/useSemanticElements: an hour is a drop target, not a form's fieldset.
            <div
              key={hour}
              role="group"
              aria-label={at}
              className="work-dayview__hour"
              data-drop={over === hour || undefined}
              onDragOver={(event) => {
                if (dragged.current === null) return;
                event.preventDefault();
                setOver(hour);
              }}
              onDragLeave={() => setOver((now) => (now === hour ? null : now))}
              onDrop={(event) => {
                event.preventDefault();
                setOver(null);
                const moving = dragged.current;
                dragged.current = null;
                if (moving !== null) onMove(moving, day, hour);
              }}
            >
              <button
                type="button"
                className="work-dayview__time"
                aria-label={t("cal.addAt", { time: at })}
                onClick={() => onCreate(day, slot)}
              >
                {at}
              </button>
              <Entries
                workspaceId={workspaceId}
                entries={hours.get(hour) ?? []}
                tones={tones}
                onOpen={onOpen}
                onRun={onRun}
                drag={drag}
              />
            </div>
          );
        })}
      </div>
      <AgentLanes
        workspaceId={workspaceId}
        entries={agents}
        tones={tones}
        onOpen={onOpen}
        onRun={onRun}
        drag={drag}
      />
    </section>
  );
}

/** The agents' part of a day: one lane per agent, under its name and in its color. */
function AgentLanes({
  workspaceId,
  entries,
  tones,
  onOpen,
  onRun,
  drag,
}: {
  workspaceId: string;
  entries: Entry[];
  tones: Tones;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  drag?: { can: (event: CalendarEvent) => boolean; start: (event: CalendarEvent) => void; end: () => void };
}) {
  const t = useMessages("work");
  const actors = useActors(workspaceId);
  if (entries.length === 0) return null;
  return (
    <div className="work-day__agents">
      <h3 className="work-day__rule">{t("cal.agents")}</h3>
      {lanesOf(entries).map((lane) => {
        const name = lane.doer === null ? "" : actors.name(lane.doer);
        return (
          <section
            key={lane.key}
            className="work-doer"
            aria-label={name}
            data-tone={lane.doer?.type === "agent" ? tones(lane.doer.id) : undefined}
          >
            <h4 className="work-doer__name">{name}</h4>
            <Entries
              workspaceId={workspaceId}
              entries={lane.entries}
              tones={tones}
              onOpen={onOpen}
              onRun={onRun}
              {...(drag !== undefined && { drag })}
            />
          </section>
        );
      })}
    </div>
  );
}

function Entries({
  workspaceId,
  entries,
  tones,
  onOpen,
  onRun,
  drag,
}: {
  workspaceId: string;
  entries: Entry[];
  tones: Tones;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  drag?: { can: (event: CalendarEvent) => boolean; start: (event: CalendarEvent) => void; end: () => void };
}) {
  if (entries.length === 0) return null;
  return (
    <ul className="work-day__entries">
      {entries.map((entry) => (
        <li key={entry.key}>
          <DayEntry
            workspaceId={workspaceId}
            entry={entry}
            tones={tones}
            onOpen={onOpen}
            onRun={onRun}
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
  tones,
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
    <div className="work-month">
      {days.slice(0, 7).map((day) => (
        <span key={`head:${dayKey(day)}`} className="work-month__weekday" aria-hidden="true">
          {weekday.format(day)}
        </span>
      ))}
      {days.map((day) => {
        const key = dayKey(day);
        const { people, agents } = parts.get(key) ?? { people: [], agents: [] };
        const all = [...people, ...agents];
        const shown = all.slice(0, CELL_LINES);
        return (
          <section
            key={key}
            className="work-month__cell"
            data-today={key === today || undefined}
            data-outside={day.getMonth() !== month || undefined}
            aria-label={dayName.format(day)}
            aria-current={key === today ? "date" : undefined}
          >
            <button type="button" className="work-month__date" onClick={() => onDay(day)}>
              {day.getDate()}
            </button>
            {shown.length > 0 && (
              <ul className="work-day__entries">
                {shown.map((entry) => (
                  <li key={entry.key}>
                    <DayEntry
                      workspaceId={workspaceId}
                      entry={entry}
                      tones={tones}
                      onOpen={onOpen}
                      onRun={onRun}
                      compact
                    />
                  </li>
                ))}
              </ul>
            )}
            {all.length > 0 && <span className="work-month__count" aria-hidden="true" />}
            {all.length > CELL_LINES && (
              <button type="button" className="work-month__more" onClick={() => onDay(day)}>
                {t("cal.more", { count: all.length - CELL_LINES })}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Agenda({ workspaceId, days, parts, tones, today, onOpen, onRun }: ViewProps) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
  const filled = days.filter((day) => {
    const p = parts.get(dayKey(day));
    return p !== undefined && p.people.length + p.agents.length > 0;
  });
  return (
    <div className="work-agenda">
      {filled.map((day) => {
        const key = dayKey(day);
        const { people, agents } = parts.get(key) ?? { people: [], agents: [] };
        return (
          <section
            key={key}
            className="work-agenda__day"
            aria-label={dayName.format(day)}
            data-today={key === today || undefined}
          >
            <h2 className="work-agenda__name">{dayName.format(startOfDay(day))}</h2>
            <Entries workspaceId={workspaceId} entries={people} tones={tones} onOpen={onOpen} onRun={onRun} />
            <AgentLanes
              workspaceId={workspaceId}
              entries={agents}
              tones={tones}
              onOpen={onOpen}
              onRun={onRun}
            />
          </section>
        );
      })}
    </div>
  );
}

/** The routines with no time: they run when an email, a workspace event or a webhook call comes. */
function OnEvent({ range, tones }: { range: CalendarRange; tones: Tones }) {
  const t = useMessages("work");
  if (range.eventRoutines.length === 0) return null;
  return (
    <section className="work-onevent" aria-label={t("cal.onEvent")}>
      <h2 className="work-subhead">{t("cal.onEvent")}</h2>
      <ul>
        {range.eventRoutines.map((each) => (
          <li
            key={`${each.routineId}:${each.kind}`}
            className="work-agent-chip"
            data-tone={tones(each.agentId)}
          >
            {t(`cal.onEvent.${each.kind}`, { name: each.name })}
          </li>
        ))}
      </ul>
    </section>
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
    <section className="work-proposals" aria-label={t("week.proposals")}>
      <h2 className="page__heading">{t("week.proposals")}</h2>
      <ul>
        {pending.map((proposal) => (
          <li key={proposal.id}>
            <ProposalCard workspaceId={workspaceId} proposal={proposal} actors={actors} onStale={onStale} />
          </li>
        ))}
      </ul>
    </section>
  );
}
