// Lightweight sidebar entry for the Knowledge column. Kept separate from `areas/wiki/module.ts`
// so Drive, Bases and Search never pull the wiki editor bundle (Milkdown/ProseMirror/Yjs/Hocuspocus).
import "../../styles/wiki.css";

export { WikiSidebar } from "./index/WikiSidebar.tsx";
