// The Principal Agent's tools across sectors: each sector's state, configuration, processes, activity, the workspace's knowledge, the decision queue and the Desk's channels. Every tool reads and starts only with the requester's authority and only what that person may see; a sector they may not see answers as missing. Results are requester-scoped and answer only in the person's own DM with the agent; starting a process rechecks authority in the launch's transaction.
import type { CoveragePort, ProcessLaunchInput, ProcessLaunchResult, SectorBudgetPort } from "@vanr/contract";
import type { BuilderCompleter } from "../../processes/builder";
import type { ToolDef } from "../tools";
import {
  configureDeskBridgeTool,
  getDecisionTool,
  listDecisionsTool,
  listDeskBridgesTool,
} from "./decisions-desk";
import { knowledgeTools } from "./knowledge";
import { processTools } from "./processes";
import { sectorCoordinatorTools } from "./sectors";
import {
  inspectKnowledgeCoverage,
  listSectorProcesses,
  listSectorsStatus,
  triggerSectorProcess,
} from "./status";
import { spawnSubagents } from "./subagents";

export { PROCESS_INPUT_MAX_CHARS } from "./status";

export interface CoordinatorPorts {
  budget: SectorBudgetPort;
  /** The coverage as the person the agent acts for sees it (only the conversations they read count). */
  coverage(viewer: { workspaceId: string; userId: string }): CoveragePort;
  /** `authorize`: the person whose authority starts the run, read again inside the launch's transaction. */
  launch: {
    launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult>;
  };
  /** The model behind the process drafter; without one the deterministic reader drafts. */
  completer?: BuilderCompleter | null;
}

/** The Principal Agent's tools across sectors, over the ports the server binds. */
export function coordinatorTools(ports: CoordinatorPorts): ToolDef<unknown>[] {
  return [
    listSectorsStatus(ports),
    listSectorProcesses(),
    triggerSectorProcess(ports),
    inspectKnowledgeCoverage(ports),
    ...sectorCoordinatorTools(ports),
    ...processTools({ completer: ports.completer ?? null }),
    ...knowledgeTools(),
    listDecisionsTool(),
    getDecisionTool(),
    listDeskBridgesTool(),
    configureDeskBridgeTool(),
    spawnSubagents(),
  ];
}
