import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Theme = "light" | "dark";

export type ColorTokens = Map<string, Record<Theme, string>>;

const STYLES = join(import.meta.dir, "..", "src", "styles");

export function readStyles(file: string): string {
  return readFileSync(join(STYLES, file), "utf8");
}

export function parseColorBlocks(css: string): Map<string, ColorTokens> {
  const blocks = new Map<string, ColorTokens>();
  const pattern = /--vr-([a-z0-9-]+):\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)\s*;/gi;
  for (const [, prelude, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const selector = (prelude ?? "").trim();
    for (const [, name, light, dark] of (body ?? "").matchAll(pattern)) {
      if (name === undefined || light === undefined || dark === undefined) continue;
      const tokens = blocks.get(selector) ?? new Map();
      tokens.set(name, { light: light.toLowerCase(), dark: dark.toLowerCase() });
      blocks.set(selector, tokens);
    }
  }
  return blocks;
}

export function parseColorTokens(css: string): ColorTokens {
  return parseColorBlocks(css).get(":root") ?? new Map();
}

export function accentPalettes(css: string): Map<string, ColorTokens> {
  const root = parseColorTokens(css);
  const palettes = new Map([["default", root]]);
  for (const [selector, overrides] of parseColorBlocks(css)) {
    const accent = selector.match(/^\[data-accent="([a-z]+)"\]$/)?.[1];
    if (accent !== undefined) palettes.set(accent, new Map([...root, ...overrides]));
  }
  return palettes;
}

function channel(hex: string, offset: number): number {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
