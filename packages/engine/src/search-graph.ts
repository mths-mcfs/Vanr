// Viewer-scoped wiki link graph ranking (PageRank on graphology DirectedGraph) and exact-title /
// Markdown heading RRF boosts. Pure (no database): the server layer pre-filters page_links for the
// viewer (both source and target endpoints via readablePagesSql) before passing edges here.
import { DirectedGraph } from "graphology";
import { words } from "./search-query";

export interface GraphEdge {
  readonly from: string;
  readonly to: string;
}

export interface PageRankOptions {
  /** Damping factor (default 0.85). */
  damping?: number;
  /** Maximum power-iteration rounds (default 40). */
  maxIterations?: number;
  /** L1 convergence threshold (default 1e-6). */
  tolerance?: number;
}

/**
 * Pure-TS damped power-iteration PageRank over a `graphology` `DirectedGraph`.
 * Self-loops and duplicate directed edges are ignored; dangling nodes redistribute mass uniformly.
 * Edges MUST already be viewer-filtered on both endpoints before calling.
 */
export function pageRank(edges: readonly GraphEdge[], opts: PageRankOptions = {}): Map<string, number> {
  const graph = new DirectedGraph();
  for (const e of edges) {
    if (!e.from || !e.to || e.from === e.to) continue;
    graph.mergeDirectedEdge(e.from, e.to);
  }
  const n = graph.order;
  const out = new Map<string, number>();
  if (n === 0) return out;

  const nodes = graph.nodes();
  const idx = new Map<string, number>();
  for (let i = 0; i < n; i++) idx.set(nodes[i] as string, i);

  // CSR layout keeps the power-iteration loop allocation-free (< 5 ms on 1,000 nodes).
  const offsets = new Int32Array(n + 1);
  const outDeg = new Int32Array(n);
  let totalEdges = 0;
  for (let i = 0; i < n; i++) {
    const deg = graph.outDegree(nodes[i] as string);
    outDeg[i] = deg;
    offsets[i] = totalEdges;
    totalEdges += deg;
  }
  offsets[n] = totalEdges;

  const targets = new Int32Array(totalEdges);
  for (let i = 0; i < n; i++) {
    let cursor = offsets[i] as number;
    graph.forEachOutNeighbor(nodes[i] as string, (neighbor) => {
      targets[cursor++] = idx.get(neighbor) as number;
    });
  }

  const d = opts.damping ?? 0.85;
  const maxIter = opts.maxIterations ?? 40;
  const tol = opts.tolerance ?? 1e-6;
  const invN = 1 / n;

  let cur = new Float64Array(n).fill(invN);
  let next = new Float64Array(n);

  for (let iter = 0; iter < maxIter; iter++) {
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      if ((outDeg[i] as number) === 0) dangling += cur[i] as number;
    }
    const base = (1 - d) * invN + d * dangling * invN;
    next.fill(base);
    for (let i = 0; i < n; i++) {
      const deg = outDeg[i] as number;
      if (deg === 0) continue;
      const share = (d * (cur[i] as number)) / deg;
      const start = offsets[i] as number;
      const end = offsets[i + 1] as number;
      for (let e = start; e < end; e++) {
        const to = targets[e] as number;
        next[to] = (next[to] as number) + share;
      }
    }
    let diff = 0;
    for (let i = 0; i < n; i++) diff += Math.abs((next[i] as number) - (cur[i] as number));
    const tmp = cur;
    cur = next;
    next = tmp;
    if (diff < tol) break;
  }

  for (let i = 0; i < n; i++) out.set(nodes[i] as string, cur[i] as number);
  return out;
}

const HEADING_RE = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;

function extractHeadings(text: string): string[] {
  const headings: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      const marker = f[1] as string;
      const ch = marker[0] as "`" | "~";
      const rest = (f[2] ?? "").trim();
      if (fenceChar === null) {
        if (ch === "`" && rest.includes("`")) continue;
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (ch === fenceChar && marker.length >= fenceLen && rest === "") {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;
    const h = HEADING_RE.exec(line);
    if (h) {
      const rawHeading = (h[1] as string).trim();
      headings.push(rawHeading);
      if (rawHeading.includes(" > ")) {
        for (const seg of rawHeading.split(" > ")) {
          const trimmed = seg.trim();
          if (trimmed) headings.push(trimmed);
        }
      }
    } else if (i === 0 && line.includes(" > ")) {
      for (const seg of line.split(" > ")) {
        const trimmed = seg.trim();
        if (trimmed) headings.push(trimmed);
      }
    }
  }
  return headings;
}

/**
 * RRF-scaled boost for exact title or Markdown heading matches (and whole-word phrase matches in titles/headings).
 */
export function titleHeadingBoost(query: string, title: string, text: string, rrfK = 60): number {
  const qNorm = words(query).join(" ");
  if (!qNorm) return 0;
  const unit = 1 / (rrfK + 1);
  const tNorm = words(title).join(" ");
  if (tNorm === qNorm) return unit;

  const headings = extractHeadings(text);
  let headingPhrase = false;
  for (const h of headings) {
    const truncated = h.endsWith("…");
    const hNorm = words(truncated ? h.slice(0, -1) : h).join(" ");
    if (!hNorm) continue;
    if (hNorm === qNorm) return 0.6 * unit;
    if (truncated && hNorm.length >= 4 && qNorm.startsWith(hNorm)) return 0.6 * unit;
    if (` ${hNorm} `.includes(` ${qNorm} `)) headingPhrase = true;
  }

  if (tNorm && ` ${tNorm} `.includes(` ${qNorm} `)) return 0.25 * unit;
  if (headingPhrase) return 0.15 * unit;
  return 0;
}

export interface RankableHit {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly title: string;
  readonly text: string;
  readonly score: number;
  readonly tieId?: number;
}

/**
 * Combines base RRF scores with exact-title/heading RRF boosts and viewer-scoped wiki PageRank boosts.
 */
export function boostWithGraph<T extends RankableHit>(
  hits: readonly T[],
  query: string,
  pageRanks?: ReadonlyMap<string, number>,
  rrfK = 60,
): (T & { score: number })[] {
  let maxRank = 0;
  if (pageRanks) {
    for (const r of pageRanks.values()) if (r > maxRank) maxRank = r;
  }
  const unit = 1 / (rrfK + 1);
  const ranked = hits.map((hit, order) => {
    const th = titleHeadingBoost(query, hit.title, hit.text, rrfK);
    const pr = hit.sourceKind === "wiki" && maxRank > 0 && pageRanks ? (pageRanks.get(hit.sourceId) ?? 0) : 0;
    const graphBoost = pr > 0 ? 0.5 * (pr / maxRank) * unit : 0;
    return {
      hit: { ...hit, score: hit.score + th + graphBoost },
      tieId: hit.tieId ?? 0,
      order,
    };
  });
  ranked.sort((a, b) => b.hit.score - a.hit.score || a.tieId - b.tieId || a.order - b.order);
  return ranked.map((r) => r.hit);
}
