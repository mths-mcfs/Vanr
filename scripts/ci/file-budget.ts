// Size budget for production TypeScript modules in apps/ and packages/: a file not in the allowlist may have at most
// `maxLines` lines, and a legacy file in the allowlist may not grow past its cap.
// Usage: bun scripts/ci/file-budget.ts [--check | --generate | --tighten] [--root <dir>] [--allowlist <path>]
//        [--max-lines <n>]
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

export const MAX_LINES = 800;
/** Room a legacy file gets over its line count when its cap is written. */
const SLACK = 50;
export const ALLOWLIST_PATH = "scripts/ci/file-budget-allowlist.json";

export type Allowlist = Record<string, number>;

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "generated",
  "test",
  "tests",
  "testing",
  "__tests__",
  "e2e",
]);
const SKIPPED_PATHS = new Set(["apps/web/dev", "apps/web/src/messages", "packages/ui/gallery"]);
const isBudgeted = (name: string) => /\.tsx?$/.test(name) && !/\.(test|spec)\.|\.d\.ts$/.test(name);

function countLines(path: string): number {
  const text = readFileSync(path, "utf8");
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Line count of every budgeted file, keyed by its path relative to `rootDir`. */
export function budgetedFiles(rootDir: string): Map<string, number> {
  const files = new Map<string, number>();
  const walk = (rel: string) => {
    if (!existsSync(join(rootDir, rel))) return;
    for (const entry of readdirSync(join(rootDir, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !SKIPPED_PATHS.has(path)) walk(path);
      } else if (entry.isFile() && isBudgeted(entry.name)) {
        files.set(path, countLines(join(rootDir, path)));
      }
    }
  };
  walk("apps");
  walk("packages");
  return files;
}

export function checkFileBudget(rootDir: string, allowlist: Allowlist, maxLines: number): string[] {
  const files = budgetedFiles(rootDir);
  const errors: string[] = [];
  for (const [path, lines] of files) {
    const cap = allowlist[path];
    if (cap === undefined && lines > maxLines)
      errors.push(`${path}: ${lines} > ${maxLines} lines (new file)`);
    if (cap !== undefined && lines > cap) errors.push(`${path}: ${lines} > ${cap} lines (allowlisted cap)`);
  }
  for (const [path, cap] of Object.entries(allowlist)) {
    if (!files.has(path)) errors.push(`${path}: allowlisted but not a budgeted file; remove the entry`);
    else if (cap <= maxLines) errors.push(`${path}: allowlisted cap ${cap} <= ${maxLines}; remove the entry`);
  }
  return errors.sort();
}

/** A cap of `lines + SLACK` for every budgeted file of at least `maxLines` lines. */
export function generateAllowlist(rootDir: string, maxLines: number): Allowlist {
  const allowlist: Allowlist = {};
  for (const [path, lines] of budgetedFiles(rootDir)) if (lines >= maxLines) allowlist[path] = lines + SLACK;
  return allowlist;
}

/** Lowers each cap to `lines + SLACK` and drops entries for files that are gone or no longer need one. */
export function tightenAllowlist(rootDir: string, allowlist: Allowlist, maxLines: number): Allowlist {
  const files = budgetedFiles(rootDir);
  const tightened: Allowlist = {};
  for (const [path, cap] of Object.entries(allowlist)) {
    const lines = files.get(path);
    if (lines === undefined) continue;
    const next = Math.min(cap, lines + SLACK);
    if (next > maxLines) tightened[path] = next;
  }
  return tightened;
}

export function readAllowlist(path: string): Allowlist {
  const allowlist: Allowlist = JSON.parse(readFileSync(path, "utf8"));
  for (const [file, cap] of Object.entries(allowlist)) {
    // A cap that isn't a number would compare false both ways and let its file grow unchecked.
    if (!Number.isInteger(cap)) throw new Error(`${path}: the cap of ${file} must be an integer`);
  }
  return allowlist;
}

function writeAllowlist(path: string, allowlist: Allowlist) {
  const sorted = Object.fromEntries(Object.entries(allowlist).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean" },
      generate: { type: "boolean" },
      tighten: { type: "boolean" },
      root: { type: "string", default: join(import.meta.dir, "../..") },
      allowlist: { type: "string" },
      "max-lines": { type: "string", default: String(MAX_LINES) },
    },
  });
  const modes = [values.check, values.generate, values.tighten].filter(Boolean).length;
  const maxLines = Number(values["max-lines"]);
  if (modes > 1 || !Number.isInteger(maxLines) || maxLines < 1) {
    console.error(
      "usage: file-budget.ts [--check | --generate | --tighten] [--root <dir>] [--allowlist <path>]",
    );
    process.exit(2);
  }
  // A mistyped root has no files to count: --check would pass and --tighten would empty the allowlist.
  const isDir = (path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // join("", "apps") is "apps", so a blank root would otherwise count the current directory.
  if (!values.root || !["apps", "packages"].some((dir) => isDir(join(values.root, dir)))) {
    console.error(`file budget: --root ${values.root} has no apps/ or packages/ directory`);
    process.exit(2);
  }
  const allowlistPath = values.allowlist ?? join(values.root, ALLOWLIST_PATH);
  if (values.generate) {
    writeAllowlist(allowlistPath, generateAllowlist(values.root, maxLines));
  } else if (values.tighten) {
    writeAllowlist(allowlistPath, tightenAllowlist(values.root, readAllowlist(allowlistPath), maxLines));
  } else {
    const errors = checkFileBudget(values.root, readAllowlist(allowlistPath), maxLines);
    for (const error of errors) console.error(error);
    if (errors.length > 0) {
      console.error(`file budget: ${errors.length} problem(s); see "File size budget" in AGENTS.md`);
      process.exit(1);
    }
    console.log("file budget: ok");
  }
}
