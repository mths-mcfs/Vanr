import "../../styles/desk.css";
import type { AreaModule } from "../../app/areas.ts";
import { BridgesSection } from "./BridgesSection.tsx";
import { DeskScreen } from "./DeskScreen.tsx";

export const screens: AreaModule<"desk">["screens"] = {
  desk: DeskScreen,
  deskConversation: DeskScreen,
};

export const settings: AreaModule<"desk">["settings"] = {
  bridges: BridgesSection,
};
