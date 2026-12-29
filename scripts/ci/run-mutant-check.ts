import { resolve } from "node:path";
import { MUTANT_CHECKS, type MutantCheck, type MutantRun } from "./mutants.ts";

export interface CommandResult {
  output: string;
  exitCode: number;
}

export type RunExecutor = (run: MutantRun) => Promise<CommandResult>;

export interface MutantRunOutcome {
  run: MutantRun;
  result: CommandResult;
  errors: string[];
}

export interface MutantCheckOutcome {
  check: MutantCheck;
  runs: MutantRunOutcome[];
  errors: string[];
}

const ROOT = resolve(import.meta.dir, "../..");

export function distinctFailedTests(output: string): string[] {
  const names = new Set<string>();
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("(fail)")) continue;
    const name = line.replace(/^\(fail\)\s?/, "").replace(/ \[[0-9.]+m?s\]$/, "");
    if (name.length > 0) names.add(name);
  }
  return [...names].sort();
}

export function evaluateMutantOutput(run: MutantRun, result: CommandResult): string[] {
  const errors: string[] = [];
  const { output, exitCode } = result;

  if (exitCode === 0) errors.push(`::error::${run.exitZeroMessage}`);

  for (const expected of run.requiredOutput ?? []) {
    if (!output.includes(expected)) {
      errors.push(`::error::missing required output: ${expected}`);
    }
  }

  for (const forbidden of run.forbiddenOutput ?? []) {
    if (output.includes(forbidden)) {
      errors.push(`::error::forbidden output present: ${forbidden}`);
    }
  }

  for (const broken of run.broken ?? []) {
    if (output.includes(broken)) {
      errors.push(`::error::test broke (${broken}) instead of failing on its outcome`);
    }
  }

  for (const label of run.labels ?? []) {
    if (!output.includes(`LOCK_OUTCOME_MISMATCH(${label})`)) {
      errors.push(`::error::the ${label} test did not fail on its outcome`);
    }
  }

  if (run.failedTests) {
    const failed = distinctFailedTests(output);
    const { contains, count } = run.failedTests;
    if (failed.length === 0) {
      errors.push("::error::no failed tests found");
    }
    const outsiders = failed.filter((name) => !name.includes(contains));
    if (outsiders.length > 0) {
      errors.push(`::error::a test outside the expected ones failed: ${outsiders.join(", ")}`);
    }
    if (count !== undefined && failed.length !== count) {
      errors.push(
        `::error::${failed.length} distinct expected tests failed, expected ${count}: ${failed.join(", ")}`,
      );
    }
  }

  return errors;
}

async function executeRun(run: MutantRun): Promise<CommandResult> {
  const command = ["bun", "test"];
  if (run.preload) command.push("--preload", run.preload);
  command.push(run.file, "--test-name-pattern", run.pattern);
  const proc = Bun.spawn(command, {
    cwd: ROOT,
    env: { ...process.env, ...run.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { output: `${stdout}${stderr}`, exitCode };
}

export async function runMutantCheck(
  check: MutantCheck,
  execute: RunExecutor = executeRun,
): Promise<MutantCheckOutcome> {
  const runs: MutantRunOutcome[] = [];
  for (const run of check.runs) {
    const result = await execute(run);
    runs.push({ run, result, errors: evaluateMutantOutput(run, result) });
  }
  return { check, runs, errors: runs.flatMap((run) => run.errors) };
}

function printOutcome(outcome: MutantCheckOutcome): void {
  for (const run of outcome.runs) {
    if (run.result.output.length === 0) continue;
    process.stdout.write(run.result.output.endsWith("\n") ? run.result.output : `${run.result.output}\n`);
  }
  for (const error of outcome.errors) console.log(error);
}

async function main(args: string[]): Promise<number> {
  const target = args[0];
  if (!target) {
    console.log("::error::usage: run-mutant-check.ts <id>|--all");
    return 1;
  }
  if (target === "--all") {
    for (const check of MUTANT_CHECKS) {
      const outcome = await runMutantCheck(check);
      printOutcome(outcome);
      if (outcome.errors.length > 0) return 1;
    }
    return 0;
  }
  const check = MUTANT_CHECKS.find((candidate) => candidate.id === target);
  if (!check) {
    console.log(`::error::unknown mutant check: ${target}`);
    return 1;
  }
  const outcome = await runMutantCheck(check);
  printOutcome(outcome);
  return outcome.errors.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
