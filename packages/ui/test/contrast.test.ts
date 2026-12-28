import { describe, expect, test } from "bun:test";
import { grainTiles, TILE_SIZE } from "../scripts/generate-grain.ts";
import { SECTOR_TONES } from "../src/components/SectorBadge.tsx";
import { computedColors, derivePairs, SURFACES } from "./colorPairs.ts";
import { accentPalettes, contrast, parseColorBlocks, readStyles, type Theme } from "./tokens.ts";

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

const GRAIN = new Map([
  ["bg-desk", "desk"],
  ["bg-sunken", "chrome"],
]);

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
  test.each([
    ["secondary button", ["vr-button", "vr-button--secondary"]],
    ["checkbox", ["vr-checkbox"]],
    ["radio", ["vr-radio"]],
    ["filter chip", ["vr-chip", "vr-chip--selectable"]],
    ["toast action", ["vr-toast__action"]],
  ])("a %s is drawn with the control line", (_, classes) => {
    expect(computedColors(classes, []).border).toBe("line-control");
  });

  test.each([
    ["text field", ["vr-control", "vr-input"]],
    ["pill field", ["vr-control", "vr-input", "vr-control--pill"]],
  ])("a %s is a raised fill with no outline", (_, classes) => {
    expect(computedColors(classes, [])).toEqual({ color: "fg", background: "bg-raised", border: undefined });
    expect(computedColors(classes, ['[aria-invalid="true"]']).border).toBe("danger-fg");
    expect(computedColors(classes, [":disabled"]).border).toBe("line-control");
  });

  test("a text field gets the control line back under flat depth, where it has no shadow", () => {
    expect(computedColors(["vr-control", "vr-input"], ['[data-depth="flat"]']).border).toBe("line-control");
  });

  test.each([
    ["off", ['[data-state="unchecked"]'], "line-control"],
    ["on", ['[data-state="checked"]'], "success-fg"],
    ["disabled", [":disabled", '[data-state="checked"]'], "bg-sunken"],
  ])("a switch %s is filled with %s", (_, state, background) => {
    expect(computedColors(["vr-switch"], state).background).toBe(background);
  });

  test("a switch's thumb reads on both fills", () => {
    expect(has("bg-raised", "line-control")).toBe(true);
    expect(has("bg-raised", "success-fg")).toBe(true);
  });

  test("a quiet button is a soft fill with no edge, its label is what identifies it", () => {
    expect(computedColors(["vr-button", "vr-button--quiet"], [])).toEqual({
      color: "fg",
      background: "bg-sunken",
      border: undefined,
    });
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

  test.each(SECTOR_TONES.map((tone) => [tone]))("a %s tile carries white on its tone", (tone) => {
    expect(computedColors(["vr-tile"], [`[data-tone="${tone}"]`])).toMatchObject({
      color: "on-tile",
      background: `agent-${tone}-tile`,
    });
    expect(pairs.some((p) => p.fg === "on-tile" && p.bg === `agent-${tone}-tile` && p.min === 4.5)).toBe(
      true,
    );
    expect(pairs.some((p) => p.fg === `agent-${tone}-tile` && p.min === 3)).toBe(true);
  });

  test("a tile with no tone paints nothing: the face inside it brings its own colors", () => {
    expect(computedColors(["vr-tile"], [])).toEqual({
      color: undefined,
      background: undefined,
      border: undefined,
    });
  });

  test("a row's figure is strong, and what waits for the person is amber", () => {
    expect(computedColors(["vr-row__value"], ['[data-tone="strong"]']).color).toBe("fg");
    expect(computedColors(["vr-row__value"], ['[data-tone="decision"]']).color).toBe("decision");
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
