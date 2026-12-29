import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { RUNNER_BUNDLE_NAME, RUNNER_VERSION } from "@vanr/product";
import { isStringLiteral } from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const serverRoot = join(repoRoot, "apps", "server");
const serverSrc = join(serverRoot, "src");
const runnerRoot = join(repoRoot, "apps", "runner");
const installModule = join(serverSrc, "runners", "install.ts");
const prebuiltPath = join(runnerRoot, "dist", RUNNER_BUNDLE_NAME);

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

async function findRunnerViolations(entries: readonly { file: string; source: string }[]): Promise<string[]> {
  const allSpecifiers = await specifiersOf(entries);
  return entries.flatMap((entry, i) =>
    (allSpecifiers[i] ?? [])
      .filter((specifier) => isRunnerImport(entry.file, specifier))
      .map((specifier) => `${relative(repoRoot, entry.file)}: ${specifier}`),
  );
}

async function probeRunnerBundle(runnerBundleEnv: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env };
  if (runnerBundleEnv === undefined) delete env.RUNNER_BUNDLE;
  else env.RUNNER_BUNDLE = runnerBundleEnv;
  const script = `
    import { runnerBundle } from ${JSON.stringify(installModule)};
    try {
      const bundle = await runnerBundle();
      console.log(JSON.stringify({
        ok: true,
        sha256: bundle.sha256,
        bytes: Buffer.from(bundle.bytes).toString("base64"),
      }));
    } catch (err) {
      console.log(JSON.stringify({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      }));
    }
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: repoRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout) as { ok: true; sha256: string; bytes: string } | { ok: false; message: string };
}

describe("runner boundary", () => {
  test("detector catches value, type-only, re-export, import-type, bare, require, dynamic and relative runner imports", async () => {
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

  test("keeps apps/runner/src out of the Dockerfile runtime stage", () => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    expect(runtime).not.toContain("apps/runner/src");
    expect(runtime).toContain(`COPY --from=build /app/apps/runner/dist/${RUNNER_BUNDLE_NAME}`);
  });

  test("has no @vanr/runner or relative runner imports in non-test files under apps/server/src", async () => {
    const files = nonTestSourceFiles(serverSrc);
    expect(files.length).toBeGreaterThan(0);
    const entries = files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
    expect(await findRunnerViolations(entries)).toEqual([]);
  });

  test("shares RUNNER_VERSION and RUNNER_BUNDLE_NAME from @vanr/product", () => {
    const runnerPkg = JSON.parse(readFileSync(join(runnerRoot, "package.json"), "utf8")) as {
      version: string;
    };
    expect(runnerPkg.version).toBe(RUNNER_VERSION);
    expect(RUNNER_BUNDLE_NAME).toBe("vanr-runner.mjs");
  });

  test("runnerBundle reads RUNNER_BUNDLE when set to a real file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-bundle-"));
    try {
      const content = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('ok');\n");
      const file = join(dir, RUNNER_BUNDLE_NAME);
      writeFileSync(file, content);
      const expectedSha = createHash("sha256").update(content).digest("hex");
      const result = await probeRunnerBundle(file);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.sha256).toBe(expectedSha);
      expect(new Uint8Array(Buffer.from(result.bytes, "base64"))).toEqual(content);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runnerBundle falls back to the prebuilt bundle when RUNNER_BUNDLE is unset", async () => {
    const result = await probeRunnerBundle(undefined);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(existsSync(prebuiltPath)).toBe(true);
    const prebuiltBytes = readFileSync(prebuiltPath);
    const expectedSha = createHash("sha256").update(prebuiltBytes).digest("hex");
    expect(result.sha256).toBe(expectedSha);
    expect(Buffer.from(result.bytes, "base64").equals(prebuiltBytes)).toBe(true);
  }, 60_000);

  test("runnerBundle fails clearly when RUNNER_BUNDLE points to a missing path", async () => {
    const missing = join(tmpdir(), `missing-runner-${process.pid}-${Date.now()}.mjs`);
    const result = await probeRunnerBundle(missing);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("RUNNER_BUNDLE");
    expect(result.message).toContain(missing);
  });
});
