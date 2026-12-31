import { Group } from "@vanr/ui";
import { useMemo, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { GraphCanvas, type GraphChangeKind, type GraphEditConfig } from "../work/GraphCanvas.tsx";
import { useStepMaker } from "./DocumentMode.tsx";
import { graphToSpec, type ProcessGraph, type StepCardData, specToGraph } from "./graph.ts";
import type { ProcessSpec, ProcessStep } from "./spec.ts";

const PALETTE_KINDS = [
  "agent_task",
  "fan_out",
  "browser_task",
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
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
  onOpenStep: (id: string) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const open = useRef(onOpenStep);
  open.current = onOpenStep;
  const [emitted, setEmitted] = useState<{ spec: ProcessSpec; graph: ProcessGraph } | null>(null);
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
        const browser = step.kind === "browser_task" ? step.config : null;
        const browserAction = browser === null ? undefined : t(`browserAction.${browser.action}`);
        const browserUrl =
          browser !== null && typeof browser.url === "string" && browser.url !== "" ? browser.url : undefined;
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
            : browser !== null && browserAction !== undefined
              ? { subtitle: browserAction }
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
            ...(browser !== null && browserAction !== undefined
              ? [
                  { label: t("flow.detail.action"), value: browserAction },
                  ...(browserUrl !== undefined ? [{ label: t("flow.detail.url"), value: browserUrl }] : []),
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
