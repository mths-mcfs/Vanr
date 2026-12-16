// One line of a day, a small raised row: an event (opens it, and moves by dragging when the person may), busy
// time from another calendar (no title, and flat: nothing to open), an issue due, a routine run (opens its cost
// and "skip this run"; a skipped one is struck through) or the agent's open session. A marker at its start says
// who does it: a sector's process runs in the sector's tone, and what the Principal Agent does carries its face.
import { useApiQuery } from "@vanr/client/react";
import type { CalendarEvent, CalendarRoutineRun } from "@vanr/contract";
import { AgentSigil, type SectorTone } from "@vanr/ui";
import { Repeat } from "lucide-react";
import { useMemo } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { toneOf } from "../../sectors/shared.ts";
import { useActors } from "../issues/shared.tsx";
import { agentOf, type DueSpanPosition, type Entry } from "./layout.ts";

const OPEN_STATES = ["active", "pending", "awaiting_input"] as const;
type Open = (typeof OPEN_STATES)[number];
const OPEN: ReadonlySet<string> = new Set(OPEN_STATES);

/** The sector a routine run works for: the sector of the process it starts, or the first seated at its debate. */
export type SectorOf = (run: CalendarRoutineRun) => SectorTone | undefined;

/** Which sector each run belongs to, from the processes this person reads (read once a process run shows). */
export function useSectorOf(workspaceId: string, runs: readonly CalendarRoutineRun[]): SectorOf {
  const enabled = runs.some((run) => run.target.kind === "process");
  const processes = useApiQuery("listProcesses", { workspaceId }, { enabled, retry: false });
  return useMemo(() => {
    const sectorOf = new Map((processes.data ?? []).map((process) => [process.id, process.sectorId]));
    return (run) => {
      const { target } = run;
      const sector =
        target.kind === "process"
          ? sectorOf.get(target.processId)
          : target.kind === "debate"
            ? target.sectorIds?.[0]
            : undefined;
      return sector === undefined ? undefined : toneOf(sector);
    };
  }, [processes.data]);
}

/** Who does an entry: a sector (its tone), the agent, or no one but people. */
export function markOf(entry: Entry, sectorOf: SectorOf): { tone: SectorTone } | { agent: string } | null {
  const tone = entry.kind === "run" ? sectorOf(entry.run) : undefined;
  if (tone !== undefined) return { tone };
  const agent = agentOf(entry);
  return agent === null ? null : { agent };
}

/** Who does an entry, at its start: a sector's tone, the agent's face, or nothing for people's own things. */
export function EntryMark({
  workspaceId,
  entry,
  sectorOf,
}: {
  workspaceId: string;
  entry: Entry;
  sectorOf: SectorOf;
}) {
  const actors = useActors(workspaceId);
  const mark = markOf(entry, sectorOf);
  if (mark === null) return null;
  if ("tone" in mark) return <span className="work-cal-mark" data-tone={mark.tone} aria-hidden="true" />;
  return (
    <span className="work-cal-mark work-cal-mark--agent" aria-hidden="true">
      <AgentSigil agentId={mark.agent} name={actors.name({ type: "agent", id: mark.agent })} size="sm" />
    </span>
  );
}

/** Accessible and visible label for a due item, reflecting start/middle/end on multi-day spans. */
export function dueEntryLabel(
  t: ReturnType<typeof useMessages<"work">>,
  due: Extract<Entry, { kind: "due" }>["due"],
  span: DueSpanPosition | undefined,
  agentName: string | undefined,
): string {
  if (span === "start") {
    return agentName === undefined
      ? t("cal.dueSpanStart", { number: due.number, title: due.title })
      : t("cal.dueSpanStartBy", { number: due.number, title: due.title, agent: agentName });
  }
  if (span === "middle") {
    return agentName === undefined
      ? t("cal.dueSpanMiddle", { number: due.number, title: due.title })
      : t("cal.dueSpanMiddleBy", { number: due.number, title: due.title, agent: agentName });
  }
  return agentName === undefined
    ? t("week.dueOn", { number: due.number, title: due.title })
    : t("cal.dueBy", { number: due.number, title: due.title, agent: agentName });
}

export function DayEntry({
  workspaceId,
  entry,
  sectorOf,
  onOpen,
  onRun,
  drag,
  compact = false,
}: {
  workspaceId: string;
  entry: Entry;
  sectorOf: SectorOf;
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
  const mark = <EntryMark workspaceId={workspaceId} entry={entry} sectorOf={sectorOf} />;
  switch (entry.kind) {
    case "due": {
      const { due, span } = entry;
      const agent = due.delegate?.type === "agent" ? due.delegate.id : undefined;
      const agentName =
        agent === undefined || compact ? undefined : actors.name({ type: "agent", id: agent });
      return (
        <AppLink
          className="work-cal-entry"
          data-kind="due"
          data-span={span}
          route="issue"
          params={{ workspaceId, issueSeq: String(due.number) }}
        >
          {mark}
          <span className="work-cal-entry__title">{dueEntryLabel(t, due, span, agentName)}</span>
        </AppLink>
      );
    }
    case "busy":
      return (
        <span className="work-cal-entry" data-kind="busy">
          <span className="work-cal-entry__title">
            {t("cal.busyAt", { time: time.formatRange(entry.at, entry.end) })}
          </span>
        </span>
      );
    case "run": {
      const { run } = entry;
      const skipped = run.skipped === true;
      return (
        <button
          type="button"
          className="work-cal-entry"
          data-kind="run"
          data-skipped={skipped || undefined}
          onClick={() => onRun(run)}
        >
          {mark}
          <span className="work-cal-entry__time">{time.format(entry.at)}</span>
          <span className="work-cal-entry__title">
            {skipped ? t("cal.runSkipped", { name: run.name }) : t("week.routineAt", { name: run.name })}
          </span>
        </button>
      );
    }
    case "session": {
      const { session } = entry;
      return (
        <AppLink
          className="work-cal-entry"
          data-kind="session"
          route="issue"
          params={{ workspaceId, issueSeq: String(session.number) }}
        >
          {mark}
          <span className="work-cal-entry__title">
            {t("cal.session", {
              agent: actors.name({ type: "agent", id: session.agentId }),
              number: session.number,
              title: session.title,
            })}
          </span>
          {!compact && OPEN.has(session.state) && (
            <span className="work-cal-entry__time">{t(`cal.session.${session.state as Open}`)}</span>
          )}
        </AppLink>
      );
    }
    case "event": {
      const { event } = entry;
      const movable = drag?.can(event) === true;
      return (
        <button
          type="button"
          className="work-cal-entry"
          data-kind="event"
          data-all-day={entry.allDay || undefined}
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
          {mark}
          <span className="work-cal-entry__time">
            {entry.allDay ? t("week.allDay") : time.format(entry.at)}
          </span>
          <span className="work-cal-entry__title">{event.title}</span>
          {event.rule !== null && <Repeat size={12} aria-hidden="true" className="work-cal-entry__repeat" />}
        </button>
      );
    }
  }
}
