import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type FailedTestsRule, MUTANT_CHECKS, type MutantCheck, type MutantRun } from "./mutants.ts";
import { distinctFailedTests, evaluateMutantOutput, runMutantCheck } from "./run-mutant-check.ts";

const ROOT = resolve(import.meta.dir, "../..");

function checkById(id: string): MutantCheck {
  const check = MUTANT_CHECKS.find((candidate) => candidate.id === id);
  if (!check) throw new Error(`missing mutant check ${id}`);
  return check;
}

function runById(id: string, index = 0): MutantRun {
  const run = checkById(id).runs[index];
  if (!run) throw new Error(`missing run ${id}[${index}]`);
  return run;
}

function failedTestsOf(run: MutantRun): FailedTestsRule {
  if (!run.failedTests) throw new Error("missing failedTests rule");
  return run.failedTests;
}

function passingOutput(run: MutantRun): string {
  const lines: string[] = [...(run.requiredOutput ?? [])];
  for (const label of run.labels ?? []) lines.push(`LOCK_OUTCOME_MISMATCH(${label})`);
  if (run.failedTests) {
    const count = run.failedTests.count ?? 1;
    for (let index = 0; index < count; index++) {
      lines.push(`(fail) ${run.failedTests.contains} ${index} [1.2ms]`);
    }
  }
  return lines.join("\n");
}

function duplicateFailLines(output: string): string {
  return output
    .split("\n")
    .flatMap((line) =>
      line.startsWith("(fail)") ? [line, line.replace(/\[[0-9.]+m?s\]/, "[7.5ms]")] : [line],
    )
    .join("\n");
}

const ALL_RUNS = MUTANT_CHECKS.flatMap((check) =>
  check.runs.map((run, index) => [`${check.id}#${index}`, run] as const),
);
const RUNS_WITH_COUNT = ALL_RUNS.filter(([, run]) => run.failedTests?.count !== undefined);
const LABEL_CASES = MUTANT_CHECKS.flatMap((check) =>
  check.runs.flatMap((run, index) =>
    (run.labels ?? []).map((label) => [`${check.id}#${index}:${label}`, run, label] as const),
  ),
);
const REQUIRED_CASES = ALL_RUNS.flatMap(([name, run]) =>
  (run.requiredOutput ?? []).map((value) => [`${name}:${value}`, run, value] as const),
);
const FORBIDDEN_CASES = ALL_RUNS.flatMap(([name, run]) =>
  (run.forbiddenOutput ?? []).map((value) => [`${name}:${value}`, run, value] as const),
);
const BROKEN_CASES = ALL_RUNS.flatMap(([name, run]) =>
  (run.broken ?? []).map((value) => [`${name}:${value}`, run, value] as const),
);

describe("MUTANT_CHECKS", () => {
  test("has unique ids and includes the expected cases", () => {
    const ids = MUTANT_CHECKS.map((check) => check.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(30);
    expect(ids).toContain("admission");
    expect(ids).toContain("assignment-fence");
  });

  test("references existing test files and preloads", () => {
    for (const check of MUTANT_CHECKS) {
      for (const run of check.runs) {
        expect(existsSync(resolve(ROOT, run.file))).toBe(true);
        if (run.preload) expect(existsSync(resolve(ROOT, run.preload))).toBe(true);
      }
    }
  });

  test("matches declared label counts to expected distinct failing test counts", () => {
    for (const check of MUTANT_CHECKS) {
      for (const run of check.runs) {
        if (run.labels && run.failedTests?.count !== undefined) {
          expect(run.failedTests.count).toBe(run.labels.length);
        }
      }
    }
  });

  test("keeps both bases mutation modes", () => {
    const locks = checkById("bases-locks").runs.map((run) => run.env.VANR_TEST_BASES_LOCKS);
    const links = checkById("bases-links").runs.map((run) => run.env.VANR_TEST_BASES_LINKS);
    expect(locks).toEqual(["own", "none"]);
    expect(links).toEqual(["late", "wait"]);
  });
});

describe("distinctFailedTests", () => {
  test("strips the prefix and timing, deduplicates and sorts failed test names", () => {
    const output = [
      "(fail) forced beta [1.23ms]",
      "(fail) forced beta [4.56ms]",
      "(fail) ordered alpha [2s]",
      "not a fail line",
      "(fail) forced gamma",
    ].join("\n");
    expect(distinctFailedTests(output)).toEqual(["forced beta", "forced gamma", "ordered alpha"]);
  });
});

describe("evaluateMutantOutput", () => {
  test.each(MUTANT_CHECKS.map((check) => [check.id, check] as const))(
    "passes %s with its expected mismatch output",
    (_, check) => {
      const errors = check.runs.flatMap((run) =>
        evaluateMutantOutput(run, { exitCode: 1, output: passingOutput(run) }),
      );
      expect(errors).toEqual([]);
    },
  );

  test.each(ALL_RUNS)("fails %s when the mutant test exits 0", (_, run) => {
    const errors = evaluateMutantOutput(run, { exitCode: 0, output: passingOutput(run) });
    expect(errors.join("\n")).toContain("::error::");
    expect(errors.join("\n")).toContain(run.exitZeroMessage);
  });

  test.each(["LOCK_WAIT_TIMEOUT", "CONNECTION_CLOSED", "Unhandled error", "timed out"] as const)(
    "fails a lock check on broken output %s",
    (broken) => {
      const run = runById("issue-locks");
      const errors = evaluateMutantOutput(run, {
        exitCode: 1,
        output: `${passingOutput(run)}\n${broken}`,
      });
      expect(errors.join("\n")).toContain("::error::");
      expect(errors.join("\n")).toContain(broken);
    },
  );

  test.each(BROKEN_CASES)("fails %s when a declared broken string is present", (_, run, broken) => {
    const errors = evaluateMutantOutput(run, {
      exitCode: 1,
      output: `${passingOutput(run)}\n${broken}`,
    });
    expect(errors.join("\n")).toContain("::error::");
    expect(errors.join("\n")).toContain(broken);
  });

  test.each([
    ["undo-action-lock", "drop-action-lock: the undo's action lock is left out"],
    ["admission", "drop-admission: the conversation's admission is left out"],
  ] as const)("fails %s when the preload mutant banner is missing", (id, banner) => {
    const run = runById(id);
    const output = passingOutput(run).replaceAll(banner, "");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("::error::missing required output");
  });

  test.each(REQUIRED_CASES)("fails %s when a required output is missing", (_, run, value) => {
    const output = passingOutput(run).replaceAll(value, "");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("::error::missing required output");
  });

  test.each(FORBIDDEN_CASES)("fails %s when forbidden output is present", (_, run, value) => {
    const errors = evaluateMutantOutput(run, {
      exitCode: 1,
      output: `${passingOutput(run)}\n${value}`,
    });
    expect(errors.join("\n")).toContain("::error::forbidden output present");
  });

  test.each(LABEL_CASES)("fails %s when its outcome label is missing", (_, run, label) => {
    const output = passingOutput(run)
      .split("\n")
      .filter((line) => line !== `LOCK_OUTCOME_MISMATCH(${label})`)
      .join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain(`::error::the ${label} test did not fail on its outcome`);
  });

  test.each(["assignment-fence", "calendar-ordered", "wiki-annotations"] as const)(
    "fails %s when a test outside its pattern fails",
    (id) => {
      const run = runById(id);
      const errors = evaluateMutantOutput(run, {
        exitCode: 1,
        output: `${passingOutput(run)}\n(fail) rogue test [1.2ms]`,
      });
      expect(errors.join("\n")).toContain("::error::a test outside the expected ones failed");
      expect(errors.join("\n")).toContain("rogue test");
    },
  );

  test.each(RUNS_WITH_COUNT)("passes %s with duplicated (fail) lines from the runner", (_, run) => {
    const errors = evaluateMutantOutput(run, {
      exitCode: 1,
      output: duplicateFailLines(passingOutput(run)),
    });
    expect(errors).toEqual([]);
  });

  test.each(RUNS_WITH_COUNT)("fails %s when an extra distinct test fails", (_, run) => {
    const rule = failedTestsOf(run);
    const errors = evaluateMutantOutput(run, {
      exitCode: 1,
      output: `${passingOutput(run)}\n(fail) ${rule.contains} extra [2.5ms]`,
    });
    expect(errors.join("\n")).toContain("::error::");
    expect(errors.join("\n")).toContain(`expected ${rule.count}`);
  });

  test("fails when fewer distinct tests fail than expected", () => {
    const run = runById("issue-locks");
    const lines = passingOutput(run).split("\n");
    const failIndex = lines.findIndex((line) => line.startsWith("(fail)"));
    lines.splice(failIndex, 1);
    const errors = evaluateMutantOutput(run, { exitCode: 1, output: lines.join("\n") });
    expect(errors.join("\n")).toContain("::error::6 distinct expected tests failed, expected 7");
  });
});

describe("bases links checks", () => {
  test("fails a failed test other than the expected label", () => {
    const run = runById("bases-links");
    const output = [
      "(fail) forced interleaving: links: a dependent row another transaction holds [1.2ms]",
      "Expected: false",
    ].join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("::error::a test outside the expected ones failed");
  });

  test("fails when more than one distinct test fails", () => {
    const run = runById("bases-links");
    const rule = failedTestsOf(run);
    const output = [
      `(fail) ${rule.contains} [1.2ms]`,
      `(fail) ${rule.contains} second [2.0ms]`,
      "Expected: false",
    ].join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("expected 1");
  });

  test("fails when no failed test is reported", () => {
    const run = runById("bases-links");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output: "Expected: false" });
    expect(errors.join("\n")).toContain("::error::no failed tests found");
  });
});

describe("runMutantCheck", () => {
  test("executes every run in the check and aggregates errors", async () => {
    const check = checkById("bases-locks");
    const outcome = await runMutantCheck(check, async (run) => {
      if (run.env.VANR_TEST_BASES_LOCKS === "own") {
        return { exitCode: 1, output: passingOutput(run) };
      }
      return { exitCode: 0, output: passingOutput(run) };
    });
    expect(outcome.runs).toHaveLength(2);
    expect(outcome.errors).toEqual(["::error::a bases lock test passed with its lock turned off"]);
  });

  test.each(["admission", "assignment-fence"] as const)(
    "passes %s with its expected failed output",
    async (id) => {
      const check = checkById(id);
      const outcome = await runMutantCheck(check, async (run) => ({
        exitCode: 1,
        output: passingOutput(run),
      }));
      expect(outcome.errors).toEqual([]);
    },
  );
});

describe("cli", () => {
  async function run(args: string[]) {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/run-mutant-check.ts`, ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out: `${out}${err}`, code };
  }

  test("exits 1 for an unknown check id", async () => {
    const { out, code } = await run(["does-not-exist"]);
    expect(code).toBe(1);
    expect(out).toContain("::error::unknown mutant check: does-not-exist");
  });

  test("exits 1 without a target", async () => {
    const { out, code } = await run([]);
    expect(code).toBe(1);
    expect(out).toContain("::error::usage:");
  });
});
