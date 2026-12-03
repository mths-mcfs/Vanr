// An agent's look: the options this package draws, and a lenient reading of what an agent has stored.
// Colour and eyes are free text at the API; body and ink are the contract's closed lists. Every list starts
// with the value a missing or unknown part reads as. Agents saved before these options existed keep what they
// have stored, and each of their parts is drawn as the closest option of today.
import { AGENT_INKS, type AgentInk, OFFERED_AGENT_BODIES } from "@vanr/contract";

/** The gradient of the tile behind the body. */
export const AGENT_COLORS = [
  "lavanda",
  "violeta",
  "rosa",
  "coral",
  "ambar",
  "lima",
  "menta",
  "ceu",
  "pessego",
  "neve",
  "noite",
] as const;
export const AGENT_EYES = ["oval", "bean", "sleepy", "dot"] as const;

export type AgentColor = (typeof AGENT_COLORS)[number];
export type AgentEyes = (typeof AGENT_EYES)[number];
export type DrawnBody = (typeof OFFERED_AGENT_BODIES)[number];

/** A look with every part known: what the sigil draws. */
export interface AgentLook {
  body: DrawnBody;
  color: AgentColor;
  eyes: AgentEyes;
  ink: AgentInk;
}

/** The parts of a look, in the order the picker offers them. */
export const LOOK_PARTS = {
  body: OFFERED_AGENT_BODIES,
  color: AGENT_COLORS,
  eyes: AGENT_EYES,
  ink: AGENT_INKS,
} as const satisfies { [K in keyof AgentLook]: readonly AgentLook[K][] };

export type LookPart = keyof typeof LOOK_PARTS;

const EARLIER_BODIES = new Map<unknown, DrawnBody>([
  ["bubble", "cat"],
  ["box", "jelly"],
  ["round", "pebble"],
]);
const EARLIER_COLORS = new Map<unknown, AgentColor>([
  ["teal", "menta"],
  ["cobalt", "ceu"],
  ["amber", "ambar"],
  ["rose", "rosa"],
  ["violet", "violeta"],
  ["moss", "lima"],
  ["clay", "coral"],
  ["ink", "noite"],
]);
const EARLIER_EYES = new Map<unknown, AgentEyes>([
  ["dots", "dot"],
  ["round", "oval"],
  ["wink", "bean"],
  ["happy", "bean"],
  ["focused", "oval"],
  ["spark", "oval"],
  ["visor", "sleepy"],
]);

const listed = <T extends string>(list: readonly T[], value: unknown, earlier?: Map<unknown, T>): T =>
  list.find((v) => v === value) ?? earlier?.get(value) ?? (list[0] as T);

/** Reads anything stored as a look, part by part. */
export function normalizeLook(value: unknown): AgentLook {
  const v: { [K in LookPart]?: unknown } = typeof value === "object" && value !== null ? value : {};
  return {
    body: listed(OFFERED_AGENT_BODIES, v.body, EARLIER_BODIES),
    color: listed(AGENT_COLORS, v.color, EARLIER_COLORS),
    eyes: listed(AGENT_EYES, v.eyes, EARLIER_EYES),
    ink: listed(AGENT_INKS, v.ink),
  };
}

/** Whether two stored looks draw the same agent: compared part by part, whatever the key order. */
export function sameLook(a: unknown, b: unknown): boolean {
  const x = normalizeLook(a);
  const y = normalizeLook(b);
  return (Object.keys(LOOK_PARTS) as LookPart[]).every((part) => x[part] === y[part]);
}

/** A look for "Shuffle": the drawn parts only, so what else an agent has stored can stay. */
export function randomLook(random: () => number = Math.random): AgentLook {
  const at = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length) % list.length] as T;
  return {
    body: at(OFFERED_AGENT_BODIES),
    color: at(AGENT_COLORS),
    eyes: at(AGENT_EYES),
    ink: at(AGENT_INKS),
  };
}
