// The desk runtime talks to customers: it must never reach the internal agent runtime or the runner.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

const root = resolve(import.meta.dir, "..");
const src = join(root, "src");

/**
 * Every module specifier, read with TypeScript's own lexer so comments and string contents never count:
 * the string after `from` (imports, `import type`, re-exports), after `import` (side-effect imports) and
 * after `import(` (dynamic imports and `import("...").Type` references).
 */
function specifiersIn(source: string): string[] {
  const scanner = createScanner(true, undefined, source);
  const found: string[] = [];
  // For each open brace: whether it opened a template substitution, whose `}` resumes the template.
  const braces: boolean[] = [];
  let prev = SyntaxKind.Unknown;
  let beforePrev = SyntaxKind.Unknown;
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (token === SyntaxKind.TemplateHead) braces.push(true);
    else if (token === SyntaxKind.OpenBraceToken) braces.push(false);
    else if (token === SyntaxKind.CloseBraceToken && braces.pop()) {
      token = scanner.reScanTemplateToken(false);
      if (token === SyntaxKind.TemplateMiddle) braces.push(true);
    }
    const afterImport =
      prev === SyntaxKind.FromKeyword ||
      prev === SyntaxKind.ImportKeyword ||
      (prev === SyntaxKind.OpenParenToken && beforePrev === SyntaxKind.ImportKeyword);
    if (token === SyntaxKind.StringLiteral && afterImport) found.push(scanner.getTokenValue());
    beforePrev = prev;
    prev = token;
  }
  return found;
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

  test("comments can neither hide a specifier nor invent one", () => {
    expect(specifiersIn('import type { Db } from /* DB types */ "@vanr/engine/db";')).toEqual([
      "@vanr/engine/db",
    ]);
    expect(specifiersIn('export type Queried = import(/* DB types */ "@vanr/engine/db").Db;')).toEqual([
      "@vanr/engine/db",
    ]);
    expect(
      specifiersIn('// import type { Db } from "@vanr/engine/db";\nexport type Local = string;'),
    ).toEqual([]);
    const nested = `const s = \`from "@vanr/server" \${\`import "x"\`} done\`; import "./ok";`;
    expect(specifiersIn(nested)).toEqual(["./ok"]);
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
