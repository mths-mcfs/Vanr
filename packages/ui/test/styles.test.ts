import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STYLES = join(import.meta.dir, "..", "src", "styles");

function packageCss(): Array<{ file: string; css: string }> {
  const files = [
    "tokens.css",
    "base.css",
    ...readdirSync(join(STYLES, "components")).map((f) => join("components", f)),
  ];
  return files
    .filter((f) => f.endsWith(".css"))
    .map((file) => ({
      file,
      css: readFileSync(join(STYLES, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""),
    }));
}

/** Every animation or transition declaration, with the at-rules that enclose it. */
function motionDeclarations(css: string): Array<{ decl: string; context: string[] }> {
  const found: Array<{ decl: string; context: string[] }> = [];
  const stack: string[] = [];
  let buffer = "";
  for (const ch of css) {
    if (ch === "{") {
      stack.push(buffer.trim());
      buffer = "";
    } else if (ch === "}") {
      stack.pop();
      buffer = "";
    } else if (ch === ";") {
      const decl = buffer.trim();
      if (/^(animation|transition)(-[a-z-]+)?\s*:/.test(decl)) found.push({ decl, context: [...stack] });
      buffer = "";
    } else buffer += ch;
  }
  return found;
}

describe("reduced motion", () => {
  test("every animation and transition lives under prefers-reduced-motion: no-preference", () => {
    const outside = packageCss().flatMap(({ file, css }) =>
      motionDeclarations(css)
        .filter(
          ({ context }) =>
            !context.some((c) => /^@media[^{]*prefers-reduced-motion:\s*no-preference/.test(c)),
        )
        .map(({ decl, context }) => `${file}: ${context.at(-1)} { ${decl} }`),
    );
    expect(outside).toEqual([]);
  });

  test("the package does animate when motion is allowed", () => {
    const all = packageCss().flatMap(({ css }) => motionDeclarations(css));
    expect(all.some(({ decl }) => decl.startsWith("animation"))).toBe(true);
    expect(all.some(({ decl }) => decl.startsWith("transition"))).toBe(true);
  });
});

describe("surface finish", () => {
  const tokens = packageCss().find(({ file }) => file === "tokens.css")?.css ?? "";
  const block = (selector: string) => {
    const start = tokens.indexOf(`${selector} {`);
    const body = start === -1 ? "" : tokens.slice(tokens.indexOf("{", start) + 1, tokens.indexOf("}", start));
    return new Map(
      [...body.matchAll(/(--vr-[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]),
    );
  };
  const PLANES = ["desk", "chrome", "sheet", "float"];
  const GRAINED = ["desk", "chrome"];

  test("grain is a plain background image: nothing blends", () => {
    expect(packageCss().filter(({ css }) => /blend-mode/.test(css))).toEqual([]);
  });

  test("only the frame is grained: the sheet and the floating planes are smooth in every theme", () => {
    expect(Object.fromEntries(block(":where(:root)"))).toEqual({
      ...Object.fromEntries(GRAINED.map((p) => [`--vr-grain-${p}`, `url("./grain/${p}-light.png")`])),
      "--vr-grain-sheet": "none",
      "--vr-grain-float": "none",
    });
  });

  test.each([[':where(:root:not([data-theme="light"]))'], [':where(:root[data-theme="dark"])']])(
    "%s swaps in the dark tiles of the grained planes and nothing else",
    (selector) => {
      expect(Object.fromEntries(block(selector))).toEqual(
        Object.fromEntries(GRAINED.map((p) => [`--vr-grain-${p}`, `url("./grain/${p}-dark.png")`])),
      );
    },
  );

  test("the page root paints the sheet without grain", () => {
    const base = packageCss().find(({ file }) => file === "base.css")?.css ?? "";
    expect(base).not.toMatch(/--vr-grain-/);
  });

  test("data-grain=off clears every plane", () => {
    expect(Object.fromEntries(block('[data-grain="off"]'))).toEqual(
      Object.fromEntries(PLANES.map((p) => [`--vr-grain-${p}`, "none"])),
    );
  });

  test("data-depth only changes shadows the default depth has", () => {
    const shadows = [...block(":root").keys()].filter((name) => name.startsWith("--vr-shadow-"));
    for (const depth of ["flat", "rich"]) {
      const names = [...block(`[data-depth="${depth}"]`).keys()];
      expect(names.length).toBeGreaterThan(0);
      expect(names.filter((name) => !shadows.includes(name))).toEqual([]);
    }
  });
});

describe("layers", () => {
  const tokens = readFileSync(join(STYLES, "tokens.css"), "utf8");
  const z = (name: string) => Number(tokens.match(new RegExp(`--vr-z-${name}:\\s*(\\d+)`))?.[1]);
  const overlays = readFileSync(join(STYLES, "components", "overlays.css"), "utf8");

  test("lists, menus and tooltips opened from a dialog sit above it and its scrim", () => {
    for (const floating of ["dropdown", "tooltip"]) {
      expect(z(floating)).toBeGreaterThan(z("modal"));
      expect(z(floating)).toBeGreaterThan(z("overlay"));
    }
  });

  test("toasts stay above dialogs", () => {
    expect(z("toast")).toBeGreaterThan(z("modal"));
  });

  test("select lists and menus use the dropdown layer, tooltips the tooltip layer", () => {
    const zOf = (selector: string) =>
      overlays.match(
        new RegExp(`${selector.replace(".", "\\.")}\\s*\\{[^}]*z-index:\\s*var\\(--vr-z-([a-z]+)\\)`),
      )?.[1];
    expect(zOf(".vr-popover")).toBe("dropdown");
    expect(zOf(".vr-tooltip")).toBe("tooltip");
    expect(zOf(".vr-dialog")).toBe("modal");
  });
});

describe("dialog scrim", () => {
  const tokens = readFileSync(join(STYLES, "tokens.css"), "utf8");
  const overlays = readFileSync(join(STYLES, "components", "overlays.css"), "utf8");
  const luminance = (hex: string) => {
    const c = (o: number) => {
      const v = Number.parseInt(hex.slice(o, o + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * c(1) + 0.7152 * c(3) + 0.0722 * c(5);
  };
  const pair = (name: string) => {
    const m = tokens.match(new RegExp(`--vr-${name}:\\s*light-dark\\((#[0-9a-f]{6}),\\s*(#[0-9a-f]{6})\\)`));
    return [m?.[1] ?? "", m?.[2] ?? ""] as const;
  };

  test("the scrim behind a dialog uses the scrim token", () => {
    expect(overlays).toMatch(/\.vr-dialog__overlay\s*\{[^}]*var\(--vr-scrim\)/);
  });

  test("the scrim darkens the page in both themes", () => {
    const [scrimLight, scrimDark] = pair("scrim");
    const [canvasLight, canvasDark] = pair("bg-canvas");
    expect(luminance(scrimLight)).toBeLessThan(luminance(canvasLight));
    expect(luminance(scrimDark)).toBeLessThan(luminance(canvasDark));
  });
});
