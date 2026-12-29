import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FailedTestNormalization, MUTANT_CHECKS, type MutantCheck, type MutantRun } from "./mutants.ts";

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

export interface CliOptions {
  execute?: RunExecutor;
  checks?: readonly MutantCheck[];
  write?: (text: string) => void;
}

const ROOT = resolve(import.meta.dir, "../..");

export function distinctFailedTests(
  output: string,
  normalization: FailedTestNormalization = "strip-timing",
): string[] {
  const names = new Set<string>();
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("(fail)")) continue;
    if (normalization === "raw") {
      names.add(line);
      continue;
    }
    let name = line.replace(/^\(fail\)\s?/, "");
    if (normalization === "strip-timing") {
      name = name.replace(/ \[[0-9.]+m?s\]$/, "");
    } else {
      name = name.replace(/ \[[0-9.]*ms\]$/, "");
    }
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
    const failed = distinctFailedTests(output, run.failedTests.normalization);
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

export async function runCommandMerged(
  command: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
): Promise<CommandResult> {
  const dir = mkdtempSync(join(tmpdir(), "vanr-mutant-"));
  const logPath = join(dir, "output.log");
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "w");
    const proc = Bun.spawn(command, {
      cwd: options.cwd,
      env: options.env,
      stdout: fd,
      stderr: fd,
    });
    const exitCode = await proc.exited;
    closeSync(fd);
    fd = undefined;
    return { output: readFileSync(logPath, "utf8"), exitCode };
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function executeRun(run: MutantRun): Promise<CommandResult> {
  const command = ["bun", "test"];
  if (run.preload) command.push("--preload", run.preload);
  command.push(run.file, "--test-name-pattern", run.pattern);
  return runCommandMerged(command, {
    cwd: ROOT,
    env: { ...process.env, ...run.env },
  });
}

export async function runMutantCheck(
  check: MutantCheck,
  execute: RunExecutor = executeRun,
): Promise<MutantCheckOutcome> {
  const runs: MutantRunOutcome[] = [];
  for (const run of check.runs) {
    const result = await execute(run);
    const errors = evaluateMutantOutput(run, result);
    runs.push({ run, result, errors });
    if (check.failFast && errors.length > 0) break;
  }
  return { check, runs, errors: runs.flatMap((run) => run.errors) };
}

function printOutcome(outcome: MutantCheckOutcome, write: (text: string) => void): void {
  write(`::group::${outcome.check.name}\n`);
  for (const run of outcome.runs) {
    if (run.result.output.length === 0) continue;
    write(run.result.output.endsWith("\n") ? run.result.output : `${run.result.output}\n`);
  }
  write("::endgroup::\n");
  for (const error of outcome.errors) write(`${error}\n`);
}

export async function runCli(args: string[], options: CliOptions = {}): Promise<number> {
  const execute = options.execute ?? executeRun;
  const checks = options.checks ?? MUTANT_CHECKS;
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const target = args[0];
  if (!target) {
    write("::error::usage: run-mutant-check.ts <id>|--all\n");
    return 1;
  }
  if (target === "--all") {
    for (const check of checks) {
      const outcome = await runMutantCheck(check, execute);
      printOutcome(outcome, write);
      if (outcome.errors.length > 0) return 1;
    }
    return 0;
  }
  const check = checks.find((candidate) => candidate.id === target);
  if (!check) {
    write(`::error::unknown mutant check: ${target}\n`);
    return 1;
  }
  const outcome = await runMutantCheck(check, execute);
  printOutcome(outcome, write);
  return outcome.errors.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
