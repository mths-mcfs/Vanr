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
