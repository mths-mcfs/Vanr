// The spec as the flow canvas's graph and back. Each step is one card and each edge one arrow, labeled with its
// branch (`when`). Going back, a card the spec knows keeps every field of its step (config, context, model,
// caps) and takes the card's position as its `ui`; a card added from the palette becomes a new step of the
// palette's kind. Nothing the canvas does not show is lost on the way.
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
}

export interface ProcessGraph {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

const isKind = (value: unknown): value is StepKind => STEP_KINDS.some((kind) => kind === value);

/** Projects the spec onto the canvas. `card` draws one step; positions come from each step's `ui`. */
export function specToGraph(
  spec: ProcessSpec,
  card: (step: ProcessStep, entry: boolean) => StepCardData,
): ProcessGraph {
  return {
    nodes: spec.steps.map((step) => ({
      id: step.id,
      data: card(step, step.id === spec.entry),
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
 * Applies the canvas's graph to the spec. `make` builds the step of a card the spec does not know yet (one the
 * palette added); a card with no known kind is dropped with its edges. The entry stays the spec's while that
 * step exists. The result is the edited spec with what still keeps it from being published.
 */
export function graphToSpec(
  base: ProcessSpec,
  nodes: readonly GraphNodeInput[],
  edges: readonly GraphEdgeInput[],
  make: (id: string, kind: StepKind) => ProcessStep,
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const known = new Map(base.steps.map((step) => [step.id, step]));
  const flow: FlowGraph["nodes"] = [];
  for (const node of nodes) {
    const kind = node.data.stepKind;
    const step = known.get(node.id) ?? (isKind(kind) ? make(node.id, kind) : undefined);
    if (step === undefined) continue;
    flow.push({
      id: node.id,
      entry: node.id === base.entry,
      step,
      ...(node.position === undefined ? {} : { position: { x: node.position.x, y: node.position.y } }),
    });
  }
  const kept = new Set(flow.map((node) => node.id));
  return applyFlowEditToSpec(base, {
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
