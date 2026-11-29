// An agent's look: the options this package draws, and a lenient reading of what an agent has stored.
// Colour, eyes and adornment are free text at the API; body, mouth and extra are the contract's closed
// lists. Every list starts with the value a missing or unknown part reads as.
import {
  AGENT_BODIES,
  AGENT_EXTRAS,
  AGENT_MOUTHS,
  type AgentAppearance,
  type AgentBody,
  type AgentExtra,
  type AgentMouth,
} from "@vanr/contract";

export const AGENT_COLORS = ["teal", "cobalt", "amber", "rose", "violet", "moss", "clay", "ink"] as const;
export const AGENT_EYES = ["dots", "round", "sleepy", "wink", "happy", "focused", "spark", "visor"] as const;
/** What sits on the head. The face and neck take the `extra`. */
export const AGENT_ADORNMENTS = [
  "none",
  "antenna",
  "halo",
  "leaf",
  "crown",
  "party",
  "cap",
  "beanie",
  "bow",
  "flower",
  "headphones",
  "ears",
  "propeller",
  "mortarboard",
  "beret",
  "detective",
  "hardhat",
  "horns",
  "sprout",
  "wizard",
] as const;
export { AGENT_BODIES, AGENT_EXTRAS, AGENT_MOUTHS };

export type AgentColor = (typeof AGENT_COLORS)[number];
export type AgentEyes = (typeof AGENT_EYES)[number];
export type AgentAdornment = (typeof AGENT_ADORNMENTS)[number];

/** A look with every part known: what the sigil draws. */
export interface AgentLook {
  adornment: AgentAdornment;
  body: AgentBody;
  color: AgentColor;
  extra: AgentExtra;
  eyes: AgentEyes;
  mouth: AgentMouth;
}

/** The parts of a look, in the order the picker offers them. */
export const LOOK_PARTS = {
  body: AGENT_BODIES,
  color: AGENT_COLORS,
  eyes: AGENT_EYES,
  mouth: AGENT_MOUTHS,
  adornment: AGENT_ADORNMENTS,
  extra: AGENT_EXTRAS,
} as const satisfies { [K in keyof AgentLook]: readonly AgentLook[K][] };

export type LookPart = keyof typeof LOOK_PARTS;

const listed = <T extends string>(list: readonly T[], value: unknown): T =>
  list.find((v) => v === value) ?? (list[0] as T);

const field = (value: object, key: string): unknown => (value as Record<string, unknown>)[key];

/**
 * Reads anything stored as a look, part by part. The scarf used to be a head adornment and is now an
 * extra, so an old `{ adornment: "scarf" }` reads as the scarf with nothing on the head.
 */
export function normalizeLook(value: unknown): AgentLook {
  const v = typeof value === "object" && value !== null ? value : {};
  const oldScarf = field(v, "adornment") === "scarf";
  const extra = listed(AGENT_EXTRAS, field(v, "extra"));
  return {
    color: listed(AGENT_COLORS, field(v, "color")),
    body: listed(AGENT_BODIES, field(v, "body")),
    eyes: listed(AGENT_EYES, field(v, "eyes")),
    mouth: listed(AGENT_MOUTHS, field(v, "mouth")),
    adornment: listed(AGENT_ADORNMENTS, field(v, "adornment")),
    extra: oldScarf && extra === "none" ? "scarf" : extra,
  };
}

/** Whether two stored looks draw the same agent: compared part by part, whatever the key order. */
export function sameLook(a: unknown, b: unknown): boolean {
  const x = normalizeLook(a);
  const y = normalizeLook(b);
  return (Object.keys(LOOK_PARTS) as LookPart[]).every((part) => x[part] === y[part]);
}

/**
 * A look for "Shuffle". Half the time nothing on the face and a third of the time no mouth: with every
 * part at once the agent looks crowded.
 */
export function randomLook(random: () => number = Math.random): AgentLook & AgentAppearance {
  const at = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length) % list.length] as T;
  const color = at(AGENT_COLORS);
  const body = at(AGENT_BODIES);
  const eyes = at(AGENT_EYES);
  const mouth = random() < 1 / 3 ? "none" : at(AGENT_MOUTHS.slice(1));
  const adornment = at(AGENT_ADORNMENTS);
  const extra = random() < 0.5 ? "none" : at(AGENT_EXTRAS.slice(1));
  return { color, body, eyes, mouth, adornment, extra };
}
