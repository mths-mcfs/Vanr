// The desk runtime talks to customers: it must never reach the internal agent runtime or the runner.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const src = join(root, "src");
// Every module specifier in the source text, type-only ones included: `import`, `import type`,
// `export ... from`, side-effect imports, `import("...")` calls and `import("...").Type` references.
const SPECIFIER =
  /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g;

function specifiersIn(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((m) => (m[1] ?? m[2] ?? m[3]) as string);
}

const importsOf = (file: string) => specifiersIn(readFileSync(file, "utf8"));

describe("the package boundary", () => {
  test("the scanner sees type-only, re-exported, side-effect and dynamic specifiers", () => {
    expect(
      specifiersIn(`
        import type { Db } from "@vanr/engine/db";
        export type T = import("@vanr/engine/db").Db;
        export { x } from "../../apps/server/src/runtime/runtime";
        import "@vanr/runner";
        const m = await import("apps/runner/src/jobs");
        import * as D from "@vanr/engine/db";
      `),
    ).toEqual([
      "@vanr/engine/db",
      "@vanr/engine/db",
      "../../apps/server/src/runtime/runtime",
      "@vanr/runner",
      "apps/runner/src/jobs",
      "@vanr/engine/db",
    ]);
  });

  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(src, f));

  test("every source imports only zod, node built-ins, exact engine model subpaths, and its own files", () => {
    expect(files.length).toBeGreaterThan(0);
    const allowed = (spec: string) =>
      spec === "zod" ||
      spec.startsWith("node:") ||
      /^@vanr\/engine\/models\/[a-z-]+$/.test(spec) ||
      /^\.\/[a-z-]+$/.test(spec);
    const offending = files.flatMap((f) =>
      importsOf(f)
        .filter((s) => !allowed(s))
        .map((s) => `${f}: ${s}`),
    );
    expect(offending).toEqual([]);
  });

  test("no source names the server or the runner, however it is spelled", () => {
    for (const f of files)
      for (const spec of importsOf(f))
        expect(spec).not.toMatch(/apps\/(server|runner)|@vanr\/(server|runner)/);
  });

  test("the manifest depends only on the engine and zod", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@vanr/engine", "zod"]);
    expect(pkg.devDependencies).toBeUndefined();
  });
});
