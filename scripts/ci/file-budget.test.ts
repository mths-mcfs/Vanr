import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ALLOWLIST_PATH,
  checkFileBudget,
  generateAllowlist,
  MAX_LINES,
  readAllowlist,
  tightenAllowlist,
} from "./file-budget.ts";

let root: string;

function file(path: string, lines: number) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), "// line\n".repeat(lines));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "file-budget-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("checkFileBudget", () => {
  test("a new file passes at the limit and fails one line over it", () => {
    file("apps/server/src/at-limit.ts", 800);
    file("packages/ui/src/over.tsx", 801);
    expect(checkFileBudget(root, {}, MAX_LINES)).toEqual([
      "packages/ui/src/over.tsx: 801 > 800 lines (new file)",
    ]);
  });

  test("a legacy file passes at its cap or below and fails over it", () => {
    file("apps/server/src/at-cap.ts", 900);
    file("apps/server/src/shrunk.ts", 820);
    file("apps/server/src/grown.ts", 901);
    const allowlist = {
      "apps/server/src/at-cap.ts": 900,
      "apps/server/src/shrunk.ts": 900,
      "apps/server/src/grown.ts": 900,
    };
    expect(checkFileBudget(root, allowlist, MAX_LINES)).toEqual([
      "apps/server/src/grown.ts: 901 > 900 lines (allowlisted cap)",
    ]);
  });

  test.each([
    "apps/server/src/big.test.ts",
    "apps/web/src/big.spec.tsx",
    "packages/engine/src/big.d.ts",
    "apps/server/test/big.ts",
    "packages/client/src/testing/big.ts",
    "apps/web/src/__tests__/big.tsx",
    "apps/web/e2e/big.ts",
    "apps/web/dev/big.tsx",
    "packages/ui/gallery/big.tsx",
    "apps/web/src/messages/work/pt-BR.ts",
    "packages/engine/dist/big.ts",
    "packages/engine/src/generated/big.ts",
    "apps/web/node_modules/dep/big.ts",
    "apps/web/src/styles/big.css",
  ])("%s is outside the budget", (path) => {
    file(path, 5000);
    expect(checkFileBudget(root, {}, MAX_LINES)).toEqual([]);
  });

  test("an entry for a missing file or with a cap within the limit fails", () => {
    file("apps/server/src/small.ts", 100);
    const allowlist = { "apps/server/src/gone.ts": 900, "apps/server/src/small.ts": 800 };
    expect(checkFileBudget(root, allowlist, MAX_LINES)).toEqual([
      "apps/server/src/gone.ts: allowlisted but not a budgeted file; remove the entry",
      "apps/server/src/small.ts: allowlisted cap 800 <= 800; remove the entry",
    ]);
  });
});

describe("allowlist maintenance", () => {
  test("--generate caps every file of at least the limit at its lines plus 50", () => {
    file("apps/server/src/at-limit.ts", 800);
    file("apps/server/src/under.ts", 799);
    file("packages/engine/src/big.ts", 1200);
    expect(generateAllowlist(root, MAX_LINES)).toEqual({
      "apps/server/src/at-limit.ts": 850,
      "packages/engine/src/big.ts": 1250,
    });
  });

  test("--tighten lowers caps, never raises one, and drops entries no longer needed", () => {
    file("apps/server/src/shrunk.ts", 900);
    file("apps/server/src/grown.ts", 1000);
    file("apps/server/src/small.ts", 750);
    const allowlist = {
      "apps/server/src/shrunk.ts": 1000,
      "apps/server/src/grown.ts": 900,
      "apps/server/src/small.ts": 1000,
      "apps/server/src/gone.ts": 1000,
    };
    expect(tightenAllowlist(root, allowlist, MAX_LINES)).toEqual({
      "apps/server/src/shrunk.ts": 950,
      "apps/server/src/grown.ts": 900,
    });
  });
});

test("an allowlist cap that isn't an integer is rejected", () => {
  writeFileSync(join(root, "allowlist.json"), '{"apps/server/src/big.ts": "900"}');
  expect(() => readAllowlist(join(root, "allowlist.json"))).toThrow("must be an integer");
});

describe.each(["missing", "empty", "a file", "blank"])("a --root that is %s", (kind) => {
  test.each(["--check", "--tighten"])("fails %s and keeps the allowlist", (mode) => {
    file("apps/example/src/small.ts", 1);
    const target = kind === "blank" ? "" : join(root, "target");
    if (kind === "empty") mkdirSync(target);
    if (kind === "a file") writeFileSync(target, "");
    const allowlist = join(root, "allowlist.json");
    writeFileSync(allowlist, '{"apps/server/src/big.ts": 900}');
    const script = join(import.meta.dir, "file-budget.ts");
    const run = Bun.spawnSync(["bun", script, mode, "--root", target, "--allowlist", allowlist], {
      cwd: root,
    });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain("has no apps/ or packages/ directory");
    expect(readFileSync(allowlist, "utf8")).toBe('{"apps/server/src/big.ts": 900}');
  });
});

test("--check accepts a --root with only apps/", () => {
  file("apps/example/src/small.ts", 1);
  writeFileSync(join(root, "allowlist.json"), "{}");
  const script = join(import.meta.dir, "file-budget.ts");
  const run = Bun.spawnSync([
    "bun",
    script,
    "--check",
    "--root",
    root,
    "--allowlist",
    join(root, "allowlist.json"),
  ]);
  expect(run.exitCode).toBe(0);
});

test("the repository stays within its file budget", () => {
  const repo = join(import.meta.dir, "../..");
  expect(checkFileBudget(repo, readAllowlist(join(repo, ALLOWLIST_PATH)), MAX_LINES)).toEqual([]);
});
