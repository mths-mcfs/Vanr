// The closed option lists of an agent's appearance: body shape, body ink, mouth, and what goes on the face and
// neck. The server checks an appearance against them at the edge. Each list starts with the value an agent
// without that part has. The mouth and the extra are no longer drawn or offered; agents saved with them keep them.

export type AgentBody =
  | "bear"
  | "box"
  | "bubble"
  | "cat"
  | "cloud"
  | "drop"
  | "flame"
  | "ghost"
  | "jelly"
  | "monster"
  | "pebble"
  | "peek"
  | "rabbit"
  | "round"
  | "skull"
  | "sprout";
/** Whether the body is dark with light eyes, or the other way around. */
export type AgentInk = "dark" | "light";
export type AgentMouth = "cat" | "grin" | "none" | "open" | "smile";
/** On the face and neck, next to the head's adornment. */
export type AgentExtra = "bowtie" | "glasses" | "monocle" | "mustache" | "none" | "scarf" | "shades" | "tie";

/** The bodies an agent can be given today. */
export const OFFERED_AGENT_BODIES = [
  "cat",
  "rabbit",
  "flame",
  "drop",
  "ghost",
  "cloud",
  "monster",
  "skull",
  "bear",
  "sprout",
  "pebble",
  "jelly",
  "peek",
] as const satisfies readonly AgentBody[];
/** Every body the API takes: the speech-bubble shapes agents were saved with before, and the offered ones. */
export const AGENT_BODIES = [
  "bubble",
  "box",
  "round",
  ...OFFERED_AGENT_BODIES,
] as const satisfies readonly AgentBody[];
export const AGENT_INKS = ["dark", "light"] as const satisfies readonly AgentInk[];
export const AGENT_MOUTHS = ["none", "smile", "grin", "open", "cat"] as const satisfies readonly AgentMouth[];
export const AGENT_EXTRAS = [
  "none",
  "glasses",
  "shades",
  "monocle",
  "mustache",
  "bowtie",
  "tie",
  "scarf",
] as const satisfies readonly AgentExtra[];
