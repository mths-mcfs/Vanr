// The flow view of a spec: each step a card on the canvas, each edge an arrow labeled with its branch. Dragging,
// adding a step from the palette, connecting two cards and removing one all go back to the working copy through
// `graphToSpec`, which keeps every field the canvas does not show. The graph the canvas emitted is handed back
// as it came while the spec is the one it made, so the canvas's own Undo and Redo keep working, and the entry of
// every graph shown is kept by its shape, so Undo and Redo bring the entry back with the graph. A person who may
// not change the process sees the canvas without its editing.
import { useMemo, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import {
  GraphCanvas,
  type GraphEdgeInput,
  type GraphEditConfig,
  type GraphNodeInput,
} from "../work/GraphCanvas.tsx";
import { useStepMaker } from "./DocumentMode.tsx";
import { graphToSpec, type ProcessGraph, type StepCardData, specToGraph } from "./graph.ts";
import type { ProcessSpec, ProcessStep } from "./spec.ts";

type Snapshot = {
  nodes: readonly GraphNodeInput[];
  edges: readonly GraphEdgeInput[];
  entry: string | undefined;
};

/** Same nodes (by id and `data` object reference) and edges; a newly added palette step has fresh `data`. */
function sameStructure(
  a: Pick<Snapshot, "nodes" | "edges">,
  nodes: readonly GraphNodeInput[],
  edges: readonly GraphEdgeInput[],
): boolean {
  return (
    a.nodes.length === nodes.length &&
    a.edges.length === edges.length &&
    a.nodes.every((node, index) => {
      const other = nodes[index];
      return other !== undefined && node.id === other.id && Object.is(node.data, other.data);
    }) &&
    a.edges.every((edge, index) => {
      const other = edges[index];
      return (
        other !== undefined &&
        edge.source === other.source &&
        edge.target === other.target &&
        (edge.label ?? "") === (other.label ?? "")
      );
    })
  );
}

function samePositions(a: readonly GraphNodeInput[], b: readonly GraphNodeInput[]): boolean {
  return a.every((node, index) => {
    const other = b[index];
    return (
      node.position !== undefined &&
      other?.position !== undefined &&
      Object.is(node.position.x, other.position.x) &&
      Object.is(node.position.y, other.position.y)
    );
  });
}

function matchesHistoryStep(
  target: Snapshot,
  current: Snapshot,
  nodes: readonly GraphNodeInput[],
  edges: readonly GraphEdgeInput[],
): boolean {
  if (!sameStructure(target, nodes, edges)) return false;
  // A pure move keeps structure identical: only match an Undo/Redo move when positions match explicitly.
  if (sameStructure(current, nodes, edges)) return samePositions(target.nodes, nodes);
  return true;
}

/** The canvas's palette, by the step kinds a person adds most; the document view offers every kind. */
const PALETTE_KINDS = [
  "agent_task",
  "wait_decision",
  "business_ci",
  "connector_action",
  "deterministic_code",
] as const;

export function FlowMode({
  spec,
  readOnly,
  onChange,
  onOpenStep,
}: {
  spec: ProcessSpec;
  /** Shows the canvas without its editing. */
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
  /** Opens a step in the document view, to set it up. */
  onOpenStep: (id: string) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const open = useRef(onOpenStep);
  open.current = onOpenStep;
  const [emitted, setEmitted] = useState<{ spec: ProcessSpec; graph: ProcessGraph } | null>(null);
  /** Undo/Redo stack mirroring GraphCanvas history so entry restoration applies only to real Undo/Redo. */
  const history = useRef<{ spec: ProcessSpec; stack: Snapshot[]; index: number } | null>(null);

  const card = useMemo(
    () =>
      (step: ProcessStep, entry: boolean): StepCardData => ({
        title: step.title || step.id,
        eyebrow: t(`kind.${step.kind}`),
        ...(entry ? { badge: t("flow.entry") } : {}),
        awaitingDecision: step.kind === "wait_decision",
        tone: step.kind === "wait_decision" ? "warning" : step.kind === "agent_task" ? "accent" : "neutral",
        details: [
          { label: t("flow.detail.id"), value: step.id },
          { label: t("flow.detail.kind"), value: t(`kind.${step.kind}`) },
        ],
        action: { label: t("flow.openInDocument"), onActivate: () => open.current(step.id) },
      }),
    [t],
  );
  const projected = useMemo(() => specToGraph(spec, card), [spec, card]);
  const graph = emitted !== null && emitted.spec === spec ? emitted.graph : projected;
  if (history.current === null || (emitted?.spec !== spec && history.current.spec !== spec)) {
    history.current = {
      spec,
      stack: [{ nodes: graph.nodes, edges: graph.edges, entry: spec.entry }],
      index: 0,
    };
  }

  const editable = useMemo<GraphEditConfig>(
    () => ({
      palette: PALETTE_KINDS.map((kind) => ({
        kind,
        label: t(`kind.${kind}`),
        data: { title: t(`kind.${kind}`), eyebrow: t(`kind.${kind}`), stepKind: kind } satisfies StepCardData,
      })),
      labels: {
        addFirst: t("flow.addFirst"),
        toolbar: t("flow.toolbar"),
        undo: t("flow.undo"),
        redo: t("flow.redo"),
        remove: t("flow.remove"),
      },
      onGraphChange: (nodes, edges) => {
        const track = history.current ?? {
          spec,
          stack: [{ nodes: graph.nodes, edges: graph.edges, entry: spec.entry }],
          index: 0,
        };
        const currentSnap = track.stack[track.index] ?? {
          nodes: graph.nodes,
          edges: graph.edges,
          entry: spec.entry,
        };
        const prev = track.index > 0 ? track.stack[track.index - 1] : undefined;
        const ahead = track.index + 1 < track.stack.length ? track.stack[track.index + 1] : undefined;
        let restored: string | undefined;
        let nextStack = track.stack;
        let nextIndex = track.index;
        if (prev !== undefined && matchesHistoryStep(prev, currentSnap, nodes, edges)) {
          restored = prev.entry;
          nextIndex = track.index - 1;
        } else if (ahead !== undefined && matchesHistoryStep(ahead, currentSnap, nodes, edges)) {
          restored = ahead.entry;
          nextIndex = track.index + 1;
        } else {
          nextStack = track.stack.slice(0, track.index + 1);
          nextIndex = nextStack.length;
        }
        const next = graphToSpec(spec, nodes, edges, (id, kind) => make(kind, id), restored).spec;
        if (nextIndex === nextStack.length) {
          nextStack = [...nextStack, { nodes, edges, entry: next.entry }];
        }
        history.current = { spec: next, stack: nextStack, index: nextIndex };
        setEmitted({ spec: next, graph: { nodes, edges } });
        onChange(next);
      },
    }),
    [spec, graph, t, make, onChange],
  );

  return (
    <div className="processes__flow">
      {!readOnly && <p className="page__muted">{t("flow.hint")}</p>}
      <GraphCanvas
        ariaLabel={t("flow.label")}
        className="processes__canvas"
        nodes={graph.nodes}
        edges={graph.edges}
        layout="dagre"
        direction="LR"
        emptyLabel={t("flow.empty")}
        {...(readOnly ? {} : { editable })}
      />
    </div>
  );
}
