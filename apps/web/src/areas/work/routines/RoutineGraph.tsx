// Visual graph view of a routine: models ONLY the actual contract flow
// triggers -> agent -> target channel/destination (packages/contract/src/routines.ts:105-113),
// with zero invented multi-step chains.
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
}

function triggerDetails(trigger: RoutineTrigger): GraphCardDetail[] {
  const out: GraphCardDetail[] = [];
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

/** Pure derivation of triggers -> agent -> target from Routine contract fields only. */
export function buildRoutineGraph(
  routine: Routine,
  labels: RoutineGraphLabels,
): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
  const nodes: GraphNodeInput[] = [];
  const edges: GraphEdgeInput[] = [];

  const triggers = routine.triggers.length > 0 ? routine.triggers : [routine.trigger];
  const agentNodeId = `agent:${routine.agentId}`;
  const targetNodeId = `target:${routine.id}`;

  triggers.forEach((trigger, index) => {
    const id = `trigger:${index}`;
    const details = triggerDetails(trigger);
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
      id: `edge:${id}->${agentNodeId}`,
      source: id,
      target: agentNodeId,
      label: labels.triggersEdge,
      tone: "info",
    });
  });

  const agentDetails: GraphCardDetail[] = [
    { label: labels.instructionLabel, value: routine.prompt },
    ...(routine.policy.review ? [{ label: labels.policyLabel, value: labels.reviewOnLabel }] : []),
  ];

  nodes.push({
    id: agentNodeId,
    data: {
      eyebrow: labels.agent,
      title: labels.agentName,
      subtitle: `${routine.name} · ${labels.versionLabel}`,
      badge: labels.statusLabel,
      agent: { id: routine.agentId, name: labels.agentName },
      tone: routine.pausedReason === "failures" ? "danger" : routine.active ? "accent" : "neutral",
      awaitingDecision: false,
      details: agentDetails,
    },
  });

  const targetDetails: GraphCardDetail[] = [];
  if (routine.target.kind === "debate") {
    if (labels.debateAgents) targetDetails.push({ label: labels.agent, value: labels.debateAgents });
    if (labels.debateRounds) targetDetails.push({ label: labels.policyLabel, value: labels.debateRounds });
  }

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

  edges.push({
    id: `edge:${agentNodeId}->${targetNodeId}`,
    source: agentNodeId,
    target: targetNodeId,
    label: labels.deliversEdge,
    tone: "success",
  });

  return { nodes, edges };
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

    return buildRoutineGraph(routine, {
      trigger: t("recur.graph.trigger"),
      agent: t("recur.graph.agent"),
      target: t("recur.graph.target"),
      triggersEdge: t("recur.graph.triggersEdge"),
      deliversEdge: t("recur.graph.deliversEdge"),
      agentName: actors.name({ type: "agent", id: routine.agentId }),
      statusLabel,
      versionLabel: t("recur.versionN", { n: routine.version }),
      instructionLabel: t("recur.instruction"),
      policyLabel: t("recur.graph.policy"),
      reviewOnLabel: t("recur.graph.reviewOn"),
      triggerLabel: triggerText,
      targetLabel: targetText(routine.target, channelName),
      ...(debateAgents !== undefined && { debateAgents }),
      ...(debateRounds !== undefined && { debateRounds }),
    });
  }, [routine, actors, channels.data, t, triggerText, targetText]);

  return (
    <GraphCanvas
      ariaLabel={t("recur.graph.label")}
      nodes={graph.nodes}
      edges={graph.edges}
      layout="dagre"
      direction="LR"
    />
  );
}
