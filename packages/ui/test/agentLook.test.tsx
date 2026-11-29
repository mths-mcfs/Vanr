import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { faceParts } from "../src/components/agentFace.ts";
import {
  AGENT_COLORS,
  type AgentLook,
  AgentLookProvider,
  AgentSigil,
  LOOK_PARTS,
  type LookPart,
  normalizeLook,
  randomLook,
  sameLook,
  sigilPath,
} from "../src/index.ts";
import { SURFACES } from "./colorPairs.ts";
import { contrast, parseColorTokens, readStyles, type Theme } from "./tokens.ts";

const DEFAULT: AgentLook = {
  color: "teal",
  body: "bubble",
  eyes: "dots",
  mouth: "none",
  adornment: "none",
  extra: "none",
};

describe("normalizeLook", () => {
  test("a missing or unknown part reads as the first option of its list, part by part", () => {
    expect(normalizeLook(undefined)).toEqual(DEFAULT);
    expect(normalizeLook({ color: "rose", eyes: "x", adornment: "crown" })).toEqual({
      ...DEFAULT,
      color: "rose",
      adornment: "crown",
    });
    expect(normalizeLook({ color: "ink", body: "cloud", mouth: "grin", extra: "monocle" })).toEqual({
      ...DEFAULT,
      color: "ink",
      body: "cloud",
      mouth: "grin",
      extra: "monocle",
    });
  });

  test("every value Vanr offered before reads as itself", () => {
    for (const color of ["teal", "cobalt", "amber", "rose", "violet", "moss"] as const) {
      expect(normalizeLook({ color }).color).toBe(color);
    }
    for (const eyes of ["dots", "round", "sleepy", "wink"] as const)
      expect(normalizeLook({ eyes }).eyes).toBe(eyes);
    for (const adornment of ["none", "antenna", "halo", "leaf", "crown"] as const) {
      expect(normalizeLook({ adornment }).adornment).toBe(adornment);
    }
  });

  test("the head part is Vanr's adornment, not another system's accessory", () => {
    expect(normalizeLook({ accessory: "crown" }).adornment).toBe("none");
  });

  test("the old scarf on the head reads as the scarf on the neck", () => {
    expect(normalizeLook({ color: "rose", eyes: "dots", adornment: "scarf" })).toMatchObject({
      adornment: "none",
      extra: "scarf",
    });
    // Whoever already picked something for the face keeps it.
    expect(normalizeLook({ adornment: "scarf", extra: "tie" })).toMatchObject({
      adornment: "none",
      extra: "tie",
    });
  });
});

describe("sameLook", () => {
  test("keys in another order or parts left out count as the same look", () => {
    // The database gives the keys back in another order, and the picker always sends all six parts.
    const stored = {
      body: "bubble",
      eyes: "dots",
      color: "rose",
      extra: "none",
      mouth: "none",
      adornment: "none",
    };
    expect(sameLook({ ...DEFAULT, color: "rose" }, stored)).toBe(true);
    // An agent saved before bodies existed: colour, eyes and adornment only.
    expect(
      sameLook(normalizeLook({ color: "teal", eyes: "dots" }), {
        color: "teal",
        eyes: "dots",
        adornment: "none",
      }),
    ).toBe(true);
    expect(sameLook({ adornment: "scarf" }, { extra: "scarf" })).toBe(true);
    expect(sameLook({ ...DEFAULT, mouth: "cat" }, DEFAULT)).toBe(false);
  });
});

describe("randomLook", () => {
  test("uses the randomness it is given", () => {
    expect(randomLook(() => 0)).toEqual(DEFAULT);
    expect(randomLook(() => 0.999)).toEqual({
      color: "ink",
      body: "round",
      eyes: "visor",
      mouth: "cat",
      adornment: "mortarboard",
      extra: "scarf",
    });
  });

  test("always gives a look every part of which is listed", () => {
    let seed = 1;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 200; i++) {
      const look = randomLook(random);
      expect(normalizeLook(look)).toEqual(look);
    }
  });
});

describe("the drawing", () => {
  test("every option of every part changes the drawing", () => {
    const base = normalizeLook({ color: "cobalt", body: "box", mouth: "smile" });
    for (const part of Object.keys(LOOK_PARTS) as LookPart[]) {
      if (part === "color") continue; // the colour is the tone, not a shape
      const drawings = LOOK_PARTS[part].map((option) =>
        JSON.stringify(faceParts({ ...base, [part]: option })),
      );
      expect(new Set(drawings).size).toBe(LOOK_PARTS[part].length);
    }
  });

  test("a sigil with a look draws the face in the look's tone", () => {
    const html = renderToString(
      <AgentSigil
        agentId="agt_1"
        name="Scout"
        appearance={{ color: "clay", eyes: "wink", adornment: "halo" }}
      />,
    );
    expect(html).toContain('data-tone="clay"');
    expect(html).toContain("vr-sigil--face");
    expect(html.includes(sigilPath("agt_1"))).toBe(false);
  });

  test("a sigil with no look anywhere draws the agent's rune, as before", () => {
    const html = renderToString(<AgentSigil agentId="agt_1" name="Scout" />);
    expect(html).toContain(sigilPath("agt_1"));
    expect(html.includes("vr-sigil--face")).toBe(false);
  });

  test("a sigil given only the id takes the look the provider knows for it", () => {
    const looks = new Map([["agt_1", { color: "violet", eyes: "round", adornment: "crown" }]]);
    const html = renderToString(
      <AgentLookProvider lookOf={(id) => looks.get(id)}>
        <AgentSigil agentId="agt_1" name="Scout" />
        <AgentSigil agentId="agt_unknown" name="Gone" />
      </AgentLookProvider>,
    );
    expect(html).toContain('data-tone="violet"');
    // An agent the provider doesn't know (archived, still loading) keeps its rune.
    expect(html).toContain(sigilPath("agt_unknown"));
  });
});

describe("agent tones", () => {
  const tokens = parseColorTokens(readStyles("tokens.css"));
  const color = (name: string, theme: Theme) => {
    const token = tokens.get(name);
    if (token === undefined) throw new Error(`--vr-${name} is not defined in tokens.css`);
    return token[theme];
  };
  for (const theme of ["light", "dark"] as const) {
    for (const tone of AGENT_COLORS) {
      test(`${theme}: ${tone} ink reads on its wash and on every surface`, () => {
        const ink = color(`agent-${tone}-ink`, theme);
        expect(contrast(ink, color(`agent-${tone}-wash`, theme))).toBeGreaterThanOrEqual(3);
        for (const surface of SURFACES)
          expect(contrast(ink, color(surface, theme))).toBeGreaterThanOrEqual(3);
      });
    }
  }
});
