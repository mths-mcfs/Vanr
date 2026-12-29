import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accentPalettes, contrast, readStyles } from "../../../../packages/ui/test/tokens.ts";
import { SLICES } from "../areas/files/bases/ChartView.tsx";

function readCssDir(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return [readCssDir(full)];
      return entry.name.endsWith(".css") ? [readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")] : [];
    })
    .join("\n");
}

const css = [readCssDir(import.meta.dir), readCssDir(join(import.meta.dir, "../areas"))].join("\n");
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
    ["fg", "bg-raised", "a raised group or field on the sheet"],
    ["fg", "bg-canvas", "the open place and the open item of the column"],
    ["fg-subtle", "bg-desk", "the search field of the top bar"],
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
    ["fg", "bg-active", "the completion of a formula that Enter takes"],
    ["fg-muted", "bg-raised", "the grip of a board's card"],
    ["fg-muted", "bg-hover", "the grip of a hovered card"],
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
        expect(ratio("danger-fg", "danger-wash")).toBeGreaterThanOrEqual(3);
        expect(ratio("focus", "bg-sunken")).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

describe("states the default accent can't tell apart by color", () => {
  test.each([
    [".work-cal-cell[data-today] > .work-cal-date", ["font-weight", "background-color"]],
    [".work-cal-agenda > section[data-today] > .vr-group-label", ["font-weight", "text-decoration"]],
  ])("%s has a cue besides its text color", (selector, cues) => {
    const body = css.split(`${selector} {`)[1]?.split("}")[0] ?? "";
    expect(cues.filter((property) => !new RegExp(`(^|[;\\s])${property}:`).test(body))).toEqual([]);
  });
});

describe("the calendar of a base", () => {
  const sheets = ["@fullcalendar/core/internal.js", "@fullcalendar/daygrid/internal.js"].map((entry) => {
    const folder = dirname(Bun.resolveSync(entry, import.meta.dir));
    return readdirSync(folder)
      .filter((file) => /^internal(-common)?\.js$/.test(file))
      .map((file) => readFileSync(join(folder, file), "utf8"))
      .join("\n");
  });
  const library = new Set(
    sheets.flatMap((sheet) =>
      [...sheet.matchAll(/[{;(](--fc-[a-z-]+)(?=[:,)])/g)].map((match) => match[1] ?? ""),
    ),
  );
  const ours = new Map(
    declarations
      .filter(({ property }) => property.startsWith("--fc-"))
      .map(({ property, value }) => [property, value]),
  );
  const token = (name: string) => ours.get(name)?.match(/^var\(--vr-([a-z0-9-]+)\)$/)?.[1];

  test("every variable of FullCalendar is one of Vanr's tokens", () => {
    expect([...library].sort()).toContain("--fc-today-bg-color");
    expect(library.size).toBeGreaterThanOrEqual(28);
    expect([...library].filter((name) => token(name) === undefined)).toEqual([]);
    expect([...ours.values()].filter((value) => value.includes("decision"))).toEqual([]);
  });

  const TEXT: [text: string, surface: string][] = [
    ["--fc-event-text-color", "--fc-event-bg-color"],
    ["--fc-event-text-color", "--fc-event-selected-overlay-color"],
    ["--fc-button-text-color", "--fc-button-bg-color"],
    ["--fc-button-text-color", "--fc-button-hover-bg-color"],
    ["--fc-button-text-color", "--fc-button-active-bg-color"],
    ["--fc-neutral-text-color", "--fc-neutral-bg-color"],
    ["--fc-more-link-text-color", "--fc-more-link-bg-color"],
    ["--fc-more-link-text-color", "--fc-page-bg-color"],
    ["--fc-more-link-text-color", "--fc-today-bg-color"],
  ];
  const EDGES: [edge: string, surface: string][] = [
    ["--fc-event-border-color", "--fc-page-bg-color"],
    ["--fc-event-border-color", "--fc-today-bg-color"],
    ["--fc-now-indicator-color", "--fc-page-bg-color"],
  ];
  for (const [accent, tokens] of palettes) {
    for (const theme of ["light", "dark"] as const) {
      const color = (name: string) => {
        const value = tokens.get(token(name) ?? name)?.[theme];
        if (value === undefined) throw new Error(`${name} has no color`);
        return value;
      };
      test(`${accent} ${theme}: its text reads and its edges show`, () => {
        for (const [text, surface] of TEXT)
          expect([text, surface, contrast(color(text), color(surface)) >= 4.5]).toEqual([
            text,
            surface,
            true,
          ]);
        for (const text of ["fg", "fg-subtle"])
          for (const surface of ["--fc-page-bg-color", "--fc-today-bg-color"])
            expect(contrast(color(text), color(surface))).toBeGreaterThanOrEqual(4.5);
        for (const [edge, surface] of EDGES)
          expect([edge, surface, contrast(color(edge), color(surface)) >= 3]).toEqual([edge, surface, true]);
      });

      test(`${accent} ${theme}: a chart's marks stand out from the page`, () => {
        const marks = SLICES.map((slice) => slice.slice("var(--vr-".length, -1));
        for (const mark of ["accent", ...marks])
          expect(contrast(color(mark), color("bg-canvas"))).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

describe("chat's own styles", () => {
  test("message actions are never hidden with display: none", () => {
    const chat = readCssDir(join(import.meta.dir, "../areas/chat/styles"));
    const rules = [...chat.matchAll(/([^{}]*\.chat-message__actions[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter(([, , body]) => /display\s*:\s*none/.test(body ?? ""))).toEqual([]);
  });
});

describe("responsive promotion and bases drawer styles", () => {
  const ruleBody = (sheet: string, selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...sheet.matchAll(new RegExp(`(?:^|[},\\s])${escaped}\\s*\\{([^}]*)\\}`, "g"))]
      .map((match) => match[1] ?? "")
      .join("\n");
  };

  test("wiki promotion scopes scroll containment and keeps its footer fixed outside scroll", () => {
    const wiki = readCssDir(join(import.meta.dir, "../areas/wiki/styles"));
    expect(ruleBody(wiki, '.wiki-about[data-view="promotion"]')).toContain("overflow-y: hidden");
    expect(ruleBody(wiki, '.wiki-about[data-view="promotion"] > .wiki-about__body')).toContain(
      "min-height: 0",
    );
    expect(ruleBody(wiki, '.wiki-about[data-view="promotion"] .wiki-promotion')).toContain("min-height: 0");
    const promoBody = ruleBody(wiki, '.wiki-about[data-view="promotion"] .wiki-promotion__body');
    expect(promoBody).toContain("flex: 1 1 auto");
    expect(promoBody).toContain("min-height: 0");
    expect(promoBody).toContain("overflow-y: auto");
    const promoFoot = ruleBody(wiki, '.wiki-about[data-view="promotion"] .wiki-about__foot');
    expect(promoFoot).toContain("position: static");
    expect(promoFoot).toContain("flex: 0 0 auto");
    const promoBtn = ruleBody(wiki, '.wiki-about[data-view="promotion"] .wiki-about__foot .vr-button');
    expect(promoBtn).toContain("white-space: normal");
    expect(promoBtn).toContain("max-width: 100%");
    expect(ruleBody(wiki, ".wiki-about")).toContain("overflow-y: auto");
  });

  test("bases drawer keeps its header and row save action sticky and wrapping cleanly", () => {
    const files = readFileSync(join(import.meta.dir, "files.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const head = ruleBody(files, ".bases__drawer-head");
    expect(head).toContain("position: sticky");
    expect(head).toContain("top: 0");
    expect(head).toContain("flex-wrap: wrap");
    const actions = ruleBody(files, ".bases__panel .bases__row-actions");
    expect(actions).toContain("position: sticky");
    expect(actions).toContain("bottom: 0");
    const actionBtn = ruleBody(files, ".bases__panel .bases__row-actions .vr-button");
    expect(actionBtn).toContain("white-space: normal");
    expect(actionBtn).toContain("max-width: 100%");
  });

  test("session cap row scopes narrow-viewport label wrapping without affecting other rows", () => {
    const work = readCssDir(join(import.meta.dir, "../areas/work/styles"));
    expect(ruleBody(work, ".work-issue__cap")).toContain("flex-wrap: wrap");
    expect(ruleBody(work, ".work-issue__cap .vr-row__title")).toContain("white-space: normal");
    expect(ruleBody(work, ".work-issue__cap .vr-row__title")).toContain("overflow: visible");
    expect(ruleBody(work, ".work-issue__cap .vr-row__value input.vr-control")).toContain("width: 7.5rem");
  });

  test("wiki sidebar stylesheet stays scoped to sidebar selectors and chat entries share canonical order", () => {
    const sidebar = readFileSync(join(import.meta.dir, "../areas/wiki/styles/sidebar.css"), "utf8");
    const nonSidebarClasses = [...sidebar.matchAll(/\.wiki-[a-z0-9_-]+/g)]
      .map((m) => m[0])
      .filter((name) => name !== ".wiki-side" && !name.startsWith(".wiki-side__"));
    expect(nonSidebarClasses).toEqual([]);

    for (const rel of [
      "../areas/chat/module.ts",
      "../areas/chat/Principal.tsx",
      "../areas/decisions/Evidence.tsx",
    ]) {
      const source = readFileSync(join(import.meta.dir, rel), "utf8");
      expect(source).toContain("styles/index.ts");
      expect(source).not.toMatch(/styles\/(?!index\.ts)[a-z-]+\.css/);
    }
  });
});
