// Who answers a person's message. Pure rule, tested without a database.
//
// Who speaks is the rule of packages/engine/src/reply-rule.ts (the same as the composer's "who answers" hint):
// 1. Mentions of agents rule: each mentioned agent answers (if it is in the channel or the DM and isn't silent in
//    the channel).
// 2. No mention: in a DM with an agent, it answers; in a thread, the agents that already spoke in it and weren't
//    muted there answer (the conversation goes on); otherwise, the channel's agents in the auto mode.
// 3. Visibility filters at the end: whoever is outside it gets the `run.agent_unavailable` notice, for them alone.
//    An agent whose harness runs on a personal plan (Claude Code/Codex on a paired runner) only talks to
//    whoever paired the runner, whatever the visibility: the subscription is for personal use.

import { type AnswerMode, type AnswerPick, whoAnswers } from "@vanr/engine/reply-rule";

export interface RouteAgent {
  id: string;
  ownerUserId: string;
  visibilityMode: "everyone" | "people" | "owner";
  audienceUserIds: string[];
  /** Who paired the runner of the agent whose harness runs on the plan (null: it runs through the API). */
  planOwnerUserId: string | null;
}

export interface RouteInput {
  authorUserId: string;
  /** Agents mentioned by @handle, archived ones already removed. */
  mentioned: RouteAgent[];
  /** Agent members of the channel (or of the DM), with each one's mode in the channel. */
  inChannel: { agent: RouteAgent; mode: AnswerMode }[];
  isDm: boolean;
  /** Agents that already wrote in this message's thread (empty outside a thread). */
  threadAgentIds: string[];
  /** Agents muted in this message's thread. */
  mutedAgentIds?: string[];
}

/** `triage`: in the no-@ mode, the triage decided the agent has nothing to say. */
export type BlockReason = TalkBlock | "not_in_channel" | "silent" | "triage";

export interface RouteResult {
  targets: RouteAgent[];
  blocked: { agent: RouteAgent; reason: BlockReason }[];
  /** Why the targets answer (the triage only applies to `auto`). */
  reason: AnswerPick["reason"];
}

export type TalkBlock = "personal_plan" | "audience";

function inAudience(agent: RouteAgent, userId: string): boolean {
  switch (agent.visibilityMode) {
    case "everyone":
      return true;
    case "owner":
      return agent.ownerUserId === userId;
    case "people":
      return agent.ownerUserId === userId || agent.audienceUserIds.includes(userId);
    default: {
      const _exhaustive: never = agent.visibilityMode;
      return _exhaustive;
    }
  }
}

/** Why the person does not talk to the agent (null: they do). The personal plan wins over the visibility. */
export function talkBlock(agent: RouteAgent, userId: string): TalkBlock | null {
  if (agent.planOwnerUserId !== null) return agent.planOwnerUserId === userId ? null : "personal_plan";
  return inAudience(agent, userId) ? null : "audience";
}

export const canTalkTo = (agent: RouteAgent, userId: string): boolean => talkBlock(agent, userId) === null;

export function route(input: RouteInput): RouteResult {
  const byId = new Map<string, RouteAgent>([
    ...input.inChannel.map((m) => [m.agent.id, m.agent] as const),
    ...input.mentioned.map((a) => [a.id, a] as const),
  ]);
  const pick = whoAnswers({
    agentMentionIds: input.mentioned.map((a) => a.id),
    members: input.inChannel.map((m) => ({ id: m.agent.id, mode: m.mode })),
    isDm: input.isDm,
    threadAgentIds: input.threadAgentIds,
    mutedAgentIds: input.mutedAgentIds ?? [],
  });
  const blocked: RouteResult["blocked"] = [];
  const targets: RouteAgent[] = [];
  const add = (id: string, then: (agent: RouteAgent) => void) => {
    const agent = byId.get(id);
    if (agent) then(agent);
  };
  for (const id of pick.notInChannel) add(id, (agent) => blocked.push({ agent, reason: "not_in_channel" }));
  for (const id of pick.silenced) add(id, (agent) => blocked.push({ agent, reason: "silent" }));
  for (const id of pick.ids)
    add(id, (agent) => {
      const block = talkBlock(agent, input.authorUserId);
      if (block) blocked.push({ agent, reason: block });
      else targets.push(agent);
    });
  return { targets, blocked, reason: pick.reason };
}

/** "pare", "stop", "cancela"... alone in the message (mentions aside) stop the run instead of joining it (Portuguese and English words). */
const STOP_RE = /^(?:para|pare|parar|stop|cancel|cancela|cancelar|chega)[\s.!]*$/i;

export function isStopRequest(body: string): boolean {
  const withoutMentions = body.replace(/@[a-z0-9][a-z0-9_-]{1,31}/gi, "").trim();
  return STOP_RE.test(withoutMentions);
}
