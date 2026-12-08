// The spec as the flow canvas's graph and back. Each step is one card and each edge one arrow, labeled with its
// branch (`when`). Going back, a card the spec knows keeps every field of its step (config, context, model,
// caps) and takes the card's position as its `ui`; a card added from the palette becomes a new step of the
// palette's kind. Each card also carries the step it was drawn from, so a card the canvas's Undo brings back
// after it was removed comes back as that whole step. Nothing the canvas does not show is lost on the way.
import {
  applyFlowEditToSpec,
  type FlowGraph,
  flowEdgeId,
  type ProcessSpec,
  type ProcessSpecIssue,
  type ProcessStep,
  STEP_KINDS,
  type StepKind,
} from "@vanr/engine/process-spec";
import type { GraphCardNodeData, GraphEdgeInput, GraphNodeInput } from "../work/GraphCanvas.tsx";

/** A card's data: what the canvas draws, plus the kind of a card the palette added. */
export interface StepCardData extends GraphCardNodeData {
  stepKind?: StepKind;
  /** The step the card was drawn from, and whether it was the entry then. */
  step?: ProcessStep;
  entry?: boolean;
}

export interface ProcessGraph {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

const isKind = (value: unknown): value is StepKind => STEP_KINDS.some((kind) => kind === value);
/** The step a card was drawn from; the canvas hands its data back as it got it. */
const drawnStep = (node: GraphNodeInput): ProcessStep | undefined => {
  const step = node.data.step;
  return typeof step === "object" && step !== null && "kind" in step && isKind(step.kind)
    ? (step as ProcessStep)
    : undefined;
};

/** Projects the spec onto the canvas. `card` draws one step; positions come from each step's `ui`. */
export function specToGraph(
  spec: ProcessSpec,
  card: (step: ProcessStep, entry: boolean) => StepCardData,
): ProcessGraph {
  return {
    nodes: spec.steps.map((step) => ({
      id: step.id,
      data: { ...card(step, step.id === spec.entry), step, entry: step.id === spec.entry },
      ...(step.ui === undefined ? {} : { position: { x: step.ui.x, y: step.ui.y } }),
    })),
    edges: spec.edges.map((edge) => ({
      id: flowEdgeId(edge.from, edge.to, edge.when),
      source: edge.from,
      target: edge.to,
      ...(edge.when === undefined ? {} : { label: edge.when }),
      ...(edge.when === undefined ? {} : { tone: "decision" as const }),
    })),
  };
}

/**
 * What a graph is made of for its entry: its cards and its arrows, in order, positions aside. Undo and Redo bring
 * back a graph of the same shape, so its entry can be looked up by it.
 */
export function graphShape(nodes: readonly GraphNodeInput[], edges: readonly GraphEdgeInput[]): string {
  return JSON.stringify([
    nodes.map((node) => node.id),
    edges.map((edge) => [edge.source, edge.target, edge.label ?? ""]),
  ]);
}

/**
 * Applies the canvas's graph to the spec. A card the spec does not know is the step it was drawn from (one the
 * canvas's Undo brought back) or, failing that, a new step `make` builds of the palette's kind; a card with
 * neither is dropped with its edges. The entry is `entry` when the graph had one before (Undo and Redo bring
 * back a graph the canvas already showed, palette cards included), else the step of a card brought back that was
 * the entry when it was drawn, else the spec's while that step exists. The result is the edited spec with what
 * still keeps it from being published.
 */
export function graphToSpec(
  base: ProcessSpec,
  nodes: readonly GraphNodeInput[],
  edges: readonly GraphEdgeInput[],
  make: (id: string, kind: StepKind) => ProcessStep,
  entry?: string | null,
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const known = new Map(base.steps.map((step) => [step.id, step]));
  const back = nodes.filter((node) => !known.has(node.id) && drawnStep(node) !== undefined);
  const clearEntry = entry === null;
  const first = clearEntry
    ? undefined
    : ((entry !== undefined && nodes.some((node) => node.id === entry) ? entry : undefined) ??
      back.find((node) => node.data.entry === true)?.id ??
      base.entry);
  const flow: FlowGraph["nodes"] = [];
  for (const node of nodes) {
    const kind = node.data.stepKind;
    const step = known.get(node.id) ?? drawnStep(node) ?? (isKind(kind) ? make(node.id, kind) : undefined);
    if (step === undefined) continue;
    flow.push({
      id: node.id,
      entry: node.id === first,
      step,
      ...(node.position === undefined ? {} : { position: { x: node.position.x, y: node.position.y } }),
    });
  }
  const kept = new Set(flow.map((node) => node.id));
  const targetBase = clearEntry ? (({ entry: _entry, ...rest }) => rest)(base) : base;
  return applyFlowEditToSpec(targetBase, {
    nodes: flow,
    edges: edges
      .filter((edge) => kept.has(edge.source) && kept.has(edge.target))
      .map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        ...(edge.label === undefined || edge.label === "" ? {} : { label: edge.label }),
      })),
  });
}
