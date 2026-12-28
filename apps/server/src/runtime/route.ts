// Pure message routing rule; personal runner plans override visibility.

import { type AnswerMode, type AnswerPick, whoAnswers } from "@vanr/engine/reply-rule";

export interface RouteAgent {
  id: string;
  ownerUserId: string;
  visibilityMode: "everyone" | "people" | "owner";
  audienceUserIds: string[];
  planOwnerUserId: string | null;
}

export interface RouteInput {
  authorUserId: string;
  mentioned: RouteAgent[];
  inChannel: { agent: RouteAgent; mode: AnswerMode }[];
  isDm: boolean;
  threadAgentIds: string[];
  mutedAgentIds?: string[];
}

export type BlockReason = TalkBlock | "not_in_channel" | "silent" | "triage";

export interface RouteResult {
  targets: RouteAgent[];
  blocked: { agent: RouteAgent; reason: BlockReason }[];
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

/** Personal runner plans override visibility rules. */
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

const STOP_RE = /^(?:para|pare|parar|stop|cancel|cancela|cancelar|chega)[\s.!]*$/i;

export function isStopRequest(body: string): boolean {
  const withoutMentions = body.replace(/@[a-z0-9][a-z0-9_-]{1,31}/gi, "").trim();
  return STOP_RE.test(withoutMentions);
}
