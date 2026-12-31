// Coordinator tools act strictly with requester authority in their own DM; hidden = 404.
import type { CoveragePort, ProcessLaunchInput, ProcessLaunchResult, SectorBudgetPort } from "@vanr/contract";
import type { BuilderCompleter } from "../../processes/builder";
import type { ToolDef } from "../tools";
import { coordinateSectorProcesses } from "./batch";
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
  coverage(viewer: { workspaceId: string; userId: string }): CoveragePort;
  launch: {
    launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult>;
  };
  completer?: BuilderCompleter | null;
}

export function coordinatorTools(ports: CoordinatorPorts): ToolDef<unknown>[] {
  return [
    listSectorsStatus(ports),
    listSectorProcesses(),
    triggerSectorProcess(ports),
    coordinateSectorProcesses(ports),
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
