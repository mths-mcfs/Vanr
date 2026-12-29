import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const coreSrc = import.meta.dir;
const repoRoot = resolve(import.meta.dir, "../../..");
const webSrc = join(repoRoot, "apps/web/src");
const webPackage = join(repoRoot, "apps/web/package.json");

const FORBIDDEN = [
  "node:",
  "drizzle-orm",
  "postgres",
  "@electric-sql/pglite",
  "@anthropic-ai/sdk",
  "@earendil-works/pi-ai",
  "@pydantic/genai-prices",
  "gpt-tokenizer",
  "@vanr/engine",
] as const;

function sourceFiles(dir: string, includeTests = false): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
    .filter((file) => includeTests || !file.includes(".test."))
    .map((file) => join(dir, file));
}

function specifiersIn(file: string): string[] {
  const loader = file.endsWith(".tsx") ? "tsx" : "ts";
  const transpiler = new Bun.Transpiler({ loader });
  return transpiler.scanImports(readFileSync(file, "utf8")).map((entry) => entry.path);
}

function matches(specifier: string, prefix: string): boolean {
  if (prefix.endsWith(":")) return specifier.startsWith(prefix);
  return specifier === prefix || specifier.startsWith(`${prefix}/`);
}

describe("the core boundary", () => {
  test("no source file imports node built-ins or server-only packages", () => {
    const files = sourceFiles(coreSrc);
    expect(files.length).toBeGreaterThan(0);
    const offending = files.flatMap((file) =>
      specifiersIn(file)
        .filter((specifier) => FORBIDDEN.some((prefix) => matches(specifier, prefix)))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(offending).toEqual([]);
  });

  test("the web app does not depend on @vanr/engine", () => {
    const pkg = JSON.parse(readFileSync(webPackage, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).not.toHaveProperty("@vanr/engine");
    expect(pkg.devDependencies).not.toHaveProperty("@vanr/engine");
    const offending = sourceFiles(webSrc, true).flatMap((file) =>
      specifiersIn(file)
        .filter((specifier) => matches(specifier, "@vanr/engine"))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(offending).toEqual([]);
  });
});
