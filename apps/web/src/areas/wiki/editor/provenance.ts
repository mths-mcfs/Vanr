// Discrete per-block Human vs Agent authorship gutter decorations for the wiki editor.
// Aligns provenance blocks with ProseMirror's top-level nodes using block type + normalized content
// fingerprints (LCS alignment) rather than fragile raw array indices, so setext headings or edits
// never shift stamps onto neighboring blocks.
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import type { WikiProvenanceBlock, WikiProvenanceBlockType } from "@vanr/contract";
import {
  extractProseBlockText,
  proseNodeBlockType,
  provenanceBlockHash,
} from "@vanr/engine/wiki/provenance-hash";

export { extractProseBlockText };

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

interface NodeFingerprint {
  blockType: WikiProvenanceBlockType;
  textHash: string;
}

// ProseMirror top-level nodes are immutable, so unchanged blocks keep object identity
// across keystrokes. WeakMap holds no strong references to replaced nodes.
const nodeFingerprintCache = new WeakMap<Node, NodeFingerprint>();

function fingerprintNode(child: Node): NodeFingerprint {
  const cached = nodeFingerprintCache.get(child);
  if (cached !== undefined) return cached;
  const blockType = proseNodeBlockType(child.type.name);
  const text = blockType === "thematic_break" ? "" : extractProseBlockText(child);
  const fingerprint: NodeFingerprint = {
    blockType,
    textHash: provenanceBlockHash(text),
  };
  nodeFingerprintCache.set(child, fingerprint);
  return fingerprint;
}

export function collectDocBlocks(doc: Node): DocBlockNode[] {
  const count = doc.childCount;
  const out: DocBlockNode[] = new Array(count);
  let offset = 0;
  for (let index = 0; index < count; index++) {
    const child = doc.child(index);
    const { blockType, textHash } = fingerprintNode(child);
    out[index] = {
      index,
      offset,
      nodeSize: child.nodeSize,
      blockType,
      textHash,
    };
    offset += child.nodeSize;
  }
  return out;
}

const MAX_LCS_CELLS = 250_000;

function anchorKey(block: Pick<DocBlockNode, "blockType" | "textHash">): string {
  return `${block.blockType}\0${block.textHash}`;
}

/**
 * Expands the untrimmed middle `[prefix..dEnd]` / `[prefix..pEnd]` rightward into the candidate
 * matching suffix whenever any key in the middle also appears in the suffix. The remaining suffix
 * `(boundary..n-1]` is guaranteed disjoint from the middle, preserving exact leftmost-match
 * tie-breaking of the original LCS backtrack on duplicate blocks.
 */
function shrinkSafeSuffixBoundary(
  docBlocks: readonly Pick<DocBlockNode, "blockType" | "textHash">[],
  provBlocks: readonly WikiProvenanceBlock[],
  prefix: number,
  dEnd: number,
  pEnd: number,
  n: number,
): number {
  const lastSuffixPos = new Map<string, number>();
  for (let s = dEnd + 1; s < n; s++) {
    const sb = docBlocks[s];
    if (sb) lastSuffixPos.set(anchorKey(sb), s);
  }
  let boundary = dEnd;
  for (let di = prefix; di <= dEnd; di++) {
    const db = docBlocks[di];
    if (!db) continue;
    const r = lastSuffixPos.get(anchorKey(db));
    if (r !== undefined && r > boundary) boundary = r;
  }
  for (let pi = prefix; pi <= pEnd; pi++) {
    const pb = provBlocks[pi];
    if (!pb) continue;
    const r = lastSuffixPos.get(anchorKey(pb));
    if (r !== undefined && r > boundary) boundary = r;
  }
  for (let t = dEnd + 1; t <= boundary; t++) {
    const tb = docBlocks[t];
    if (!tb) continue;
    const r = lastSuffixPos.get(anchorKey(tb));
    if (r !== undefined && r > boundary) boundary = r;
  }
  return boundary;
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

  // Cap DP at 500x500 before trimming so huge documents preserve the linear fallback.
  if (n * m > MAX_LCS_CELLS) {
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

  // Common prefix anchors are always chosen first by the original top-left LCS backtrack.
  let prefix = 0;
  while (prefix < n && prefix < m && sameAnchor(prefix, prefix)) {
    matched[prefix] = provBlocks[prefix];
    prefix++;
  }
  if (prefix === n || prefix === m) return matched;

  // Locate the maximal matching suffix after the prefix.
  let dEnd = n - 1;
  let pEnd = m - 1;
  while (dEnd >= prefix && pEnd >= prefix && sameAnchor(dEnd, pEnd)) {
    dEnd--;
    pEnd--;
  }

  const rawMidDoc = dEnd - prefix + 1;
  const rawMidProv = pEnd - prefix + 1;

  // O(n) fast paths for single-block keystroke edits, inserts, and deletes.
  // Single-block edit matches original LCS unless prov[prefix] equals the first suffix block.
  if (rawMidDoc === 1 && rawMidProv === 1 && (dEnd === n - 1 || !sameAnchor(dEnd + 1, prefix))) {
    if (docBlocks[prefix]?.blockType === provBlocks[prefix]?.blockType) {
      matched[prefix] = provBlocks[prefix];
    }
    for (let di = dEnd + 1, pi = pEnd + 1; di < n; di++, pi++) {
      matched[di] = provBlocks[pi];
    }
    return matched;
  }
  if ((rawMidDoc === 1 && rawMidProv === 0) || (rawMidDoc === 0 && rawMidProv === 1)) {
    for (let di = dEnd + 1, pi = pEnd + 1; di < n; di++, pi++) {
      matched[di] = provBlocks[pi];
    }
    return matched;
  }

  // Keep only the disjoint tail of the candidate suffix to preserve duplicate-block tie-breaking.
  if (dEnd < n - 1) {
    const delta = pEnd - dEnd;
    let boundary = dEnd;
    if (rawMidDoc + rawMidProv <= 4) {
      let collides = false;
      outer: for (let s = dEnd + 1; s < n; s++) {
        const sb = docBlocks[s];
        if (!sb) continue;
        for (let di = prefix; di <= dEnd; di++) {
          const db = docBlocks[di];
          if (db && db.blockType === sb.blockType && db.textHash === sb.textHash) {
            collides = true;
            break outer;
          }
        }
        for (let pi = prefix; pi <= pEnd; pi++) {
          const pb = provBlocks[pi];
          if (pb && pb.blockType === sb.blockType && pb.textHash === sb.textHash) {
            collides = true;
            break outer;
          }
        }
      }
      if (collides) {
        boundary = shrinkSafeSuffixBoundary(docBlocks, provBlocks, prefix, dEnd, pEnd, n);
      }
    } else {
      boundary = shrinkSafeSuffixBoundary(docBlocks, provBlocks, prefix, dEnd, pEnd, n);
    }
    dEnd = boundary;
    pEnd = boundary + delta;
  }

  for (let di = dEnd + 1, pi = pEnd + 1; di < n; di++, pi++) {
    matched[di] = provBlocks[pi];
  }

  const dLen = dEnd - prefix + 1;
  const pLen = pEnd - prefix + 1;
  if (dLen === 0 || pLen === 0) return matched;

  // Standard LCS dynamic programming table on the untrimmed middle [prefix..dEnd] x [prefix..pEnd].
  const stride = pLen + 1;
  const dp = new Int32Array((dLen + 1) * stride);
  for (let i = dLen - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextRowOff = rowOff + stride;
    const di = prefix + i;
    for (let j = pLen - 1; j >= 0; j--) {
      if (sameAnchor(di, prefix + j)) {
        dp[rowOff + j] = (dp[nextRowOff + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRowOff + j] ?? 0;
        const right = dp[rowOff + j + 1] ?? 0;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < dLen && j < pLen) {
    const di = prefix + i;
    const pi = prefix + j;
    if (sameAnchor(di, pi)) {
      pairs.push([di, pi]);
      matched[di] = provBlocks[pi];
      i++;
      j++;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
      i++;
    } else {
      j++;
    }
  }

  // Fill 1:1 gaps between matched anchors where block count and block types align cleanly
  // (e.g., an inline-edited paragraph or slightly differently formatted markdown block).
  const anchors: [number, number][] = [[prefix - 1, prefix - 1], ...pairs, [dEnd + 1, pEnd + 1]];
  for (let a = 0; a < anchors.length - 1; a++) {
    const start = anchors[a];
    const end = anchors[a + 1];
    if (!start || !end) continue;
    const gapDoc = end[0] - start[0] - 1;
    const gapProv = end[1] - start[1] - 1;
    if (gapDoc > 0 && gapDoc === gapProv) {
      for (let k = 1; k <= gapDoc; k++) {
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
