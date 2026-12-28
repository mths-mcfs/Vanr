import "../../styles/wiki.css";
import { lazy } from "react";
import type { AreaModule } from "../../app/areas.ts";
import { WikiIndexScreen } from "./index/WikiIndex.tsx";

const WikiPageScreen = lazy(() =>
  import("./page/Page.tsx").then((module) => ({ default: module.WikiPageScreen })),
);

export const screens: AreaModule<"wiki">["screens"] = {
  wiki: WikiIndexScreen,
  wikiPage: WikiPageScreen,
};
