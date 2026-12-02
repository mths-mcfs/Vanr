import { describe, expect, test } from "bun:test";
import { computedColors, derivePairs, SURFACES } from "./colorPairs.ts";
import { accentPalettes, contrast, parseColorBlocks, readStyles, type Theme } from "./tokens.ts";

// The pairs come from the component CSS itself (see colorPairs.ts): every element, every state
// the CSS distinguishes, on every surface a component can sit on. Nothing here is hand-listed.
const pairs = derivePairs();
const blocks = parseColorBlocks(readStyles("tokens.css"));
const palettes = accentPalettes(readStyles("tokens.css"));
const THEMES: Theme[] = ["light", "dark"];
const ACCENT_TOKENS = ["accent", "accent-fg", "accent-hover", "accent-wash", "focus", "on-accent"];

function ratio(fg: string, bg: string, theme: Theme, accent: string): number {
  const color = (name: string) => {
    const token = palettes.get(accent)?.get(name);
    if (token === undefined) throw new Error(`token --vr-${name} is not defined in tokens.css`);
    return token[theme];
  };
  return Number(contrast(color(fg), color(bg)).toFixed(2));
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
  ])("includes %s on %s (%s)", (fg, bg) => {
    expect(has(fg, bg)).toBe(true);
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

  test("a pressed secondary button keeps a border that reads on its fill", () => {
    const c = computedColors(["vr-button", "vr-button--secondary"], [":active"]);
    expect(c.background).toBe("bg-active");
    expect(c.border).toBe("line-control");
  });
});
