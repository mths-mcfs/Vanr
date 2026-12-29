import "./styles/layout.css";
import "./styles/toc-about.css";
import "./styles/editor.css";
import "./styles/blocks.css";
import "./styles/menus.css";
import "./styles/promotion.css";
import "./styles/history.css";
import "./styles/notes.css";
import "./styles/whiteboard.css";
import "./styles/git.css";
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
