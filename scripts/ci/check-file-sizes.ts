import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_LINES = 800;
export const BASELINE_PATH = "scripts/ci/file-size-baseline.json";
const ROOT = join(import.meta.dir, "../..");
const SCAN_ROOTS = ["apps", "packages"] as const;
const SKIP_DIRS = new Set(["node_modules", "dist", "drizzle", "test", "e2e"]);
const EXCLUDED_FILES = new Set(["packages/client/src/contract-schemas.ts"]);
const TEST_FILE = /\.(test|spec)\.[^/]+$/;

export type FileSizeCounts = Record<string, number>;
export type FileSizeBaseline = Record<string, number>;

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

export function collectFileSizes(root: string): FileSizeCounts {
  const counts: FileSizeCounts = {};
  const walk = (dir: string, prefix: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(fullPath, relativePath);
        continue;
      }
      if (!entry.isFile() || !/\.(ts|tsx)$/.test(entry.name) || TEST_FILE.test(entry.name)) continue;
      if (EXCLUDED_FILES.has(relativePath)) continue;
      counts[relativePath] = countLines(readFileSync(fullPath, "utf8"));
    }
  };
  for (const name of SCAN_ROOTS) walk(join(root, name), name);
  return counts;
}

export function buildBaseline(counts: FileSizeCounts, maxLines = MAX_LINES): FileSizeBaseline {
  const baseline: FileSizeBaseline = {};
  for (const path of Object.keys(counts).sort()) {
    const lines = counts[path];
    if (lines !== undefined && lines > maxLines) baseline[path] = lines;
  }
  return baseline;
}

export function evaluateFileSizes(
  counts: FileSizeCounts,
  baseline: FileSizeBaseline,
  maxLines = MAX_LINES,
): string[] {
  const errors: string[] = [];
  const paths = [...new Set([...Object.keys(counts), ...Object.keys(baseline)])].sort();
  for (const path of paths) {
    const lines = Object.hasOwn(counts, path) ? counts[path] : undefined;
    const cap = Object.hasOwn(baseline, path) ? baseline[path] : undefined;
    if (cap === undefined) {
      if (lines !== undefined && lines > maxLines) {
        errors.push(
          `${path}: ${lines} lines exceeds the ${maxLines}-line limit; extract a focused submodule before adding this file`,
        );
      }
      continue;
    }
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap <= maxLines) {
      errors.push(
        `${path}: invalid baseline cap (${String(cap)}); must be an integer greater than ${maxLines}`,
      );
      continue;
    }
    if (lines === undefined) {
      errors.push(`${path}: baseline entry points to a missing file; remove it from ${BASELINE_PATH}`);
      continue;
    }
    if (lines <= maxLines) {
      errors.push(
        `${path}: baseline entry is obsolete (${lines} lines <= ${maxLines}); remove it from ${BASELINE_PATH}`,
      );
      continue;
    }
    if (lines > cap) {
      errors.push(
        `${path}: grew from ${cap} to ${lines} lines; legacy files above ${maxLines} cannot grow; extract a submodule`,
      );
    }
  }
  return errors;
}

export function parseBaseline(raw: unknown, maxLines = MAX_LINES): FileSizeBaseline {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `invalid baseline format in ${BASELINE_PATH}: expected a JSON object mapping paths to integer line limits`,
    );
  }
  const baseline: FileSizeBaseline = {};
  for (const [path, cap] of Object.entries(raw)) {
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap <= maxLines) {
      throw new Error(
        `invalid baseline cap for ${path} in ${BASELINE_PATH}: expected an integer greater than ${maxLines}`,
      );
    }
    baseline[path] = cap;
  }
  return baseline;
}

function readBaseline(root: string): FileSizeBaseline {
  const file = join(root, BASELINE_PATH);
  if (!existsSync(file)) throw new Error(`missing baseline file ${BASELINE_PATH}`);
  return parseBaseline(JSON.parse(readFileSync(file, "utf8")));
}

export function formatBaseline(baseline: FileSizeBaseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

async function main(): Promise<number> {
  const write = process.argv.slice(2).includes("--write-baseline");
  const counts = collectFileSizes(ROOT);
  if (write) {
    const baseline = buildBaseline(counts);
    writeFileSync(join(ROOT, BASELINE_PATH), formatBaseline(baseline));
    console.log(`check-file-sizes: wrote ${Object.keys(baseline).length} files to ${BASELINE_PATH}`);
    return 0;
  }
  let baseline: FileSizeBaseline;
  try {
    baseline = readBaseline(ROOT);
  } catch (err) {
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const errors = evaluateFileSizes(counts, baseline);
  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL ${error}`);
    console.error(`check-file-sizes: ${errors.length} violation(s)`);
    return 1;
  }
  console.log(
    `check-file-sizes: ok (${Object.keys(counts).length} files, ${Object.keys(baseline).length} legacy)`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main());
