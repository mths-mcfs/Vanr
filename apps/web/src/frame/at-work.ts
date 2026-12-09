// Who is at work. The list of runs is the client's `listActiveRuns`, which the run events keep fresh;
// the names come from `listAgents`.
import type { Agent } from "@vanr/contract";

/** A run in progress, by whom: a sector's own run has no agent. */
type Busy = { readonly agentId: string | null };

/** The agents that have a run in progress, in the order of the agent list; archived ones left out. */
export function agentsAtWork(agents: readonly Agent[], runs: readonly Busy[]): Agent[] {
  const busy = new Set(runs.map((run) => run.agentId));
  return agents.filter((agent) => busy.has(agent.id) && agent.archivedAt === null);
}

/** What the tab bar shows of who is at work. */
export type AtWorkNow = {
  /** The Principal Agent while one of the runs is its own. */
  principal: Agent | null;
  /** How many runs are in progress. */
  runs: number;
  /** The run the panel opens: the Principal's first, or else any agent's. A sector's own run has no agent's work to show. */
  open: string | null;
};

/**
 * The Principal Agent while one of the runs is its own, and how many runs are in progress. No other agent has a
 * face: a run of a sector, or of an agent from before the one Principal, only counts.
 */
export function principalAtWork(
  agents: readonly Agent[],
  runs: readonly (Busy & { readonly runId: string })[],
): AtWorkNow {
  const principal = agents.find((agent) => agent.isPrimary === true && agent.archivedAt === null);
  const own = principal === undefined ? undefined : runs.find((run) => run.agentId === principal.id);
  const open = own ?? runs.find((run) => run.agentId !== null);
  return {
    principal: own === undefined ? null : (principal ?? null),
    runs: runs.length,
    open: open?.runId ?? null,
  };
}
