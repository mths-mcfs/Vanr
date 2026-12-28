import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { CodeEvalResult } from "@vanr/engine/runner-protocol";
import { cutText } from "@vanr/engine/text";
import { RunnerError } from "./access";
import { StreamMasker } from "./secrets";

const MEMORY_MAX = 64 * 1024 * 1024;
const STACK_MAX = 256 * 1024;
const TEXT_MAX = 200_000;
const LOAD_MS = 10_000;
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
  masks: () => [string, string][];
  signal: AbortSignal;
}): Promise<CodeEvalResult> {
  const { code, timeoutMs, masks, signal } = input;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new RunnerError("canceled", "Canceled"));
    const job: Job = { codeEval: { code, timeoutMs } };
    // Runs in an independently terminable worker because QuickJS only checks its interrupt deadline between JS steps, so a long built-in call can exceed it.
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

/** Mask before cut; skip `mask.end()` when truncated so flushing cannot expose a partial secret, and re-cut after mask/NUL escaping since both can grow text. */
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
  // Lazy load so QuickJS load failure fails only the call, not runner startup.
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
  const clip = (text: string) => text.slice(0, TEXT_MAX + 1);
  // Host C-string crossing truncates at NUL; transport via JSON escaping.
  const quote = vm.unwrapResult(
    vm.evalCode(`((apply, stringify, slice, string) => (value) =>
      stringify(apply(slice, string(value), [0, ${TEXT_MAX + 1}])))(Reflect.apply, JSON.stringify, String.prototype.slice, String)`),
  );
  // Non-JSON fallback dumps inside QuickJS and cuts before quoting to cap memory.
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
    // Format before reading output because toJSON may write to console.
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
