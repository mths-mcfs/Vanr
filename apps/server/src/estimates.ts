// The estimated cost before running. Where a real upper bound exists, the sum is the cap's own reservation: each
// call reserves the prompt in bytes as cache-write tokens (the most expensive input price) plus the maximum output,
// and the real cost never exceeds the reservation. So the sum of the reservations the work can make is an honest
// ceiling, not a guess:
//   Debate: (the agents' turns × rounds + the synthesis), each with the prompt's fixed text and the fields at their
//   maximum size (title, goal, the conversation cut at TRANSCRIPT_CHARS); 3 bytes per character is UTF-8's worst
//   case for one JavaScript character.
//   A routine that writes a document: one call with today's request, plus the ceiling of the outside content
//   (`ROUTINE_CONTEXT_CHARS`) when the trigger brings some (webhook, email, event).
// A routine that talks in a channel has no fixed ceiling (the agent decides how many tools it uses): it shows what
// the latest executions really cost, measured in the ledger.
import type { RoutineEstimate } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { DEFAULT_MODEL } from "@vanr/engine/models/catalog";
import { PRICES } from "@vanr/engine/models/prices";
import { estimateUsd, utf8Bytes } from "@vanr/engine/usage";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AgentRow } from "./agents";
import {
  MAX_ROUNDS,
  SECTOR_EXTRA_CHARS,
  sectorTurnPrompt,
  synthesisPrompt,
  TRANSCRIPT_CHARS,
  TURN_EXTRA_CHARS,
  turnPrompt,
} from "./debates";
import {
  contextChars,
  fileRoutineSystem,
  type RoutineRow,
  targetOf,
  triggersOf,
  visibleRunsSql,
} from "./routines";

const { agents, routineExecutions, runs, sectors } = schema;

/** A sector seated at a debate, as the estimate prices its turns: on its execution profile's model. */
export interface SectorSpeaker {
  name: string;
  description: string;
  model: string;
}

/** The maximum output of a call outside a conversation (`runtime.complete` without `maxTokens`). */
const COMPLETE_MAX_TOKENS = 4000;
/** UTF-8's worst case per JavaScript string unit. */
const BYTES_PER_CHAR = 3;
/** The maximum size of a debate's title and goal (the route's schema). */
const TITLE_CHARS = 200;
const GOAL_CHARS = 4000;
/** How many of the routine's executions go into the average. */
const RECENT_RUNS = 10;

const callUsd = (model: string, promptBytes: number, at: Date) =>
  estimateUsd(PRICES, { model, promptBytes, maxTokens: COMPLETE_MAX_TOKENS, at });

/** Without a price there is no ceiling to show: the runtime refuses the call. */
const priced = (speakers: readonly { model: string }[], at: Date) =>
  speakers.every((a) => PRICES.at(a.model, at));

/**
 * The ceiling of opening a debate: every turn of the agents and sectors in every round, plus the synthesis (by the
 * first agent, or by `lead`, the Principal Agent of a cross-sector debate). The title and the goal at the route's
 * maximum, unless the text is already known (the routine that opens the debate). No ceiling when a speaker's model
 * has no price.
 */
export function debateEstimate(
  speakers: readonly AgentRow[],
  input: { roundLimit: number; format?: "decision" | "plan"; titleChars?: number; goalChars?: number },
  at: Date,
  table: { sectors?: readonly SectorSpeaker[]; lead?: AgentRow | null } = {},
): { calls: number; upToUsd: number | null } {
  const seated = table.sectors ?? [];
  // `roundLimit` counts the challenge rounds after the blind round 0: each agent speaks roundLimit + 1 times.
  const roundLimit = Math.min(Math.max(0, input.roundLimit), MAX_ROUNDS);
  const turns = roundLimit + 1;
  const debate = { title: "", goal: "", round: roundLimit, roundLimit, format: input.format ?? "decision" };
  const open =
    BYTES_PER_CHAR * ((input.titleChars ?? TITLE_CHARS) + (input.goalChars ?? GOAL_CHARS) + TRANSCRIPT_CHARS);
  const debateBytes = (parts: { system: string; prompt: string }) =>
    utf8Bytes(parts.system) + utf8Bytes(parts.prompt) + open;
  const lead = speakers[0] ?? table.lead ?? undefined;
  const calls = (speakers.length + seated.length) * turns + (lead ? 1 : 0);
  if (!priced([...speakers, ...seated, ...(lead ? [lead] : [])], at)) return { calls, upToUsd: null };
  let upToUsd = 0;
  // The longest turn: outside the blind round, with options and positions at the ceiling (TURN_EXTRA_CHARS).
  const turn = { pseudonym: "", blind: false, options: "", context: "" };
  const extra = BYTES_PER_CHAR * TURN_EXTRA_CHARS;
  for (const agent of speakers)
    upToUsd += turns * callUsd(agent.model, debateBytes(turnPrompt(agent, debate, turn)) + extra, at);
  const sectorExtra = extra + BYTES_PER_CHAR * SECTOR_EXTRA_CHARS;
  for (const sector of seated)
    upToUsd +=
      turns *
      callUsd(
        sector.model,
        debateBytes(sectorTurnPrompt({ ...sector, description: "", policies: [] }, debate, turn)) +
          sectorExtra,
        at,
      );
  if (lead) upToUsd += callUsd(lead.model, debateBytes(synthesisPrompt(lead, debate, "")), at);
  return { calls, upToUsd };
}

/** The workspace's agents, in the order asked (a repeated one counts once; an archived or outside one, none). */
export async function speakerAgents(
  db: Db,
  workspaceId: string,
  ids: readonly string[],
): Promise<AgentRow[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, unique)));
  return unique.flatMap((id) => rows.filter((r) => r.id === id && !r.archivedAt));
}

/** The workspace's live sectors, in the order asked (a repeated one counts once), with their turn's model. */
export async function speakerSectors(
  db: Db,
  workspaceId: string,
  ids: readonly string[],
): Promise<SectorSpeaker[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = await db
    .select()
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), inArray(sectors.id, unique)));
  return unique.flatMap((id) =>
    rows
      .filter((r) => r.id === id && !r.archivedAt)
      .map((r) => ({
        name: r.name,
        description: r.description,
        model: r.executionProfile.model ?? DEFAULT_MODEL,
      })),
  );
}

/**
 * What each routine's latest executions cost (the sum of each run's ledger), from the newest to the oldest, in one
 * query for all of them (the calendar asks for the week's routines at once). Only the runs the person sees count
 * (`visibleRunsSql`, the history's rule): a run they can't read, or one fired for a channel they don't read, doesn't
 * show through its cost.
 */
export async function recentRoutineCosts(
  db: Db,
  routineIds: readonly string[],
  viewer: { workspaceId: string; userId: string },
): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (routineIds.length === 0) return out;
  const seen = visibleRunsSql(db, viewer, {
    channelId: sql.raw("r2.channel_id"),
    runId: sql.raw("r2.run_id"),
  });
  const rows = await db
    .select({ routineId: routineExecutions.routineId, cost: runs.costUsd })
    .from(routineExecutions)
    .innerJoin(runs, eq(runs.id, routineExecutions.runId))
    .where(
      and(
        inArray(routineExecutions.routineId, [...routineIds]),
        isNotNull(routineExecutions.runId),
        sql`${routineExecutions.id} in (select r2.id from routine_executions r2 where r2.routine_id = ${routineExecutions.routineId}
          and r2.run_id is not null and ${seen} order by r2.at desc limit ${RECENT_RUNS})`,
      ),
    )
    .orderBy(desc(routineExecutions.at));
  for (const r of rows) out.set(r.routineId, [...(out.get(r.routineId) ?? []), Number(r.cost ?? 0)]);
  return out;
}

/**
 * What one run of the routine costs: the ceiling when there is one (a file, a debate) and what the latest runs
 * measured. A trigger can add outside content to the request (webhook, email, event): the largest one counts.
 */
export async function estimateRoutine(
  db: Db,
  workspaceId: string,
  row: RoutineRow,
  recent: number[],
  at: Date,
): Promise<RoutineEstimate> {
  const target = targetOf(row);
  const extra = contextChars(triggersOf(row));
  let bound: { upToUsd: number | null; calls: number } | null = null;
  if (target.kind === "file") {
    const [agent] = row.agentId ? await speakerAgents(db, workspaceId, [row.agentId]) : [];
    if (agent && priced([agent], at))
      bound = { upToUsd: fileUpToUsd(agent, fileRoutineSystem(agent), row.prompt, extra, at), calls: 1 };
  } else if (target.kind === "debate")
    bound = debateEstimate(
      await speakerAgents(db, workspaceId, target.agentIds),
      { roundLimit: target.roundLimit, titleChars: row.name.length, goalChars: row.prompt.length + extra },
      at,
      {
        sectors: await speakerSectors(db, workspaceId, target.sectorIds ?? []),
        lead: row.agentId ? ((await speakerAgents(db, workspaceId, [row.agentId]))[0] ?? null) : null,
      },
    );
  return routineEstimate({ upToUsd: bound?.upToUsd ?? null, calls: bound?.calls ?? null, recent });
}

export function routineEstimate(input: {
  upToUsd: number | null;
  calls: number | null;
  recent: number[];
}): RoutineEstimate {
  const { recent } = input;
  return {
    upToUsd: input.upToUsd,
    calls: input.calls,
    recent: recent.length
      ? {
          runs: recent.length,
          avgUsd: recent.reduce((a, b) => a + b, 0) / recent.length,
          maxUsd: Math.max(...recent),
        }
      : null,
  };
}

/**
 * The ceiling of a routine that writes a document: one call with the request as it is, plus `extraChars` of the
 * outside content the trigger can add.
 */
export function fileUpToUsd(
  agent: AgentRow,
  system: string,
  prompt: string,
  extraChars: number,
  at: Date,
): number {
  return callUsd(agent.model, utf8Bytes(system) + utf8Bytes(prompt) + BYTES_PER_CHAR * extraChars, at);
}
