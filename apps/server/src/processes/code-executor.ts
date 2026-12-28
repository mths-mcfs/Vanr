import { CodeRunAdmission, MAX_START_BYTES, QuickJsSandbox } from "../runtime/code-mode/quickjs-sandbox";
import type { CodeExecutor, StepContext, StepResult } from "./motor";
import { StepError } from "./motor";
import { evaluateTemplate, MAX_STEP_OUTPUT_BYTES, TemplateError } from "./simulate";

export const CODE_TIMEOUT_MS = 10_000;
export const CODE_MEMORY_BYTES = 32 * 1024 * 1024;
export const CODE_DATA_MAX_BYTES = 256 * 1024;

const START_FRAME_OVERHEAD_BYTES = 8 * 1024;

function templateOf(source: string): boolean {
  try {
    JSON.parse(source);
    return true;
  } catch {
    return false;
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function quickJsCodeExecutor(
  opts: { sandbox?: QuickJsSandbox; admission?: CodeRunAdmission; timeoutMs?: number } = {},
): CodeExecutor {
  const admission = opts.admission ?? new CodeRunAdmission({ maxGlobal: 4, maxPerRun: 4 });
  const sandbox =
    opts.sandbox ??
    new QuickJsSandbox({
      admission,
      maxCalls: 1,
      maxDescribeCalls: 1,
      maxResultChars: MAX_STEP_OUTPUT_BYTES,
    });
  const timeoutMs = opts.timeoutMs ?? CODE_TIMEOUT_MS;
  return {
    async run(ctx: StepContext & { source: string }): Promise<StepResult> {
      if (templateOf(ctx.source)) {
        try {
          return { output: evaluateTemplate(ctx.source, { input: ctx.input, steps: ctx.steps }) };
        } catch (err) {
          if (err instanceof TemplateError) throw new StepError("process.code_error", err.message);
          throw err;
        }
      }
      const data = JSON.stringify({ input: ctx.input, steps: ctx.steps });
      if (Buffer.byteLength(data) > CODE_DATA_MAX_BYTES)
        throw new StepError(
          "process.code_data_too_large",
          `The code's input and steps pass ${CODE_DATA_MAX_BYTES} bytes`,
        );
      // Block scope lets step code shadow `input` or `steps`.
      const script = `const { input, steps } = ${data};\n{\n${ctx.source}\n}`;
      // Pre-check JSON-escaped start frame size before spawning; child kills oversize start frames.
      if (Buffer.byteLength(JSON.stringify(script)) + START_FRAME_OVERHEAD_BYTES > MAX_START_BYTES)
        throw new StepError(
          "process.code_data_too_large",
          "The code's input and steps are too large for the sandbox once escaped",
        );
      const outcome = await sandbox.run(script, {
        runId: `${ctx.runId}:${ctx.stepId}`,
        timeoutMs,
        memoryBytes: CODE_MEMORY_BYTES,
        signal: ctx.signal,
        tools: [],
        onCall: async (tool) => ({
          ok: false,
          error: {
            name: "PermissionDenied",
            code: "no-tools",
            message: `A process step's code calls nothing (${tool})`,
          },
        }),
        onLog: () => {},
      });
      if (!outcome.ok) {
        const { name, message } = outcome.error;
        if (name === "SandboxBusy") throw new StepError("process.code_busy", message, true);
        if (name === "ResultTooLarge")
          throw new StepError(
            "process.output_too_large",
            `The step's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`,
          );
        if (outcome.kind === "timeout")
          throw new StepError("process.code_timeout", `The code ran past ${timeoutMs} ms`);
        if (outcome.kind === "oom") throw new StepError("process.code_memory", "The code ran out of memory");
        throw new StepError("process.code_error", `${name}: ${message}`.slice(0, 2_000));
      }
      if (!isPlain(outcome.value))
        throw new StepError("process.code_error", "The code must return one JSON object");
      if (Buffer.byteLength(JSON.stringify(outcome.value)) > MAX_STEP_OUTPUT_BYTES)
        throw new StepError(
          "process.output_too_large",
          `The step's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`,
        );
      return { output: outcome.value };
    },
  };
}
