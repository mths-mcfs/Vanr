// Lazy-loaded interactive graph canvas built on @xyflow/react and @dagrejs/dagre, styled strictly
// with Vanr #193 design tokens. Supports both automatic Dagre layout (Assignments, Routines, Debates)
// and preserved coordinates (JSON Canvas 1.0 .canvas previews). With `editable` it becomes a
// controlled step-graph editor: the parent owns the graph and gets every edit through `onGraphChange`.
import dagre from "@dagrejs/dagre";
import {
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeChangeset,
  type NodeProps,
  type NodeTypes,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useReactFlowStoreApi,
  type XYPosition,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { AgentSigil, Avatar, Button, Chip } from "@vanr/ui";
import { ExternalLink, Maximize2, Minus, Plus, Redo2, Trash2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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

export interface GraphPaletteItem {
  /** Prefix of the ids given to new nodes of this kind (`<kind>-1`, `<kind>-2`, ...). */
  kind: string;
  label: string;
  data: GraphCardNodeData;
}

export interface GraphEditLabels {
  addFirst: string;
  toolbar: string;
  undo: string;
  redo: string;
  remove: string;
}

export type GraphChangeKind = "edit" | "undo" | "redo";

export interface GraphEditConfig {
  palette: readonly GraphPaletteItem[];
  labels: GraphEditLabels;
  /**
   * Receives the whole next graph after every edit, undo and redo. Every node carries its position,
   * so feeding the graph back keeps the layout the person sees.
   */
  onGraphChange: (nodes: GraphNodeInput[], edges: GraphEdgeInput[], kind: GraphChangeKind) => void;
}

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

/** Whether an edge source -> target keeps the graph a DAG without self-loops or duplicate edges. */
export function canConnect(edges: readonly GraphEdgeInput[], source: string, target: string): boolean {
  if (source === target) return false;
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.source === source && edge.target === target) return false;
    next.set(edge.source, [...(next.get(edge.source) ?? []), edge.target]);
  }
  const seen = new Set<string>();
  const stack = [target];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (id === source) return false;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(next.get(id) ?? []));
  }
  return true;
}

function freshId(prefix: string, taken: ReadonlySet<string>): string {
  let n = 1;
  while (taken.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

function handleSide(
  handle: string | null | undefined,
  type: "source" | "target",
): GraphHandleSide | undefined {
  return HANDLE_SIDES.find(({ side }) => handle === `${type}-${side}`)?.side;
}

/** Where a new node goes: one rank past the last node in the flow direction, or the origin. */
function nextNodePosition(nodes: readonly Node[], direction: GraphDirection): XYPosition {
  if (nodes.length === 0) return { x: 0, y: 0 };
  const extent = (node: Node) =>
    direction === "LR"
      ? node.position.x + Number(node.style?.width ?? DEFAULT_WIDTH)
      : node.position.y + Number(node.style?.height ?? DEFAULT_HEIGHT);
  const last = nodes.reduce((far, node) => (extent(node) > extent(far) ? node : far));
  return direction === "LR"
    ? { x: extent(last) + 64, y: last.position.y }
    : { x: last.position.x, y: extent(last) + 64 };
}

// The fields an echo must repeat, keyed so a new field on either input fails the typecheck until it
// is listed here. `data` is compared by reference: the canvas only ever passes it through.
const NODE_FIELDS: Record<Exclude<keyof GraphNodeInput, "position">, true> = {
  id: true,
  data: true,
  width: true,
  height: true,
  zIndex: true,
};
const EDGE_FIELDS: Record<keyof GraphEdgeInput, true> = {
  id: true,
  source: true,
  target: true,
  sourceSide: true,
  targetSide: true,
  fromEnd: true,
  toEnd: true,
  label: true,
  tone: true,
  dashed: true,
};

function sameFields<T extends object>(
  a: T,
  b: T | undefined,
  fields: Partial<Record<keyof T, true>>,
): boolean {
  return b !== undefined && (Object.keys(fields) as (keyof T)[]).every((key) => Object.is(a[key], b[key]));
}

/** Whether the graph the parent passed back is the one the canvas last emitted. */
function isEcho(emitted: GraphSnapshot, nodes: readonly GraphNodeInput[], edges: readonly GraphEdgeInput[]) {
  return (
    emitted.nodes.length === nodes.length &&
    emitted.edges.length === edges.length &&
    emitted.nodes.every((node, index) => {
      const other = nodes[index];
      return (
        sameFields(node, other, NODE_FIELDS) &&
        Object.is(node.position?.x, other?.position?.x) &&
        Object.is(node.position?.y, other?.position?.y)
      );
    }) &&
    emitted.edges.every((edge, index) => sameFields(edge, edges[index], EDGE_FIELDS))
  );
}

function isTextEntry(target: EventTarget): boolean {
  return (
    target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"))
  );
}

function CardHandles({ connectable }: { connectable: boolean }) {
  return (
    <>
      {HANDLE_SIDES.map(({ side, position }) => (
        <Handle
          key={`source-${side}`}
          id={`source-${side}`}
          type="source"
          position={position}
          className="work-graph__handle"
          isConnectable={connectable}
        />
      ))}
      {HANDLE_SIDES.map(({ side, position }) => (
        <Handle
          key={`target-${side}`}
          id={`target-${side}`}
          type="target"
          position={position}
          className="work-graph__handle"
          isConnectable={connectable}
        />
      ))}
    </>
  );
}

function VanrCardNode({ data, selected, isConnectable }: NodeProps<Node<GraphCardNodeData>>) {
  return (
    <div
      className="work-graph__node"
      data-tone={data.tone ?? "neutral"}
      data-decision={data.awaitingDecision ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-unavailable={data.unavailable ? "true" : undefined}
    >
      <CardHandles connectable={isConnectable} />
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

function VanrGroupNode({ data, selected, isConnectable }: NodeProps<Node<GraphCardNodeData>>) {
  return (
    <div
      className="work-graph__group"
      data-tone={data.tone ?? "neutral"}
      data-selected={selected ? "true" : undefined}
    >
      <CardHandles connectable={isConnectable} />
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
  /**
   * Turns the canvas into a controlled editor; without it the graph is read-only. Undo and Redo
   * survive only the parent passing back the graph the canvas emitted: same nodes and edges in the
   * same order, same fields, and each node's `data` as the very same object (`Object.is`). Anything
   * else, including a copied `data`, counts as an outside change and clears the history.
   */
  editable?: GraphEditConfig;
  /** Changing it clears Undo and Redo, e.g. after the parent reloads or rewrites the graph itself. */
  revision?: string | number;
}

interface GraphSnapshot {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

const NO_MOVES: ReadonlyMap<string, XYPosition> = new Map();

function EditToolbar({
  config,
  showPalette,
  canUndo,
  canRedo,
  canRemove,
  onAdd,
  onUndo,
  onRedo,
  onRemove,
}: {
  config: GraphEditConfig;
  showPalette: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canRemove: boolean;
  onAdd: (item: GraphPaletteItem) => void;
  onUndo: () => void;
  onRedo: () => void;
  onRemove: () => void;
}) {
  return (
    <Panel position="top-left" className="work-graph__controls work-graph__edit-controls">
      <div className="work-graph__toolbar" role="toolbar" aria-label={config.labels.toolbar}>
        {showPalette && (
          <div className="work-graph__palette">
            {config.palette.map((item) => (
              <Button key={item.kind} size="sm" variant="ghost" onClick={() => onAdd(item)}>
                <Plus size={14} aria-hidden="true" />
                {item.label}
              </Button>
            ))}
          </div>
        )}
        <div className="work-graph__actions">
          <Button
            size="sm"
            variant="ghost"
            aria-label={config.labels.undo}
            disabled={!canUndo}
            onClick={onUndo}
          >
            <Undo2 size={14} aria-hidden="true" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={config.labels.redo}
            disabled={!canRedo}
            onClick={onRedo}
          >
            <Redo2 size={14} aria-hidden="true" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={config.labels.remove}
            disabled={!canRemove}
            onClick={onRemove}
          >
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        </div>
      </div>
    </Panel>
  );
}

function GraphCanvasInner({
  ariaLabel,
  nodes,
  edges,
  layout = "dagre",
  direction = "LR",
  emptyLabel,
  className,
  editable,
  revision,
}: GraphCanvasProps) {
  const t = useMessages("work");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [history, setHistory] = useState<{
    past: GraphSnapshot[];
    future: GraphSnapshot[];
    emitted: GraphSnapshot | null;
    seen: Pick<GraphCanvasProps, "nodes" | "edges" | "revision">;
    generation: number;
  }>({ past: [], future: [], emitted: null, seen: { nodes, edges, revision }, generation: 0 });
  const seen = history.seen;
  if (
    editable !== undefined &&
    (seen.nodes !== nodes || seen.edges !== edges || !Object.is(seen.revision, revision))
  ) {
    const echo =
      Object.is(seen.revision, revision) && history.emitted !== null && isEcho(history.emitted, nodes, edges);
    setHistory(
      echo
        ? { ...history, seen: { nodes, edges, revision } }
        : {
            past: [],
            future: [],
            emitted: null,
            seen: { nodes, edges, revision },
            generation: history.generation + 1,
          },
    );
  }
  const isEditable = editable !== undefined;
  const graphRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(history.generation);
  const pressGenRef = useRef<number | null>(null);
  const dragGenRef = useRef<number | null>(null);
  const connectGenRef = useRef<number | null>(null);
  const storeApi = useReactFlowStoreApi();

  useLayoutEffect(() => {
    generationRef.current = history.generation;
  }, [history.generation]);

  useEffect(() => {
    if (!isEditable) return;
    const view = graphRef.current?.ownerDocument.defaultView ?? window;
    const clearPress = () => {
      pressGenRef.current = null;
    };
    view.addEventListener("pointerup", clearPress);
    view.addEventListener("pointercancel", clearPress);
    view.addEventListener("mouseup", clearPress);
    view.addEventListener("blur", clearPress);
    return () => {
      view.removeEventListener("pointerup", clearPress);
      view.removeEventListener("pointercancel", clearPress);
      view.removeEventListener("mouseup", clearPress);
      view.removeEventListener("blur", clearPress);
    };
  }, [isEditable]);

  useEffect(() => {
    if (history.generation === 0) return;
    const state = storeApi.optionsStore.getState();
    state.cancelConnection();
    state.updateConnectionClickStart(null);
  }, [history.generation, storeApi]);

  const flowNodes = useMemo(() => {
    if (layout === "preserved") return layoutPreserved(nodes);
    const laid = layoutWithDagre(nodes, edges, direction);
    if (!isEditable) return laid;
    return laid.map((node, index) => {
      const saved = nodes[index]?.position;
      return saved === undefined ? node : { ...node, position: saved };
    });
  }, [nodes, edges, layout, direction, isEditable]);
  const flowEdges = useMemo(() => buildFlowEdges(edges, layout, direction), [edges, layout, direction]);

  const [moved, setMoved] = useState({ from: flowNodes, generation: 0, at: NO_MOVES });
  const moves = moved.from === flowNodes && moved.generation === history.generation ? moved.at : NO_MOVES;
  const [measured, setMeasured] = useState<Record<string, Node["measured"]>>({});

  const shownNodes = useMemo(
    () =>
      !isEditable
        ? flowNodes
        : flowNodes.map((node) => ({
            ...node,
            position: moves.get(node.id) ?? node.position,
            measured: measured[node.id],
            selected: node.id === selectedId,
          })),
    [isEditable, flowNodes, moves, measured, selectedId],
  );
  const shownEdges = useMemo(
    () =>
      !isEditable
        ? flowEdges
        : flowEdges.map((edge) =>
            edge.id === selectedEdgeId
              ? {
                  ...edge,
                  selected: true,
                  style: { ...edge.style, stroke: "var(--vr-focus)", strokeWidth: 2.5 },
                }
              : edge,
          ),
    [isEditable, flowEdges, selectedEdgeId],
  );

  const selectedNode = useMemo(
    () => (selectedId === null ? null : (nodes.find((node) => node.id === selectedId) ?? null)),
    [nodes, selectedId],
  );
  const selectedEdge =
    selectedEdgeId === null ? null : (edges.find((edge) => edge.id === selectedEdgeId) ?? null);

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
    setSelectedEdgeId(null);
    setSelectedId(node.id);
  }, []);

  const handleFlowKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, a, input, textarea, select") !== null) return;
    const edgeId = target?.closest(".react-flow__edge[data-id]")?.getAttribute("data-id");
    if (edgeId !== null && edgeId !== undefined) {
      event.preventDefault();
      setSelectedId(null);
      setSelectedEdgeId(edgeId);
      return;
    }
    const nodeEl = target?.closest<HTMLElement>(".react-flow__node[data-id]") ?? null;
    const nodeId = nodeEl?.dataset.id;
    if (nodeId !== undefined && nodeId !== "") {
      event.preventDefault();
      setSelectedId(nodeId);
    }
  }, []);

  if (nodes.length === 0 && !isEditable) {
    return <p className="page__muted">{emptyLabel ?? t("graph.empty")}</p>;
  }

  const current = (): GraphSnapshot => {
    const at = new Map(flowNodes.map((node) => [node.id, node.position]));
    return {
      nodes: nodes.map((node) => ({ ...node, position: at.get(node.id) ?? { x: 0, y: 0 } })),
      edges: [...edges],
    };
  };

  const emit = (
    next: GraphSnapshot,
    past: GraphSnapshot[],
    future: GraphSnapshot[],
    kind: GraphChangeKind,
  ) => {
    setHistory({ ...history, past, future, emitted: next });
    editable?.onGraphChange(next.nodes, next.edges, kind);
  };

  const commit = (before: GraphSnapshot, next: GraphSnapshot) =>
    emit(next, [...history.past, before], [], "edit");

  const addNode = (item: GraphPaletteItem) => {
    const before = current();
    const id = freshId(item.kind, new Set(nodes.map((node) => node.id)));
    const node: GraphNodeInput = { id, data: item.data, position: nextNodePosition(flowNodes, direction) };
    commit(before, { nodes: [...before.nodes, node], edges: before.edges });
  };

  const connectStale = () =>
    connectGenRef.current !== null && connectGenRef.current !== generationRef.current;

  const linkable = ({ source, target }: { source: string; target: string }) =>
    !connectStale() &&
    nodes.some((node) => node.id === source) &&
    nodes.some((node) => node.id === target) &&
    canConnect(edges, source, target);

  const connect = (connection: Connection) => {
    if (!linkable(connection)) return;
    const before = current();
    const sourceSide = handleSide(connection.sourceHandle, "source");
    const targetSide = handleSide(connection.targetHandle, "target");
    const edge: GraphEdgeInput = {
      id: freshId("edge", new Set(edges.map((each) => each.id))),
      source: connection.source,
      target: connection.target,
      ...(sourceSide !== undefined && { sourceSide }),
      ...(targetSide !== undefined && { targetSide }),
    };
    commit(before, { nodes: before.nodes, edges: [...before.edges, edge] });
  };

  const moveNodes = (changes: NodeChangeset<Node<GraphCardNodeData>>) => {
    const sizes = changes.getByType("dimensions").map(({ id, dimensions }) => [id, dimensions]);
    if (sizes.length > 0) setMeasured((known) => ({ ...known, ...Object.fromEntries(sizes) }));
    const positions = changes.getByType("position");
    if (positions.length === 0) return;
    const ending = positions.some((change) => change.dragging === false);
    const currentGen = generationRef.current;
    if (dragGenRef.current === null && positions.some((change) => change.dragging === true))
      dragGenRef.current = pressGenRef.current ?? currentGen;
    if (dragGenRef.current !== null && dragGenRef.current !== currentGen) {
      if (ending) dragGenRef.current = null;
      setMoved({ from: flowNodes, generation: currentGen, at: new Map() });
      return;
    }
    const before = current();
    const canonical = new Map(before.nodes.map((node) => [node.id, node.position]));
    const at = new Map(moves);
    const settled = new Map<string, XYPosition>();
    for (const { id, position, dragging } of positions) {
      if (position === undefined) continue;
      if (dragging === true) {
        at.set(id, position);
        continue;
      }
      at.delete(id);
      const from = canonical.get(id);
      if (from?.x !== position.x || from?.y !== position.y) settled.set(id, position);
    }
    if (ending) dragGenRef.current = null;
    setMoved({ from: flowNodes, generation: history.generation, at });
    if (settled.size === 0) return;
    commit(before, {
      nodes: before.nodes.map((node) => ({ ...node, position: settled.get(node.id) ?? node.position })),
      edges: before.edges,
    });
  };

  const removeSelection = () => {
    const before = current();
    const focusCanvas = () => {
      graphRef.current?.querySelector<HTMLElement>(".react-flow")?.focus({ preventScroll: true });
    };
    if (selectedNode !== null) {
      const id = selectedNode.id;
      focusCanvas();
      setSelectedId(null);
      commit(before, {
        nodes: before.nodes.filter((node) => node.id !== id),
        edges: before.edges.filter((edge) => edge.source !== id && edge.target !== id),
      });
    } else if (selectedEdge !== null) {
      focusCanvas();
      setSelectedEdgeId(null);
      commit(before, {
        nodes: before.nodes,
        edges: before.edges.filter((edge) => edge.id !== selectedEdge.id),
      });
    }
  };

  const undo = () => {
    const previous = history.past.at(-1);
    if (previous === undefined) return;
    emit(previous, history.past.slice(0, -1), [current(), ...history.future], "undo");
  };

  const redo = () => {
    const [next, ...later] = history.future;
    if (next === undefined) return;
    emit(next, [...history.past, current()], later, "redo");
  };

  const handleEditKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.composedPath().some(isTextEntry)) return;
    const key = event.key.toLowerCase();
    const shortcut = event.metaKey || event.ctrlKey;
    if (shortcut && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) redo();
      else undo();
    } else if (
      (event.key === "Delete" || event.key === "Backspace") &&
      (selectedNode ?? selectedEdge) !== null
    ) {
      event.preventDefault();
      removeSelection();
    }
  };

  const graphClass = ["work-graph", isEditable && "work-graph--editable", className]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={graphRef}
      className={graphClass}
      data-testid="graph-canvas"
      {...(isEditable && {
        onPointerDownCapture: () => {
          pressGenRef.current = generationRef.current;
        },
        onMouseDownCapture: () => {
          pressGenRef.current ??= generationRef.current;
        },
      })}
    >
      <section className="work-graph__frame" aria-label={ariaLabel} data-grain="off">
        <ReactFlow
          nodes={shownNodes}
          edges={shownEdges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.16, duration: 0 }}
          minZoom={0.2}
          maxZoom={2}
          nodesDraggable={isEditable}
          nodesConnectable={isEditable}
          edgesFocusable={isEditable}
          elementsSelectable
          elevateNodesOnSelect={layout !== "preserved"}
          proOptions={{ hideAttribution: true }}
          onNodeClick={handleNodeClick}
          onKeyDown={(event) => {
            handleFlowKeyDown(event);
            if (isEditable) handleEditKeyDown(event);
          }}
          onPaneClick={() => {
            setSelectedId(null);
            setSelectedEdgeId(null);
          }}
          {...(isEditable && {
            tabIndex: -1,
            deleteKeyCode: null,
            onNodesChange: moveNodes,
            onNodeDragStart: () => {
              dragGenRef.current = pressGenRef.current ?? generationRef.current;
            },
            onNodeDragStop: () => {
              dragGenRef.current = null;
            },
            onConnect: connect,
            onConnectStart: () => {
              connectGenRef.current = pressGenRef.current ?? generationRef.current;
            },
            onConnectEnd: () => {
              connectGenRef.current = null;
            },
            onClickConnectStart: () => {
              connectGenRef.current = generationRef.current;
            },
            onClickConnectEnd: () => {
              connectGenRef.current = null;
            },
            isValidConnection: linkable,
            onEdgeClick: (_, edge) => {
              setSelectedId(null);
              setSelectedEdgeId(edge.id);
            },
          })}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
          <GraphToolbar />
          {editable !== undefined && (
            <EditToolbar
              config={editable}
              showPalette={nodes.length > 0}
              canUndo={history.past.length > 0}
              canRedo={history.future.length > 0}
              canRemove={(selectedNode ?? selectedEdge) !== null}
              onAdd={addNode}
              onUndo={undo}
              onRedo={redo}
              onRemove={removeSelection}
            />
          )}
        </ReactFlow>
        {editable !== undefined && nodes.length === 0 && (
          <fieldset className="work-graph__start">
            <legend className="work-graph__start-title">{editable.labels.addFirst}</legend>
            <div className="work-graph__start-actions">
              {editable.palette.map((item) => (
                <Button key={item.kind} size="sm" onClick={() => addNode(item)}>
                  <Plus size={14} aria-hidden="true" />
                  {item.label}
                </Button>
              ))}
            </div>
          </fieldset>
        )}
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
