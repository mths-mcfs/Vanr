// Public entrypoint for Runner Local Code Mode (`code.mode`).
// Creates an ephemeral per-execution `scratchDir`, runs the isolated QuickJS WASM sandbox with
// FIFO-serialized Vanr workspace ops, guarantees cleanup of `scratchDir` and child PIDs on every exit,
// and masks all logs, results, and errors with `StreamMasker` BEFORE truncation.

import { chmodSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApprovalPolicyFrame,
  type CodeModeLogEntry,
  type CodeModeResult,
  MAX_CODE_MODE_LOGS,
  type NetworkPolicyFrame,
} from "@vanr/engine/runner-protocol";
import { inside, RunnerError, realExisting } from "../access";
import type { OpContext } from "../ops";
import { maskSecrets } from "../secrets";
import { forceRemoveTree } from "./fs-safe";
import { maskBoundedText, RunnerCodeHost } from "./ops";
import { CODE_MODE_CHILD_FLAG } from "./protocol";
import { RunnerCodeSandbox, type RunnerCodeSandboxOptions } from "./sandbox";

const RESULT_MAX_CHARS = 128 * 1024;
const OUTPUT_MAX_CHARS = 128 * 1024;
const ERROR_MAX_CHARS = 16 * 1024;

export interface CodeModeRunArgs {
  readonly code: string;
  readonly timeoutSeconds: number;
  readonly policy?: ApprovalPolicyFrame;
  readonly network?: NetworkPolicyFrame;
  readonly maxCalls?: number;
}

export interface CodeModeExtraOptions {
  readonly sandbox?: RunnerCodeSandboxOptions;
  readonly memoryBytes?: number;
  readonly maxReadSourceBytes?: number;
  readonly maxWalkEntries?: number;
}

function requireExistingRealDir(path: string, label: string): string {
  let canonical: string;
  try {
    canonical = realExisting(path);
    if (!statSync(canonical).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new RunnerError(
      "sandbox_not_ready",
      `Cannot isolate scratchDir: ${label} is missing or not a directory`,
    );
  }
  return canonical;
}

/**
 * Creates an isolated per-execution `scratchDir` strictly disjoint from verified existing
 * `runnerHome`, `agentRoot`, and every allowed workspace folder. Tries `tmpdir()` followed by
 * system temp fallbacks and fails closed if any required root is invalid or no isolated parent
 * outside those locations can be created.
 */
export function createIsolatedScratchDir(
  runnerHome: string,
  agentRoot: string,
  extraForbidden: readonly string[] = [],
  candidates: readonly string[] = [tmpdir(), "/tmp", "/var/tmp"],
): string {
  const forbidden = [
    requireExistingRealDir(runnerHome, "runnerHome"),
    requireExistingRealDir(agentRoot, "agentRoot"),
    ...extraForbidden.map((p) => requireExistingRealDir(p, "allowed workspace folder")),
  ];
  const overlapsForbidden = (dir: string) => forbidden.some((f) => inside(dir, f) || inside(f, dir));

  const seenParents = new Set<string>();
  for (const rawParent of candidates) {
    let parentReal: string;
    try {
      parentReal = realExisting(rawParent);
      if (!statSync(parentReal).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seenParents.has(parentReal)) continue;
    seenParents.add(parentReal);
    // Reject any candidate parent that already lies inside a forbidden root (e.g. TMPDIR inside agentRoot).
    if (forbidden.some((f) => inside(parentReal, f))) continue;

    let created: string;
    try {
      created = mkdtempSync(join(parentReal, "vanr-cm-"));
    } catch {
      continue;
    }
    try {
      chmodSync(created, 0o700);
    } catch {
      // best effort
    }
    let canonical: string;
    try {
      canonical = realExisting(created);
      if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
    } catch {
      forceRemoveTree(created);
      continue;
    }
    if (overlapsForbidden(canonical)) {
      forceRemoveTree(created);
      continue;
    }
    return canonical;
  }

  throw new RunnerError(
    "sandbox_not_ready",
    "Could not allocate an isolated scratchDir outside the workspace and runner home",
  );
}

export async function runCodeMode(
  ctx: OpContext,
  args: CodeModeRunArgs,
  masks: () => [string, string][],
  extra: CodeModeExtraOptions = {},
): Promise<CodeModeResult> {
  ctx.access.requireTool("commands");
  if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");

  const startedAt = Date.now();
  const timeoutMs = Math.max(100, args.timeoutSeconds * 1000);
  const deadlineMs = startedAt + timeoutMs;

  // Keep per-run scratchDir strictly outside agentRoot, allowed folders, and runnerHome.
  const agentRoot = ctx.access.agentRoot(ctx.agent);
  const scratchDir = createIsolatedScratchDir(
    ctx.policy.runnerHome,
    agentRoot,
    ctx.access.foldersFor(ctx.agent),
  );

  const readAgentMasks = async (): Promise<[string, string][]> =>
    ctx.agent ? await ctx.secrets.masks(ctx.agent).catch(() => [] as [string, string][]) : [];
  let cachedAgentMasks = await readAgentMasks();
  const combinedMasks = (): [string, string][] => {
    const global = masks();
    return cachedAgentMasks.length ? [...cachedAgentMasks, ...global] : global;
  };

  const host = new RunnerCodeHost({
    ctx,
    policy: args.policy,
    network: args.network,
    scratchDir,
    deadlineMs,
    masks: combinedMasks,
    maxReadSourceBytes: extra.maxReadSourceBytes,
    maxWalkEntries: extra.maxWalkEntries,
  });

  const maxLogEntries = Math.min(MAX_CODE_MODE_LOGS, extra.sandbox?.maxLogEntries ?? MAX_CODE_MODE_LOGS);
  const logs: CodeModeLogEntry[] = [];
  let logsCapped = false;
  const maskAll = (text: string) => maskSecrets(text, combinedMasks()).replaceAll("\0", "\\u0000");

  const sandbox = new RunnerCodeSandbox({ ...extra.sandbox, maxLogEntries });

  try {
    const run = await sandbox.run(args.code, {
      timeoutMs,
      memoryBytes: extra.memoryBytes,
      maxCalls: args.maxCalls,
      scratchDir,
      cwd: scratchDir,
      signal: ctx.signal,
      mask: maskAll,
      onCall: (tool, toolArgs, callSignal) => host.dispatch(tool, toolArgs, callSignal),
      onLog: (level, text) => {
        if (logs.length < maxLogEntries) {
          logs.push({ level, text });
          return;
        }
        // Preserve the truncation marker within the wire entry cap without exceeding `maxLogEntries`.
        logsCapped = true;
        if (maxLogEntries > 0) {
          logs[maxLogEntries - 1] = { level: "warn", text };
        }
      },
    });

    if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");

    cachedAgentMasks = await readAgentMasks();
    const currentMasks = combinedMasks();
    const rawOutput = logs.map((l) => (l.level === "log" ? l.text : `[${l.level}] ${l.text}`)).join("\n");
    const maskedOutput = maskBoundedText(rawOutput, currentMasks, OUTPUT_MAX_CHARS);
    const maskedLogs: CodeModeLogEntry[] = logs.slice(0, MAX_CODE_MODE_LOGS).map((l) => ({
      level: l.level,
      text: maskBoundedText(l.text, currentMasks, OUTPUT_MAX_CHARS).text,
    }));

    let kind: CodeModeResult["kind"] = "ok";
    let result: string | null = null;
    let error: string | null = null;
    let truncated = run.truncated || logsCapped || maskedOutput.cut;

    if (run.outcome.ok) {
      const rawJson = JSON.stringify(run.outcome.value, null, 2) ?? "null";
      const maskedResult = maskBoundedText(rawJson, currentMasks, RESULT_MAX_CHARS);
      result = maskedResult.text;
      truncated = truncated || maskedResult.cut;
    } else {
      kind = run.outcome.kind;
      const rawErr = [
        `${run.outcome.error.name}: ${run.outcome.error.message}`,
        run.outcome.error.stack ?? "",
      ]
        .filter(Boolean)
        .join("\n");
      const maskedErr = maskBoundedText(rawErr, currentMasks, ERROR_MAX_CHARS);
      error = maskedErr.text;
      truncated = truncated || maskedErr.cut;
    }

    return {
      kind,
      result,
      error,
      output: maskedOutput.text,
      logs: maskedLogs,
      calls: run.calls,
      readExternal: host.readExternal,
      mutated: host.mutated,
      bashRan: host.bashRan,
      blocked: host.blocked(),
      mutations: host.mutationSummary(),
      truncated,
      timedOut: kind === "timeout",
      durationMs: Date.now() - startedAt,
    };
  } finally {
    // Always remove ephemeral scratchDir AFTER sandbox child PID and all in-flight host ops have settled.
    forceRemoveTree(scratchDir);
  }
}

export { FileJournal } from "./journal";
export { cutUtf8Bytes, maskBoundedText, RunnerCodeHost } from "./ops";
export { compileGlob, compileSafeRegex, compileSafeRegexMatcher } from "./safe-match";
export {
  childArgv,
  childEntryPath,
  childEnv,
  RunnerCodeSandbox,
  type RunnerCodeSandboxOptions,
} from "./sandbox";
export { CODE_MODE_CHILD_FLAG };
