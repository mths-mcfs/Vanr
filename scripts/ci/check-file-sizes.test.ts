import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BASELINE_PATH,
  buildBaseline,
  collectFileSizes,
  countLines,
  evaluateFileSizes,
  formatBaseline,
  MAX_LINES,
  parseBaseline,
} from "./check-file-sizes.ts";

const ROOT = resolve(import.meta.dir, "../..");

const CASES: readonly {
  name: string;
  counts: Record<string, number>;
  baseline: Record<string, number>;
  expected: "pass" | RegExp;
  maxLines?: number;
}[] = [
  {
    name: "a new file at the limit passes",
    counts: { "apps/server/src/new.ts": 800 },
    baseline: {},
    expected: "pass",
  },
  {
    name: "a new file over the limit fails",
    counts: { "apps/server/src/new.ts": 801 },
    baseline: {},
    expected: /apps\/server\/src\/new\.ts: 801 lines exceeds the 800-line limit; extract a focused submodule/,
  },
  {
    name: "a legacy file at its baseline cap passes",
    counts: { "apps/server/src/old.ts": 1200 },
    baseline: { "apps/server/src/old.ts": 1200 },
    expected: "pass",
  },
  {
    name: "a legacy file under its baseline cap passes",
    counts: { "apps/server/src/old.ts": 1150 },
    baseline: { "apps/server/src/old.ts": 1200 },
    expected: "pass",
  },
  {
    name: "a legacy file one line over its cap fails",
    counts: { "apps/server/src/old.ts": 1201 },
    baseline: { "apps/server/src/old.ts": 1200 },
    expected: /apps\/server\/src\/old\.ts: grew from 1200 to 1201 lines; legacy files above 800 cannot grow/,
  },
  {
    name: "a baseline entry for a missing file fails",
    counts: {},
    baseline: { "apps/server/src/gone.ts": 900 },
    expected: /apps\/server\/src\/gone\.ts: baseline entry points to a missing file; remove it/,
  },
  {
    name: "a baseline entry for a file under the limit is obsolete",
    counts: { "apps/server/src/small.ts": 500 },
    baseline: { "apps/server/src/small.ts": 900 },
    expected: /apps\/server\/src\/small\.ts: baseline entry is obsolete \(500 lines <= 800\); remove it/,
  },
  {
    name: "a baseline entry for a file at the limit is obsolete",
    counts: { "apps/server/src/edge.ts": 800 },
    baseline: { "apps/server/src/edge.ts": 900 },
    expected: /apps\/server\/src\/edge\.ts: baseline entry is obsolete \(800 lines <= 800\); remove it/,
  },
  {
    name: "a custom maxLines parameter applies to new files",
    counts: { "apps/server/src/new.ts": 11 },
    baseline: {},
    expected: /apps\/server\/src\/new\.ts: 11 lines exceeds the 10-line limit; extract a focused submodule/,
    maxLines: 10,
  },
  {
    name: "a custom maxLines parameter applies to legacy files",
    counts: { "apps/server/src/old.ts": 21 },
    baseline: { "apps/server/src/old.ts": 20 },
    expected: /apps\/server\/src\/old\.ts: grew from 20 to 21 lines; legacy files above 10 cannot grow/,
    maxLines: 10,
  },
];

describe("countLines", () => {
  test.each([
    ["", 0],
    ["a", 1],
    ["a\n", 1],
    ["a\nb\nc\n", 3],
    ["a\nb\nc", 3],
  ])("counts lines for %j", (text, expected) => {
    expect(countLines(text)).toBe(expected);
  });
});

describe("evaluateFileSizes", () => {
  test.each(CASES)("$name", ({ counts, baseline, expected, maxLines = MAX_LINES }) => {
    const errors = evaluateFileSizes(counts, baseline, maxLines);
    if (expected === "pass") {
      expect(errors).toEqual([]);
      return;
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(expected);
  });

  test("reports every violation sorted by path", () => {
    const errors = evaluateFileSizes(
      {
        "apps/z.ts": 801,
        "apps/a/grown.ts": 121,
        "apps/b/small.ts": 200,
        "apps/b/ok.ts": 100,
      },
      {
        "apps/a/grown.ts": 120,
        "apps/b/small.ts": 150,
        "apps/c/missing.ts": 900,
      },
      100,
    );
    expect(errors).toHaveLength(4);
    expect(errors.map((error) => error.split(":")[0])).toEqual([
      "apps/a/grown.ts",
      "apps/b/small.ts",
      "apps/c/missing.ts",
      "apps/z.ts",
    ]);
  });
  test.each([
    ["string cap", "invalid"],
    ["object cap", {}],
    ["Infinity cap", Number.POSITIVE_INFINITY],
    ["NaN cap", Number.NaN],
    ["float cap", 800.5],
    ["cap at limit", 800],
    ["negative cap", -10],
  ])("rejects malformed baseline %s instead of allowing growth", (_label, badCap) => {
    const errors = evaluateFileSizes(
      { "apps/server/src/wiki/wiki.ts": 3474 },
      { "apps/server/src/wiki/wiki.ts": badCap as unknown as number },
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /apps\/server\/src\/wiki\/wiki\.ts: invalid baseline cap \(.*\); must be an integer greater than 800/,
    );
  });
});

describe("parseBaseline", () => {
  test.each([
    ["null", null],
    ["array", []],
    ["string", "nope"],
    ["number", 123],
    ["boolean", true],
  ])("rejects non-object baseline root (%s)", (_label, raw) => {
    expect(() => parseBaseline(raw)).toThrow(/invalid baseline format/);
  });

  test.each([
    ["string", "invalid"],
    ["object", {}],
    ["null", null],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["NaN", Number.NaN],
    ["float", 801.5],
    ["at limit", 800],
    ["zero", 0],
    ["negative", -1],
  ])("rejects invalid cap value (%s)", (_label, cap) => {
    expect(() => parseBaseline({ "apps/server/src/wiki/wiki.ts": cap })).toThrow(
      /invalid baseline cap for apps\/server\/src\/wiki\/wiki\.ts/,
    );
  });

  test("accepts valid integer caps above the limit", () => {
    expect(parseBaseline({ "apps/a.ts": 801, "apps/b.ts": 1200 })).toEqual({
      "apps/a.ts": 801,
      "apps/b.ts": 1200,
    });
    expect(parseBaseline({ "apps/a.ts": 11 }, 10)).toEqual({ "apps/a.ts": 11 });
  });
});

describe("buildBaseline", () => {
  test("keeps only files above the limit, sorted by path", () => {
    const baseline = buildBaseline({
      "apps/z.ts": 901,
      "apps/a.ts": 900,
      "apps/small.ts": 800,
    });
    expect(Object.keys(baseline)).toEqual(["apps/a.ts", "apps/z.ts"]);
    expect(formatBaseline(baseline)).toBe('{\n  "apps/a.ts": 900,\n  "apps/z.ts": 901\n}\n');
  });
});

describe("repository integration", () => {
  test("the real repository passes the size ratchet", () => {
    const counts = collectFileSizes(ROOT);
    const baseline = parseBaseline(JSON.parse(readFileSync(join(ROOT, BASELINE_PATH), "utf8")));
    expect(evaluateFileSizes(counts, baseline)).toEqual([]);
  });

  test("the baseline matches every production file above the limit", () => {
    const counts = collectFileSizes(ROOT);
    const baseline = parseBaseline(JSON.parse(readFileSync(join(ROOT, BASELINE_PATH), "utf8")));
    const overLimit = Object.entries(counts)
      .filter(([, lines]) => lines > MAX_LINES)
      .map(([path]) => path)
      .sort();
    expect(Object.keys(baseline).sort()).toEqual(overLimit);
  });

  test("cli exits 0 against the real repository", async () => {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/check-file-sizes.ts`], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("check-file-sizes: ok");
  });
});
