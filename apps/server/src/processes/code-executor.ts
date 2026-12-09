// The `deterministic_code` executor. A source that parses as JSON is a template (simulate.ts), as before; any other
// source is JavaScript, run in a fresh QuickJS sandbox (runtime/code-mode) with no tools: `call` fails, so the code
// reaches nothing outside its own data. It reads `input` and `steps` (the run's input and the outputs of the steps
// its context names) and returns the step's output, one JSON object. Time, memory and the output's size are capped.
import { CodeRunAdmission, MAX_START_BYTES, QuickJsSandbox } from "../runtime/code-mode/quickjs-sandbox";
import type { CodeExecutor, StepContext, StepResult } from "./motor";
import { StepError } from "./motor";
import { evaluateTemplate, MAX_STEP_OUTPUT_BYTES, TemplateError } from "./simulate";

/** How long one step's code may run (the step's own time limit still aborts it sooner). */
export const CODE_TIMEOUT_MS = 10_000;
/** The sandbox's memory ceiling, the QuickJS build's own allocation included. */
export const CODE_MEMORY_BYTES = 32 * 1024 * 1024;
/** The most the data the code reads (`input` and `steps`) may weigh as JSON. */
export const CODE_DATA_MAX_BYTES = 256 * 1024;

/** What the sandbox's start message carries besides the script (its type, limits, time and the engine's path). */
const START_FRAME_OVERHEAD_BYTES = 8 * 1024;

/** A JSON object: the template the motor ran before this executor existed. */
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

/**
 * The executor over `sandbox`. Each run takes a slot of `admission` (a few at once on the whole server) and gets its
 * own child process; an error, a timeout or running out of memory fails the step, and a busy server retries it.
 */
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
      // Characters, at most one byte each in ASCII: the exact byte cap is checked on the value below.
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
      // The data is a literal of the script; the step's code runs in a block of its own, so it may name its own
      // `input` or `steps` too.
      const script = `const { input, steps } = ${data};\n{\n${ctx.source}\n}`;
      // The sandbox sends the script as JSON again: quotes and backslashes in the data double once more there. Past
      // its start message's cap the child would be killed, so the step fails here, before any process starts.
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
