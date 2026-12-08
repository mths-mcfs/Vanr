// One line of a day: an event (opens it, and moves by dragging when the person may), busy time from another
// calendar (no title), an issue due, a routine run (opens its cost and "skip this run"; a skipped one is struck
// through) or an agent's open session. What an agent does is drawn in that agent's color.
import type { CalendarEvent, CalendarRoutineRun } from "@vanr/contract";
import { Bot, Repeat } from "lucide-react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useActors } from "../issues/shared.tsx";
import type { Entry } from "./layout.ts";

const OPEN_STATES = ["active", "pending", "awaiting_input"] as const;
type Open = (typeof OPEN_STATES)[number];
const OPEN: ReadonlySet<string> = new Set(OPEN_STATES);

/** The tone an agent's entries are drawn in, when the agent is known. */
export type Tones = (agentId: string | null) => string | undefined;

export function DayEntry({
  workspaceId,
  entry,
  tones,
  onOpen,
  onRun,
  drag,
  compact = false,
}: {
  workspaceId: string;
  entry: Entry;
  tones: Tones;
  onOpen: (event: CalendarEvent) => void;
  onRun: (run: CalendarRoutineRun) => void;
  drag?: { can: (event: CalendarEvent) => boolean; start: (event: CalendarEvent) => void; end: () => void };
  /** In a month's cell: the time and the title only. */
  compact?: boolean;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const actors = useActors(workspaceId);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  switch (entry.kind) {
    case "due": {
      const { due } = entry;
      const agent = due.delegate?.type === "agent" ? due.delegate.id : undefined;
      return (
        <AppLink
          className="work-entry work-entry--due"
          data-tone={agent === undefined ? undefined : tones(agent)}
          route="issue"
          params={{ workspaceId, issueSeq: String(due.number) }}
        >
          {agent === undefined || compact
            ? t("week.dueOn", { number: due.number, title: due.title })
            : t("cal.dueBy", {
                number: due.number,
                title: due.title,
                agent: actors.name({ type: "agent", id: agent }),
              })}
        </AppLink>
      );
    }
    case "busy":
      return (
        <span className="work-entry work-entry--busy">
          {t("cal.busyAt", { time: time.formatRange(entry.at, entry.end) })}
        </span>
      );
    case "run": {
      const { run } = entry;
      const skipped = run.skipped === true;
      return (
        <button
          type="button"
          className="work-entry work-entry--run"
          data-tone={tones(run.agentId)}
          data-skipped={skipped || undefined}
          onClick={() => onRun(run)}
        >
          <span className="work-entry__time">{time.format(entry.at)}</span>
          <span className="work-entry__title">
            {skipped ? t("cal.runSkipped", { name: run.name }) : t("week.routineAt", { name: run.name })}
          </span>
        </button>
      );
    }
    case "session": {
      const { session } = entry;
      return (
        <AppLink
          className="work-entry work-entry--session"
          data-tone={tones(session.agentId)}
          route="issue"
          params={{ workspaceId, issueSeq: String(session.number) }}
        >
          <Bot size={12} aria-hidden="true" />
          <span className="work-entry__title">
            {t("cal.session", {
              agent: actors.name({ type: "agent", id: session.agentId }),
              number: session.number,
              title: session.title,
            })}
          </span>
          {!compact && OPEN.has(session.state) && (
            <span className="work-entry__time">{t(`cal.session.${session.state as Open}`)}</span>
          )}
        </AppLink>
      );
    }
    case "event": {
      const { event } = entry;
      const agent = event.createdBy.type === "agent" ? event.createdBy.id : undefined;
      const movable = drag?.can(event) === true;
      return (
        <button
          type="button"
          className="work-entry work-entry--event"
          data-all-day={entry.allDay || undefined}
          data-tone={agent === undefined ? undefined : tones(agent)}
          draggable={movable || undefined}
          title={movable ? t("cal.dragHint") : undefined}
          onDragStart={
            movable
              ? (dragEvent) => {
                  dragEvent.dataTransfer.effectAllowed = "move";
                  dragEvent.dataTransfer.setData("text/plain", event.id);
                  drag?.start(event);
                }
              : undefined
          }
          onDragEnd={movable ? () => drag?.end() : undefined}
          onClick={() => onOpen(event)}
        >
          <span className="work-entry__time">{entry.allDay ? t("week.allDay") : time.format(entry.at)}</span>
          <span className="work-entry__title">{event.title}</span>
          {event.rule !== null && <Repeat size={12} aria-hidden="true" className="work-entry__repeat" />}
        </button>
      );
    }
  }
}
