// The decisions area: one queue for everything that waits on a person, with the knowledge coverage on top,
// and one item's page, shaped by its kind.
import "../../styles/decisions.css";
import type { AreaModule } from "../../app/areas.ts";
import { DecisionScreen } from "./Decision.tsx";
import { DecisionsScreen } from "./Queue.tsx";

export const screens: AreaModule<"decisions">["screens"] = {
  decisions: DecisionsScreen,
  decision: DecisionScreen,
};
