import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { RUNNER_BUNDLE_NAME } from "@vanr/product";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const serverRoot = join(repoRoot, "apps", "server");
const serverSrc = join(serverRoot, "src");
const installModule = join(serverSrc, "runners", "install.ts");
const prebuiltPath = join(repoRoot, "apps", "runner", "dist", RUNNER_BUNDLE_NAME);
const runnerImportPattern =
  /(?:\bfrom\s+|\bimport\s+|\b(?:import|require)\s*\(\s*)["'`]@vanr\/runner(?:\/[^"'`]*)?["'`]/;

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
  test("keeps @vanr/runner out of apps/server production dependencies", () => {
    const pkg = JSON.parse(readFileSync(join(serverRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).toBeDefined();
    expect(Object.hasOwn(pkg.dependencies ?? {}, "@vanr/runner")).toBe(false);
  });

  test("has no @vanr/runner imports in non-test files under apps/server/src", () => {
    const files = nonTestSourceFiles(serverSrc);
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .filter((file) => runnerImportPattern.test(readFileSync(file, "utf8")))
      .map((file) => relative(repoRoot, file));
    expect(offenders).toEqual([]);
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
