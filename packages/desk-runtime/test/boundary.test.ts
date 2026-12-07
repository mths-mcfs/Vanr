// The desk runtime talks to customers: it must never reach the internal agent runtime or the runner.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isStringLiteral } from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const root = resolve(import.meta.dir, "..");
const src = join(root, "src");

/**
 * Every module specifier of each source, as TypeScript's parser collects them for module resolution:
 * imports, `import type`, re-exports, side-effect imports, `import()` calls and `import("...").Type`.
 */
async function specifiersOf(sources: readonly string[]): Promise<string[][]> {
  const config = "/p/tsconfig.json";
  const names = sources.map((_, i) => `/p/${i}.ts`);
  const tsconfig = { compilerOptions: { noLib: true, noResolve: true, types: [] }, files: names };
  const files = Object.fromEntries(names.map((name, i) => [name, sources[i] ?? ""]));
  const api = new API({
    fs: createVirtualFileSystem({ ...files, [config]: JSON.stringify(tsconfig) }),
  });
  try {
    const project = (await api.updateSnapshot({ openProject: config })).getProject(config);
    return await Promise.all(
      names.map(async (name) => {
        const file = await project?.program.getSourceFile(name);
        if (!file) throw new Error(`TypeScript did not parse ${name}`);
        return file.imports.filter(isStringLiteral).map((s) => s.text);
      }),
    );
  } finally {
    await api.close();
  }
}

describe("the package boundary", () => {
  test("the parser sees type-only, re-exported, side-effect and dynamic specifiers", async () => {
    const [found] = await specifiersOf([
      `import type { Db } from "@vanr/engine/db";
       export type T = import("@vanr/engine/db").Db;
       export { x } from "../../apps/server/src/runtime/runtime";
       import "@vanr/runner";
       const m = await import("apps/runner/src/jobs");`,
    ]);
    expect(found?.sort()).toEqual([
      "../../apps/server/src/runtime/runtime",
      "@vanr/engine/db",
      "@vanr/engine/db",
      "@vanr/runner",
      "apps/runner/src/jobs",
    ]);
  });

  test("comments, strings and regular expressions can neither hide a specifier nor invent one", async () => {
    expect(
      await specifiersOf([
        'import type { Db } from /* DB types */ "@vanr/engine/db";',
        'export type Queried = import(/* DB types */ "@vanr/engine/db").Db;',
        '// import type { Db } from "@vanr/engine/db";\nexport type Local = string;',
        `export const text = \`\${/[{]/.source}\`;\nimport type { Db } from "@vanr/engine/db";`,
        `const s = \`from "@vanr/server" \${\`import "x"\`} done\`;`,
      ]),
    ).toEqual([["@vanr/engine/db"], ["@vanr/engine/db"], [], ["@vanr/engine/db"], []]);
  });

  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(src, f));

  test("every source imports only zod, node built-ins, exact engine model subpaths, and its own files", async () => {
    expect(files.length).toBeGreaterThan(0);
    const allowed = (spec: string) =>
      spec === "zod" ||
      spec.startsWith("node:") ||
      /^@vanr\/engine\/models\/[a-z-]+$/.test(spec) ||
      /^\.\/[a-z-]+$/.test(spec);
    const specifiers = await specifiersOf(files.map((f) => readFileSync(f, "utf8")));
    const offending = files.flatMap((f, i) =>
      (specifiers[i] ?? []).filter((s) => !allowed(s)).map((s) => `${f}: ${s}`),
    );
    expect(offending).toEqual([]);
  });

  test("the manifest depends only on the engine and zod", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@vanr/engine", "zod"]);
    expect(pkg.devDependencies).toBeUndefined();
  });
});
