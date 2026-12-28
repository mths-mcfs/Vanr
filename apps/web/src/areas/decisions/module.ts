import "../../styles/decisions.css";
import type { AreaModule } from "../../app/areas.ts";
import { DecisionScreen } from "./Decision.tsx";
import { DecisionsScreen } from "./Queue.tsx";

export const screens: AreaModule<"decisions">["screens"] = {
  decisions: DecisionsScreen,
  decision: DecisionScreen,
};
