import type { AssignmentEvent } from "@vanr/contract";

export type TrailState = {
  events: AssignmentEvent[];
  before: number | undefined;
  complete: boolean;
};

export const EMPTY_TRAIL: TrailState = { events: [], before: undefined, complete: false };

const merge = (shown: AssignmentEvent[], got: AssignmentEvent[]) =>
  [...shown, ...got.filter((event) => !shown.some((each) => each.seq === event.seq))].sort(
    (a, b) => b.seq - a.seq,
  );

/** Starts fresh from a full newer page to avoid hiding a gap of missed events. */
export function withLatest(state: TrailState, page: AssignmentEvent[], size: number): TrailState {
  const full = page.length >= size;
  if (state.events.length === 0) return { events: merge([], page), before: undefined, complete: !full };
  const newest = state.events[0]?.seq ?? 0;
  const oldestOfPage = Math.min(...page.map((event) => event.seq));
  if (full && oldestOfPage > newest) return { events: merge([], page), before: undefined, complete: false };
  return { ...state, events: merge(state.events, page), complete: state.complete || !full };
}

export function askOlder(state: TrailState): TrailState {
  const oldest = state.events[state.events.length - 1]?.seq;
  return oldest === undefined ? state : { ...state, before: oldest };
}

export function withOlder(
  state: TrailState,
  page: AssignmentEvent[],
  before: number,
  size: number,
): TrailState {
  // An answer to a page asked before the trail started again belongs to none of it.
  if (state.before !== before) return state;
  return { ...state, events: merge(state.events, page), complete: state.complete || page.length < size };
}
