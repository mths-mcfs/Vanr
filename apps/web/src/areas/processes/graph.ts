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

export interface StepCardData extends GraphCardNodeData {
  stepKind?: StepKind;
  step?: ProcessStep;
  entry?: boolean;
}

export interface ProcessGraph {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

const isKind = (value: unknown): value is StepKind => STEP_KINDS.some((kind) => kind === value);
const drawnStep = (node: GraphNodeInput): ProcessStep | undefined => {
  const step = node.data.step;
  return typeof step === "object" && step !== null && "kind" in step && isKind(step.kind)
    ? (step as ProcessStep)
    : undefined;
};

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

export function graphShape(nodes: readonly GraphNodeInput[], edges: readonly GraphEdgeInput[]): string {
  return JSON.stringify([
    nodes.map((node) => node.id),
    edges.map((edge) => [edge.source, edge.target, edge.label ?? ""]),
  ]);
}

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
