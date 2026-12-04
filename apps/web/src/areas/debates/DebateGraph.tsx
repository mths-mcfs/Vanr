// Visual flow graph of a debate: participants (preserving anonymity while blind), round-by-round
// positions and replies, synthesis/outcome verdict, and proposed destinations/issues.
import type { DebateDetail, DebatePost } from "@vanr/contract";
import { useMemo } from "react";
import { useMessages } from "../../i18n/react.tsx";
import {
  GraphCanvas,
  type GraphCardDetail,
  type GraphEdgeInput,
  type GraphNodeInput,
  type GraphNodeTone,
} from "../work/GraphCanvas.tsx";
import { useMajorityText, useSpeaker } from "./Positions.tsx";
import { type Directory, isFinished, seatsOf } from "./shared.tsx";

export interface DebateGraphLabels {
  question: string;
  participant: string;
  roundName: (round: number) => string;
  speakerName: (post: DebatePost) => string;
  seatName: (seat: { type: "agent" | "person"; id: string }) => string;
  skipped: string;
  noAnswer: string;
  confidence: (percent: number) => string;
  changedEdge: string;
  changedReason: (reason: string) => string;
  changedBare: string;
  replyEdge: string;
  outcome: string;
  verdictPending: string;
  verdictAccepted: string;
  verdictReverted: string;
  verdictVetoed: string;
  destination: string;
  destinationStatus: Record<"applied" | "proposed" | "refused", string>;
  issue: string;
  majorityLabel: string;
  majorityText: (majority: DebateDetail["track"]["roundLimit"][number]["majority"]) => string;
  jumpToPost?: string;
}

interface Lane {
  key: string;
  label: string;
  letter: string | null;
  agentId: string | null;
  personId: string | null;
  posts: { round: number; post: DebatePost }[];
}

const laneKey = (post: DebatePost) =>
  post.author !== null ? `${post.author.type}:${post.author.id}` : `letter:${post.pseudonym ?? "?"}`;

/** Pure derivation of participants, positions, rounds, replies, and outcome flow for a debate. */
export function buildDebateGraph(
  debate: DebateDetail,
  labels: DebateGraphLabels,
  onJumpToPost?: (postId: string) => void,
): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
  const nodes: GraphNodeInput[] = [];
  const edges: GraphEdgeInput[] = [];
  const rounds = debate.track.roundLimit;
  const finished = isFinished(debate);
  const waitingSet = new Set(debate.status === "open" ? debate.waitingUserIds : []);

  const lastNodePerLane: string[] = [];

  if (rounds.length === 0) {
    const rootId = `question:${debate.id}`;
    nodes.push({
      id: rootId,
      data: {
        eyebrow: labels.question,
        title: debate.title,
        subtitle: debate.goal.trim() !== debate.title.trim() ? debate.goal : undefined,
        tone: "accent",
        awaitingDecision: false,
      },
    });
    for (const seat of seatsOf(debate)) {
      const seatId = `seat:${seat.type}:${seat.id}`;
      const name = labels.seatName(seat);
      const waiting = seat.type === "person" && waitingSet.has(seat.id);
      nodes.push({
        id: seatId,
        data: {
          eyebrow: labels.participant,
          title: name,
          ...(seat.type === "agent" ? { agent: { id: seat.id, name } } : { person: { name } }),
          tone: waiting ? "warning" : "neutral",
          awaitingDecision: waiting,
        },
      });
      edges.push({
        id: `edge:${rootId}->${seatId}`,
        source: rootId,
        target: seatId,
        tone: waiting ? "decision" : "neutral",
      });
      lastNodePerLane.push(seatId);
    }
    if (lastNodePerLane.length === 0) {
      lastNodePerLane.push(rootId);
    }
  }

  const byId = new Map(debate.posts.map((post) => [post.id, post]));
  const lanes = new Map<string, Lane>();

  for (const round of rounds) {
    for (const id of round.posts) {
      const post = byId.get(id);
      if (post === undefined) continue;
      const key = laneKey(post);
      // Strict blind protection: only attach agentId when author is revealed by the server.
      const agentId = post.author?.type === "agent" ? post.author.id : null;
      const personId = post.author?.type === "person" ? post.author.id : null;
      const lane = lanes.get(key) ?? {
        key,
        label: labels.speakerName(post),
        letter: post.pseudonym,
        agentId,
        personId,
        posts: [],
      };
      lane.posts.push({ round: round.round, post });
      lanes.set(key, lane);
    }
  }

  // Ensure any person currently waited on appears even before they post in the current round.
  for (const userId of rounds.length > 0 ? waitingSet : []) {
    const key = `person:${userId}`;
    if (!lanes.has(key)) {
      lanes.set(key, {
        key,
        label: labels.seatName({ type: "person", id: userId }),
        letter: null,
        agentId: null,
        personId: userId,
        posts: [],
      });
    }
  }

  const sortedLanes = [...lanes.values()].sort((a, b) =>
    a.letter !== null && b.letter !== null
      ? a.letter.localeCompare(b.letter)
      : a.letter !== null
        ? -1
        : b.letter !== null
          ? 1
          : a.label.localeCompare(b.label),
  );

  const postNodeIds = new Set<string>();

  for (const lane of sortedLanes) {
    const participantId = `participant:${lane.key}`;
    const waiting = lane.personId !== null && waitingSet.has(lane.personId);
    nodes.push({
      id: participantId,
      data: {
        eyebrow: labels.participant,
        title: lane.label,
        ...(lane.agentId !== null
          ? { agent: { id: lane.agentId, name: lane.label } }
          : lane.personId !== null
            ? { person: { name: lane.label } }
            : lane.letter !== null
              ? { letter: lane.letter }
              : {}),
        tone: waiting ? "warning" : "neutral",
        awaitingDecision: waiting,
      },
    });

    let prevId = participantId;
    for (const { round, post } of lane.posts) {
      const nodeId = `post:${post.id}`;
      postNodeIds.add(post.id);
      const claim = post.claimData;
      const title =
        post.kind === "out_of_budget" ? labels.skipped : claim !== null ? claim.answer : labels.noAnswer;
      const confidenceBadge =
        claim !== null && claim.confidence !== null
          ? labels.confidence(Math.round(claim.confidence * 100))
          : undefined;
      const bareChange = claim?.changed === true && claim.reason.trim() === "" && claim.evidence.length === 0;
      const subtitle = claim?.changed
        ? bareChange
          ? labels.changedBare
          : labels.changedReason(claim.reason || claim.evidence.join("; "))
        : undefined;

      const details: GraphCardDetail[] = [];
      if (claim !== null && claim.evidence.length > 0) {
        details.push({ label: labels.roundName(round), value: claim.evidence.join(" · ") });
      }

      nodes.push({
        id: nodeId,
        data: {
          eyebrow: labels.roundName(round),
          title,
          ...(confidenceBadge !== undefined && { badge: confidenceBadge }),
          ...(subtitle !== undefined && { subtitle }),
          ...(post.body.trim() !== "" && { body: post.body }),
          tone: claim?.changed ? (bareChange ? "warning" : "accent") : "neutral",
          awaitingDecision: false,
          ...(details.length > 0 && { details }),
          ...(onJumpToPost !== undefined &&
            labels.jumpToPost !== undefined && {
              action: { label: labels.jumpToPost, onActivate: () => onJumpToPost(post.id) },
            }),
        },
      });

      edges.push({
        id: `edge:${prevId}->${nodeId}`,
        source: prevId,
        target: nodeId,
        ...(claim?.changed && { label: labels.changedEdge }),
        tone: claim?.changed ? (bareChange ? "warning" : "accent") : "neutral",
      });
      prevId = nodeId;
    }
    lastNodePerLane.push(prevId);
  }

  // Include visible reply posts (e.g. comments) whose replyTo resolves to a plotted post or reply chain.
  const replyPosts: DebatePost[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const post of debate.posts) {
      if (post.kind === "synthesis" || postNodeIds.has(post.id)) continue;
      if (post.replyTo !== null && postNodeIds.has(post.replyTo)) {
        postNodeIds.add(post.id);
        replyPosts.push(post);
        added = true;
      }
    }
  }

  for (const post of replyPosts) {
    const speaker = labels.speakerName(post);
    nodes.push({
      id: `post:${post.id}`,
      data: {
        eyebrow: labels.replyEdge,
        title: speaker,
        badge: labels.roundName(post.round),
        ...(post.body.trim() !== "" && { body: post.body }),
        ...(post.author?.type === "agent"
          ? { agent: { id: post.author.id, name: speaker } }
          : post.author?.type === "person"
            ? { person: { name: speaker } }
            : post.pseudonym !== null
              ? { letter: post.pseudonym }
              : {}),
        tone: "info",
        awaitingDecision: false,
        ...(onJumpToPost !== undefined &&
          labels.jumpToPost !== undefined && {
            action: { label: labels.jumpToPost, onActivate: () => onJumpToPost(post.id) },
          }),
      },
    });
  }

  // Real reply edges between plotted posts (positions and reply chains).
  for (const post of debate.posts) {
    if (post.replyTo !== null && postNodeIds.has(post.id) && postNodeIds.has(post.replyTo)) {
      edges.push({
        id: `edge:reply:${post.id}->${post.replyTo}`,
        source: `post:${post.id}`,
        target: `post:${post.replyTo}`,
        label: labels.replyEdge,
        tone: "info",
        dashed: true,
      });
    }
  }

  // Outcome / synthesis flow node.
  if (debate.synthesis !== null || finished) {
    const outcomeId = `outcome:${debate.id}`;
    const s = debate.synthesis?.structured;
    const decisionText = (s?.decision ?? "").trim();
    const summaryText = (s?.summary ?? "").trim();
    const verdictPending = debate.status === "done" && debate.verdictState === null && debate.veto === null;
    const verdictBadge =
      debate.veto !== null
        ? labels.verdictVetoed
        : debate.verdictState?.state === "accepted"
          ? labels.verdictAccepted
          : debate.verdictState?.state === "reverted"
            ? labels.verdictReverted
            : verdictPending
              ? labels.verdictPending
              : undefined;
    const outcomeTone: GraphNodeTone =
      debate.veto !== null || debate.verdictState?.state === "reverted"
        ? "danger"
        : debate.verdictState?.state === "accepted"
          ? "success"
          : "info";

    const details: GraphCardDetail[] = [];
    const lastRound = rounds[rounds.length - 1];
    if (lastRound?.majority) {
      details.push({ label: labels.majorityLabel, value: labels.majorityText(lastRound.majority) });
    }

    nodes.push({
      id: outcomeId,
      data: {
        eyebrow: labels.outcome,
        title:
          decisionText !== ""
            ? decisionText
            : summaryText !== ""
              ? summaryText.slice(0, 120)
              : labels.outcome,
        ...(summaryText !== "" && { body: summaryText }),
        ...(verdictBadge !== undefined && { badge: verdictBadge }),
        tone: outcomeTone,
        awaitingDecision: verdictPending,
        ...(details.length > 0 && { details }),
      },
    });

    for (const tailId of lastNodePerLane) {
      edges.push({
        id: `edge:${tailId}->${outcomeId}`,
        source: tailId,
        target: outcomeId,
        tone: verdictPending ? "decision" : outcomeTone,
      });
    }

    for (const dest of debate.destinations) {
      const destId = `dest:${dest.id}`;
      const proposed = dest.status === "proposed";
      nodes.push({
        id: destId,
        data: {
          eyebrow: labels.destination,
          title: dest.title,
          badge: labels.destinationStatus[dest.status],
          body: dest.body,
          tone: dest.status === "applied" ? "success" : proposed ? "warning" : "neutral",
          awaitingDecision: proposed,
        },
      });
      edges.push({
        id: `edge:${outcomeId}->${destId}`,
        source: outcomeId,
        target: destId,
        tone: proposed ? "decision" : "neutral",
      });
    }

    for (const issue of debate.issues) {
      const issueId = `issue:${issue.id}`;
      nodes.push({
        id: issueId,
        data: {
          eyebrow: labels.issue,
          title: `#${issue.number} ${issue.title}`,
          tone: "success",
          awaitingDecision: false,
        },
      });
      edges.push({
        id: `edge:${outcomeId}->${issueId}`,
        source: outcomeId,
        target: issueId,
        tone: "success",
      });
    }
  }

  return { nodes, edges };
}

export default function DebateGraph({
  debate,
  directory,
  onJumpToPost,
}: {
  debate: DebateDetail;
  directory: Directory;
  onJumpToPost: (postId: string) => void;
}) {
  const t = useMessages("debates");
  const speaker = useSpeaker(directory);
  const majorityText = useMajorityText();

  const graph = useMemo(
    () =>
      buildDebateGraph(
        debate,
        {
          question: t("graph.question"),
          participant: t("graph.participant"),
          roundName: (round) => (round === 0 ? t("pos.opening") : t("pos.round", { round })),
          speakerName: speaker,
          seatName: (seat) => directory.name(seat),
          skipped: t("pos.skipped"),
          noAnswer: t("pos.none"),
          confidence: (value) => t("pos.confidence", { value }),
          changedEdge: t("graph.changed"),
          changedReason: (reason) => t("pos.changed", { reason }),
          changedBare: t("pos.changedBare"),
          replyEdge: t("graph.reply"),
          outcome: t("graph.outcome"),
          verdictPending: t("graph.verdictPending"),
          verdictAccepted: t("graph.verdictAccepted"),
          verdictReverted: t("graph.verdictReverted"),
          verdictVetoed: t("graph.verdictVetoed"),
          destination: t("graph.destination"),
          destinationStatus: {
            proposed: t("dest.status.proposed"),
            applied: t("dest.status.applied"),
            refused: t("dest.status.refused"),
          },
          issue: t("graph.issue"),
          majorityLabel: t("pos.majority"),
          majorityText,
          jumpToPost: t("graph.jumpToPost"),
        },
        onJumpToPost,
      ),
    [debate, directory, t, speaker, majorityText, onJumpToPost],
  );

  return (
    <GraphCanvas
      className="debate-graph"
      ariaLabel={t("graph.label")}
      nodes={graph.nodes}
      edges={graph.edges}
      layout="dagre"
      direction="LR"
    />
  );
}
