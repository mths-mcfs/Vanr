// The files area: the Drive (with the trash and the preview of each file), the workspace's search and
// the bases, with each base's views and rows.
import "../../styles/files.css";
import { lazy } from "react";
import type { AreaModule } from "../../app/areas.ts";
import { BasesScreen } from "./bases/Bases.tsx";
import { DriveScreen } from "./drive/Drive.tsx";
import { SearchScreen } from "./search/Search.tsx";

const BaseScreen = lazy(() => import("./bases/Base.tsx").then((module) => ({ default: module.BaseScreen })));
const RowScreen = lazy(() => import("./bases/Row.tsx").then((module) => ({ default: module.RowScreen })));

export const screens: AreaModule<"files">["screens"] = {
  files: DriveScreen,
  search: SearchScreen,
  bases: BasesScreen,
  base: BaseScreen,
  baseRow: RowScreen,
};
