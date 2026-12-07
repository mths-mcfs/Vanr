// The decisions area: one queue for what waits on a person.
// Its screens come with the area's own PR; until then each route shows what the area is for.
import type { AreaModule } from "../../app/areas.ts";

export const screens: AreaModule<"decisions">["screens"] = {};
