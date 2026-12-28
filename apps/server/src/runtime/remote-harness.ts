import type { MessageMeta } from "@vanr/contract";
import type { ModelEvent, ModelMessage, ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { HARNESS_PROMPT_MAX, HARNESS_SYSTEM_MAX, type HarnessTurnResult } from "@vanr/engine/runner-protocol";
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

const HARNESS_TURN_SECONDS = 6 * 3600;

export class HarnessError extends Error {
  constructor(
    readonly code: UnavailableCode,
    message: string,
    readonly executor: Executor,
    readonly runnerId: string | null,
  ) {
    super(message);
    this.name = "HarnessError";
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
  not_allowed: "tool_off",
  not_logged_in: "not_logged_in",
  plan_limit: "plan_limit",
  unsupported: "runner_old",
};

function harnessError(err: unknown, executor: Executor, runnerId: string): unknown {
  if (!(err instanceof RunnerCallError) || err.code === "canceled") return err;
  return new HarnessError(CODE_FROM_RUNNER[err.code] ?? "harness_failed", err.message, executor, runnerId);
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
    agent: { id: string; handle: string };
    sectorId: string | null;
    harness: Extract<RunHarness, { kind: "remote" }>;
    invoke: ToolInvoker;
  },
): ModelProvider {
  const { harness } = input;
  return {
    kind: "anthropic",
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const queue: ModelEvent[] = [];
      let wake: (() => void) | null = null;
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
        );
      }
      // Read authorization before policy check so mid-check revokes still cancel the turn.
      const authorized = deps.runners.authorization(harness.runner.id, input.agent.id);
      const network = await networkPolicyFor(deps, {
        workspaceId: harness.runner.workspaceId,
        agentId: input.agent.id,
        sectorId: input.sectorId,
      });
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
            tools: req.tools,
            timeoutSeconds: HARNESS_TURN_SECONDS,
            network,
          },
          {
            agent: input.agent,
            timeoutMs: HARNESS_TURN_SECONDS * 1000 + 60_000,
            signal: req.signal,
            authorized,
            onHarnessEvent: (event) => push({ type: "text", text: event.text }),
            onHarnessTool: input.invoke,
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
              );
          },
          (err) => {
            end.failure = harnessError(err, harness.executor, harness.runner.id);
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
