// The Principal Agent's tools across sectors: each sector's state, its processes, starting one, and how much of its
// work decided itself. The agent reads and starts only with the authority of the person who asked, and only what that
// person may see: a sector's member sees the sector, whoever configures the workspace sees every one, and spend and the
// workspace's whole coverage need usage access. A sector the person may not see answers as one that doesn't exist.
// They answer only in the person's own direct message with the agent, to that person alone: every result, refusals
// included, is requester-scoped, so compacted history never hands it to someone else.
// Starting a process takes the same authority as the HTTP route: a lead of the sector or whoever configures the
// workspace (a plain member reads and simulates only), read again in the launch's transaction (`authorize`).
// The process launcher, the coverage and the sector budget come in as ports; the server binds the real ones.
//
// Each module of this folder holds one group of tools; `coordinatorTools` lists them all.
import type { CoveragePort, ProcessLaunchInput, ProcessLaunchResult, SectorBudgetPort } from "@vanr/contract";
import type { ToolDef } from "../tools";
import {
  inspectKnowledgeCoverage,
  listSectorProcesses,
  listSectorsStatus,
  triggerSectorProcess,
} from "./status";

export { PROCESS_INPUT_MAX_CHARS } from "./status";

export interface CoordinatorPorts {
  budget: SectorBudgetPort;
  /** The coverage as the person the agent acts for sees it (only the conversations they read count). */
  coverage(viewer: { workspaceId: string; userId: string }): CoveragePort;
  /** `authorize`: the person whose authority starts the run, read again inside the launch's transaction. */
  launch: {
    launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult>;
  };
}

/** The Principal Agent's tools across sectors, over the ports the server binds. */
export function coordinatorTools(ports: CoordinatorPorts): ToolDef<unknown>[] {
  return [
    listSectorsStatus(ports),
    listSectorProcesses(),
    triggerSectorProcess(ports),
    inspectKnowledgeCoverage(ports),
  ];
}
