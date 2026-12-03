import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { BODIES, eyeParts, paintOf } from "../src/components/agentFace.ts";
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

const DEFAULT: AgentLook = { body: "cat", color: "lavanda", eyes: "oval", ink: "dark" };

describe("normalizeLook", () => {
  test("a missing or unknown part reads as the first option of its list, part by part", () => {
    for (const nothing of [undefined, null, "cat", {}, { body: null, color: 3, eyes: "x", ink: "sepia" }])
      expect(normalizeLook(nothing)).toEqual(DEFAULT);
    expect(normalizeLook({ color: "rosa", eyes: "x", body: "peek" })).toEqual({
      ...DEFAULT,
      color: "rosa",
      body: "peek",
    });
  });

  test("every option reads as itself", () => {
    for (const part of Object.keys(LOOK_PARTS) as LookPart[])
      for (const option of LOOK_PARTS[part])
        expect(normalizeLook({ [part]: option })).toEqual({ ...DEFAULT, [part]: option });
  });

  test("every value Vanr offered before is drawn as one option of today", () => {
    const read = (part: LookPart, values: string[]) =>
      Object.fromEntries(values.map((value) => [value, normalizeLook({ [part]: value })[part]]));
    expect(read("body", ["bubble", "box", "cloud", "round"])).toEqual({
      bubble: "cat",
      box: "jelly",
      cloud: "cloud",
      round: "pebble",
    });
    expect(read("color", ["teal", "cobalt", "amber", "rose", "violet", "moss", "clay", "ink"])).toEqual({
      teal: "menta",
      cobalt: "ceu",
      amber: "ambar",
      rose: "rosa",
      violet: "violeta",
      moss: "lima",
      clay: "coral",
      ink: "noite",
    });
    expect(read("eyes", ["dots", "round", "sleepy", "wink", "happy", "focused", "spark", "visor"])).toEqual({
      dots: "dot",
      round: "oval",
      sleepy: "sleepy",
      wink: "bean",
      happy: "bean",
      focused: "oval",
      spark: "oval",
      visor: "sleepy",
    });
  });
});

describe("sameLook", () => {
  test("keys in another order, parts left out and parts no longer drawn count as the same look", () => {
    const stored = { ink: "dark", eyes: "oval", extra: "tie", color: "rosa", body: "cat", mouth: "grin" };
    expect(sameLook({ ...DEFAULT, color: "rosa" }, stored)).toBe(true);
    // An agent saved before bodies and inks existed.
    const early = { color: "moss", eyes: "sleepy", adornment: "leaf" };
    expect(sameLook(normalizeLook(early), early)).toBe(true);
  });

  test("a change in any single part, the ink included, is another look", () => {
    for (const part of Object.keys(LOOK_PARTS) as LookPart[])
      expect(sameLook(DEFAULT, { ...DEFAULT, [part]: LOOK_PARTS[part][1] })).toBe(false);
  });
});

describe("randomLook", () => {
  test("uses the randomness it is given", () => {
    expect(randomLook(() => 0)).toEqual(DEFAULT);
    expect(randomLook(() => 0.999)).toEqual({
      body: "peek",
      color: "noite",
      eyes: "dot",
      ink: "light",
    });
  });
});

/** The markup of one sigil, with the ids of its own drawing taken out. */
const drawing = (look: AgentLook) =>
  renderToString(<AgentSigil agentId="a" name="" appearance={{ ...look, adornment: "none" }} />)
    .replace(/^<span[^>]*>/, "")
    .replace(/_[rR]_\w+_/g, "");

describe("the drawing", () => {
  test("every option of every part changes the drawing", () => {
    for (const part of Object.keys(LOOK_PARTS) as LookPart[]) {
      const drawings = LOOK_PARTS[part].map((option) => drawing({ ...DEFAULT, [part]: option }));
      expect(new Set(drawings).size).toBe(LOOK_PARTS[part].length);
    }
  });

  test("the eyes of every body sit on its tile and are drawn with finite numbers", () => {
    for (const body of LOOK_PARTS.body) {
      for (const eyes of LOOK_PARTS.eyes) {
        const parts = eyeParts({ ...DEFAULT, body, eyes });
        expect(parts).toHaveLength(BODIES[body].eyes.length);
        for (const { d } of parts) expect(d).toMatch(/^M[-\d., aCZ]+$/);
      }
    }
  });

  test("a sigil names the look it draws, whatever the agent has stored", () => {
    const html = renderToString(
      <AgentSigil
        agentId="agt_1"
        name="Scout"
        appearance={{ color: "clay", eyes: "wink", adornment: "halo", body: "round", ink: "light" }}
      />,
    );
    for (const attribute of [
      'data-tone="coral"',
      'data-body="pebble"',
      'data-eyes="bean"',
      'data-ink="light"',
    ])
      expect(html).toContain(attribute);
    expect(html).toContain("vr-sigil--face");
    expect(html.includes(sigilPath("agt_1"))).toBe(false);
  });

  test("faces on one screen, twins included, never share an id, and every reference is to their own", () => {
    const looks = LOOK_PARTS.body.flatMap((body) =>
      LOOK_PARTS.ink.map((ink) => ({ ...DEFAULT, body, ink, adornment: "none" })),
    );
    const html = renderToString(
      ["one", "twin"].flatMap((which) =>
        looks.map((look) => (
          <AgentSigil key={`${which}${look.body}${look.ink}`} agentId="agt_1" name="" appearance={look} />
        )),
      ),
    );
    const faces = html.split("<svg").slice(1);
    expect(faces).toHaveLength(looks.length * 2);
    const seen = new Set<string>();
    for (const face of faces) {
      const ids = [...face.matchAll(/ id="([^"]+)"/g)].map((match) => match[1] ?? "");
      const used = [...face.matchAll(/url\(#([^)]+)\)/g)].map((match) => match[1] ?? "");
      expect(new Set(used)).toEqual(new Set(ids));
      for (const id of ids) {
        expect(id).toMatch(/^[\w-]+$/);
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }
  });

  test("a sigil with no look anywhere draws the agent's rune", () => {
    const html = renderToString(<AgentSigil agentId="agt_1" name="Scout" />);
    expect(html).toContain(sigilPath("agt_1"));
    expect(html.includes("vr-sigil--face")).toBe(false);
  });

  test("a sigil given only the id takes the look the provider knows for it", () => {
    const agents = new Map([
      ["agt_1", { name: "Scout", appearance: { color: "violet", eyes: "round", adornment: "crown" } }],
    ]);
    const html = renderToString(
      <AgentLookProvider agentOf={(id) => agents.get(id)}>
        <AgentSigil agentId="agt_1" name="Scout" />
        <AgentSigil agentId="agt_unknown" name="Gone" />
      </AgentLookProvider>,
    );
    expect(html).toContain('data-tone="violeta"');
    // An agent the provider doesn't know (archived, still loading) keeps its rune.
    expect(html).toContain(sigilPath("agt_unknown"));
  });
});

describe("initials", () => {
  const appearance = { ...DEFAULT, adornment: "none" };
  const text = (html: string) => [...html.matchAll(/<text[^>]*>([^<]*)</g)].map((match) => match[1]);

  test("a provider set to initials puts each agent's on its tile, also where the sigil has no name", () => {
    const html = renderToString(
      <AgentLookProvider face="initials" agentOf={() => ({ name: "Pier Scout", appearance })}>
        <AgentSigil agentId="agt_1" name="Pier Scout, at work" />
        <AgentSigil agentId="agt_1" name="" aria-hidden="true" />
        <AgentSigil agentId="agt_1" name="Pier Scout" face="bot" />
      </AgentLookProvider>,
    );
    expect(text(html)).toEqual(["PS", "PS"]);
    expect(html.match(/vr-sigil__eyes/g)).toHaveLength(1);
  });

  test("with no name anywhere the bot is drawn, not a question mark", () => {
    const html = renderToString(
      <AgentSigil agentId="agt_1" name="" face="initials" appearance={appearance} />,
    );
    expect(text(html)).toEqual([]);
    expect(html).toContain("vr-sigil__eyes");
  });

  test("they read on the stretch of the gradient behind them, on every tile", () => {
    for (const color of AGENT_COLORS) {
      const { initialsTile, initials } = paintOf({ ...DEFAULT, color });
      for (const at of [0.4, 0.6, 0.8]) {
        // The gloss over the tile darkens it towards the bottom, up to 8%.
        const gloss = 1 - (0.08 * (at - 0.3)) / 0.7;
        const behind = [1, 3, 5].map((i) => {
          const [top, bottom] = initialsTile.map((hex) => Number.parseInt(hex.slice(i, i + 2), 16));
          const mixed = Math.round(((top ?? 0) * (1 - at) + (bottom ?? 0) * at) * gloss);
          return mixed.toString(16).padStart(2, "0");
        });
        expect(contrast(initials, `#${behind.join("")}`), `${color} at ${at}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("a working agent is ringed with motion allowed, where a bot's eyes scan", () => {
    const css = readStyles("components/display.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const [always = ""] = css.split("@media");
    const ring = always.match(/([^{}]*)\{\s*outline: var\(--vr-ring\) solid var\(--vr-accent\);\s*\}/)?.[1];
    expect(ring?.split(",").map((selector) => selector.trim())).toContain(".vr-sigil--letters[data-working]");
    const sigil = (face: "bot" | "initials") =>
      renderToString(<AgentSigil agentId="agt_1" name="Scout" face={face} appearance={appearance} working />);
    expect(sigil("initials")).toContain("vr-sigil--letters");
    expect(sigil("bot").includes("vr-sigil--letters")).toBe(false);
  });
});

describe("agent tones", () => {
  const tokens = parseColorTokens(readStyles("tokens.css"));
  const tones = [...tokens.keys()].flatMap((name) => name.match(/^agent-(\w+)-ink$/)?.[1] ?? []);
  const color = (name: string, theme: Theme) => {
    const token = tokens.get(name);
    if (token === undefined) throw new Error(`--vr-${name} is not defined in tokens.css`);
    return token[theme];
  };
  for (const theme of ["light", "dark"] as const) {
    for (const tone of tones) {
      test(`${theme}: ${tone} ink reads on its wash and on every surface`, () => {
        const ink = color(`agent-${tone}-ink`, theme);
        expect(contrast(ink, color(`agent-${tone}-wash`, theme))).toBeGreaterThanOrEqual(3);
        for (const surface of SURFACES)
          expect(contrast(ink, color(surface, theme))).toBeGreaterThanOrEqual(3);
      });
    }
  }
  test("there are tones to check", () => expect(tones).toHaveLength(8));
});
