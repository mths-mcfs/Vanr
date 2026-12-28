import "../../styles/sectors.css";
import type { AreaModule } from "../../app/areas.ts";
import { SectorScreen } from "./Sector.tsx";
import { SectorsScreen } from "./Sectors.tsx";

export const screens: AreaModule<"sectors">["screens"] = {
  sectors: SectorsScreen,
  sector: SectorScreen,
};
