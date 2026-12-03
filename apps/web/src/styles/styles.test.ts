// The web draws only with the design tokens, and the text pairs it uses keep their contrast in
// both themes.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accentPalettes, contrast, readStyles } from "../../../../packages/ui/test/tokens.ts";

const css = readdirSync(import.meta.dir)
  .filter((file) => file.endsWith(".css"))
  .map((file) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""))
  .join("\n");
const declarations = [...css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)].map((match) => ({
  property: match[1] ?? "",
  value: (match[2] ?? "").trim(),
}));
const palettes = [...accentPalettes(readStyles("tokens.css"))];

describe("the web's own styles", () => {
  test("no color is written by hand", () => {
    const literal = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\(/i;
    expect(declarations.filter(({ value }) => literal.test(value))).toEqual([]);
    const named = /^(color|background|background-color|border-color|outline-color|fill|stroke)$/;
    const keywords = new Set(["none", "currentColor", "transparent", "inherit"]);
    const offenders = declarations.filter(
      ({ property, value }) => named.test(property) && !value.includes("var(--vr-") && !keywords.has(value),
    );
    expect(offenders).toEqual([]);
  });

  test("no face or size of type is written by hand", () => {
    const offenders = declarations.filter(
      ({ property, value }) =>
        (property === "font-family" || property === "font-weight" || property === "line-height") &&
        !value.startsWith("var(--vr-"),
    );
    expect(offenders).toEqual([]);
    // 0.92em is the package's own ratio for mono text set inside sans text.
    const sizes = declarations.filter(({ property }) => property === "font-size").map(({ value }) => value);
    expect(sizes.filter((value) => !value.startsWith("var(--vr-text-") && value !== "0.92em")).toEqual([]);
  });

  test("every token it names exists", () => {
    const defined = readStyles("tokens.css");
    const used = new Set([...css.matchAll(/var\((--vr-[a-z0-9-]+)\)/g)].map((match) => match[1] ?? ""));
    expect([...used].filter((name) => !defined.includes(`${name}:`))).toEqual([]);
  });

  test("motion is left to the components: the web's layout does not animate", () => {
    expect(declarations.filter(({ property }) => /^(animation|transition)/.test(property))).toEqual([]);
  });

  // Text color on the surface it sits on, as written in app.css and files.css.
  const PAIRS: [text: string, surface: string, where: string][] = [
    ["fg", "bg-canvas", "page text"],
    ["fg-muted", "bg-canvas", "the reason under a title, muted page text"],
    ["fg-subtle", "bg-canvas", "an agent's handle"],
    ["accent-fg", "bg-canvas", "links"],
    ["fg", "bg-sunken", "sidebar names"],
    ["fg-muted", "bg-sunken", "sidebar links and counts"],
    ["fg-subtle", "bg-sunken", "sidebar band titles and quiet lines"],
    ["accent-fg", "bg-sunken", "the retry link in the sidebar"],
    ["fg", "bg-hover", "a hovered sidebar link"],
    ["fg-muted", "bg-active", "the field that opens the palette, a choice not picked in Personalize"],
    ["fg", "bg-raised", "the open sidebar link, the agents at work"],
    ["fg-muted", "bg-overlay", "the run panel's labels"],
    ["fg-subtle", "bg-overlay", "the palette's groups"],
    ["fg-inverse", "bg-inverse", "the workspace's letter on the rail"],
    ["fg", "bg-overlay", "the skip link"],
    ["fg", "bg-raised", "a file's card, the answer to a question"],
    ["fg", "bg-active", "the open version of a file"],
    ["fg", "accent-wash", "the query's words marked in a snippet, a source's number"],
    ["warning-fg", "bg-canvas", "the last days of a file in the trash"],
    ["danger-fg", "bg-sunken", "an upload that failed, a formula's errors"],
    ["neutral-fg", "neutral-wash", "a gray option"],
    ["info-fg", "info-wash", "a blue option"],
    ["warning-fg", "warning-wash", "an amber option"],
    ["success-fg", "success-wash", "a green option"],
    ["danger-fg", "danger-wash", "a red option"],
    ["fg", "danger-wash", "the part of a formula an error points at"],
  ];
  for (const [accent, tokens] of palettes) {
    for (const theme of ["light", "dark"] as const) {
      const ratio = (a: string, b: string) => {
        const [first, second] = [tokens.get(a)?.[theme], tokens.get(b)?.[theme]];
        if (first === undefined || second === undefined) throw new Error(`unknown token in ${a} on ${b}`);
        return contrast(first, second);
      };

      for (const [text, surface, where] of PAIRS) {
        test(`${accent} ${theme}: ${text} on ${surface} reads (${where})`, () => {
          expect(ratio(text, surface)).toBeGreaterThanOrEqual(4.5);
        });
      }

      test(`${accent} ${theme}: the lit sigil and the dots stand out from what they are on`, () => {
        expect(ratio("accent", "bg-sunken")).toBeGreaterThanOrEqual(3);
        for (const dot of ["fg-muted", "decision"])
          for (const surface of ["bg-desk", "bg-sunken", "bg-raised"])
            expect(ratio(dot, surface)).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

describe("states the default accent can't tell apart by color", () => {
  // The default accent is ink, next to the color of plain text.
  test.each([
    [".work-agenda__day[data-today] .work-agenda__name", ["font-weight", "text-decoration"]],
    ['.notice__actions [aria-pressed="true"]', ["background-color", "border-color"]],
  ])("%s has a cue besides its text color", (selector, cues) => {
    const body = css.split(`${selector} {`)[1]?.split("}")[0] ?? "";
    expect(cues.filter((property) => !new RegExp(`(^|[;\\s])${property}:`).test(body))).toEqual([]);
  });
});

describe("chat's own styles", () => {
  // A message's actions are revealed on hover or focus, never taken out of the tab order.
  test("message actions are never hidden with display: none", () => {
    const chat = readFileSync(join(import.meta.dir, "chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...chat.matchAll(/([^{}]*\.chat-message__actions[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter(([, , body]) => /display\s*:\s*none/.test(body ?? ""))).toEqual([]);
  });
});
