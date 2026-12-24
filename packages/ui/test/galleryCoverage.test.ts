import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copy } from "../gallery/copy/index.ts";

const REQUIRED_EXPORTS = [
  "Popover",
  "PopoverTrigger",
  "PopoverContent",
  "PopoverClose",
  "FloatingPanel",
  "DrawerClose",
  "ContextMenuLabel",
  "GroupLabel",
  "Ticker",
  "AgentLookProvider",
  "AGENT_COLORS",
  "AGENT_EYES",
  "COVERAGE_KINDS",
  "GlassLayer",
  "GlassLens",
] as const;

function gallerySources(dir: string): string {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries
    .flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "dist" ? [] : [gallerySources(full)];
      return /\.(ts|tsx)$/.test(entry.name) ? [readFileSync(full, "utf8")] : [];
    })
    .join("\n");
}

function collectShape(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [prefix];
  return Object.keys(value)
    .sort()
    .flatMap((key) => collectShape(Reflect.get(value, key), prefix ? `${prefix}.${key}` : key));
}

describe("UI gallery coverage and copy parity", () => {
  test("includes all required public exports", () => {
    const src = gallerySources(join(import.meta.dir, "..", "gallery"));
    const missing = REQUIRED_EXPORTS.filter((name) => !new RegExp(`\\b${name}\\b`).test(src));
    expect(missing).toEqual([]);
  });

  test("en and pt-BR copy have identical key shapes", () => {
    expect(collectShape(copy["pt-BR"])).toEqual(collectShape(copy.en));
  });
});
