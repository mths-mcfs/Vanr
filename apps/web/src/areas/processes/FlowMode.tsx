// The flow view of a spec, in one group: each step a card on the canvas, each edge an arrow labeled with its
// branch. Dragging, adding a step from the palette, connecting two cards and removing one all go back to the
// working copy through `graphToSpec`, which keeps every field the canvas does not show. The graph the canvas
// emitted is handed back as it came while the spec is the one it made, so the canvas's own Undo and Redo keep
// working, and a parallel stack of entry IDs follows GraphCanvas's edit/undo/redo events so Undo and Redo restore
// the exact entry. A person who may not change the process sees the canvas without its editing.
import { Group } from "@vanr/ui";
import { useMemo, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { GraphCanvas, type GraphChangeKind, type GraphEditConfig } from "../work/GraphCanvas.tsx";
import { useStepMaker } from "./DocumentMode.tsx";
import { graphToSpec, type ProcessGraph, type StepCardData, specToGraph } from "./graph.ts";
import type { ProcessSpec, ProcessStep } from "./spec.ts";

/** The canvas's palette, by the step kinds a person adds most; the document view offers every kind. */
const PALETTE_KINDS = [
  "agent_task",
  "fan_out",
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
  /** Opens a step on its own, to set it up. */
  onOpenStep: (id: string) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const open = useRef(onOpenStep);
  open.current = onOpenStep;
  const [emitted, setEmitted] = useState<{ spec: ProcessSpec; graph: ProcessGraph } | null>(null);
  /** Entry stack in lockstep with GraphCanvas's past/future history (`null` = explicitly unset entry). */
  const history = useRef<{
    spec: ProcessSpec;
    past: (string | null)[];
    current: string | null;
    future: (string | null)[];
  } | null>(null);

  const card = useMemo(
    () =>
      (step: ProcessStep, entry: boolean): StepCardData => {
        const fanOut = step.kind === "fan_out" ? step.config : null;
        const fanOutMode = fanOut === null ? undefined : t(`fanOut.mode.${fanOut.mode}`);
        return {
          title: step.title || step.id,
          eyebrow: t(`kind.${step.kind}`),
          ...(fanOut !== null && fanOutMode !== undefined
            ? {
                subtitle:
                  fanOut.maxConcurrency !== undefined
                    ? t("flow.fanOut.summary", { mode: fanOutMode, max: fanOut.maxConcurrency })
                    : fanOutMode,
              }
            : {}),
          ...(entry ? { badge: t("flow.entry") } : {}),
          awaitingDecision: step.kind === "wait_decision",
          tone:
            step.kind === "wait_decision"
              ? "warning"
              : step.kind === "fan_out"
                ? "violet"
                : step.kind === "agent_task"
                  ? "accent"
                  : "neutral",
          details: [
            { label: t("flow.detail.id"), value: step.id },
            { label: t("flow.detail.kind"), value: t(`kind.${step.kind}`) },
            ...(fanOut !== null && fanOutMode !== undefined
              ? [
                  { label: t("flow.detail.mode"), value: fanOutMode },
                  ...(fanOut.maxConcurrency !== undefined
                    ? [{ label: t("flow.detail.concurrency"), value: String(fanOut.maxConcurrency) }]
                    : []),
                ]
              : []),
          ],
          action: { label: t("flow.openInDocument"), onActivate: () => open.current(step.id) },
        };
      },
    [t],
  );
  const projected = useMemo(() => specToGraph(spec, card), [spec, card]);
  const graph = emitted !== null && emitted.spec === spec ? emitted.graph : projected;
  if (history.current === null || (emitted?.spec !== spec && history.current.spec !== spec)) {
    history.current = {
      spec,
      past: [],
      current: spec.entry ?? null,
      future: [],
    };
  }

  const editable = useMemo<GraphEditConfig>(
    () => ({
      palette: PALETTE_KINDS.map((kind) => ({
        kind,
        label: t(`kind.${kind}`),
        data: {
          title: t(`kind.${kind}`),
          eyebrow: t(`kind.${kind}`),
          ...(kind === "fan_out" ? { tone: "violet" as const } : {}),
          stepKind: kind,
        } satisfies StepCardData,
      })),
      labels: {
        addFirst: t("flow.addFirst"),
        toolbar: t("flow.toolbar"),
        undo: t("flow.undo"),
        redo: t("flow.redo"),
        remove: t("flow.remove"),
      },
      onGraphChange: (nodes, edges, kind: GraphChangeKind) => {
        const track = history.current ?? { spec, past: [], current: spec.entry ?? null, future: [] };
        let restored: string | null | undefined;
        let nextPast: (string | null)[];
        let nextFuture: (string | null)[];
        if (kind === "undo" && track.past.length > 0) {
          restored = track.past.at(-1) ?? null;
          nextPast = track.past.slice(0, -1);
          nextFuture = [track.current, ...track.future];
        } else if (kind === "redo" && track.future.length > 0) {
          const [head, ...tail] = track.future;
          restored = head ?? null;
          nextFuture = tail;
          nextPast = [...track.past, track.current];
        } else {
          nextPast = [...track.past, track.current];
          nextFuture = [];
        }
        const next = graphToSpec(spec, nodes, edges, (id, stepKind) => make(stepKind, id), restored).spec;
        history.current = {
          spec: next,
          past: nextPast,
          current: next.entry ?? null,
          future: nextFuture,
        };
        setEmitted({ spec: next, graph: { nodes, edges } });
        onChange(next);
      },
    }),
    [spec, t, make, onChange],
  );

  return (
    <Group className="processes__flow">
      {!readOnly && <p className="processes__field-row processes__hint">{t("flow.hint")}</p>}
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
    </Group>
  );
}
