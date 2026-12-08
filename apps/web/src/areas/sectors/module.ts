// The sectors area: the hub of the business's parts, and one sector's workspace with its kill switch,
// budget, knowledge coverage, processes, local knowledge, decisions, exception chat and access.
import "../../styles/sectors.css";
import type { AreaModule } from "../../app/areas.ts";
import { SectorScreen } from "./Sector.tsx";
import { SectorsScreen } from "./Sectors.tsx";

export const screens: AreaModule<"sectors">["screens"] = {
  sectors: SectorsScreen,
  sector: SectorScreen,
};
