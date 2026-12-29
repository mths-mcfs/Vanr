export const ANSWER_MODES = ["mention", "auto", "silent"] as const;
export type AnswerMode = (typeof ANSWER_MODES)[number];

export interface AnswerInput {
  agentMentionIds: readonly string[];
  isDm: boolean;
  members: readonly { id: string; mode: AnswerMode }[];
  mutedAgentIds: readonly string[];
  threadAgentIds: readonly string[];
}

export interface AnswerPick {
  ids: string[];
  notInChannel: string[];
  reason: "auto" | "dm" | "mention" | "thread" | null;
  silenced: string[];
}

export function whoAnswers(input: AnswerInput): AnswerPick {
  const modes = new Map(input.members.map((m) => [m.id, m.mode]));
  const muted = new Set(input.mutedAgentIds);
  const pick: AnswerPick = { ids: [], notInChannel: [], silenced: [], reason: null };
  const add = (id: string) => {
    if (!pick.ids.includes(id)) pick.ids.push(id);
  };
  const done = (reason: AnswerPick["reason"]): AnswerPick => {
    pick.reason = pick.ids.length > 0 ? reason : null;
    return pick;
  };
  if (input.agentMentionIds.length > 0) {
    for (const id of input.agentMentionIds) {
      const mode = modes.get(id);
      if (mode === undefined) pick.notInChannel.push(id);
      else if (mode === "silent" && !input.isDm) pick.silenced.push(id);
      else add(id);
    }
    return done("mention");
  }
  if (input.isDm) {
    for (const m of input.members) add(m.id);
    return done("dm");
  }
  const speaks = (id: string) => !muted.has(id) && modes.has(id) && modes.get(id) !== "silent";
  if (input.threadAgentIds.length > 0) {
    for (const id of input.threadAgentIds) if (speaks(id)) add(id);
    return done("thread");
  }
  for (const m of input.members) if (m.mode === "auto" && speaks(m.id)) add(m.id);
  return done("auto");
}
