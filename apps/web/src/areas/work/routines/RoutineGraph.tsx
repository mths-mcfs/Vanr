// A routine's graph, a sub-view of its screen drawn straight on the sheet: models ONLY the actual contract flow
// triggers -> agent -> target channel/destination, or triggers -> the process it starts (the server launches the
// process straight from the fire, with no agent or instruction between), with zero invented multi-step chains.
import { useApiQuery } from "@vanr/client/react";
import type { Routine, RoutineTrigger } from "@vanr/contract";
import { useMemo } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import {
  GraphCanvas,
  type GraphCardDetail,
  type GraphEdgeInput,
  type GraphNodeInput,
} from "../GraphCanvas.tsx";
import type { Actors } from "../issues/shared.tsx";
import { onDomainEvent, startsProcess, useRoutineProcesses } from "./processes.ts";
import { useTargetText, useTriggerText } from "./words.ts";

export interface RoutineGraphLabels {
  trigger: string;
  agent: string;
  target: string;
  triggersEdge: string;
  deliversEdge: string;
  agentName: string;
  statusLabel: string;
  versionLabel: string;
  instructionLabel: string;
  policyLabel: string;
  reviewOnLabel: string;
  triggerLabel: (trigger: RoutineTrigger) => string;
  targetLabel: string;
  debateAgents?: string;
  debateRounds?: string;
  /** The process a routine starts: its sector, whether it runs and the run's input, already worded. */
  processDetails?: GraphCardDetail[];
  /** The label of a domain event's raw type. */
  eventTypeLabel?: string;
}

function triggerDetails(trigger: RoutineTrigger, eventTypeLabel?: string): GraphCardDetail[] {
  const out: GraphCardDetail[] = [];
  if (eventTypeLabel !== undefined && onDomainEvent(trigger))
    out.push({ label: eventTypeLabel, value: trigger.event });
  if (trigger.kind === "email") {
    out.push({ label: "folder", value: trigger.folder });
    if (trigger.filter?.from && trigger.filter.from.length > 0) {
      out.push({ label: "from", value: trigger.filter.from.join(", ") });
    }
    if (trigger.filter?.subject) {
      out.push({ label: "subject", value: trigger.filter.subject });
    }
  } else if (trigger.kind === "event" && trigger.filter !== undefined) {
    if (trigger.filter.labels && trigger.filter.labels.length > 0) {
      out.push({ label: "labels", value: trigger.filter.labels.join(", ") });
    }
    if (trigger.filter.match) {
      out.push({ label: "match", value: trigger.filter.match });
    }
  }
  return out;
}

/** Pure derivation of triggers -> agent -> target (or triggers -> process) from Routine contract fields only. */
export function buildRoutineGraph(
  routine: Routine,
  labels: RoutineGraphLabels,
): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
  const nodes: GraphNodeInput[] = [];
  const edges: GraphEdgeInput[] = [];

  const triggers = routine.triggers.length > 0 ? routine.triggers : [routine.trigger];
  const agentNodeId = `agent:${routine.agentId}`;
  const targetNodeId = `target:${routine.id}`;
  // A process is started by the fire itself: the agent and its instruction play no part.
  const direct = routine.target.kind === "process";
  const firstHop = direct ? targetNodeId : agentNodeId;

  triggers.forEach((trigger, index) => {
    const id = `trigger:${index}`;
    const details = triggerDetails(trigger, labels.eventTypeLabel);
    nodes.push({
      id,
      data: {
        eyebrow: labels.trigger,
        title: labels.triggerLabel(trigger),
        tone: trigger.kind === "email" && trigger.status && trigger.status !== "active" ? "warning" : "info",
        awaitingDecision: false,
        ...(details.length > 0 && { details }),
      },
    });
    edges.push({
      id: `edge:${id}->${firstHop}`,
      source: id,
      target: firstHop,
      label: labels.triggersEdge,
      tone: "info",
    });
  });

  if (!direct) pushAgent(nodes, routine, labels, agentNodeId);

  const targetDetails: GraphCardDetail[] = [];
  if (routine.target.kind === "debate") {
    if (labels.debateAgents) targetDetails.push({ label: labels.agent, value: labels.debateAgents });
    if (labels.debateRounds) targetDetails.push({ label: labels.policyLabel, value: labels.debateRounds });
  }
  if (routine.target.kind === "process" && labels.processDetails)
    targetDetails.push(...labels.processDetails);

  nodes.push({
    id: targetNodeId,
    data: {
      eyebrow: labels.target,
      title: labels.targetLabel,
      tone: "success",
      awaitingDecision: false,
      ...(targetDetails.length > 0 && { details: targetDetails }),
    },
  });

  if (!direct)
    edges.push({
      id: `edge:${agentNodeId}->${targetNodeId}`,
      source: agentNodeId,
      target: targetNodeId,
      label: labels.deliversEdge,
      tone: "success",
    });

  return { nodes, edges };
}

/** The agent's card: who runs the routine, with its instruction. */
function pushAgent(nodes: GraphNodeInput[], routine: Routine, labels: RoutineGraphLabels, id: string) {
  const agentDetails: GraphCardDetail[] = [
    { label: labels.instructionLabel, value: routine.prompt },
    ...(routine.policy.review ? [{ label: labels.policyLabel, value: labels.reviewOnLabel }] : []),
  ];

  nodes.push({
    id,
    data: {
      eyebrow: labels.agent,
      title: labels.agentName,
      subtitle: `${routine.name} · ${labels.versionLabel}`,
      badge: labels.statusLabel,
      ...(routine.agentId !== null && { agent: { id: routine.agentId, name: labels.agentName } }),
      tone: routine.pausedReason === "failures" ? "danger" : routine.active ? "accent" : "neutral",
      awaitingDecision: false,
      details: agentDetails,
    },
  });
}

export default function RoutineGraph({
  workspaceId,
  routine,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  actors: Actors;
}) {
  const t = useMessages("work");
  const channels = useApiQuery("listChannels", { workspaceId });
  const triggerText = useTriggerText();
  const targetText = useTargetText();
  const processes = useRoutineProcesses(workspaceId, startsProcess(routine.target));

  const graph = useMemo(() => {
    const channelName = (id: string) => channels.data?.find((channel) => channel.id === id)?.name;
    const statusLabel = routine.running
      ? t("recur.running")
      : routine.pausedReason === "failures"
        ? t("recur.pausedFailures", { count: routine.policy.pauseAfterFailures })
        : routine.active
          ? t("recur.graph.status.active")
          : t("recur.paused");

    const debateAgents =
      routine.target.kind === "debate"
        ? routine.target.agentIds.map((id) => actors.name({ type: "agent", id })).join(", ")
        : undefined;
    const debateRounds =
      routine.target.kind === "debate"
        ? t("recur.graph.rounds", { count: routine.target.roundLimit })
        : undefined;
    const started = startsProcess(routine.target) ? processes.process(routine.target.processId) : undefined;
    const processDetails: GraphCardDetail[] | undefined = startsProcess(routine.target)
      ? [
          ...(started === undefined
            ? []
            : [
                {
                  label: t("recur.linked.sector"),
                  value: processes.sectorName(started.sectorId) ?? t("recur.process.sectorHidden"),
                },
                { label: t("recur.linked.status"), value: t(`recur.process.status.${started.status}`) },
              ]),
          ...Object.entries(routine.target.inputMapping).map(([field, path]) => ({
            label: t("recur.linked.input"),
            value: t("recur.linked.mapped", { field, path }),
          })),
        ]
      : undefined;

    return buildRoutineGraph(routine, {
      trigger: t("recur.graph.trigger"),
      agent: t("recur.graph.agent"),
      target: t("recur.graph.target"),
      triggersEdge: t("recur.graph.triggersEdge"),
      deliversEdge: t("recur.graph.deliversEdge"),
      agentName: routine.agentId === null ? "" : actors.name({ type: "agent", id: routine.agentId }),
      statusLabel,
      versionLabel: t("recur.versionN", { n: routine.version }),
      instructionLabel: t("recur.instruction"),
      policyLabel: t("recur.graph.policy"),
      reviewOnLabel: t("recur.graph.reviewOn"),
      triggerLabel: triggerText,
      targetLabel: targetText(routine.target, channelName, (id) => processes.process(id)?.name),
      eventTypeLabel: t("recur.linked.eventType"),
      ...(debateAgents !== undefined && { debateAgents }),
      ...(debateRounds !== undefined && { debateRounds }),
      ...(processDetails !== undefined && { processDetails }),
    });
  }, [routine, actors, channels.data, t, triggerText, targetText, processes]);

  return (
    <GraphCanvas
      className="work-routine-graph"
      ariaLabel={t("recur.graph.label")}
      nodes={graph.nodes}
      edges={graph.edges}
      layout="dagre"
      direction="LR"
    />
  );
}
