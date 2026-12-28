import "../../styles/processes.css";
import type { AreaModule } from "../../app/areas.ts";
import { ProcessScreen } from "./Process.tsx";
import { ProcessesScreen } from "./Processes.tsx";
import { ProcessRunScreen } from "./ProcessRun.tsx";

export const screens: AreaModule<"processes">["screens"] = {
  processes: ProcessesScreen,
  process: ProcessScreen,
  processRun: ProcessRunScreen,
};
