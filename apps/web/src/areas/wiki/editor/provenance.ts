// Discrete per-block Human vs Agent authorship gutter decorations for the wiki editor.
// Pure ProseMirror decorations: never mutates document content or blocks typing/collaboration.
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import type { WikiProvenanceBlock } from "@vanr/contract";

export interface ProvenanceOverlay {
  blocks: readonly WikiProvenanceBlock[];
  humanLabel: string;
  agentLabel: string;
  titleFor: (block: WikiProvenanceBlock) => string;
}

type State = { overlay: ProvenanceOverlay | null; marks: DecorationSet };

export const provenanceKey = new PluginKey<State>("wiki-provenance");

function buildDecorations(doc: Node, overlay: ProvenanceOverlay | null): DecorationSet {
  if (overlay === null || overlay.blocks.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  let offset = 0;
  for (let index = 0; index < doc.childCount; index++) {
    const child = doc.child(index);
    const entry = overlay.blocks[index];
    if (entry !== undefined) {
      const label = entry.authorKind === "agent" ? overlay.agentLabel : overlay.humanLabel;
      decorations.push(
        Decoration.node(offset, offset + child.nodeSize, {
          class: `wiki-provenance__block wiki-provenance__block--${entry.authorKind}`,
          "data-author-kind": entry.authorKind,
          "data-provenance-label": label,
          title: overlay.titleFor(entry),
        }),
      );
    }
    offset += child.nodeSize;
  }
  return DecorationSet.create(doc, decorations);
}

/** Displays discrete Human vs Agent gutter markers on each top-level block when toggled on. */
export const provenanceBlocks = () =>
  $prose(
    () =>
      new Plugin<State>({
        key: provenanceKey,
        state: {
          init: () => ({ overlay: null, marks: DecorationSet.empty }),
          apply(tr, prev) {
            const next = tr.getMeta(provenanceKey) as ProvenanceOverlay | null | undefined;
            if (next === undefined && !tr.docChanged) return prev;
            const overlay = next === undefined ? prev.overlay : next;
            return { overlay, marks: buildDecorations(tr.doc, overlay) };
          },
        },
        props: {
          decorations: (state) => provenanceKey.getState(state)?.marks,
        },
      }),
  );
