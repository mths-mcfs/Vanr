// `code.eval`: JavaScript an agent wrote, run by QuickJS compiled to WebAssembly. The code gets the language and
// a `console`, and nothing of the environment: no files, network, processes or variables.
// It runs in a worker because QuickJS only checks its deadline between the code's own steps: a long built-in call
// would hold the runner past it, so the worker is killed. The worker starts from this same file, which in the
// bundle is the whole runner (main.ts runs no command there).
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { CodeEvalResult } from "@vanr/engine/runner-protocol";
import { cutText } from "@vanr/engine/text";
import { RunnerError } from "./access";
import { StreamMasker } from "./secrets";

const MEMORY_MAX = 64 * 1024 * 1024;
const STACK_MAX = 256 * 1024;
/** Characters kept of the console, of the result and of the error. */
const TEXT_MAX = 200_000;
const LOAD_MS = 10_000;
/** What a built-in call gets past the deadline before the worker is killed. */
const KILL_AFTER_MS = 500;

interface Job {
  codeEval: { code: string; timeoutMs: number };
}
type Evaluated = Omit<CodeEvalResult, "durationMs">;
type Message = { type: "started" } | { type: "done"; evaluated: Evaluated };

const isJob = (data: unknown): data is Job => typeof data === "object" && data !== null && "codeEval" in data;

export function evaluate(input: {
  code: string;
  timeoutMs: number;
  /** Every secret the runner knows, read when the code ends: a secret cut here is out of reach of later masks. */
  masks: () => [string, string][];
  signal: AbortSignal;
}): Promise<CodeEvalResult> {
  const { code, timeoutMs, masks, signal } = input;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new RunnerError("canceled", "Canceled"));
    const job: Job = { codeEval: { code, timeoutMs } };
    const worker = new Worker(new URL(import.meta.url), {
      workerData: job,
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let started = Date.now();
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      void worker.terminate();
      finish();
    };
    const fail = (why: string) =>
      settle(() => reject(new RunnerError("internal", `Evaluator failed: ${maskText(why, masks()).text}`)));
    const onAbort = () => settle(() => reject(new RunnerError("canceled", "Canceled")));
    const done = (evaluated: Evaluated) =>
      settle(() => resolve({ ...masked(evaluated, masks()), durationMs: Date.now() - started }));
    let timer = setTimeout(() => fail("it did not load in time"), LOAD_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (message: Message) => {
      if (message.type === "done") return done(message.evaluated);
      started = Date.now();
      clearTimeout(timer);
      timer = setTimeout(
        () => done({ output: "", result: null, error: null, truncated: false, timedOut: true }),
        timeoutMs + KILL_AFTER_MS,
      );
    });
    worker.on("error", (err) => fail(err instanceof Error ? err.message : String(err)));
    worker.on("exit", () => fail("it stopped without an answer"));
  });
}

/**
 * Masks before the cut. In a text that goes on past the cap, what could be the start of a secret is dropped.
 * The masked text is cut again: a mask, or a NUL shown escaped (Postgres stores none), can take it past the cap.
 */
function maskText(raw: string, masks: [string, string][]): { text: string; cut: boolean } {
  const mask = new StreamMasker(masks);
  const cut = raw.length > TEXT_MAX;
  const start = mask.push(cutText(raw, TEXT_MAX));
  const shown = (cut ? start : start + mask.end()).replaceAll("\0", "\\u0000");
  const text = cutText(shown, TEXT_MAX);
  return { text, cut: cut || text.length < shown.length };
}

function masked(evaluated: Evaluated, masks: [string, string][]): Evaluated {
  const output = maskText(evaluated.output, masks);
  const result = evaluated.result === null ? null : maskText(evaluated.result, masks);
  const error = evaluated.error === null ? null : maskText(evaluated.error, masks);
  return {
    output: output.text,
    result: result?.text ?? null,
    error: error?.text ?? null,
    truncated: output.cut || !!result?.cut || !!error?.cut,
    timedOut: evaluated.timedOut,
  };
}

async function runInWorker(
  { code, timeoutMs }: Job["codeEval"],
  post: (message: Message) => void,
): Promise<void> {
  // Loaded only here: a QuickJS that doesn't load on some system fails the call, never the runner's start.
  const [{ newQuickJSWASMModuleFromVariant }, { default: variant }] = await Promise.all([
    import("quickjs-emscripten-core"),
    import("@jitl/quickjs-singlefile-mjs-release-sync"),
  ]);
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  post({ type: "started" });
  const deadline = Date.now() + timeoutMs;
  let timedOut = false;
  const runtime = quickjs.newRuntime({
    memoryLimitBytes: MEMORY_MAX,
    maxStackSizeBytes: STACK_MAX,
    interruptHandler: () => {
      timedOut = Date.now() > deadline;
      return timedOut;
    },
  });
  const vm = runtime.newContext();
  type Handle = typeof vm.undefined;
  // One character past the cap tells the runner the text was cut.
  const clip = (text: string) => text.slice(0, TEXT_MAX + 1);
  // A string crosses to the host as C text, which ends at a NUL: it goes as JSON, where a NUL is escaped.
  const quote = vm.unwrapResult(
    vm.evalCode(`((apply, stringify, slice, string) => (value) =>
      stringify(apply(slice, string(value), [0, ${TEXT_MAX + 1}])))(Reflect.apply, JSON.stringify, String.prototype.slice, String)`),
  );
  // `vm.dump` of an object JSON can't hold (a cycle, a BigInt) falls back to its `toString` as C text, cut at a
  // NUL. This is the same dump done inside QuickJS, sent as JSON text whose value is what `vm.dump` returns. A
  // fallback that isn't JSON is cut before it is quoted, or a long one would run QuickJS out of memory.
  const dumpJson = vm.unwrapResult(
    vm.evalCode(`((apply, stringify, parse, slice, string) => (value) => {
      let props;
      try {
        props = parse(stringify(value));
      } catch {
        let text = "";
        try { text = string(value); } catch {}
        // Valid JSON has no NUL and goes as written: stringified again, it would run toJSON hooks.
        try {
          parse(text);
          return text;
        } catch {}
        return stringify(apply(slice, text, [0, ${TEXT_MAX + 1}]));
      }
      const names = ["name", "message", "stack", "fileName", "lineNumber"];
      if (props !== null && typeof props === "object")
        for (let i = 0; i < names.length; i++) {
          try {
            if (props[names[i]] !== undefined) continue;
            const prop = value[names[i]];
            if (prop !== undefined) props[names[i]] = prop;
          } catch {}
        }
      // QuickJS reads a failed second pass as empty text, and an undefined one as the word "undefined".
      try {
        const json = stringify(props);
        return json === undefined ? '"undefined"' : json;
      } catch {
        return '""';
      }
    })(Reflect.apply, JSON.stringify, JSON.parse, String.prototype.slice, String)`),
  );
  const fromVm = (fn: Handle, handle: Handle): string =>
    vm.unwrapResult(vm.callFunction(fn, vm.undefined, handle)).consume((text) => vm.getString(text));
  // What `vm.dump` gives, NUL included: a promise shows its state and its value or reason.
  const dumped = (handle: Handle): unknown => {
    const type = vm.typeof(handle);
    if (type === "string") return JSON.parse(fromVm(quote, handle));
    if (type !== "object" && type !== "function") return vm.dump(handle);
    const state = vm.getPromiseState(handle);
    if (state.type === "pending") return { type: state.type };
    if (state.type === "rejected") return { type: state.type, error: state.error.consume(dumped) };
    if (!state.notAPromise) return { type: state.type, value: state.value.consume(dumped) };
    return JSON.parse(fromVm(dumpJson, handle));
  };
  const textOf = (handle: Handle): string => {
    if (vm.typeof(handle) !== "object") return JSON.parse(fromVm(quote, handle));
    const value = dumped(handle);
    return typeof value === "object" && value !== null ? JSON.stringify(value, null, 2) : String(value);
  };
  const errorOf = (handle: Handle): string => {
    const type = vm.typeof(handle);
    if (type !== "object" && type !== "function") return textOf(handle);
    const value = dumped(handle);
    return value !== null && typeof value === "object" && "name" in value && "message" in value
      ? `${value.name}: ${value.message}${"stack" in value ? `\n${value.stack}` : ""}`.trimEnd()
      : textOf(handle);
  };

  let output = "";
  const log = vm.newFunction("log", (...args) => {
    if (output.length > TEXT_MAX) return;
    // Formatted before `output` is read: a `toJSON` can write to the console too.
    const line = args.map(textOf).join(" ");
    output = clip(`${output}${line}\n`);
  });
  const console = vm.newObject();
  for (const level of ["log", "info", "warn", "error", "debug"]) vm.setProp(console, level, log);
  vm.setProp(vm.global, "console", console);

  const outcome = (): Pick<Evaluated, "result" | "error"> => {
    const evaluated = vm.evalCode(code, "eval.js");
    if (evaluated.error) return { result: null, error: clip(errorOf(evaluated.error)) };
    const jobs = runtime.executePendingJobs();
    if (jobs.error) return { result: null, error: clip(errorOf(jobs.error)) };
    const state = vm.getPromiseState(evaluated.value);
    if (state.type === "fulfilled") return { result: clip(textOf(state.value)), error: null };
    if (state.type === "rejected") return { result: null, error: clip(errorOf(state.error)) };
    return { result: null, error: "The code returned a promise that never settles" };
  };
  let end: Pick<Evaluated, "result" | "error">;
  try {
    end = outcome();
  } catch (err) {
    end = { result: null, error: clip(String(err)) };
  }
  post({
    type: "done",
    evaluated: {
      output,
      ...(timedOut ? { result: null, error: null } : end),
      truncated: false,
      timedOut,
    },
  });
}

if (!isMainThread && parentPort && isJob(workerData)) {
  const port = parentPort;
  void runInWorker(workerData.codeEval, (message) => port.postMessage(message));
}
