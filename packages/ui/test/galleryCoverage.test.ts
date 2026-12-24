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

function gallerySources(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "dist" || entry.name === "copy" ? [] : gallerySources(full);
    }
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

function stripStringLiterals(code: string): string {
  let out = "";
  const templateDepths: number[] = [];
  let i = 0;

  const consumeTemplateText = () => {
    while (i < code.length) {
      const ch = code[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        out += " ";
        return;
      }
      if (ch === "$" && code[i + 1] === "{") {
        i += 2;
        templateDepths.push(1);
        out += " ";
        return;
      }
      i += 1;
    }
  };

  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "`") {
      i += 1;
      consumeTemplateText();
      continue;
    }
    if (ch === "{" && templateDepths.length > 0) {
      templateDepths[templateDepths.length - 1] = (templateDepths[templateDepths.length - 1] ?? 0) + 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "}" && templateDepths.length > 0) {
      const nextDepth = (templateDepths[templateDepths.length - 1] ?? 1) - 1;
      i += 1;
      if (nextDepth === 0) {
        templateDepths.pop();
        consumeTemplateText();
      } else {
        templateDepths[templateDepths.length - 1] = nextDepth;
        out += ch;
      }
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

function collectUsedUiExports(filePath: string): Set<string> {
  const loader = filePath.endsWith(".tsx") ? "tsx" : "ts";
  const transpiled = new Bun.Transpiler({ loader }).transformSync(readFileSync(filePath, "utf8"));
  const importPattern = /\bimport\s*\{([^}]*)\}\s*from\s*["']@vanr\/ui["']\s*;?/g;
  const imported = new Map<string, string>();
  let body = transpiled;

  for (const match of transpiled.matchAll(importPattern)) {
    const specifiers = match[1] ?? "";
    for (const raw of specifiers.split(",")) {
      const spec = raw.trim();
      if (!spec || spec.startsWith("type ")) continue;
      const parts = spec.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!parts?.[1]) continue;
      imported.set(parts[1], parts[2] ?? parts[1]);
    }
    body = body.replace(match[0], "");
  }

  const used = new Set<string>();
  if (imported.size === 0) return used;

  const codeOnly = stripStringLiterals(body);
  for (const [exportedName, localName] of imported) {
    if (new RegExp(`(?<![.\\w$])${localName}\\b`).test(codeOnly)) {
      used.add(exportedName);
    }
  }
  return used;
}

function collectShape(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [prefix];
  return Object.keys(value)
    .sort()
    .flatMap((key) => collectShape(Reflect.get(value, key), prefix ? `${prefix}.${key}` : key));
}

describe("UI gallery coverage and copy parity", () => {
  test("includes all required public exports", () => {
    const used = new Set<string>();
    for (const file of gallerySources(join(import.meta.dir, "..", "gallery"))) {
      for (const name of collectUsedUiExports(file)) used.add(name);
    }
    const missing = REQUIRED_EXPORTS.filter((name) => !used.has(name));
    expect(missing).toEqual([]);
  });

  test("en and pt-BR copy have identical key shapes", () => {
    expect(collectShape(copy["pt-BR"])).toEqual(collectShape(copy.en));
  });
});
