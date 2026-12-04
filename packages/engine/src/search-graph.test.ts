import { describe, expect, test } from "bun:test";
import { boostWithGraph, type GraphEdge, pageRank, titleHeadingBoost } from "./search-graph";
import { chunkText } from "./search-query";

describe("pageRank on graphology DirectedGraph", () => {
  test("hub page with incoming links outranks leaf pages, mass sums to 1, self-loops and duplicates ignored", () => {
    const edges: GraphEdge[] = [
      { from: "a", to: "hub" },
      { from: "a", to: "hub" }, // duplicate
      { from: "b", to: "hub" },
      { from: "c", to: "hub" },
      { from: "hub", to: "hub" }, // self-loop
      { from: "c", to: "leaf" },
    ];
    const ranks = pageRank(edges);
    expect(ranks.size).toBe(5);
    const sum = [...ranks.values()].reduce((acc, v) => acc + v, 0);
    expect(sum).toBeCloseTo(1, 5);
    expect(ranks.get("hub") ?? 0).toBeGreaterThan(ranks.get("leaf") ?? 0);
    expect(ranks.get("leaf") ?? 0).toBeGreaterThan(ranks.get("a") ?? 0);
  });

  test("empty or self-loop-only edges produce an empty map", () => {
    expect(pageRank([]).size).toBe(0);
    expect(pageRank([{ from: "x", to: "x" }]).size).toBe(0);
  });

  test("runs in < 100ms on 1,000 pages with 5,000 directed edges", () => {
    const edges: GraphEdge[] = [];
    const n = 1000;
    for (let i = 0; i < n; i++) {
      // Deterministic sparse graph with a few well-connected hubs.
      for (let k = 1; k <= 5; k++) {
        const target = k === 1 ? i % 10 : (i * 31 + k * 97) % n;
        if (target !== i) edges.push({ from: `p${i}`, to: `p${target}` });
      }
    }
    const start = performance.now();
    const ranks = pageRank(edges);
    const elapsed = performance.now() - start;
    expect(ranks.size).toBe(n);
    expect(elapsed).toBeLessThan(100);
    // Hub nodes (p0..p9) should rank well above average 1/n.
    expect(ranks.get("p0") ?? 0).toBeGreaterThan(1 / n);
  });
});

describe("exact-title, heading and graph RRF boosts", () => {
  test("exact title > exact heading > title phrase > heading phrase > body only", () => {
    const exactTitle = titleHeadingBoost("deploy guide", "Deploy Guide", "Body text");
    const exactHeading = titleHeadingBoost("deploy guide", "Runbook", "# Ops\n\n## Deploy Guide\n\nSteps");
    const titlePhrase = titleHeadingBoost("deploy guide", "Production Deploy Guide Notes", "Body text");
    const headingPhrase = titleHeadingBoost("deploy guide", "Runbook", "## Full Deploy Guide Steps\n\nText");
    const bodyOnly = titleHeadingBoost("deploy guide", "Runbook", "Read the deploy guide carefully.");

    expect(exactTitle).toBeGreaterThan(exactHeading);
    expect(exactHeading).toBeGreaterThan(titlePhrase);
    expect(titlePhrase).toBeGreaterThan(headingPhrase);
    expect(headingPhrase).toBeGreaterThan(bodyOnly);
    expect(bodyOnly).toBe(0);
  });

  test("recognizes single-level and truncated continuation breadcrumbs without misclassifying prose", () => {
    const md = [
      "# Deploy Guide",
      "",
      "First paragraph describing pre-flight checklist items for production releases across clusters.",
      "",
      "Second paragraph explaining rollback verification steps after canary checks finish.",
    ].join("\n");
    const chunks = chunkText([{ text: md }], 110);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const continuation = chunks.at(-1)?.text ?? "";
    const exactHeading = titleHeadingBoost("deploy guide", "Runbook", "# Deploy Guide\n\nBody");
    expect(titleHeadingBoost("deploy guide", "Runbook", continuation)).toBe(exactHeading);
    expect(titleHeadingBoost("deploy guide", "Runbook", "# Deploy Gui…\n\nBody")).toBe(exactHeading);
    // Plain first-line prose without `# ` or ` > ` is never treated as a heading.
    expect(titleHeadingBoost("deploy guide", "Runbook", "Deploy Guide\n\nPlain prose paragraph.")).toBe(0);
  });

  test("boostWithGraph promotes wiki hubs and exact titles without touching non-wiki graph scores", () => {
    const ranks = pageRank([
      { from: "p1", to: "hub" },
      { from: "p2", to: "hub" },
      { from: "p3", to: "hub" },
    ]);
    const hits = boostWithGraph(
      [
        {
          sourceKind: "wiki",
          sourceId: "isolated",
          title: "Notes",
          text: "onboarding info",
          score: 0.02,
          tieId: 1,
        },
        {
          sourceKind: "wiki",
          sourceId: "hub",
          title: "Notes",
          text: "onboarding info",
          score: 0.02,
          tieId: 2,
        },
        {
          sourceKind: "message",
          sourceId: "hub",
          title: "Notes",
          text: "onboarding info",
          score: 0.02,
          tieId: 3,
        },
      ],
      "onboarding",
      ranks,
    );
    // Wiki hub rises above isolated wiki and above a message that happens to share the same id.
    expect(hits[0]?.sourceKind).toBe("wiki");
    expect(hits[0]?.sourceId).toBe("hub");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
    expect(hits.find((h) => h.sourceKind === "message")?.score).toBe(0.02);
  });
});
