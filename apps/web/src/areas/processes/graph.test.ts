import { describe, expect, test } from "bun:test";
import { validateProcessSpec } from "@vanr/engine/process-spec";
import { graphShape, graphToSpec, type StepCardData, specToGraph } from "./graph.ts";
import { addEdge, addStep, labelEdge, moveStep, newStep, removeStep, setEntry } from "./spec.ts";
import { invoiceSpec } from "./testing.test.ts";

const card = (step: { id: string; title: string }, entry: boolean): StepCardData => ({
  title: step.title,
  ...(entry ? { badge: "First" } : {}),
});
const make = (id: string, kind: Parameters<typeof newStep>[0]) => newStep(kind, id, "New", "Say what to do.");

describe("the spec on the canvas and back", () => {
  test("each step is a card at its saved place and each edge an arrow labeled with its branch", () => {
    const graph = specToGraph(invoiceSpec(), card);
    expect(graph.nodes.map((node) => [node.id, node.data.title, node.position])).toEqual([
      ["check", "Check the invoice", { x: 0, y: 0 }],
      ["approve", "Finance signs off", { x: 320, y: 0 }],
      ["pay", "Mark it paid", { x: 640, y: 0 }],
    ]);
    expect(graph.nodes[0]?.data.badge).toBe("First");
    expect(graph.edges).toEqual([
      { id: "check->approve", source: "check", target: "approve" },
      { id: "approve->pay:approve", source: "approve", target: "pay", label: "approve", tone: "decision" },
    ]);
  });

  test("an untouched graph gives back the very same spec, every field the canvas does not show included", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const back = graphToSpec(spec, graph.nodes, graph.edges, make);
    expect(back.issues).toEqual([]);
    expect(back.spec).toEqual(spec);
    // Config, context and model survive though no card carries them.
    expect(back.spec.steps[1]).toEqual(spec.steps[1] as (typeof back.spec.steps)[number]);
  });

  test("moving a card moves only that step's ui", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const moved = graph.nodes.map((node) =>
      node.id === "pay" ? { ...node, position: { x: 700, y: 120 } } : node,
    );
    const back = graphToSpec(spec, moved, graph.edges, make).spec;
    expect(back.steps[2]?.ui).toEqual({ x: 700, y: 120 });
    expect({ ...back, steps: back.steps.slice(0, 2) }).toEqual({ ...spec, steps: spec.steps.slice(0, 2) });
  });

  test("a card from the palette becomes a step of its kind; connecting it makes the spec runnable again", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const added = [
      ...graph.nodes,
      {
        id: "agent_task-1",
        data: { title: "Agent task", stepKind: "agent_task" as const },
        position: { x: 960, y: 0 },
      },
    ];
    const loose = graphToSpec(spec, added, graph.edges, make);
    expect(loose.spec.steps.at(-1)).toEqual({
      id: "agent_task-1",
      kind: "agent_task",
      title: "New",
      config: { instructions: "Say what to do." },
      ui: { x: 960, y: 0 },
    });
    expect(loose.issues.map((issue) => issue.code)).toEqual(["unreachable"]);
    const linked = graphToSpec(
      loose.spec,
      added,
      [...graph.edges, { id: "edge-1", source: "pay", target: "agent_task-1" }],
      make,
    );
    expect(linked.issues).toEqual([]);
    expect(linked.spec.edges.at(-1)).toEqual({ from: "pay", to: "agent_task-1" });
  });

  test("removing a card drops its step and edges; the entry stays while its step exists", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const back = graphToSpec(
      spec,
      graph.nodes.filter((node) => node.id !== "pay"),
      graph.edges.filter((edge) => edge.target !== "pay"),
      make,
    );
    expect(back.spec.steps.map((step) => step.id)).toEqual(["check", "approve"]);
    expect(back.spec.entry).toBe("check");
    expect(back.issues).toEqual([]);
  });

  test("a card removed and brought back by Undo comes back as its whole step, with the entry and its arrows", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const removed = graphToSpec(
      spec,
      graph.nodes.filter((node) => node.id !== "check"),
      graph.edges.filter((edge) => edge.source !== "check"),
      make,
    ).spec;
    expect(removed.steps.map((step) => step.id)).toEqual(["approve", "pay"]);
    expect(removed.entry).toBe("approve");
    // Undo hands back the graph from before the removal, each card with the data it was drawn with.
    const back = graphToSpec(removed, graph.nodes, graph.edges, make);
    expect(back.issues).toEqual([]);
    expect(back.spec).toEqual(spec);
  });

  test("palette cards brought back by Undo take back the entry their graph had", () => {
    const empty = { ...invoiceSpec(), entry: undefined, steps: [], edges: [] };
    const palette = (id: string) => ({ id, data: { title: "Agent task", stepKind: "agent_task" as const } });
    const nodes = [palette("a-1"), palette("a-2")];
    const edges = [{ id: "edge-1", source: "a-1", target: "a-2" }];
    const linked = graphToSpec(empty, nodes, edges, make).spec;
    expect(linked.entry).toBe("a-1");
    const removed = graphToSpec(linked, nodes.slice(1), [], make).spec;
    expect(removed.entry).toBe("a-2");
    // Without the entry recalled, the card comes back under the step that took its place.
    expect(graphToSpec(removed, nodes, edges, make).issues.map((issue) => issue.code)).toContain(
      "entry_has_incoming",
    );
    const back = graphToSpec(removed, nodes, edges, make, "a-1");
    expect(back.issues).toEqual([]);
    expect(back.spec.entry).toBe("a-1");
    // The shape leaves positions aside and tells arrows apart by their branch.
    expect(graphShape(nodes, edges)).toBe(
      graphShape(
        nodes.map((node) => ({ ...node, position: { x: 9, y: 9 } })),
        edges,
      ),
    );
    expect(graphShape(nodes, edges)).not.toBe(
      graphShape(nodes, [{ id: "edge-1", source: "a-1", target: "a-2", label: "yes" }]),
    );
  });

  test("an arrow to a card that is gone, or a card of no known kind, is dropped instead of breaking the spec", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const back = graphToSpec(
      spec,
      [...graph.nodes, { id: "mystery-1", data: { title: "?" } }],
      [...graph.edges, { id: "edge-9", source: "pay", target: "ghost" }],
      make,
    );
    expect(back.spec.steps.map((step) => step.id)).toEqual(["check", "approve", "pay"]);
    expect(back.spec.edges).toEqual(spec.edges);
  });

  test("a cycle drawn on the canvas comes back as the draft with its issue, not lost", () => {
    const spec = invoiceSpec();
    const graph = specToGraph(spec, card);
    const back = graphToSpec(
      spec,
      graph.nodes,
      [...graph.edges, { id: "edge-1", source: "pay", target: "check" }],
      make,
    );
    expect(back.spec.edges).toHaveLength(3);
    expect(back.issues.map((issue) => issue.code)).toContain("entry_has_incoming");
  });
});

describe("the document's edits", () => {
  test("adding the first step makes it the entry; removing the entry hands it to the only root left", () => {
    const empty = { ...invoiceSpec(), entry: undefined, steps: [], edges: [] };
    const one = addStep(empty, make("a", "agent_task"));
    expect(one.entry).toBe("a");
    const spec = removeStep(invoiceSpec(), "check");
    expect(spec.entry).toBe("approve");
    expect(spec.steps.find((step) => step.id === "approve")?.context).toBeUndefined();
    expect(spec.edges).toEqual([{ from: "approve", to: "pay", when: "approve" }]);
  });

  test("moving, relinking and labeling keep the spec valid and never repeat an edge", () => {
    let spec = moveStep(invoiceSpec(), "pay", -1);
    expect(spec.steps.map((step) => step.id)).toEqual(["check", "pay", "approve"]);
    spec = addEdge(spec, { from: "check", to: "approve" });
    expect(spec.edges).toHaveLength(2);
    spec = labelEdge(spec, 1, "  reject ");
    expect(spec.edges[1]).toEqual({ from: "approve", to: "pay", when: "reject" });
    spec = labelEdge(spec, 1, "");
    expect(spec.edges[1]).toEqual({ from: "approve", to: "pay" });
    expect(validateProcessSpec(spec).ok).toBe(true);
    expect(validateProcessSpec(setEntry(spec, "pay")).ok).toBe(false);
  });
});
