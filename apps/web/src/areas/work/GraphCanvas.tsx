// Lazy-loaded interactive graph canvas built on @xyflow/react and @dagrejs/dagre, styled strictly
// with Vanr #193 design tokens. Supports both automatic Dagre layout (Assignments, Routines, Debates)
// and preserved coordinates (JSON Canvas 1.0 .canvas previews).
import dagre from "@dagrejs/dagre";
import {
  Background,
  BackgroundVariant,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  type NodeTypes,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { AgentSigil, Avatar, Button, Chip } from "@vanr/ui";
import { ExternalLink, Maximize2, Minus, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import "../../styles/work.css";

export type GraphNodeTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "danger"
  | "violet"
  | "teal"
  | "clay";

export type GraphEdgeTone = GraphNodeTone | "decision";

export type GraphHandleSide = "top" | "right" | "bottom" | "left";

export interface GraphCardDetail {
  label: string;
  value: string;
}

export interface GraphCardAction {
  label: string;
  onActivate: () => void;
}

export interface GraphCardNodeData extends Record<string, unknown> {
  title: string;
  eyebrow?: string;
  subtitle?: string;
  body?: string;
  badge?: string;
  /** Strictly true ONLY for nodes awaiting a human decision (renders the --vr-decision amber bar). */
  awaitingDecision?: boolean;
  agent?: { id: string; name: string };
  person?: { name: string };
  letter?: string;
  tone?: GraphNodeTone;
  isGroup?: boolean;
  unavailable?: boolean;
  externalHref?: string;
  externalLabel?: string;
  action?: GraphCardAction;
  details?: readonly GraphCardDetail[];
}

export interface GraphNodeInput {
  id: string;
  data: GraphCardNodeData;
  /** Fixed top-left position; used when layout is "preserved". */
  position?: { x: number; y: number };
  width?: number;
  height?: number;
  zIndex?: number;
}

export type GraphEdgeEnd = "none" | "arrow";

export interface GraphEdgeInput {
  id: string;
  source: string;
  target: string;
  sourceSide?: GraphHandleSide;
  targetSide?: GraphHandleSide;
  /** Optional start arrowhead ("none" by default, matching JSON Canvas 1.0). */
  fromEnd?: GraphEdgeEnd;
  /** Optional end arrowhead ("arrow" by default, matching JSON Canvas 1.0). */
  toEnd?: GraphEdgeEnd;
  label?: string;
  tone?: GraphEdgeTone;
  dashed?: boolean;
}

export type GraphLayoutMode = "dagre" | "preserved";
export type GraphDirection = "LR" | "TB";

const DEFAULT_WIDTH = 248;
const DEFAULT_HEIGHT = 112;

const EDGE_TONE_VAR: Record<GraphEdgeTone, string> = {
  neutral: "var(--vr-line-control)",
  accent: "var(--vr-accent)",
  info: "var(--vr-info-fg)",
  success: "var(--vr-success-fg)",
  warning: "var(--vr-warning-fg)",
  danger: "var(--vr-danger-fg)",
  violet: "var(--vr-agent-violet-ink)",
  teal: "var(--vr-agent-teal-ink)",
  clay: "var(--vr-agent-clay-ink)",
  decision: "var(--vr-decision)",
};

const HANDLE_SIDES: readonly { side: GraphHandleSide; position: Position }[] = [
  { side: "top", position: Position.Top },
  { side: "right", position: Position.Right },
  { side: "bottom", position: Position.Bottom },
  { side: "left", position: Position.Left },
];

/** Deterministic Dagre layout for directed graphs, returning top-left positions for XYFlow nodes. */
export function layoutWithDagre(
  nodes: readonly GraphNodeInput[],
  edges: readonly GraphEdgeInput[],
  direction: GraphDirection = "LR",
): Node<GraphCardNodeData>[] {
  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({
    rankdir: direction,
    nodesep: 32,
    ranksep: 64,
    marginx: 24,
    marginy: 24,
  });

  for (const node of nodes) {
    graph.setNode(node.id, {
      width: node.width ?? DEFAULT_WIDTH,
      height: node.height ?? DEFAULT_HEIGHT,
    });
  }
  for (const edge of edges) {
    if (graph.hasNode(edge.source) && graph.hasNode(edge.target)) {
      graph.setEdge(edge.source, edge.target);
    }
  }

  dagre.layout(graph);

  const sourcePosition = direction === "LR" ? Position.Right : Position.Bottom;
  const targetPosition = direction === "LR" ? Position.Left : Position.Top;

  return nodes.map((node) => {
    const placed = graph.node(node.id);
    const width = node.width ?? DEFAULT_WIDTH;
    const height = node.height ?? DEFAULT_HEIGHT;
    const x = placed !== undefined ? Math.round(placed.x - width / 2) : 0;
    const y = placed !== undefined ? Math.round(placed.y - height / 2) : 0;
    return {
      id: node.id,
      type: node.data.isGroup ? "vanrGroup" : "vanrCard",
      position: { x, y },
      sourcePosition,
      targetPosition,
      style: { width, height },
      ...(node.zIndex !== undefined && { zIndex: node.zIndex }),
      ...(node.data.title !== "" && { ariaLabel: node.data.title }),
      data: node.data,
    };
  });
}

/** Preserves exact saved x/y/width/height coordinates and array-order zIndex (used by JSON Canvas 1.0). */
export function layoutPreserved(nodes: readonly GraphNodeInput[]): Node<GraphCardNodeData>[] {
  return nodes.map((node, index) => {
    const isGroup = node.data.isGroup === true;
    const width = node.width ?? DEFAULT_WIDTH;
    const height = node.height ?? DEFAULT_HEIGHT;
    return {
      id: node.id,
      type: isGroup ? "vanrGroup" : "vanrCard",
      position: node.position ?? { x: 0, y: 0 },
      style: { width, height },
      zIndex: node.zIndex ?? index,
      ...(node.data.title !== "" && { ariaLabel: node.data.title }),
      data: node.data,
    };
  });
}

/** Builds XYFlow edges with semantic #193 token strokes and zero CSS animation. */
export function buildFlowEdges(
  edges: readonly GraphEdgeInput[],
  layout: GraphLayoutMode,
  direction: GraphDirection,
): Edge[] {
  const defaultSource: GraphHandleSide = direction === "LR" ? "right" : "bottom";
  const defaultTarget: GraphHandleSide = direction === "LR" ? "left" : "top";
  return edges.map((edge) => {
    const stroke = EDGE_TONE_VAR[edge.tone ?? "neutral"];
    const sourceSide = edge.sourceSide ?? defaultSource;
    const targetSide = edge.targetSide ?? defaultTarget;
    const fromEnd = edge.fromEnd ?? "none";
    const toEnd = edge.toEnd ?? "arrow";
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: `source-${sourceSide}`,
      targetHandle: `target-${targetSide}`,
      type: layout === "preserved" ? "smoothstep" : "default",
      animated: false,
      ...(edge.label !== undefined && edge.label !== "" && { label: edge.label }),
      style: {
        stroke,
        strokeWidth: 1.5,
        ...(edge.dashed && { strokeDasharray: "5 4" }),
      },
      ...(fromEnd === "arrow" && {
        markerStart: {
          type: MarkerType.ArrowClosed,
          width: 16,
          height: 16,
          color: stroke,
        },
      }),
      ...(toEnd === "arrow" && {
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 16,
          height: 16,
          color: stroke,
        },
      }),
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 4,
      labelBgStyle: {
        fill: "var(--vr-bg-raised)",
        stroke: "var(--vr-line-control)",
        strokeWidth: 1,
      },
      labelStyle: {
        fill: "var(--vr-fg)",
      },
    };
  });
}

function CardHandles() {
  return (
    <>
      {HANDLE_SIDES.map(({ side, position }) => (
        <Handle
          key={`source-${side}`}
          id={`source-${side}`}
          type="source"
          position={position}
          className="work-graph__handle"
          isConnectable={false}
        />
      ))}
      {HANDLE_SIDES.map(({ side, position }) => (
        <Handle
          key={`target-${side}`}
          id={`target-${side}`}
          type="target"
          position={position}
          className="work-graph__handle"
          isConnectable={false}
        />
      ))}
    </>
  );
}

function VanrCardNode({ data, selected }: NodeProps<Node<GraphCardNodeData>>) {
  return (
    <div
      className="work-graph__node"
      data-tone={data.tone ?? "neutral"}
      data-decision={data.awaitingDecision ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-unavailable={data.unavailable ? "true" : undefined}
    >
      <CardHandles />
      {(data.eyebrow !== undefined || data.badge !== undefined) && (
        <div className="work-graph__node-top">
          {data.eyebrow !== undefined && <span className="work-graph__eyebrow">{data.eyebrow}</span>}
          {data.badge !== undefined && <Chip className="work-graph__badge">{data.badge}</Chip>}
        </div>
      )}
      <div className="work-graph__node-head">
        {data.agent !== undefined && (
          <AgentSigil agentId={data.agent.id} name={data.agent.name} size="sm" aria-hidden="true" />
        )}
        {data.agent === undefined && data.person !== undefined && (
          <Avatar name={data.person.name} size="sm" aria-hidden="true" />
        )}
        {data.agent === undefined && data.person === undefined && data.letter !== undefined && (
          <span className="work-graph__letter" aria-hidden="true">
            {data.letter}
          </span>
        )}
        <span className="work-graph__title">{data.title}</span>
      </div>
      {data.subtitle !== undefined && data.subtitle !== "" && (
        <p className="work-graph__subtitle">{data.subtitle}</p>
      )}
      {data.body !== undefined && data.body !== "" && <p className="work-graph__body">{data.body}</p>}
    </div>
  );
}

function VanrGroupNode({ data, selected }: NodeProps<Node<GraphCardNodeData>>) {
  return (
    <div
      className="work-graph__group"
      data-tone={data.tone ?? "neutral"}
      data-selected={selected ? "true" : undefined}
    >
      <CardHandles />
      {data.title !== "" && <span className="work-graph__group-label">{data.title}</span>}
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  vanrCard: VanrCardNode,
  vanrGroup: VanrGroupNode,
};

function GraphToolbar() {
  const t = useMessages("work");
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  return (
    <Panel position="top-right" className="work-graph__controls">
      <div className="work-graph__toolbar" role="toolbar" aria-label={t("graph.controls")}>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("graph.zoomIn")}
          onClick={() => void zoomIn({ duration: 0 })}
        >
          <Plus size={14} aria-hidden="true" />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("graph.zoomOut")}
          onClick={() => void zoomOut({ duration: 0 })}
        >
          <Minus size={14} aria-hidden="true" />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("graph.fit")}
          onClick={() => void fitView({ padding: 0.16, duration: 0 })}
        >
          <Maximize2 size={14} aria-hidden="true" />
        </Button>
      </div>
    </Panel>
  );
}

export interface GraphCanvasProps {
  ariaLabel: string;
  nodes: readonly GraphNodeInput[];
  edges: readonly GraphEdgeInput[];
  layout?: GraphLayoutMode;
  direction?: GraphDirection;
  emptyLabel?: string;
  className?: string;
}

function GraphCanvasInner({
  ariaLabel,
  nodes,
  edges,
  layout = "dagre",
  direction = "LR",
  emptyLabel,
  className,
}: GraphCanvasProps) {
  const t = useMessages("work");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const graphRef = useRef<HTMLDivElement>(null);

  const flowNodes = useMemo(
    () => (layout === "preserved" ? layoutPreserved(nodes) : layoutWithDagre(nodes, edges, direction)),
    [nodes, edges, layout, direction],
  );
  const flowEdges = useMemo(() => buildFlowEdges(edges, layout, direction), [edges, layout, direction]);

  const selectedNode = useMemo(
    () => (selectedId === null ? null : (nodes.find((node) => node.id === selectedId) ?? null)),
    [nodes, selectedId],
  );

  // Intercept Escape in window capture phase while the inspector is open so it closes the inspector
  // before reaching document-level capture listeners (e.g. Radix Dialog in Drive Preview).
  useEffect(() => {
    if (selectedNode === null) return;
    const container = graphRef.current;
    if (container === null) return;
    const view = container.ownerDocument.defaultView ?? window;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : container.ownerDocument.activeElement;
      if (target === null || !container.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      const active = container.ownerDocument.activeElement;
      if (active instanceof Element && active.closest(".work-graph__inspector") !== null) {
        for (const el of container.querySelectorAll<HTMLElement>(".react-flow__node[data-id]")) {
          if (el.dataset.id === selectedNode.id) {
            el.focus();
            break;
          }
        }
      }
      setSelectedId(null);
    };
    view.addEventListener("keydown", onEscape, { capture: true });
    return () => view.removeEventListener("keydown", onEscape, { capture: true });
  }, [selectedNode]);

  const handleNodeClick = useCallback((_: React.MouseEvent, node: Node<GraphCardNodeData>) => {
    setSelectedId(node.id);
  }, []);

  const handleFlowKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, a, input, textarea, select") !== null) return;
    const nodeEl = target?.closest<HTMLElement>(".react-flow__node[data-id]") ?? null;
    const nodeId = nodeEl?.dataset.id;
    if (nodeId !== undefined && nodeId !== "") {
      event.preventDefault();
      setSelectedId(nodeId);
    }
  }, []);

  if (nodes.length === 0) {
    return <p className="page__muted">{emptyLabel ?? t("graph.empty")}</p>;
  }

  return (
    <div
      ref={graphRef}
      className={className ? `work-graph ${className}` : "work-graph"}
      data-testid="graph-canvas"
    >
      <section className="work-graph__frame" aria-label={ariaLabel} data-grain="off">
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.16, duration: 0 }}
          minZoom={0.2}
          maxZoom={2}
          nodesDraggable={false}
          nodesConnectable={false}
          edgesFocusable={false}
          elementsSelectable
          elevateNodesOnSelect={layout !== "preserved"}
          proOptions={{ hideAttribution: true }}
          onNodeClick={handleNodeClick}
          onKeyDown={handleFlowKeyDown}
          onPaneClick={() => setSelectedId(null)}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
          <GraphToolbar />
        </ReactFlow>
      </section>
      {selectedNode !== null && (
        <aside
          className="work-graph__inspector"
          aria-label={t("graph.inspector")}
          data-decision={selectedNode.data.awaitingDecision ? "true" : undefined}
        >
          <div className="work-graph__inspector-head">
            <div className="work-graph__inspector-title">
              {selectedNode.data.eyebrow !== undefined && (
                <span className="work-graph__eyebrow">{selectedNode.data.eyebrow}</span>
              )}
              <h3 className="work-graph__inspector-name">{selectedNode.data.title}</h3>
            </div>
            <div className="work-graph__inspector-actions">
              {selectedNode.data.awaitingDecision && <Chip>{t("graph.awaitingDecision")}</Chip>}
              {selectedNode.data.badge !== undefined && <Chip>{selectedNode.data.badge}</Chip>}
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("graph.inspector.close")}
                onClick={() => setSelectedId(null)}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </div>
          </div>
          {selectedNode.data.subtitle !== undefined && selectedNode.data.subtitle !== "" && (
            <p className="work-graph__inspector-sub">{selectedNode.data.subtitle}</p>
          )}
          {selectedNode.data.body !== undefined && selectedNode.data.body !== "" && (
            <p className="work-graph__inspector-body">{selectedNode.data.body}</p>
          )}
          {selectedNode.data.details !== undefined && selectedNode.data.details.length > 0 && (
            <dl className="work-graph__inspector-meta">
              {selectedNode.data.details.map((detail) => (
                <div key={`${detail.label}:${detail.value}`} className="work-graph__inspector-pair">
                  <dt>{detail.label}</dt>
                  <dd>{detail.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {(selectedNode.data.action !== undefined || selectedNode.data.externalHref !== undefined) && (
            <div className="work-graph__inspector-links">
              {selectedNode.data.action !== undefined && (
                <Button size="sm" onClick={selectedNode.data.action.onActivate}>
                  {selectedNode.data.action.label}
                </Button>
              )}
              {selectedNode.data.externalHref !== undefined && (
                <a
                  className="app-link work-graph__external"
                  href={selectedNode.data.externalHref}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {selectedNode.data.externalLabel ?? t("graph.openLink")}
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

export function GraphCanvas(props: GraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  );
}

export default GraphCanvas;
