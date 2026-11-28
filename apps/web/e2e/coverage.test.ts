// The coverage table stays true to the journeys: every file and test title it names exists and runs, and
// each of the 31 journeys has one entry. It runs in the web's `bun test`, not in Playwright.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COVERAGE } from "./coverage.ts";

const JOURNEYS = 31;
const TEST_CALL = /\btest\(\s*("(?:[^"\\\n]|\\.)*")/g;
const SKIP_CALL = /\btest\.(skip|fixme)\(/;

// Bun's transpiler drops comments, so a test that is commented out no longer counts.
const transpiler = new Bun.Transpiler({ loader: "ts" });

/**
 * The `test("…")` calls in a journey's source, with their titles as the string literals spell them. A
 * test is skipped when `test.skip(` or `test.fixme(` appears between its title and the next test's.
 */
function testsIn(source: string): { title: string; skipped: boolean }[] {
  const code = transpiler.transformSync(source);
  const calls = [...code.matchAll(TEST_CALL)];
  return calls.map((call, at) => {
    const start = (call.index ?? 0) + call[0].length;
    const body = code.slice(start, calls[at + 1]?.index ?? code.length);
    return { title: JSON.parse(call[1] ?? ""), skipped: SKIP_CALL.test(body) };
  });
}

test("each journey of the spec has one entry, in order", () => {
  expect(COVERAGE.map((entry) => entry.journey)).toEqual(Array.from({ length: JOURNEYS }, (_, at) => at + 1));
});

test("every test the table names exists in its file and is not skipped", () => {
  const wrong: string[] = [];
  for (const entry of COVERAGE) {
    if (entry.status === "pending") continue;
    expect(entry.by.length > 0).toBe(true);
    for (const { file, test: title } of entry.by) {
      const path = join(import.meta.dir, file);
      if (!existsSync(path)) {
        wrong.push(`journey ${entry.journey}: no file ${file}`);
        continue;
      }
      const found = testsIn(readFileSync(path, "utf8")).find((each) => each.title === title);
      if (found === undefined) wrong.push(`journey ${entry.journey}: no "${title}" in ${file}`);
      else if (found.skipped) wrong.push(`journey ${entry.journey}: "${title}" in ${file} is skipped`);
    }
  }
  expect(wrong).toEqual([]);
});

test("a test that is commented out does not count", () => {
  expect(testsIn('// test("gone", () => {});\ntest("kept", () => {});')).toEqual([
    { title: "kept", skipped: false },
  ]);
});

test("a test that skips itself in its body counts as skipped, and its neighbour does not", () => {
  const source = [
    'test("skips", () => {\n  test.skip(true, "later");\n});',
    'test("fixes later", () => {\n  test.fixme();\n});',
    'test("runs", async () => {\n  await Promise.resolve();\n});',
  ].join("\n");
  expect(testsIn(source)).toEqual([
    { title: "skips", skipped: true },
    { title: "fixes later", skipped: true },
    { title: "runs", skipped: false },
  ]);
});
