// The issue screens' rules without React: the keyboard's selection on the board, how an agent's session
// reads, what a delegation limit keeps, and what accepting a triage sends.
import type { DelegationLimit, Issue, IssuePatch, IssueSessionState, IssueTriage } from "@vanr/contract";
import type { WorkStatus } from "@vanr/ui";

/** The next issue the keyboard selects (j/k), stopping at the ends; with none, the end it moves from. */
export function step(ids: readonly string[], current: string | null, by: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return by === 1 ? (ids[0] ?? null) : (ids.at(-1) ?? null);
  return ids[Math.min(Math.max(at + by, 0), ids.length - 1)] ?? null;
}

/** How a session's state reads as a badge. One gone quiet (stale) reads as paused, not as running. */
export const SESSION_STATUS: Record<IssueSessionState, WorkStatus> = {
  pending: "running",
  active: "running",
  awaiting_input: "awaiting-reply",
  complete: "done",
  error: "failed",
  canceled: "paused",
  stale: "paused",
};

/** A session still under way: "My sessions" shows it on top, and a card shows its badge. */
export const sessionOpen = (state: IssueSessionState) =>
  state === "pending" || state === "active" || state === "awaiting_input" || state === "stale";

export const DELEGATION_KEYS = ["objective", "scope", "actions", "constraints", "escalate"] as const;
/** The server's `max(2000)` for each field. */
export const DELEGATION_FIELD_MAX = 2000;

/** A limit with nothing in it is `null` (the server keeps only the fields filled in). */
export function cleanDelegation(limit: DelegationLimit): DelegationLimit | null {
  const kept: DelegationLimit = {};
  for (const key of DELEGATION_KEYS) {
    const value = limit[key]?.trim();
    if (value) kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

export type SuggestionKey = keyof IssueTriage["suggestion"];

/** What of the suggestion to apply, as the PATCH takes it (labels add to the ones the issue has). */
export function triagePatch(issue: Issue, picked: ReadonlySet<SuggestionKey>): IssuePatch {
  const suggestion = issue.triage?.suggestion ?? {};
  const patch: IssuePatch = { triage: "accepted" };
  if (picked.has("priority") && suggestion.priority) patch.priority = suggestion.priority;
  if (picked.has("labels") && suggestion.labels?.length)
    patch.labels = [...new Set([...issue.labels, ...suggestion.labels])];
  if (picked.has("assignee") && suggestion.assignee)
    patch.assignee = { type: "person", id: suggestion.assignee };
  if (picked.has("delegate") && suggestion.delegate)
    patch.delegate = { type: "agent", id: suggestion.delegate };
  if (picked.has("columnId") && suggestion.columnId) patch.columnId = suggestion.columnId;
  return patch;
}

/** The suggestion's parts that say something, in a fixed order. */
export function suggestionKeys(triage: IssueTriage): SuggestionKey[] {
  const order: SuggestionKey[] = ["priority", "labels", "assignee", "delegate", "columnId"];
  return order.filter((key) => {
    const value = triage.suggestion[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
}
