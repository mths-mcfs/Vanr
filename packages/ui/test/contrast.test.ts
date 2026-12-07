import { describe, expect, test } from "bun:test";
import { grainTiles, TILE_SIZE } from "../scripts/generate-grain.ts";
import { SECTOR_TONES } from "../src/components/SectorBadge.tsx";
import { computedColors, derivePairs, SURFACES } from "./colorPairs.ts";
import { accentPalettes, contrast, parseColorBlocks, readStyles, type Theme } from "./tokens.ts";

// The pairs come from the component CSS itself (see colorPairs.ts): every element, every state
// the CSS distinguishes, on every surface a component can sit on. Nothing here is hand-listed.
const pairs = derivePairs();
const blocks = parseColorBlocks(readStyles("tokens.css"));
const palettes = accentPalettes(readStyles("tokens.css"));
const THEMES: Theme[] = ["light", "dark"];
const ACCENT_TOKENS = ["accent", "accent-fg", "accent-hover", "accent-wash", "focus", "on-accent"];

function color(name: string, theme: Theme, accent: string): string {
  const token = palettes.get(accent)?.get(name);
  if (token === undefined) throw new Error(`token --vr-${name} is not defined in tokens.css`);
  return token[theme];
}

/** The grain tile each surface can carry. */
const GRAIN = new Map([
  ["bg-desk", "desk"],
  ["bg-sunken", "chrome"],
  ["bg-canvas", "sheet"],
  ["bg-raised", "float"],
  ["bg-overlay", "float"],
]);

/** Every color the pixels of a surface take once its tile is painted over it. */
function grainPixels(plane: string, base: string, theme: Theme): string[] {
  const rows = grainTiles().get(`${plane}-${theme}.png`);
  if (rows === undefined) throw new Error(`no ${theme} tile for ${plane}`);
  const under = [1, 3, 5].map((at) => Number.parseInt(base.slice(at, at + 2), 16));
  const pixels = new Set<string>();
  for (let y = 0; y < TILE_SIZE; y++) {
    const row = rows.subarray(y * (1 + TILE_SIZE * 4) + 1, (y + 1) * (1 + TILE_SIZE * 4));
    for (let x = 0; x < row.length; x += 4) {
      const alpha = (row[x + 3] ?? 0) / 255;
      const mixed = under.map((c, i) => Math.round(c + ((row[x + i] ?? 0) - c) * alpha));
      pixels.add(`#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`);
    }
  }
  return [...pixels];
}

const grained = new Map(
  THEMES.flatMap((theme) =>
    [...GRAIN].map(([bg, plane]) => [
      `${bg} ${theme}`,
      grainPixels(plane, color(bg, theme, "default"), theme),
    ]),
  ),
);

/** The contrast at the worst pixel of `bg`: the flat color, and each grain pixel where it has a tile. */
function ratio(fg: string, bg: string, theme: Theme, accent: string): number {
  const ink = color(fg, theme, accent);
  const under = [color(bg, theme, accent), ...(grained.get(`${bg} ${theme}`) ?? [])];
  return Math.min(...under.map((pixel) => contrast(ink, pixel)));
}

const has = (fg: string, bg: string) => pairs.some((p) => p.fg === fg && p.bg === bg);

describe("the derived pair list", () => {
  test("covers every surface a component can sit on", () => {
    for (const surface of SURFACES) expect(pairs.some((p) => p.bg === surface)).toBe(true);
  });

  test("names only defined tokens", () => {
    expect(pairs.flatMap((p) => [p.fg, p.bg]).filter((name) => !blocks.get(":root")?.has(name))).toEqual([]);
  });

  // Pairs a hand-written list once missed; they must come out of the CSS on their own.
  test.each([
    ["line-control", "bg-active", "secondary button, pressed: border on its fill"],
    ["danger", "bg-overlay", "danger button inside a dialog"],
    ["danger", "bg-raised", "danger button on a card"],
    ["fg-disabled", "bg-sunken", "disabled control text and check mark"],
    ["on-accent", "accent", "primary button text, checkbox mark"],
    ["fg-inverse", "bg-inverse", "tooltip"],
    ["focus", "bg-overlay", "focus ring inside a dialog"],
    ["line-control", "bg-desk", "a field on the desk, as on the sign-in page"],
    ["decision", "decision-wash", "a decision callout's title, the awaiting approval badge"],
    ["decision", "bg-raised", "the decision card's rail and kind"],
    ["success-fg", "bg-desk", "the settled part of a coverage bar, the running kill switch"],
    ["danger-fg", "bg-desk", "the blocked part of a coverage bar, a paused kill switch's word"],
    ["danger-fg", "danger-wash", "a paused kill switch: its edge and thumb on its fill"],
    ["bg-raised", "success-fg", "a running kill switch: its thumb on the fill"],
    ["warning-fg", "bg-desk", "the K2 steps of the effect scale"],
    ["line-control", "bg-desk", "the effect scale's empty steps, the coverage track"],
  ])("includes %s on %s (%s)", (fg, bg) => {
    expect(has(fg, bg)).toBe(true);
  });

  test("includes each sector tone's ink on its own wash, as text and as the dot", () => {
    for (const tone of SECTOR_TONES) {
      const [fg, bg] = [`agent-${tone}-ink`, `agent-${tone}-wash`];
      expect(pairs.some((p) => p.fg === fg && p.bg === bg && p.min === 4.5)).toBe(true);
      expect(pairs.some((p) => p.fg === fg && p.bg === bg && p.min === 3)).toBe(true);
    }
  });
});

describe("color blocks", () => {
  test("colors are set on :root and by the three accents, nowhere else", () => {
    expect([...blocks.keys()]).toEqual([
      ":root",
      '[data-accent="violet"]',
      '[data-accent="amber"]',
      '[data-accent="sage"]',
    ]);
    expect([...palettes.keys()]).toEqual(["default", "violet", "amber", "sage"]);
  });

  test("every accent replaces the whole accent family and no other color", () => {
    for (const [selector, tokens] of blocks)
      if (selector !== ":root") expect([...tokens.keys()].sort()).toEqual(ACCENT_TOKENS);
  });
});

describe("token contrast", () => {
  test("is measured on the grain: every tile has pixels that read worse than the flat surface", () => {
    for (const theme of THEMES)
      for (const bg of GRAIN.keys())
        expect(ratio("fg", bg, theme, "default")).toBeLessThan(
          contrast(color("fg", theme, "default"), color(bg, theme, "default")),
        );
  });

  for (const accent of palettes.keys()) {
    // A variant changes only the accent family: the other pairs are the default's.
    const own = pairs.filter(
      (p) => accent === "default" || ACCENT_TOKENS.includes(p.fg) || ACCENT_TOKENS.includes(p.bg),
    );
    for (const theme of THEMES) {
      for (const p of own) {
        test(`${accent} ${theme}: ${p.fg} on ${p.bg} >= ${p.min} (${p.use})`, () => {
          expect(ratio(p.fg, p.bg, theme, accent)).toBeGreaterThanOrEqual(p.min);
        });
      }
    }
  }

  // The screens put these on any plane, whether or not a component of the package does.
  const TEXT = ["fg", "fg-muted", "fg-subtle", "fg-disabled", "accent-fg", "accent", "decision"];
  const PLANES = [...SURFACES, "bg-hover", "bg-active", "accent-wash", "neutral-wash"];
  for (const accent of palettes.keys()) {
    for (const theme of THEMES) {
      test(`${accent} ${theme}: text reads on every plane`, () => {
        const weak = TEXT.flatMap((fg) => PLANES.map((bg) => ({ fg, bg, is: ratio(fg, bg, theme, accent) })));
        expect(weak.filter(({ is }) => is < 4.5)).toEqual([]);
      });
    }
  }
});

describe("control edges", () => {
  // Their fill is too close to the surface to show where they end, and a shadow is not an edge.
  test.each([
    ["secondary button", ["vr-button", "vr-button--secondary"]],
    ["text field", ["vr-control", "vr-input"]],
    ["pill field", ["vr-control", "vr-input", "vr-control--pill"]],
    ["checkbox", ["vr-checkbox"]],
    ["radio", ["vr-radio"]],
    ["switch", ["vr-switch"]],
    ["filter chip", ["vr-chip", "vr-chip--selectable"]],
    ["toast action", ["vr-toast__action"]],
  ])("a %s is drawn with the control line", (_, classes) => {
    expect(computedColors(classes, []).border).toBe("line-control");
  });

  test("elevation shadows make no pair", () => {
    expect(pairs.filter((p) => /^(shadow|grain)-/.test(p.fg) || /^(shadow|grain)-/.test(p.bg))).toEqual([]);
  });
});

describe("state colors", () => {
  test.each([["checked"], ["indeterminate"]])("a disabled %s checkbox drops the accent fill", (state) => {
    const c = computedColors(["vr-checkbox"], [":disabled", `[data-state="${state}"]`]);
    expect(c).toEqual({ color: "fg-disabled", background: "bg-sunken", border: "line-control" });
  });

  test.each([
    ["running", ['[data-state="checked"]'], { background: "success-fg", border: "success-fg" }],
    ["paused", ['[data-state="unchecked"]'], { background: "danger-wash", border: "danger-fg" }],
    [
      "disabled",
      [":disabled", '[data-state="checked"]'],
      { background: "bg-sunken", border: "line-control" },
    ],
  ])("a %s kill switch", (_, state, expected) => {
    expect(computedColors(["vr-killswitch"], state)).toMatchObject(expected);
  });

  test.each([
    ["running", "fg-muted"],
    ["paused", "danger-fg"],
  ])("a %s kill switch says so in %s", (state, color) => {
    expect(computedColors(["vr-killswitch-field__state"], [`[data-state="${state}"]`]).color).toBe(color);
  });

  test.each(SECTOR_TONES.map((tone) => [tone]))("a %s sector badge wears its agent tone", (tone) => {
    expect(computedColors(["vr-sector"], [`[data-tone="${tone}"]`])).toMatchObject({
      color: `agent-${tone}-ink`,
      background: `agent-${tone}-wash`,
    });
  });

  test("a pressed secondary button keeps a border that reads on its fill", () => {
    const c = computedColors(["vr-button", "vr-button--secondary"], [":active"]);
    expect(c.background).toBe("bg-active");
    expect(c.border).toBe("line-control");
  });
});
