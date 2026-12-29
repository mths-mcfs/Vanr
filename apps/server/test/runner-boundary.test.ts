import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { RUNNER_BUNDLE_NAME, RUNNER_VERSION } from "@vanr/product";
import { BUNDLE_NAME as RUNNER_BUNDLE_EXPORT } from "@vanr/runner/bundle";
import { RUNNER_VERSION as RUNNER_CONFIG_VERSION } from "@vanr/runner/config";
import type { Node } from "typescript/unstable/ast";
import {
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { loadRunnerBundle } from "../src/runners/install";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const serverRoot = join(repoRoot, "apps", "server");
const serverSrc = join(serverRoot, "src");
const runnerRoot = join(repoRoot, "apps", "runner");

function nonTestSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...nonTestSourceFiles(full));
    } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function resolvesIntoDir(importerFile: string, specifier: string, targetDir: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const resolved = resolve(dirname(importerFile), specifier);
  return resolved === targetDir || resolved.startsWith(`${targetDir}${sep}`);
}

function isRunnerImport(importerFile: string, specifier: string): boolean {
  return (
    specifier === "@vanr/runner" ||
    specifier.startsWith("@vanr/runner/") ||
    resolvesIntoDir(importerFile, specifier, runnerRoot)
  );
}

function literalText(node: Node): string | null {
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function isLoaderCall(expr: Node): boolean {
  if (isIdentifier(expr)) return expr.text === "require";
  if (isPropertyAccessExpression(expr)) {
    return expr.name.text === "require" || expr.name.text === "resolve";
  }
  if (isElementAccessExpression(expr)) {
    const key = literalText(expr.argumentExpression);
    return key === "require" || key === "resolve";
  }
  if (isCallExpression(expr)) {
    if (isIdentifier(expr.expression)) return expr.expression.text === "createRequire";
    if (isPropertyAccessExpression(expr.expression)) return expr.expression.name.text === "createRequire";
  }
  return false;
}

function collectCallSpecifiers(node: Node, found: Set<string>): void {
  if (isCallExpression(node) && node.arguments.length >= 1 && isLoaderCall(node.expression)) {
    const first = node.arguments[0];
    const spec = first ? literalText(first) : null;
    if (spec !== null) found.add(spec);
  }
  node.forEachChild((child) => {
    collectCallSpecifiers(child, found);
  });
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
        const found = new Set<string>();
        for (const imp of parsed.imports) {
          const text = literalText(imp);
          if (text !== null) found.add(text);
        }
        collectCallSpecifiers(parsed, found);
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

async function findRunnerViolations(entries: readonly { file: string; source: string }[]): Promise<string[]> {
  const allSpecifiers = await specifiersOf(entries);
  return entries.flatMap((entry, i) =>
    (allSpecifiers[i] ?? [])
      .filter((specifier) => isRunnerImport(entry.file, specifier))
      .map((specifier) => `${relative(repoRoot, entry.file)}: ${specifier}`),
  );
}

interface DockerStage {
  name: string;
  from: string;
  copies: Array<{ fromStage: string | null; sources: string[] }>;
}

function parseDockerfileStages(text: string): DockerStage[] {
  const joined = text.replace(/\\\r?\n/g, " ");
  const stages: DockerStage[] = [];
  for (const rawLine of joined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fromMatch = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (fromMatch) {
      stages.push({
        from: fromMatch[1] ?? "",
        name: (fromMatch[2] ?? "").toLowerCase(),
        copies: [],
      });
      continue;
    }
    const copyMatch = /^(?:COPY|ADD)\s+(.+)$/i.exec(line);
    if (copyMatch && stages.length > 0) {
      let rest = (copyMatch[1] ?? "").trim();
      let fromStage: string | null = null;
      while (rest.startsWith("--")) {
        const spaceIdx = rest.search(/\s/);
        if (spaceIdx === -1) break;
        const flag = rest.slice(0, spaceIdx);
        if (flag.startsWith("--from=")) fromStage = flag.slice("--from=".length).toLowerCase();
        rest = rest.slice(spaceIdx).trim();
      }
      const args = rest.startsWith("[") ? (JSON.parse(rest) as string[]) : rest.split(/\s+/);
      if (args.length >= 2) {
        stages.at(-1)?.copies.push({ fromStage, sources: args.slice(0, -1) });
      }
    }
  }
  return stages;
}

function sourceMayIncludeRunnerSrc(source: string): boolean {
  const normalized = source
    .replace(/^\/app\//, "")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === "/app" ||
    normalized === "apps" ||
    normalized === "apps/runner"
  ) {
    return true;
  }
  if (normalized === "apps/runner/src" || normalized.startsWith("apps/runner/src/")) return true;
  if (/[*?]/.test(normalized) && (normalized.startsWith("apps") || !normalized.includes("/"))) return true;
  return false;
}

describe("runner boundary", () => {
  test("detector catches value, type-only, re-export, import-type, bare, require, import.meta.require, module.require, dynamic and relative runner imports", async () => {
    const sampleFile = join(serverSrc, "runners", "sample.ts");
    const violations = await findRunnerViolations([
      {
        file: sampleFile,
        source: 'import { RUNNER_VERSION } from "@vanr/runner/config"; export const v = RUNNER_VERSION;',
      },
      {
        file: sampleFile,
        source: 'import type { RunnerConfig } from "@vanr/runner/config"; export type C = RunnerConfig;',
      },
      { file: sampleFile, source: 'export { BUNDLE_NAME } from "@vanr/runner/bundle";' },
      { file: sampleFile, source: 'export type { RunnerConfig } from "@vanr/runner/config";' },
      { file: sampleFile, source: 'export type C = import("@vanr/runner/config").RunnerConfig;' },
      { file: sampleFile, source: 'import "@vanr/runner";' },
      { file: sampleFile, source: 'const r = require("@vanr/runner/bundle"); export const x = r;' },
      {
        file: sampleFile,
        source: 'const r = import.meta.require("@vanr/runner/bundle"); export const x = r;',
      },
      { file: sampleFile, source: 'const r = module.require("@vanr/runner/bundle"); export const x = r;' },
      {
        file: sampleFile,
        source: 'const r = import.meta.require("../../../runner/src/bundle"); export const x = r;',
      },
      {
        file: sampleFile,
        source: 'const r = module.require("../../../runner/src/config"); export const x = r;',
      },
      {
        file: sampleFile,
        source: 'const r = import.meta["require"]("@vanr/runner/bundle"); export const x = r;',
      },
      { file: sampleFile, source: 'export const load = () => import("@vanr/runner/bundle");' },
      {
        file: sampleFile,
        source:
          'import { RUNNER_VERSION } from "../../../runner/src/config"; export const v = RUNNER_VERSION;',
      },
      {
        file: sampleFile,
        source:
          'const s = "import \\"@vanr/runner\\""; export const re = /@vanr\\/runner/; export const ok = s.length;',
      },
    ]);
    expect(violations).toEqual([
      "apps/server/src/runners/sample.ts: @vanr/runner/config",
      "apps/server/src/runners/sample.ts: @vanr/runner/config",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: @vanr/runner/config",
      "apps/server/src/runners/sample.ts: @vanr/runner/config",
      "apps/server/src/runners/sample.ts: @vanr/runner",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: ../../../runner/src/bundle",
      "apps/server/src/runners/sample.ts: ../../../runner/src/config",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: @vanr/runner/bundle",
      "apps/server/src/runners/sample.ts: ../../../runner/src/config",
    ]);
  });

  test("keeps @vanr/runner out of apps/server production dependencies", () => {
    const pkg = JSON.parse(readFileSync(join(serverRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).toBeDefined();
    expect(Object.hasOwn(pkg.dependencies ?? {}, "@vanr/runner")).toBe(false);
  });

  test("keeps apps/runner/src out of the Dockerfile base and runtime stages", () => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const stages = parseDockerfileStages(dockerfile);
    const base = stages.find((s) => s.name === "base");
    const runtime = stages.find((s) => s.name === "runtime");
    expect(base).toBeDefined();
    expect(runtime).toBeDefined();
    expect(runtime?.from.toLowerCase()).toBe("base");

    for (const stage of [base, runtime]) {
      for (const copy of stage?.copies ?? []) {
        for (const src of copy.sources) {
          expect(sourceMayIncludeRunnerSrc(src)).toBe(false);
        }
      }
    }

    const builtBundleCopied = (runtime?.copies ?? []).some(
      (copy) =>
        copy.fromStage === "build" && copy.sources.includes(`/app/apps/runner/dist/${RUNNER_BUNDLE_NAME}`),
    );
    expect(builtBundleCopied).toBe(true);
  });

  test("has no @vanr/runner or relative runner imports in non-test files under apps/server/src", async () => {
    const files = nonTestSourceFiles(serverSrc);
    expect(files.length).toBeGreaterThan(0);
    const entries = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
    expect(await findRunnerViolations(entries)).toEqual([]);
  });

  test("re-exports RUNNER_VERSION and RUNNER_BUNDLE_NAME from @vanr/product as single source of truth", () => {
    const runnerPkg = JSON.parse(readFileSync(join(runnerRoot, "package.json"), "utf8")) as {
      version: string;
    };
    expect(runnerPkg.version).toBe(RUNNER_VERSION);
    expect(RUNNER_CONFIG_VERSION).toBe(RUNNER_VERSION);
    expect(RUNNER_BUNDLE_EXPORT).toBe(RUNNER_BUNDLE_NAME);
    expect(RUNNER_BUNDLE_NAME).toBe("vanr-runner.mjs");

    const configSource = readFileSync(join(runnerRoot, "src", "config.ts"), "utf8");
    expect(configSource).toContain('export { RUNNER_VERSION } from "@vanr/product"');
    expect(configSource).not.toMatch(/\bconst\s+RUNNER_VERSION\s*=/);

    const bundleSource = readFileSync(join(runnerRoot, "src", "bundle.ts"), "utf8");
    expect(bundleSource).toContain('import { RUNNER_BUNDLE_NAME } from "@vanr/product"');
    expect(bundleSource).toContain("export { RUNNER_BUNDLE_NAME as BUNDLE_NAME }");
    expect(bundleSource).not.toMatch(/\bconst\s+BUNDLE_NAME\s*=/);
  });

  test("loadRunnerBundle prefers RUNNER_BUNDLE over prebuilt and never executes bundleScript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-env-"));
    try {
      const envBytes = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('from-env');\n");
      const prebuiltBytes = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('from-prebuilt');\n");
      const envFile = join(dir, "env-runner.mjs");
      const prebuiltFile = join(dir, RUNNER_BUNDLE_NAME);
      const markerFile = join(dir, "script-ran");
      const fakeScript = join(dir, "fake-bundle.ts");
      writeFileSync(envFile, envBytes);
      writeFileSync(prebuiltFile, prebuiltBytes);
      writeFileSync(
        fakeScript,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "ran");
await Bun.write(Bun.stdout, "from-script");
`,
      );

      const result = await loadRunnerBundle({
        envPath: envFile,
        prebuiltPath: prebuiltFile,
        bundleScript: fakeScript,
      });
      expect(result.bytes).toEqual(envBytes);
      expect(result.sha256).toBe(createHash("sha256").update(envBytes).digest("hex"));
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadRunnerBundle uses prebuilt file when RUNNER_BUNDLE is unset and does not execute bundleScript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-prebuilt-"));
    try {
      const prebuiltBytes = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('from-prebuilt');\n");
      const prebuiltFile = join(dir, RUNNER_BUNDLE_NAME);
      const markerFile = join(dir, "script-ran");
      const fakeScript = join(dir, "fake-bundle.ts");
      writeFileSync(prebuiltFile, prebuiltBytes);
      writeFileSync(
        fakeScript,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "ran");
await Bun.write(Bun.stdout, "from-script");
`,
      );

      const result = await loadRunnerBundle({
        envPath: undefined,
        prebuiltPath: prebuiltFile,
        bundleScript: fakeScript,
      });
      expect(result.bytes).toEqual(prebuiltBytes);
      expect(result.sha256).toBe(createHash("sha256").update(prebuiltBytes).digest("hex"));
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadRunnerBundle runs bundleScript --stdout when prebuilt is absent without writing to prebuiltPath", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-subproc-"));
    try {
      const sentinelBytes = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('from-stdout');\n");
      const prebuiltFile = join(dir, RUNNER_BUNDLE_NAME);
      const fakeScript = join(dir, "fake-bundle.ts");
      writeFileSync(
        fakeScript,
        `if (!process.argv.includes("--stdout")) process.exit(2);
await Bun.write(Bun.stdout, ${JSON.stringify(new TextDecoder().decode(sentinelBytes))});
`,
      );

      const result = await loadRunnerBundle({
        envPath: undefined,
        prebuiltPath: prebuiltFile,
        bundleScript: fakeScript,
      });
      expect(result.bytes).toEqual(sentinelBytes);
      expect(result.sha256).toBe(createHash("sha256").update(sentinelBytes).digest("hex"));
      expect(existsSync(prebuiltFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadRunnerBundle builds via real bundle.ts --stdout without creating a prebuilt file on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-real-"));
    try {
      const missingPrebuilt = join(dir, RUNNER_BUNDLE_NAME);
      const result = await loadRunnerBundle({
        envPath: undefined,
        prebuiltPath: missingPrebuilt,
      });
      expect(existsSync(missingPrebuilt)).toBe(false);
      expect(new TextDecoder().decode(result.bytes.subarray(0, 20))).toStartWith("#!/usr/bin/env node\n");
      expect(result.sha256).toBe(createHash("sha256").update(result.bytes).digest("hex"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("loadRunnerBundle fails clearly for missing RUNNER_BUNDLE, missing bundleScript, and failed build", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-errors-"));
    try {
      const missingEnv = join(dir, "missing-env.mjs");
      await expect(loadRunnerBundle({ envPath: missingEnv })).rejects.toThrow(missingEnv);

      const missingPrebuilt = join(dir, "missing-prebuilt.mjs");
      const missingScript = join(dir, "missing-script.ts");
      await expect(
        loadRunnerBundle({
          envPath: undefined,
          prebuiltPath: missingPrebuilt,
          bundleScript: missingScript,
        }),
      ).rejects.toThrow("RUNNER_BUNDLE");

      const failingScript = join(dir, "failing-bundle.ts");
      writeFileSync(failingScript, 'console.error("boom-bundle"); process.exit(7);\n');
      await expect(
        loadRunnerBundle({
          envPath: undefined,
          prebuiltPath: missingPrebuilt,
          bundleScript: failingScript,
        }),
      ).rejects.toThrow("boom-bundle");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
