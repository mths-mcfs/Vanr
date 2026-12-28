import "../../styles/debates.css";
import type { AreaModule } from "../../app/areas.ts";
import { DebateScreen } from "./Debate.tsx";
import { DebatesScreen } from "./Debates.tsx";

export const screens: AreaModule<"debates">["screens"] = {
  debates: DebatesScreen,
  debate: DebateScreen,
};
