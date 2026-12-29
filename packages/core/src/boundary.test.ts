import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { isStringLiteral } from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const coreSrc = import.meta.dir;
const repoRoot = resolve(import.meta.dir, "../../..");
const engineRoot = join(repoRoot, "packages/engine");
const webSrc = join(repoRoot, "apps/web/src");
const webDev = join(repoRoot, "apps/web/dev");
const webPackage = join(repoRoot, "apps/web/package.json");

const NODE_BUILTINS = new Set(builtinModules.map((mod) => mod.replace(/^node:/, "")));

const FORBIDDEN_PACKAGES = [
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

function matchesPackage(specifier: string, pkg: string): boolean {
  return specifier === pkg || specifier.startsWith(`${pkg}/`);
}

function isNodeOrBunBuiltin(specifier: string): boolean {
  if (specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:")) return true;
  if (NODE_BUILTINS.has(specifier)) return true;
  const slash = specifier.indexOf("/");
  return slash !== -1 && NODE_BUILTINS.has(specifier.slice(0, slash));
}

function resolvesIntoDir(importerFile: string, specifier: string, targetDir: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const resolved = resolve(dirname(importerFile), specifier);
  return resolved === targetDir || resolved.startsWith(`${targetDir}${sep}`);
}

function isForbiddenCoreImport(importerFile: string, specifier: string): boolean {
  return (
    isNodeOrBunBuiltin(specifier) ||
    FORBIDDEN_PACKAGES.some((pkg) => matchesPackage(specifier, pkg)) ||
    resolvesIntoDir(importerFile, specifier, engineRoot)
  );
}

function isEngineImport(importerFile: string, specifier: string): boolean {
  return matchesPackage(specifier, "@vanr/engine") || resolvesIntoDir(importerFile, specifier, engineRoot);
}

async function specifiersOf(entries: readonly { file: string; source: string }[]): Promise<string[][]> {
  const config = "/p/tsconfig.json";
  const names = entries.map((entry, i) => `/p/${i}${extname(entry.file) === ".tsx" ? ".tsx" : ".ts"}`);
  const tsconfig = {
    compilerOptions: { noLib: true, noResolve: true, jsx: "react-jsx", types: [] },
    files: names,
  };
  const files = Object.fromEntries(names.map((name, i) => [name, entries[i]?.source ?? ""]));
  const api = new API({
    fs: createVirtualFileSystem({ ...files, [config]: JSON.stringify(tsconfig) }),
  });
  try {
    const project = (await api.updateSnapshot({ openProject: config })).getProject(config);
    return await Promise.all(
      names.map(async (name, i) => {
        const parsed = await project?.program.getSourceFile(name);
        if (!parsed) throw new Error(`TypeScript did not parse ${entries[i]?.file ?? name}`);
        const found = new Set<string>(parsed.imports.filter(isStringLiteral).map((s) => s.text));
        const loader = name.endsWith(".tsx") ? "tsx" : "ts";
        const transpiler = new Bun.Transpiler({ loader });
        for (const imp of transpiler.scanImports(entries[i]?.source ?? "")) {
          found.add(imp.path);
        }
        return [...found];
      }),
    );
  } finally {
    await api.close();
  }
}

async function findViolations(
  entries: readonly { file: string; source: string }[],
  predicate: (importerFile: string, specifier: string) => boolean,
): Promise<string[]> {
  const allSpecifiers = await specifiersOf(entries);
  return entries.flatMap((entry, i) =>
    (allSpecifiers[i] ?? [])
      .filter((specifier) => predicate(entry.file, specifier))
      .map((specifier) => `${relative(repoRoot, entry.file)}: ${specifier}`),
  );
}

describe("the core boundary", () => {
  test("detector catches type-only, re-export, import-type, bare built-in, require, dynamic and relative engine imports", async () => {
    const coreFile = join(coreSrc, "sample.ts");
    const webDevFile = join(webDev, "sample.ts");

    const coreViolations = await findViolations(
      [
        { file: coreFile, source: 'import type { Stats } from "node:fs"; export type S = Stats;' },
        { file: coreFile, source: 'export type { PathLike } from "node:fs";' },
        { file: coreFile, source: 'export type S = import("node:fs").Stats;' },
        { file: coreFile, source: 'import crypto from "crypto"; export const c = crypto;' },
        { file: coreFile, source: 'import { join } from "path/posix"; export const p = join("a", "b");' },
        { file: coreFile, source: 'const cp = require("child_process"); export const x = cp;' },
        { file: coreFile, source: 'export const load = () => import("@vanr/engine/db");' },
        {
          file: coreFile,
          source: 'import { findModel } from "../../engine/src/models/catalog"; export const m = findModel;',
        },
        {
          file: coreFile,
          source:
            'const a = "import \\"node:fs\\""; export const re = /@vanr\\/engine/;\nexport const ok = a.length;',
        },
      ],
      isForbiddenCoreImport,
    );
    expect(coreViolations).toEqual([
      "packages/core/src/sample.ts: node:fs",
      "packages/core/src/sample.ts: node:fs",
      "packages/core/src/sample.ts: node:fs",
      "packages/core/src/sample.ts: crypto",
      "packages/core/src/sample.ts: path/posix",
      "packages/core/src/sample.ts: child_process",
      "packages/core/src/sample.ts: @vanr/engine/db",
      "packages/core/src/sample.ts: ../../engine/src/models/catalog",
    ]);

    const webViolations = await findViolations(
      [
        {
          file: webDevFile,
          source:
            'import { MODELS } from "../../../packages/engine/src/models/catalog"; export const m = MODELS;',
        },
        {
          file: webDevFile,
          source: 'export type Provider = import("@vanr/engine/models/types").ModelProvider;',
        },
      ],
      isEngineImport,
    );
    expect(webViolations).toEqual([
      "apps/web/dev/sample.ts: ../../../packages/engine/src/models/catalog",
      "apps/web/dev/sample.ts: @vanr/engine/models/types",
    ]);
  });

  test("no source file imports node built-ins, bun built-ins, server-only packages or engine sources", async () => {
    const files = sourceFiles(coreSrc);
    expect(files.length).toBeGreaterThan(0);
    const entries = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
    expect(await findViolations(entries, isForbiddenCoreImport)).toEqual([]);
  });

  test("no core file including tests depends on @vanr/engine", async () => {
    const files = sourceFiles(coreSrc, true);
    expect(files.length).toBeGreaterThan(0);
    const entries = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
    expect(await findViolations(entries, isEngineImport)).toEqual([]);
  });

  test("the web app and dev harness do not depend on @vanr/engine", async () => {
    const pkg = JSON.parse(readFileSync(webPackage, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).not.toHaveProperty("@vanr/engine");
    expect(pkg.devDependencies).not.toHaveProperty("@vanr/engine");
    const files = [...sourceFiles(webSrc, true), ...sourceFiles(webDev, true)];
    expect(files.length).toBeGreaterThan(0);
    const entries = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
    expect(await findViolations(entries, isEngineImport)).toEqual([]);
  });
});
