// The decisions area: everything that waits on a person, each decided where it stands, what was already
// decided, and one item's page with its full evidence.
import "../../styles/decisions.css";
import type { AreaModule } from "../../app/areas.ts";
import { DecisionScreen } from "./Decision.tsx";
import { DecisionsScreen } from "./Queue.tsx";

export const screens: AreaModule<"decisions">["screens"] = {
  decisions: DecisionsScreen,
  decision: DecisionScreen,
};
