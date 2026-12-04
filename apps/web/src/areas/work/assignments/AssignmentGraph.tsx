// Visual graph view of one assignment: models ONLY real contract relationships — the assignment &
// assignee, milestones, plan items, `fixes` edges, and pending human decisions/commands (with the
// #193 --vr-decision amber rail strictly on human-waiting items).
import { useApiQuery } from "@vanr/client/react";
import type {
  Assignment,
  AssignmentCommand,
  AssignmentDecision,
  AssignmentParticipants,
  AssignmentPlanItem,
} from "@vanr/contract";
import { useMemo } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import {
  GraphCanvas,
  type GraphCardDetail,
  type GraphEdgeInput,
  type GraphNodeInput,
  type GraphNodeTone,
} from "../GraphCanvas.tsx";
import { useActors } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { useActorName } from "./shared.tsx";

export interface AssignmentGraphLabels {
  assignment: string;
  milestone: string;
  kind: Record<AssignmentPlanItem["kind"], string>;
  itemStatus: Record<AssignmentPlanItem["status"], string>;
  assignmentStatus: string;
  progress: string;
  fixes: string;
  owner: string;
  assignee: string;
  criteria: string;
  updatedBy: string;
  passed: string;
  failedCheck: string;
  decision: string;
  command: string;
  blocking: string;
  agentName: string;
  ownerName: string;
  actorName: (actor: AssignmentPlanItem["updatedBy"]) => string;
}

const ITEM_TONE: Record<AssignmentPlanItem["status"], GraphNodeTone> = {
  done: "success",
  doing: "accent",
  blocked_on_you: "warning",
  todo: "neutral",
  dropped: "neutral",
};

/** Pure derivation of assignment graph nodes and edges from real contract records only. */
export function buildAssignmentGraph(input: {
  assignment: Assignment;
  planItems: readonly AssignmentPlanItem[];
  decisions: readonly AssignmentDecision[];
  commands: readonly AssignmentCommand[];
  labels: AssignmentGraphLabels;
}): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
  const { assignment, planItems, decisions, commands, labels } = input;
  const nodes: GraphNodeInput[] = [];
  const edges: GraphEdgeInput[] = [];

  const rootId = `assignment:${assignment.id}`;
  const rootDetails: GraphCardDetail[] = [
    { label: labels.assignee, value: labels.agentName },
    { label: labels.owner, value: labels.ownerName },
  ];
  nodes.push({
    id: rootId,
    data: {
      eyebrow: labels.assignment,
      title: assignment.title,
      subtitle: labels.progress,
      body: assignment.goal !== assignment.title ? assignment.goal : undefined,
      badge: labels.assignmentStatus,
      agent: { id: assignment.agentId, name: labels.agentName },
      tone: assignment.status === "done" ? "success" : "accent",
      awaitingDecision: false,
      details: rootDetails,
    },
  });

  // Collect real milestones in declaration order.
  const milestoneIds = new Map<string, string>();
  for (const item of planItems) {
    const raw = item.milestone?.trim() ?? "";
    if (raw === "" || milestoneIds.has(raw)) continue;
    const id = `milestone:${milestoneIds.size}`;
    milestoneIds.set(raw, id);
    nodes.push({
      id,
      data: {
        eyebrow: labels.milestone,
        title: raw,
        tone: "info",
        awaitingDecision: false,
      },
    });
    edges.push({
      id: `edge:${rootId}->${id}`,
      source: rootId,
      target: id,
      tone: "info",
    });
  }

  const itemIds = new Set(planItems.map((item) => item.id));
  for (const item of planItems) {
    const nodeId = `item:${item.id}`;
    const waiting = item.status === "blocked_on_you" || item.state === "blocked_on_you";
    const details: GraphCardDetail[] = [{ label: labels.updatedBy, value: labels.actorName(item.updatedBy) }];
    if (item.criteria.trim() !== "") details.push({ label: labels.criteria, value: item.criteria });
    if (item.milestone !== null && item.milestone.trim() !== "") {
      details.push({ label: labels.milestone, value: item.milestone.trim() });
    }
    if (item.passes === true) details.push({ label: labels.passed, value: labels.passed });
    else if (item.passes === false) details.push({ label: labels.failedCheck, value: labels.failedCheck });

    const updatedName = labels.actorName(item.updatedBy);
    nodes.push({
      id: nodeId,
      data: {
        eyebrow: labels.kind[item.kind],
        title: item.title,
        subtitle: item.criteria.trim() !== "" ? item.criteria : undefined,
        body: item.summary ?? undefined,
        badge: labels.itemStatus[item.status],
        tone: ITEM_TONE[item.status],
        awaitingDecision: waiting,
        ...(item.updatedBy.type === "agent" &&
          item.updatedBy.id !== null && { agent: { id: item.updatedBy.id, name: updatedName } }),
        ...(item.updatedBy.type === "person" &&
          item.updatedBy.id !== null && { person: { name: updatedName } }),
        details,
      },
    });

    const hasValidFix = item.fixes !== null && itemIds.has(item.fixes);
    const ms = item.milestone?.trim() ?? "";
    const milestoneId = ms !== "" ? milestoneIds.get(ms) : undefined;

    if (hasValidFix && item.fixes !== null) {
      edges.push({
        id: `edge:fix:${item.id}->${item.fixes}`,
        source: nodeId,
        target: `item:${item.fixes}`,
        label: labels.fixes,
        tone: "warning",
        dashed: true,
      });
    }
    if (milestoneId !== undefined) {
      edges.push({
        id: `edge:${milestoneId}->${nodeId}`,
        source: milestoneId,
        target: nodeId,
        tone: waiting ? "decision" : "neutral",
      });
    } else if (!hasValidFix) {
      edges.push({
        id: `edge:${rootId}->${nodeId}`,
        source: rootId,
        target: nodeId,
        tone: waiting ? "decision" : "neutral",
      });
    }
  }

  for (const decision of decisions) {
    if (decision.status !== "pending") continue;
    const id = `decision:${decision.id}`;
    nodes.push({
      id,
      data: {
        eyebrow: labels.decision,
        title: decision.question,
        subtitle: decision.recommendation ?? undefined,
        body: decision.why ?? undefined,
        ...(decision.blocking && { badge: labels.blocking }),
        tone: "warning",
        awaitingDecision: true,
      },
    });
    edges.push({
      id: `edge:${rootId}->${id}`,
      source: rootId,
      target: id,
      tone: "decision",
    });
  }

  for (const command of commands) {
    if (command.state !== "pending") continue;
    const id = `command:${command.id}`;
    nodes.push({
      id,
      data: {
        eyebrow: labels.command,
        title: command.tool,
        subtitle: command.command,
        tone: "warning",
        awaitingDecision: true,
      },
    });
    edges.push({
      id: `edge:${rootId}->${id}`,
      source: rootId,
      target: id,
      tone: "decision",
    });
  }

  return { nodes, edges };
}

export default function AssignmentGraph({
  workspaceId,
  assignment,
}: {
  workspaceId: string;
  assignment: Assignment;
}) {
  const t = useMessages("work");
  const actors = useActors(workspaceId);
  const who = useActorName(actors);
  const args = { workspaceId, assignmentId: assignment.id };
  const plan = useApiQuery("getAssignmentPlan", args);
  const decisions = useApiQuery("listAssignmentDecisions", args);
  const commands = useApiQuery("listAssignmentCommands", args);
  const participants = useApiQuery("listAssignmentParticipants", args);

  const agentName = actors.name({ type: "agent", id: assignment.agentId });
  const ownerName = useMemo(() => {
    const p: AssignmentParticipants | undefined = participants.data;
    if (p !== undefined) return p.owner.name;
    return actors.name({ type: "person", id: assignment.ownerId });
  }, [participants.data, actors, assignment.ownerId]);

  const planItems = plan.data?.current?.items ?? assignment.plan.items;
  const graph = useMemo(
    () =>
      buildAssignmentGraph({
        assignment,
        planItems,
        decisions: decisions.data ?? [],
        commands: commands.data?.commands ?? [],
        labels: {
          assignment: t("asg.graph.assignment"),
          milestone: t("asg.graph.milestone"),
          kind: {
            work: t("asg.graph.step"),
            fix: t("asg.graph.fix"),
            change: t("asg.graph.change"),
          },
          itemStatus: {
            todo: t("asg.item.todo"),
            doing: t("asg.item.doing"),
            done: t("asg.item.done"),
            dropped: t("asg.item.dropped"),
            blocked_on_you: t("asg.item.blocked_on_you"),
          },
          assignmentStatus: t(`asg.status.${assignment.status}`),
          progress: t("asg.progress", { done: assignment.plan.done, count: assignment.plan.total }),
          fixes: t("asg.graph.fixes"),
          owner: t("asg.graph.owner"),
          assignee: t("asg.graph.assignee"),
          criteria: t("asg.graph.criteria"),
          updatedBy: t("asg.graph.updatedBy"),
          passed: t("asg.plan.passed"),
          failedCheck: t("asg.plan.failedCheck"),
          decision: t("asg.graph.decision"),
          command: t("asg.graph.command"),
          blocking: t("asg.graph.blocking"),
          agentName,
          ownerName,
          actorName: who,
        },
      }),
    [assignment, planItems, decisions.data, commands.data, t, agentName, ownerName, who],
  );

  if (plan.isPending && assignment.plan.items.length === 0) return <PartLoading />;
  if (plan.isError && plan.data === undefined && assignment.plan.items.length === 0) {
    return <PartError title={t("asg.plan.failed")} error={plan.error} onRetry={() => void plan.refetch()} />;
  }
  const waitingError =
    (decisions.isError && decisions.data === undefined ? decisions.error : undefined) ??
    (commands.isError && commands.data === undefined ? commands.error : undefined);
  if (waitingError !== undefined) {
    return (
      <PartError
        title={t("asg.waiting.failed")}
        error={waitingError}
        onRetry={() => {
          if (decisions.isError) void decisions.refetch();
          if (commands.isError) void commands.refetch();
        }}
      />
    );
  }

  return (
    <GraphCanvas
      ariaLabel={t("asg.graph.label")}
      nodes={graph.nodes}
      edges={graph.edges}
      layout="dagre"
      direction="LR"
    />
  );
}
