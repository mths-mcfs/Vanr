// Discrete per-block Human vs Agent authorship gutter decorations for the wiki editor.
// Aligns provenance blocks with ProseMirror's top-level nodes using block type + normalized content
// fingerprints (LCS alignment) rather than fragile raw array indices, so setext headings or edits
// never shift stamps onto neighboring blocks.
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import type { WikiProvenanceBlock, WikiProvenanceBlockType } from "@vanr/contract";
import { provenanceBlockHash } from "@vanr/engine/wiki/provenance";

export interface ProvenanceOverlay {
  blocks: readonly WikiProvenanceBlock[];
  humanLabel: string;
  agentLabel: string;
  titleFor: (block: WikiProvenanceBlock) => string;
}

type State = { overlay: ProvenanceOverlay | null; marks: DecorationSet };

export const provenanceKey = new PluginKey<State>("wiki-provenance");

interface DocBlockNode {
  index: number;
  offset: number;
  nodeSize: number;
  blockType: WikiProvenanceBlockType;
  textHash: string;
}

function proseNodeBlockType(name: string): WikiProvenanceBlockType {
  switch (name) {
    case "heading":
      return "heading";
    case "code_block":
    case "fence":
      return "code";
    case "blockquote":
      return "blockquote";
    case "bullet_list":
    case "ordered_list":
      return "list";
    case "table":
      return "table";
    case "hr":
    case "horizontal_rule":
      return "thematic_break";
    default:
      return "paragraph";
  }
}

/**
 * Extracts normalized block text from a ProseMirror top-level node matching `splitMarkdownBlocks`:
 * separates child blocks (list items, table cells, multi-paragraph quotes) with spaces and
 * extracts display text from inline `wiki_link`, `wiki_raw`, `image`, and `hardbreak` atoms.
 */
export function extractProseBlockText(node: Node): string {
  return node.textBetween(0, node.content.size, " ", (leaf) => {
    if (leaf.type.name === "wiki_link") {
      const raw = String(leaf.attrs.raw ?? "");
      const inner = raw.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
      const pipe = inner.indexOf("|");
      return pipe >= 0 ? inner.slice(pipe + 1) : inner;
    }
    if (leaf.type.name === "wiki_raw") {
      return String(leaf.attrs.raw ?? "");
    }
    if (leaf.type.name === "hardbreak") return " ";
    if (leaf.type.name === "image") return String(leaf.attrs.alt ?? "");
    return "";
  });
}

export function collectDocBlocks(doc: Node): DocBlockNode[] {
  const out: DocBlockNode[] = [];
  let offset = 0;
  for (let index = 0; index < doc.childCount; index++) {
    const child = doc.child(index);
    const blockType = proseNodeBlockType(child.type.name);
    const text = blockType === "thematic_break" ? "" : extractProseBlockText(child);
    out.push({
      index,
      offset,
      nodeSize: child.nodeSize,
      blockType,
      textHash: provenanceBlockHash(text),
    });
    offset += child.nodeSize;
  }
  return out;
}

/**
 * Aligns ProseMirror top-level nodes against provenance blocks using Longest Common Subsequence
 * over `(blockType, textHash)`, then fills equal-length 1:1 gaps of matching block type.
 */
export function alignProvenanceBlocks(
  docBlocks: readonly Pick<DocBlockNode, "blockType" | "textHash">[],
  provBlocks: readonly WikiProvenanceBlock[],
): (WikiProvenanceBlock | undefined)[] {
  const n = docBlocks.length;
  const m = provBlocks.length;
  const matched: (WikiProvenanceBlock | undefined)[] = new Array(n).fill(undefined);
  if (n === 0 || m === 0) return matched;

  const sameAnchor = (di: number, pi: number) => {
    const d = docBlocks[di];
    const p = provBlocks[pi];
    if (!d || !p) return false;
    return d.blockType === p.blockType && d.textHash === p.textHash;
  };

  // Standard LCS dynamic programming table (n, m are top-level blocks; cap DP at 500x500 for safety).
  if (n * m <= 250_000) {
    const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      if (!row || !nextRow) continue;
      for (let j = m - 1; j >= 0; j--) {
        if (sameAnchor(i, j)) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
        }
      }
    }

    const pairs: [number, number][] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (sameAnchor(i, j)) {
        pairs.push([i, j]);
        i++;
        j++;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        i++;
      } else {
        j++;
      }
    }

    for (const [di, pi] of pairs) {
      matched[di] = provBlocks[pi];
    }

    // Fill 1:1 gaps between matched anchors where block count and block types align cleanly
    // (e.g., an inline-edited paragraph or slightly differently formatted markdown block).
    const anchors: [number, number][] = [[-1, -1], ...pairs, [n, m]];
    for (let a = 0; a < anchors.length - 1; a++) {
      const start = anchors[a];
      const end = anchors[a + 1];
      if (!start || !end) continue;
      const dLen = end[0] - start[0] - 1;
      const pLen = end[1] - start[1] - 1;
      if (dLen > 0 && dLen === pLen) {
        for (let k = 1; k <= dLen; k++) {
          const di = start[0] + k;
          const pi = start[1] + k;
          if (docBlocks[di]?.blockType === provBlocks[pi]?.blockType) {
            matched[di] = provBlocks[pi];
          }
        }
      }
    }
    return matched;
  }

  // Fallback for exceptionally huge documents (>500 blocks): linear scan matching by anchor.
  let pi = 0;
  for (let di = 0; di < n && pi < m; di++) {
    if (sameAnchor(di, pi)) {
      matched[di] = provBlocks[pi];
      pi++;
    } else if (docBlocks[di]?.blockType === provBlocks[pi]?.blockType && n === m) {
      matched[di] = provBlocks[pi];
      pi++;
    }
  }
  return matched;
}

function buildDecorations(doc: Node, overlay: ProvenanceOverlay | null): DecorationSet {
  if (overlay === null || overlay.blocks.length === 0) return DecorationSet.empty;
  const docBlocks = collectDocBlocks(doc);
  const aligned = alignProvenanceBlocks(docBlocks, overlay.blocks);
  const decorations: Decoration[] = [];

  for (let index = 0; index < docBlocks.length; index++) {
    const blockNode = docBlocks[index];
    const entry = aligned[index];
    if (!blockNode || !entry) continue;
    const label = entry.authorKind === "agent" ? overlay.agentLabel : overlay.humanLabel;
    decorations.push(
      Decoration.node(blockNode.offset, blockNode.offset + blockNode.nodeSize, {
        class: `wiki-provenance__block wiki-provenance__block--${entry.authorKind}`,
        "data-author-kind": entry.authorKind,
        "data-provenance-label": label,
        title: overlay.titleFor(entry),
      }),
    );
  }
  return DecorationSet.create(doc, decorations);
}

/** Displays discrete Human vs Agent gutter markers on each aligned top-level block when toggled on. */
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
