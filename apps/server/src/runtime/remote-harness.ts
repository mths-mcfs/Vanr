import type { InferenceFailureClass, MessageMeta } from "@vanr/contract";
import { HARNESS_PROMPT_MAX, HARNESS_SYSTEM_MAX, type HarnessTurnResult } from "@vanr/core/runner-protocol";
import { COMPUTER_TOOL, COMPUTER_TOOLSET } from "@vanr/engine/models/computer";
import type {
  ModelEvent,
  ModelMessage,
  ModelProvider,
  ModelRequest,
  ToolSpec,
} from "@vanr/engine/models/types";
import { z } from "zod";
import type { AppDeps } from "../context";
import { RunnerCallError } from "../runners/hub";
import { networkPolicyFor } from "../runners/network";
import {
  EXECUTOR_NAME,
  EXECUTOR_SPECS,
  type Executor,
  type RunHarness,
  type UnavailableCode,
} from "../runners/plans";
import type { AuthorizedSectorScope } from "../runners/sector-scope";

const HARNESS_TURN_SECONDS = 6 * 3600;

const PRINCIPAL_BLOCKED_RUNNER_TOOLS: ReadonlySet<string> = new Set([
  "execute_code",
  "code_eval",
  "runner_code_mode",
  "read_file",
  "write_file",
  "list_files",
  "export_file",
  "import_file",
  "environment_status",
  "environment_start",
  "environment_stop",
  "request_secret",
  COMPUTER_TOOL,
]);

export function isPrincipalBlockedRunnerTool(name: string, builtin?: ToolSpec["builtin"]): boolean {
  return (
    builtin === COMPUTER_TOOLSET ||
    PRINCIPAL_BLOCKED_RUNNER_TOOLS.has(name) ||
    name.startsWith("browser_") ||
    name.startsWith("runner_")
  );
}

export function stripRunnerToolsForPrincipal(tools: readonly ToolSpec[]): ToolSpec[] {
  return tools.filter((tool) => !isPrincipalBlockedRunnerTool(tool.name, tool.builtin));
}

export function classifyHarnessFailure(code: UnavailableCode, reached: boolean): InferenceFailureClass {
  if (reached) return "unknown";
  switch (code) {
    case "offline":
    case "paused":
    case "no_slot":
    case "no_environment":
    case "runner_old":
    case "not_installed":
      return "not_started";
    case "tool_off":
    case "plan_limit":
    case "not_logged_in":
    case "personal_plan":
      return "refused";
    default:
      return "unknown";
  }
}

export class HarnessError extends Error {
  readonly reached: boolean;
  readonly failureClass: InferenceFailureClass;
  constructor(
    readonly code: UnavailableCode,
    message: string,
    readonly executor: Executor,
    readonly runnerId: string | null,
    opts?: { reached?: boolean; failureClass?: InferenceFailureClass },
  ) {
    super(message);
    this.name = "HarnessError";
    this.reached = opts?.reached ?? opts?.failureClass === "unknown";
    this.failureClass = opts?.failureClass ?? classifyHarnessFailure(code, this.reached);
  }
}

export type ToolInvoker = (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>;

const TRANSCRIPT_HEAD = "The conversation so far, oldest first:";
const TRANSCRIPT_TAIL =
  "Reply to the latest message(s) as yourself. Your reply is posted to the conversation as is. " +
  "Use your tools when they help. If there is nothing useful to add, reply with nothing.";

export function transcript(messages: ModelMessage[], max = HARNESS_PROMPT_MAX): string {
  const blocks = messages.map((m) => {
    const text = m.content
      .map((c) =>
        c.type === "text"
          ? c.text
          : c.type === "tool_use"
            ? `[you called ${c.name}]`
            : c.type === "search_result"
              ? `[source ${c.source}] ${c.title}\n${c.texts.join("\n")}`
              : c.type === "image"
                ? "[image]"
                : `[tool result${c.isError ? ", error" : ""}] ${c.content}`,
      )
      .filter(Boolean)
      .join("\n");
    return m.role === "assistant" ? `You: ${text}` : text;
  });
  let room = max - TRANSCRIPT_HEAD.length - TRANSCRIPT_TAIL.length - 200;
  const kept: string[] = [];
  for (let i = blocks.length - 1; i >= 0 && room > 0; i--) {
    const block = blocks[i] ?? "";
    const piece = block.length + 2 <= room ? block : `[...]${block.slice(block.length - (room - 7))}`;
    kept.unshift(piece);
    room -= piece.length + 2;
  }
  const left = blocks.length - kept.length;
  return [
    TRANSCRIPT_HEAD,
    ...(left > 0 ? [`(${left} older message${left === 1 ? "" : "s"} left out)`] : []),
    kept.join("\n\n"),
    TRANSCRIPT_TAIL,
  ].join("\n\n");
}

const CODE_FROM_RUNNER: Partial<Record<string, UnavailableCode>> = {
  offline: "offline",
  paused: "paused",
  no_slot: "no_slot",
  not_allowed: "tool_off",
  not_logged_in: "not_logged_in",
  plan_limit: "plan_limit",
  unsupported: "runner_old",
};

function harnessError(err: unknown, executor: Executor, runnerId: string, started = false): unknown {
  if (!(err instanceof RunnerCallError) || err.code === "canceled") return err;
  const code = CODE_FROM_RUNNER[err.code] ?? "harness_failed";
  const reached = err.reached || started;
  return new HarnessError(code, err.message, executor, runnerId, {
    reached,
    failureClass: classifyHarnessFailure(code, reached),
  });
}

const tokens = z.number().int().nonnegative();
const turnResult = z.object({
  text: z.string(),
  usage: z.object({ inputTokens: tokens, outputTokens: tokens, cachedTokens: tokens }),
  model: z.string().nullable(),
}) satisfies z.ZodType<HarnessTurnResult>;

/** Single-shot runner turn; aborts drop late answers even on simultaneous arrival. */
export function remoteProvider(
  deps: AppDeps,
  input: {
    runId: string;
    agent: { id: string; handle: string } | null;
    sectorId: string | null;
    sector?: AuthorizedSectorScope;
    harness: Extract<RunHarness, { kind: "remote" }>;
    invoke: ToolInvoker;
    inferenceOnly?: boolean;
    beforeSend?: () => Promise<void>;
  },
): ModelProvider {
  const { harness } = input;
  const inferenceOnly = input.inferenceOnly === true || input.agent === null;
  return {
    kind: "anthropic",
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const queue: ModelEvent[] = [];
      let wake: (() => void) | null = null;
      let started = false;
      const end: { finished: boolean; result: HarnessTurnResult | null; failure: unknown } = {
        finished: false,
        result: null,
        failure: null,
      };
      const push = (event: ModelEvent) => {
        queue.push(event);
        wake?.();
      };
      const canceled = () => new RunnerCallError("canceled", "Canceled before the turn ended");
      if (req.signal.aborted) throw canceled();
      const requiredFeature = EXECUTOR_SPECS[harness.executor].requiresFeature;
      if (
        requiredFeature &&
        deps.runners.isOnline(harness.runner.id) &&
        !deps.runners.has(harness.runner.id, requiredFeature)
      ) {
        throw new HarnessError(
          "runner_old",
          `${EXECUTOR_NAME[harness.executor]} requires a newer runner (${requiredFeature})`,
          harness.executor,
          harness.runner.id,
          { reached: false, failureClass: "not_started" },
        );
      }
      if (!input.agent && !input.sector) {
        throw new HarnessError(
          "tool_off",
          "Sector harness calls require an authorized sector scope",
          harness.executor,
          harness.runner.id,
          { reached: false, failureClass: "refused" },
        );
      }
      const authorized = input.agent
        ? deps.runners.authorization(harness.runner.id, input.agent.id)
        : deps.runners.authorization(harness.runner.id);
      const network =
        inferenceOnly || !input.agent
          ? { mode: "off" as const, domains: [] }
          : await networkPolicyFor(deps, {
              workspaceId: harness.runner.workspaceId,
              agentId: input.agent.id,
              sectorId: input.sectorId,
            });
      const tools = inferenceOnly ? stripRunnerToolsForPrincipal(req.tools) : req.tools;
      void deps.runners
        .call<"harness.turn", unknown>(
          harness.runner.id,
          "harness.turn",
          {
            runId: input.runId,
            executor: harness.executor,
            ...(harness.model ? { model: harness.model } : {}),
            system: req.system.slice(0, HARNESS_SYSTEM_MAX),
            prompt: transcript(req.messages),
            tools,
            timeoutSeconds: HARNESS_TURN_SECONDS,
            network,
          },
          {
            agent: input.agent,
            ...(input.sector ? { sector: input.sector } : {}),
            timeoutMs: HARNESS_TURN_SECONDS * 1000 + 60_000,
            signal: req.signal,
            authorized,
            ...(input.beforeSend ? { beforeSend: input.beforeSend } : {}),
            onHarnessEvent: (event) => {
              started = true;
              push({ type: "text", text: event.text });
            },
            onHarnessTool: async (name, toolInput) => {
              started = true;
              if (inferenceOnly && isPrincipalBlockedRunnerTool(name)) {
                return { content: "Runner tools are disabled in inference-only mode", isError: true };
              }
              return input.invoke(name, toolInput);
            },
          },
        )
        .then(
          (data) => {
            const parsed = turnResult.safeParse(data);
            if (parsed.success) end.result = parsed.data;
            else
              end.failure = new HarnessError(
                "harness_failed",
                "The runner answered the turn in a shape it doesn't have",
                harness.executor,
                harness.runner.id,
                { reached: true, failureClass: "unknown" },
              );
          },
          (err) => {
            end.failure = harnessError(err, harness.executor, harness.runner.id, started);
          },
        )
        .finally(() => {
          end.finished = true;
          wake?.();
        });
      for (;;) {
        const next = queue.shift();
        if (next) {
          if (req.signal.aborted) break;
          yield next;
          continue;
        }
        if (end.finished) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
      if (req.signal.aborted) throw canceled();
      if (end.failure) throw end.failure;
      const done = end.result;
      if (!done)
        throw new HarnessError(
          "harness_failed",
          "The runner answered nothing",
          harness.executor,
          harness.runner.id,
          { reached: true, failureClass: "unknown" },
        );
      yield {
        type: "turn",
        content: done.text.trim() ? [{ type: "text", text: done.text }] : [],
        raw: null,
        stop: "end_turn",
        usage: {
          inputTokens: done.usage.inputTokens,
          cachedTokens: done.usage.cachedTokens,
          cacheWriteTokens: 0,
          outputTokens: done.usage.outputTokens,
        },
      };
    },
  };
}

const NOTICE_TEXT: Partial<Record<UnavailableCode, string>> = {
  offline: "is offline right now",
  paused: "is paused right now",
  no_slot: "has no free execution slot right now",
  personal_plan: "runs on the personal plan of whoever paired the runner and only answers that person",
  not_logged_in: "is not logged in to a plan on the runner",
  plan_limit: "hit the plan's usage limit; try again later",
  no_environment: "needs a paired runner",
  runner_old: "requires a newer runner version",
};

export function harnessNotice(
  agentId: string,
  { code, executor, runnerId }: Pick<HarnessError, "code" | "executor" | "runnerId">,
): { body: string; meta: MessageMeta } {
  const harness = EXECUTOR_NAME[executor];
  return {
    body: `${harness} ${NOTICE_TEXT[code] ?? "is not available right now"} (${code}).`,
    meta: {
      bodyTemplate: `harness.${code}`,
      templateVars: { harness, code },
      harnessUnavailable: { harness: executor, code, runnerId, agentId },
    },
  };
}
