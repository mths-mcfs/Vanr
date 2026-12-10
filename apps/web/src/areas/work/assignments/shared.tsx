// What the assignment screens and cards share: the server's limits, where an assignment lives (its sector or
// channel) and the tone its tile wears, how its state reads, who acted on its trail, and the queries a change
// on an assignment makes stale.

import { useQueryClient } from "@tanstack/react-query";
import { type KeyPrefix, prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Assignment, AssignmentActorRef, AssignmentPlanItem, Channel, Sector } from "@vanr/contract";
import { type RowValueTone, SECTOR_TONES, type SectorTone } from "@vanr/ui";
import { useMemo } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import type { Actors } from "../issues/shared.tsx";

export const GOAL_MAX = 4_000;
export const ASSIGNMENT_TITLE_MAX = 120;
export const CLOSE_NOTE_MAX = 4_000;
export const REVIEW_NOTE_MAX = 4_000;

export const isClosedAssignment = (assignment: Pick<Assignment, "status">) =>
  assignment.status === "done" || assignment.status === "canceled";

/**
 * How much of an assignment is open, and how much of it waits on this person, counted from its pending
 * items as the server's "waiting on you" counts them: requests to take part for who manages it (the owner or an
 * admin, who answers them, taking part or not); everything else only for who may act; never a provisional
 * decision. The server's list also counts a pause on the cost ceiling or a stuck step, which have no count here:
 * the list groups by the server's answer, the page by these counts.
 */
export function pendingOf(assignment: Pick<Assignment, "pending" | "actionable" | "manageable">) {
  const p = assignment.pending;
  const open = Object.values(p).reduce((sum, count) => sum + count, 0);
  const waiting =
    (assignment.actionable ? p.decisions + p.reviews + p.commands + p.submissions : 0) +
    (assignment.manageable ? p.joinRequests : 0);
  return { open, waiting };
}

/** A sector always wears the same tone: picked from its id, as on every other screen. */
export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/** Where an assignment lives: a sector, a channel of the whole workspace, or a channel the person can't open. */
export type Place =
  | { kind: "sector"; name: string; tone: SectorTone }
  | { kind: "channel"; name: string }
  | { kind: "hidden" };

/** The place of an assignment's channel: its sector when the channel belongs to one, else the channel. */
export function placeOf(
  channel: Pick<Channel, "name" | "sectorId"> | undefined,
  sectors: readonly Pick<Sector, "id" | "name">[],
): Place {
  if (channel === undefined) return { kind: "hidden" };
  const sector = sectors.find((each) => channel.sectorId != null && each.id === channel.sectorId);
  return sector === undefined
    ? { kind: "channel", name: channel.name }
    : { kind: "sector", name: sector.name, tone: sectorTone(sector.id) };
}

/** Where an assignment lives, in words, and the tone of its tile (ink outside any sector). */
export type Where = { label: string; tone: SectorTone };

export function useWhere(workspaceId: string): (channelId: string) => Where {
  const t = useMessages("work");
  const channels = useApiQuery("listChannels", { workspaceId });
  const sectors = useApiQuery("listSectors", { workspaceId });
  return useMemo(() => {
    const channelOf = new Map((channels.data ?? []).map((channel) => [channel.id, channel]));
    return (channelId) => {
      const place = placeOf(channelOf.get(channelId), sectors.data ?? []);
      if (place.kind === "sector") return { label: place.name, tone: place.tone };
      return {
        label:
          place.kind === "channel" ? t("asg.where.channel", { channel: place.name }) : t("asg.where.hidden"),
        tone: "ink",
      };
    };
  }, [channels.data, sectors.data, t]);
}

/** An assignment's own state, in words: not started, working, paused, done... */
export function useStatus(): (assignment: Pick<Assignment, "status">) => string {
  const t = useMessages("work");
  return (assignment) => t(`asg.status.${assignment.status}`);
}

const WAIT_KINDS = ["decisions", "submissions", "reviews", "commands", "joinRequests"] as const;

/**
 * What waits on this person in an assignment the server lists as waiting on them: the kind with a count first
 * ("1 decision and 2 more"), or why it stopped (a cost limit, a stuck step), which has no count. The counts follow
 * pendingOf: the joining requests for who manages it, the rest for who may act.
 */
export function useWaitsOn(): (
  assignment: Pick<Assignment, "pending" | "actionable" | "manageable" | "waitReason">,
) => string {
  const t = useMessages("work");
  return (assignment) => {
    const counted = WAIT_KINDS.map((kind) => ({
      kind,
      count: (kind === "joinRequests" ? assignment.manageable : assignment.actionable)
        ? assignment.pending[kind]
        : 0,
    })).filter((each) => each.count > 0);
    const [first, ...rest] = counted;
    if (first === undefined) {
      if (assignment.waitReason === "ceiling") return t("asg.waits.ceiling");
      if (assignment.waitReason === "stuck") return t("asg.waits.stuck");
      return t("asg.state.waits");
    }
    const lead = t(`asg.waits.${first.kind}`, { count: first.count });
    const more = rest.reduce((sum, each) => sum + each.count, 0);
    return more === 0 ? lead : t("asg.waits.more", { first: lead, count: more });
  };
}

/** A step's state as the value of its row: the verifier's verdict once it gave one, else its status. */
export function useStepValue(): (item: AssignmentPlanItem) => { value: string; valueTone: RowValueTone } {
  const t = useMessages("work");
  return (item) => {
    if (item.status === "blocked_on_you") return { value: t("asg.state.waits"), valueTone: "decision" };
    if (item.passes === false) return { value: t("asg.plan.failedCheck"), valueTone: "muted" };
    if (item.passes === true) return { value: t("asg.plan.passed"), valueTone: "muted" };
    return { value: t(`asg.item.${item.status}`), valueTone: "muted" };
  };
}

/** Everything a change on one assignment can make stale: its own reads and the lists it shows in. */
export function assignmentKeys(workspaceId: string, assignmentId: string): KeyPrefix[] {
  const own = { workspaceId, assignmentId };
  return [
    { method: "listAssignments", args: { workspaceId } },
    { method: "getAssignment", args: own },
    { method: "getAssignmentSummary", args: own },
    { method: "getAssignmentPlan", args: own },
    { method: "listAssignmentDecisions", args: own },
    { method: "listAssignmentSubmissions", args: own },
    { method: "listAssignmentReviews", args: own },
    { method: "listAssignmentCommands", args: own },
    { method: "listAssignmentParticipants", args: own },
    { method: "listAssignmentJoinRequests", args: own },
    { method: "listAssignmentEvents", args: own },
  ];
}

/** Who acted on an assignment: a person or the agent by name, the checker or the product itself. */
export function useActorName(actors: Actors): (actor: AssignmentActorRef) => string {
  const t = useMessages("work");
  return (actor) => {
    if (actor.type === "verifier") return t("asg.who.verifier");
    if (actor.type === "system" || actor.id === null) return t("asg.who.system");
    return actors.name({ type: actor.type, id: actor.id });
  };
}

/** Loads the assignment's reads again: after a 409, someone else changed it first. */
export function useAssignmentRefresh(workspaceId: string, assignmentId: string): () => void {
  const queries = useQueryClient();
  const client = useVanrClient();
  return () => {
    for (const prefix of assignmentKeys(workspaceId, assignmentId))
      void queries.invalidateQueries({ queryKey: prefixKey(client, prefix) });
  };
}
