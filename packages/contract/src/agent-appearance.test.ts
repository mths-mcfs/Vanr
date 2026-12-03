import { expect, test } from "bun:test";
import {
  AGENT_BODIES,
  AGENT_EXTRAS,
  AGENT_INKS,
  AGENT_MOUTHS,
  type AgentBody,
  type AgentExtra,
  type AgentInk,
  type AgentMouth,
  OFFERED_AGENT_BODIES,
} from "./index.ts";

// Compile-time: every value of each union is in its list (the lists' `satisfies` covers the other direction).
type Covers<List extends readonly string[], Union extends string> = [Exclude<Union, List[number]>] extends [
  never,
]
  ? true
  : false;
const covered: [
  Covers<typeof AGENT_BODIES, AgentBody>,
  Covers<typeof AGENT_MOUTHS, AgentMouth>,
  Covers<typeof AGENT_EXTRAS, AgentExtra>,
  Covers<typeof AGENT_INKS, AgentInk>,
] = [true, true, true, true];

test("each appearance list holds every option once, with the bare look first", () => {
  expect(covered).toEqual([true, true, true, true]);
  for (const list of [AGENT_BODIES, AGENT_MOUTHS, AGENT_EXTRAS, AGENT_INKS])
    expect(new Set(list).size).toBe(list.length);
  expect([AGENT_BODIES[0], AGENT_MOUTHS[0], AGENT_EXTRAS[0], AGENT_INKS[0]]).toEqual([
    "bubble",
    "none",
    "none",
    "dark",
  ]);
});

test("the API takes the bodies agents were saved with before, and offers thirteen others in their place", () => {
  expect(AGENT_BODIES).toEqual(expect.arrayContaining(["bubble", "box", "cloud", "round"]));
  expect(OFFERED_AGENT_BODIES).toHaveLength(13);
  expect(AGENT_BODIES.filter((body) => !OFFERED_AGENT_BODIES.some((offered) => offered === body))).toEqual([
    "bubble",
    "box",
    "round",
  ]);
});
