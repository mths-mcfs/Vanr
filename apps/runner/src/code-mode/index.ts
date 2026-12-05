// Public entrypoint for Runner Local Code Mode (`code.mode`).
// Creates an ephemeral per-execution `scratchDir`, runs the isolated QuickJS WASM sandbox with
// FIFO-serialized Vanr workspace ops, guarantees cleanup of `scratchDir` and child PIDs on every exit,
// and masks all logs, results, and errors with `StreamMasker` BEFORE truncation.

import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ApprovalPolicyFrame,
  CodeModeLogEntry,
  CodeModeResult,
  NetworkPolicyFrame,
} from "@vanr/engine/runner-protocol";
import { RunnerError } from "../access";
import type { OpContext } from "../ops";
import { maskSecrets } from "../secrets";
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

  const root = ctx.access.agentRoot(ctx.agent);
  const tmpBase = join(root, ".tmp");
  mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
  const scratchDir = join(tmpBase, `cm-${randomBytes(8).toString("hex")}`);
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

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
  });

  const logs: CodeModeLogEntry[] = [];
  const maskAll = (text: string) => maskSecrets(text, combinedMasks()).replaceAll("\0", "\\u0000");

  const sandbox = new RunnerCodeSandbox(extra.sandbox);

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
        logs.push({ level, text });
      },
    });

    if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");

    cachedAgentMasks = await readAgentMasks();
    const currentMasks = combinedMasks();
    const rawOutput = logs.map((l) => (l.level === "log" ? l.text : `[${l.level}] ${l.text}`)).join("\n");
    const maskedOutput = maskBoundedText(rawOutput, currentMasks, OUTPUT_MAX_CHARS);
    const maskedLogs: CodeModeLogEntry[] = logs.map((l) => ({
      level: l.level,
      text: maskBoundedText(l.text, currentMasks, OUTPUT_MAX_CHARS).text,
    }));

    let kind: CodeModeResult["kind"] = "ok";
    let result: string | null = null;
    let error: string | null = null;
    let truncated = run.truncated || maskedOutput.cut;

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
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export { FileJournal } from "./journal";
export { compileGlob, maskBoundedText, RunnerCodeHost } from "./ops";
export {
  childArgv,
  childEntryPath,
  childEnv,
  RunnerCodeSandbox,
  type RunnerCodeSandboxOptions,
} from "./sandbox";
export { CODE_MODE_CHILD_FLAG };
