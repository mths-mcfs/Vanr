import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type FailedTestsRule, MUTANT_CHECKS, type MutantCheck, type MutantRun } from "./mutants.ts";
import {
  distinctFailedTests,
  evaluateMutantOutput,
  runCli,
  runCommandMerged,
  runMutantCheck,
} from "./run-mutant-check.ts";

const ROOT = resolve(import.meta.dir, "../..");

const EXPECTED_CHECK_IDS = [
  "concurrency",
  "outbox-claim",
  "runner-locks",
  "issue-locks",
  "owner-locks",
  "undo-locks",
  "undo-action-lock",
  "calendar-forced",
  "calendar-ordered",
  "debate-locks",
  "routine-fire",
  "connector-locks",
  "storage-race",
  "bases-locks",
  "bases-links",
  "wiki-race",
  "wiki-for-update",
  "wiki-member-unlocked",
  "wiki-annotations",
  "wiki-no-snapshot",
  "assignment-answers",
  "assignment-work",
  "assignment-fence",
  "admission",
  "sector-budget",
  "domain-events",
  "process-runs",
  "routine-process",
  "decisions",
  "joined-locks",
  "desk-delivery-fence",
  "desk-turn-claim-fence",
  "desk-health-probe-lock",
  "desk-health-invariants",
] as const;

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

function duplicateFailLines(output: string, differentTiming: boolean): string {
  return output
    .split("\n")
    .flatMap((line) =>
      line.startsWith("(fail)")
        ? [line, differentTiming ? line.replace(/\[[0-9.]+m?s\]/, "[7.5ms]") : line]
        : [line],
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
  test("pins the complete ordered inventory of 34 checks and 38 runs", () => {
    const ids = MUTANT_CHECKS.map((check) => check.id);
    expect(ids).toEqual([...EXPECTED_CHECK_IDS]);
    expect(new Set(ids).size).toBe(34);
    expect(ALL_RUNS).toHaveLength(38);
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

  test("pins exceptional rule declarations independently of generated fixtures", () => {
    expect(runById("outbox-claim").failedTests).toEqual({
      contains: "forced",
      count: 1,
      normalization: "raw",
    });

    expect(runById("undo-action-lock")).toMatchObject({
      preload: "./apps/server/test/drop-action-lock.ts",
      requiredOutput: ["drop-action-lock: the undo's action lock is left out"],
      labels: ["undo-twice"],
    });

    expect(runById("calendar-ordered")).toMatchObject({
      pattern: "ordered",
      env: { VANR_TEST_DROP_ORDERED_LOCKS: "1" },
      labels: ["calendar-family-order"],
      failedTests: { contains: "ordered", count: 1 },
    });

    expect(runById("storage-race")).toMatchObject({
      env: { VANR_TEST_STORAGE_UNLOCKED: "1" },
      requiredOutput: ['Received: "accepted"'],
    });

    expect(checkById("bases-locks").failFast).toBeUndefined();
    expect(checkById("bases-locks").runs.map((run) => run.env.VANR_TEST_BASES_LOCKS)).toEqual([
      "own",
      "none",
    ]);
    expect(runById("bases-locks", 0).requiredOutput).toEqual([
      'Expected to not contain: "base.busy"',
      " 2 fail",
    ]);
    expect(runById("bases-locks", 1).requiredOutput).toEqual([
      'Expected: "base.too_many_views"',
      'Expected: "base.last_view"',
      "Expected: 4",
      " 3 fail",
    ]);

    expect(checkById("bases-links").failFast).toBe(true);
    expect(checkById("bases-links").runs.map((run) => run.env.VANR_TEST_BASES_LINKS)).toEqual([
      "late",
      "wait",
    ]);
    expect(runById("bases-links", 0)).toMatchObject({
      failedTests: { contains: "forced interleaving: links: a source another write holds", count: 1 },
      requiredOutput: ["Expected: false"],
    });
    expect(runById("bases-links", 1)).toMatchObject({
      failedTests: {
        contains: "forced interleaving: links: a dependent row another transaction holds",
        count: 1,
      },
      requiredOutput: ["Expected: false"],
    });

    expect(runById("wiki-race")).toMatchObject({
      forbiddenOutput: ["Unhandled error"],
      requiredOutput: ['"save 200"', '"move 200"', '"trash 200"'],
    });
    expect(runById("wiki-for-update")).toMatchObject({
      requiredOutput: ['"409 wiki.busy"'],
    });
    expect(runById("wiki-member-unlocked")).toMatchObject({
      requiredOutput: ['"the removal ended before the attachment"'],
    });
    expect(runById("wiki-annotations")).toMatchObject({
      forbiddenOutput: ["Unhandled error"],
      requiredOutput: ['"decide": "500 internal,200"'],
      failedTests: { contains: "forced", count: 1, normalization: "strip-ms" },
    });
    expect(runById("wiki-no-snapshot")).toMatchObject({
      forbiddenOutput: ["Unhandled error"],
      requiredOutput: [
        '"leaked": "SECRET AFTER in the page read"',
        '"leaked": "SECRET AFTER in the version read"',
        '"leaked": "SECRET AFTER in the annotations read"',
        '"leaked": "SECRET AFTER in the panel read"',
      ],
      failedTests: { contains: "forced", count: 4, normalization: "strip-ms" },
    });

    expect(runById("assignment-fence")).toMatchObject({
      env: { VANR_TEST_DROP_LOCKS: "1" },
      broken: ["CONNECTION_CLOSED", "Unhandled error", "timed out"],
      labels: ["run-fence"],
      failedTests: { contains: "forced" },
    });
    expect(runById("assignment-fence").env.VANR_TEST_POSTGRES_URL).toBeUndefined();

    expect(runById("admission")).toMatchObject({
      preload: "./apps/server/test/drop-admission.ts",
      env: {},
      broken: ["CONNECTION_CLOSED", "Unhandled error", "timed out"],
      requiredOutput: ["drop-admission: the conversation's admission is left out"],
      labels: ["admission", "readmit"],
      failedTests: { contains: "forced", count: 2 },
    });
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

  test("preserves raw lines in raw normalization mode", () => {
    const output = [
      "(fail) forced claim [1ms]",
      "(fail) forced claim [1ms]",
      "(fail) forced claim [2ms]",
    ].join("\n");
    expect(distinctFailedTests(output, "raw")).toEqual([
      "(fail) forced claim [1ms]",
      "(fail) forced claim [2ms]",
    ]);
  });

  test("strips only millisecond timings in strip-ms normalization mode", () => {
    const output = [
      "(fail) forced wiki [1.2ms]",
      "(fail) forced wiki [4.5ms]",
      "(fail) forced wiki [2s]",
    ].join("\n");
    expect(distinctFailedTests(output, "strip-ms")).toEqual(["forced wiki", "forced wiki [2s]"]);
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
      output: duplicateFailLines(passingOutput(run), run.failedTests?.normalization !== "raw"),
    });
    expect(errors).toEqual([]);
  });

  test("fails outbox-claim when two distinct timing lines appear for the same test", () => {
    const run = runById("outbox-claim");
    const output = [
      "LOCK_OUTCOME_MISMATCH(outbox)",
      "(fail) forced claim [1ms]",
      "(fail) forced claim [2ms]",
    ].join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("::error::2 distinct expected tests failed, expected 1");
  });

  test("fails wiki-annotations when millisecond and second timing lines both appear", () => {
    const run = runById("wiki-annotations");
    const output = [
      '"decide": "500 internal,200"',
      "(fail) forced decision [1.2ms]",
      "(fail) forced decision [2s]",
    ].join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain("::error::2 distinct expected tests failed, expected 1");
  });

  test("fails wiki-race when trash 200 is omitted from output", () => {
    const run = runById("wiki-race");
    const output = ['"save 200"', '"move 200"'].join("\n");
    const errors = evaluateMutantOutput(run, { exitCode: 1, output });
    expect(errors.join("\n")).toContain('::error::missing required output: "trash 200"');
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

describe("runCommandMerged", () => {
  test("preserves write order across stdout and stderr so outsider failures stay line-anchored", async () => {
    const script = [
      'process.stderr.write("(fail) rogue test [1.2ms]\\n");',
      'process.stderr.write("LOCK_OUTCOME_MISMATCH(run-fence)\\n");',
      'process.stderr.write("(fail) forced fence [1.2ms]\\n");',
      'process.stdout.write("progress");',
      "process.exit(1);",
    ].join(" ");
    const result = await runCommandMerged([process.execPath, "-e", script], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toStartWith("(fail) rogue test [1.2ms]\n");
    expect(result.output).toEndWith("progress");
    const errors = evaluateMutantOutput(runById("assignment-fence"), result);
    expect(errors.join("\n")).toContain("::error::a test outside the expected ones failed");
    expect(errors.join("\n")).toContain("rogue test");
  });
});

describe("runMutantCheck", () => {
  test("executes both runs in bases-locks and aggregates errors", async () => {
    const check = checkById("bases-locks");
    const seenModes: Array<string | undefined> = [];
    const outcome = await runMutantCheck(check, async (run) => {
      seenModes.push(run.env.VANR_TEST_BASES_LOCKS);
      if (run.env.VANR_TEST_BASES_LOCKS === "own") {
        return { exitCode: 0, output: passingOutput(run) };
      }
      return { exitCode: 1, output: passingOutput(run) };
    });
    expect(seenModes).toEqual(["own", "none"]);
    expect(outcome.runs).toHaveLength(2);
    expect(outcome.errors).toEqual(["::error::a bases lock test passed with its lock turned off"]);
  });

  test("stops bases-links immediately when late fails without running wait", async () => {
    const check = checkById("bases-links");
    const seenModes: Array<string | undefined> = [];
    const outcome = await runMutantCheck(check, async (run) => {
      seenModes.push(run.env.VANR_TEST_BASES_LINKS);
      return { exitCode: 0, output: passingOutput(run) };
    });
    expect(seenModes).toEqual(["late"]);
    expect(outcome.runs).toHaveLength(1);
    expect(outcome.errors).toEqual(["::error::the bases links tests passed with VANR_TEST_BASES_LINKS=late"]);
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

describe("runCli", () => {
  test("runs all 38 invocations for --all and prints group headers on success", async () => {
    const executed: MutantRun[] = [];
    const chunks: string[] = [];
    const code = await runCli(["--all"], {
      execute: async (run) => {
        executed.push(run);
        return { exitCode: 1, output: passingOutput(run) };
      },
      write: (text) => chunks.push(text),
    });
    expect(code).toBe(0);
    expect(executed).toHaveLength(38);
    const out = chunks.join("");
    for (const check of MUTANT_CHECKS) {
      expect(out).toContain(`::group::${check.name}\n`);
    }
  });

  test("stops --all on the first failing check and exits 1", async () => {
    const executed: MutantRun[] = [];
    const chunks: string[] = [];
    const code = await runCli(["--all"], {
      execute: async (run) => {
        executed.push(run);
        return { exitCode: 0, output: passingOutput(run) };
      },
      write: (text) => chunks.push(text),
    });
    expect(code).toBe(1);
    expect(executed).toHaveLength(1);
    expect(chunks.join("")).toContain(`::error::${runById("concurrency").exitZeroMessage}`);
  });

  test("propagates errors from both multi-run checks in --all", async () => {
    const locksSeen: Array<string | undefined> = [];
    const locksChunks: string[] = [];
    const locksCode = await runCli(["--all"], {
      execute: async (run) => {
        if (run.env.VANR_TEST_BASES_LOCKS) {
          locksSeen.push(run.env.VANR_TEST_BASES_LOCKS);
          return {
            exitCode: run.env.VANR_TEST_BASES_LOCKS === "none" ? 0 : 1,
            output: passingOutput(run),
          };
        }
        return { exitCode: 1, output: passingOutput(run) };
      },
      write: (text) => locksChunks.push(text),
    });
    expect(locksCode).toBe(1);
    expect(locksSeen).toEqual(["own", "none"]);
    expect(locksChunks.join("")).toContain("::error::a bases lock test passed with its lock turned off");

    const linksSeen: Array<string | undefined> = [];
    const linksChunks: string[] = [];
    const linksCode = await runCli(["--all"], {
      execute: async (run) => {
        if (run.env.VANR_TEST_BASES_LINKS) {
          linksSeen.push(run.env.VANR_TEST_BASES_LINKS);
          return { exitCode: 0, output: passingOutput(run) };
        }
        return { exitCode: 1, output: passingOutput(run) };
      },
      write: (text) => linksChunks.push(text),
    });
    expect(linksCode).toBe(1);
    expect(linksSeen).toEqual(["late"]);
    expect(linksChunks.join("")).toContain(
      "::error::the bases links tests passed with VANR_TEST_BASES_LINKS=late",
    );
  });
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
