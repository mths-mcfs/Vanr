// Calendar events and proposals.

import type { ActorRef } from "./common.ts";
import type { IssuePriority, IssueSessionState } from "./issues.ts";
import type { RecurrenceRule, RoutineEstimate, RoutineTarget } from "./routines.ts";

export interface CalendarEvent {
  id: string;
  allDay: boolean;
  createdBy: ActorRef;
  description: string | null;
  end: string;
  endDate: string | null;
  instanceStart: string | null;
  location: string | null;
  participants: ActorRef[];
  recurrence: string | null;
  rule: RecurrenceRule | null;
  seriesId: string | null;
  start: string;
  startDate: string | null;
  timezone: string;
  title: string;
}

export interface CalendarProposal {
  id: string;
  agentId: string;
  /** Index of the chosen time. */
  chosen: number | null;
  /** Who chose a time or dismissed the proposal. */
  decidedBy: string | null;
  /** End of the interval that covers every offered time. */
  end: string;
  eventId: string | null;
  note: string | null;
  /** The times offered (1 to 3); a participant picks one and it becomes the event. */
  options: { end: string; start: string }[];
  participants: ActorRef[];
  /** Start of the interval that covers every offered time. */
  start: string;
  status: "confirmed" | "dismissed" | "pending";
  title: string;
}

/** A future run of a routine the person sees, or one already registered and waiting (`queued`). */
export interface CalendarRoutineRun {
  /** Null for a sector's process routine. */
  agentId: string | null;
  at: string;
  /** Whoever may change the routine skips this time (not one already in the queue). */
  canSkip: boolean;
  /** What one run of the routine costs: the ceiling when there is one, and what the latest runs measured. */
  estimate: RoutineEstimate;
  name: string;
  queued?: boolean;
  routineId: string;
  /** Skipped ahead of time: the scheduler doesn't run at this time. */
  skipped?: boolean;
  target: RoutineTarget;
}

export interface CalendarDueItem {
  assignee: ActorRef | null;
  date: string;
  delegate: ActorRef | null;
  issueId: string;
  number: number;
  priority?: IssuePriority | null;
  projectId?: string | null;
  startDate?: string | null;
  title: string;
}

export interface CalendarRange {
  /** Busy times from the person's own outside calendars (incoming ICS), without titles. */
  busy: { end: string; start: string }[];
  dueItems: CalendarDueItem[];
  /** Routines without a time: they run when something happens (event, webhook, email). */
  eventRoutines: {
    agentId: string | null;
    kind: "email" | "event" | "webhook";
    name: string;
    routineId: string;
  }[];
  events: CalendarEvent[];
  proposals: CalendarProposal[];
  /** The routines' future runs (schedule and one-off, by the scheduler's rule) and the ones already queued. */
  routines: CalendarRoutineRun[];
  /** Open agent sessions on issues the person sees (working or waiting for someone), at their last activity. */
  sessions: {
    agentId: string;
    at: string;
    issueId: string;
    number: number;
    sessionId: string;
    state: IssueSessionState;
    title: string;
  }[];
}

/** Who changed the event (a person or an agent), with before and after. An agent's change has `actionId`. */
export interface CalendarEventChange {
  id: string;
  actionId: string | null;
  actor: ActorRef;
  after: Partial<CalendarEvent> | null;
  at: string;
  before: Partial<CalendarEvent> | null;
  eventId: string;
  kind: "created" | "deleted" | "undone" | "updated";
  undone: boolean;
}

/** The person's outgoing ICS feed. `url` comes only on creation (the token isn't kept). */
export interface CalendarFeed {
  active: boolean;
  createdAt: string | null;
  url?: string;
}

/** An outside calendar (incoming ICS or CalDAV): only its host shows; the secret address and credentials never come back. */
export interface OutsideCalendar {
  id: string;
  busyCount: number;
  error: string | null;
  fetchedAt: string | null;
  host: string;
  kind?: "caldav" | "ics";
  name: string;
}

/** Body of `addOutsideCalendar`. */
export interface OutsideCalendarInput {
  kind?: "caldav" | "ics";
  name: string;
  password?: string;
  url: string;
  username?: string;
}

/** The person's Google Calendar, synced both ways. */
export interface GoogleCalendarStatus {
  /** The server has Google's OAuth client (without it, the screen doesn't offer to connect). */
  configured: boolean;
  /** The connected account; null without a connection. */
  email: string | null;
  /** `reconnect`: Google refused access and only connecting again fixes it. */
  error: string | null;
  /** Events that came from Google. */
  imported: number;
  /** A push channel is open (without one, the 15-minute sweep covers it). */
  push: boolean;
  /** Events sent from here to Google. */
  sent: number;
  syncedAt: string | null;
}

/** Body of `skipRoutineRun`: `skip: false` undoes it before the time comes. */
export interface RoutineSkipInput {
  at: string;
  skip: boolean;
}

/** Body of `createCalendarEvent`. */
export interface CalendarEventInput {
  allDay?: boolean;
  description?: string | null;
  end: string;
  location?: string | null;
  participants?: ActorRef[];
  rule?: RecurrenceRule | null;
  start: string;
  timezone?: string;
  title: string;
}

/** Which part of a series a change or a deletion reaches; `instanceStart` names the occurrence. */
export interface SeriesScope {
  instanceStart?: string;
  scope?: "all" | "following" | "this";
}

/**
 * Body of `updateCalendarEvent`. `ifStart` and `ifEnd`: only while the event still starts and ends then (an Undo of
 * one's own move). `ifSingle`: only while it still isn't a series (a screen that saw a single event).
 */
export type CalendarEventPatch = Partial<CalendarEventInput> &
  SeriesScope & { ifStart?: string; ifEnd?: string; ifSingle?: true };
