// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Server Code Mode:
// - Runs natively under Bun with explicit WASM binary loading from `start.wasmPath` (fails closed if missing).
// - Replaced local-filesystem bindings with Vanr's minimal async workspace API: `listTools()`, `describeTool(name)`, `call(name, args)`.
// - Counts every `call(...)` attempt against `maxCalls` before enqueueing/sending (including invalid or refused attempts).

/**
 * Sandbox child process. Started by `QuickJsSandbox` for exactly one run with
 * a minimal env, then killed. It reads newline-delimited JSON from stdin
 * (`start`, then `reply` / `describe_reply`), runs the script in a QuickJS-ng
 * WASM VM (sync build) and writes `call`, `describe`, `log` and `done` messages
 * to stdout.
 *
 * Inside the VM the script sees only standard ECMAScript built-ins, `console`,
 * `listTools()`, `describeTool(name)`, and `call(name, args)`.
 */
import { existsSync, readFileSync, statSync, writeSync } from "node:fs";
import * as variantModule from "@jitl/quickjs-ng-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { z } from "zod";
import {
  type ChildMessage,
  MAX_WIRE_ERROR_CHARS,
  MAX_WIRE_ERROR_NAME_CHARS,
  maxWireLogBytes,
  maxWireLogLineChars,
  OMITTED_ERROR_SENTINEL,
  OMITTED_LOG_SENTINEL,
  type SandboxLimits,
  type StartMessage,
} from "./protocol";

/** File name the script is compiled under; stack frames of the script carry it. */
const SCRIPT_FILE = "script.js";
const SHIM_FILE = "shim.js";
const WASM_PAGE_BYTES = 64 * 1024;

/** Initial memory of the WASM build (its INITIAL_MEMORY, 16 MiB). */
const INITIAL_PAGES = 256;
/** Largest memory the WASM build declares (2 GiB). */
const MAX_PAGES = 32_768;
/**
 * Exit code that tells the parent the engine ran out of memory. The child exits with it from inside
 * the refused memory growth, so no message can follow; must equal `OOM_EXIT_CODE` in protocol.ts.
 */
const OOM_EXIT_CODE = 86;
/**
 * Sizes the Emscripten glue tries per growth request before the allocation fails (its `_emscripten_resize_heap`
 * retries with 20%, 10% and 5% of overgrowth); a success in between means the request was served.
 */
const GROW_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Incoming messages (from the parent). Validated even though the parent is the
// trusted side: a malformed message ends the process.
// ---------------------------------------------------------------------------

const int = z.number().int().positive();
const LimitsSchema = z.strictObject({
  memoryBytes: int,
  stackBytes: int,
  maxCalls: int,
  maxDescribeCalls: int,
  maxLogBytes: int,
  maxLogLineChars: int,
  maxResultChars: int,
  maxArgsChars: int,
});
const ToolSummarySchema = z.strictObject({
  name: z.string().min(1).max(64),
  description: z.string().max(4_000),
});
const BindingErrorSchema = z.strictObject({
  name: z.enum(["PermissionDenied", "ToolError"]),
  message: z.string(),
  code: z.string(),
  source: z.string().optional(),
});
const ReplyPayloadSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: BindingErrorSchema }),
]);
const ParentMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"),
    code: z.string(),
    timeoutMs: z.number().positive(),
    wasmPath: z.string().min(1),
    tools: z.array(ToolSummarySchema).max(200),
    limits: LimitsSchema,
  }),
  z.strictObject({
    type: z.literal("reply"),
    id: int,
    reply: ReplyPayloadSchema,
  }),
  z.strictObject({
    type: z.literal("describe_reply"),
    id: int,
    reply: ReplyPayloadSchema,
  }),
]);
type IncomingMessage = z.infer<typeof ParentMessageSchema>;

const retryWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Writes a complete message to stdout before returning. The child can then exit during a memory growth
 * failure without dropping earlier messages. If the pipe is full, the parent can still enforce its deadline.
 */
function writeMessage(message: ChildMessage): void {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(1, bytes, offset);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EAGAIN"))
        fatal(`could not write to the parent: ${err instanceof Error ? err.message : String(err)}`);
      Atomics.wait(retryWait, 0, 0, 1);
    }
  }
}

/** Writes the final message and exits. */
function exitWith(outcome: DoneOutcome): void {
  writeMessage({ type: "done", outcome });
  process.exit(0);
}

function fatal(message: string): never {
  process.stderr.write(`sandbox child: ${message}\n`);
  process.exit(70);
}

// ---------------------------------------------------------------------------
// In-VM shim. Evaluated before the script; its completion value is a function
// that receives the host natives (never exposed as globals), installs
// `console`, `listTools`, `describeTool`, and `call`, and returns the runner.
// It captures the intrinsics it uses first, so a script that overrides
// `JSON.stringify` or `Promise.prototype.then` only breaks its own values.
// ---------------------------------------------------------------------------

const SHIM = `(function (hostCall, hostDescribe, hostLog, hostDone, maxResultChars, maxWireLogChars, toolsJson) {
  'use strict';
  var G = globalThis;
  var stringify = JSON.stringify, parse = JSON.parse;
  var apply = Reflect.apply;
  var defineProperty = Object.defineProperty, getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var objectKeys = Object.keys, isArray = Array.isArray, numberIsFinite = Number.isFinite, objectIs = Object.is;
  var promiseThen = Promise.prototype.then, promiseResolve = Promise.resolve, promiseReject = Promise.reject, PromiseCtor = Promise;
  var ErrorCtor = Error, TypeErrorCtor = TypeError, StringCtor = String;
  var symbolToString = Symbol.prototype.toString, arrayJoin = Array.prototype.join;
  var dateToISOString = Date.prototype.toISOString, DateCtor = Date, RegExpCtor = RegExp, MapCtor = Map, SetCtor = Set;
  var regexpToString = RegExp.prototype.toString;
  var mapForEach = Map.prototype.forEach, setForEach = Set.prototype.forEach;
  var mapSize = getOwnPropertyDescriptor(Map.prototype, 'size').get, setSize = getOwnPropertyDescriptor(Set.prototype, 'size').get;
  var identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/, regexpTest = RegExp.prototype.test;

  // Not ECMAScript: removed so the script sees only the standard library.
  var extras = ['performance', 'DOMException', 'queueMicrotask'];
  for (var x = 0; x < extras.length; x++) { try { delete G[extras[x]]; } catch (e) { /* keep going */ } }

  function push(list, item) { list[list.length] = item; }
  function join(list, sep) { return apply(arrayJoin, list, [sep]); }
  function isError(v) { try { return v instanceof ErrorCtor; } catch (e) { return false; } }
  function safeString(v) { try { return StringCtor(v); } catch (e) { return '[unprintable value]'; } }
  function fnName(f) {
    try { var n = f.name; return typeof n === 'string' && n !== '' ? n : 'anonymous'; } catch (e) { return 'anonymous'; }
  }
  function messageOf(e) { try { return isError(e) ? safeString(e.message) : safeString(e); } catch (x) { return 'unknown error'; } }
  function define(name, value) { defineProperty(G, name, { value: value, writable: true, enumerable: false, configurable: true }); }

  // ---- console: Node-like formatting, without running getters --------------
  function inspect(v, depth, seen, top) {
    switch (typeof v) {
      case 'string': return top ? v : "'" + v + "'";
      case 'number': return objectIs(v, -0) ? '-0' : StringCtor(v);
      case 'bigint': return StringCtor(v) + 'n';
      case 'boolean': case 'undefined': return StringCtor(v);
      case 'symbol': return apply(symbolToString, v, []);
      case 'function': return '[Function: ' + fnName(v) + ']';
    }
    if (v === null) return 'null';
    try {
      for (var s = 0; s < seen.length; s++) if (seen[s] === v) return '[Circular]';
      if (isError(v)) return safeString(v.name) + ': ' + safeString(v.message);
      if (v instanceof DateCtor) { try { return apply(dateToISOString, v, []); } catch (e) { return 'Invalid Date'; } }
      if (v instanceof RegExpCtor) return apply(regexpToString, v, []);
      var parts = [];
      push(seen, v);
      if (v instanceof MapCtor) {
        if (depth > 2) { seen.length--; return '[Map]'; }
        apply(mapForEach, v, [function (val, key) { push(parts, inspect(key, depth + 1, seen, false) + ' => ' + inspect(val, depth + 1, seen, false)); }]);
        seen.length--;
        return 'Map(' + apply(mapSize, v, []) + ') {' + (parts.length ? ' ' + join(parts, ', ') + ' ' : '') + '}';
      }
      if (v instanceof SetCtor) {
        if (depth > 2) { seen.length--; return '[Set]'; }
        apply(setForEach, v, [function (val) { push(parts, inspect(val, depth + 1, seen, false)); }]);
        seen.length--;
        return 'Set(' + apply(setSize, v, []) + ') {' + (parts.length ? ' ' + join(parts, ', ') + ' ' : '') + '}';
      }
      if (isArray(v)) {
        if (depth > 2) { seen.length--; return '[Array]'; }
        var n = v.length, shown = n > 100 ? 100 : n;
        for (var i = 0; i < shown; i++) {
          var item = getOwnPropertyDescriptor(v, i);
          push(parts, item === undefined ? 'undefined' : 'value' in item ? inspect(item.value, depth + 1, seen, false) : '[Getter/Setter]');
        }
        if (n > shown) push(parts, '... ' + (n - shown) + ' more items');
        seen.length--;
        return parts.length ? '[ ' + join(parts, ', ') + ' ]' : '[]';
      }
      if (depth > 2) { seen.length--; return '[Object]'; }
      var keys = objectKeys(v), shownKeys = keys.length > 100 ? 100 : keys.length;
      for (var k = 0; k < shownKeys; k++) {
        var key = keys[k], d = getOwnPropertyDescriptor(v, key);
        var label = apply(regexpTest, identifier, [key]) ? key : "'" + key + "'";
        var shownValue = d === undefined ? 'undefined' : 'value' in d ? inspect(d.value, depth + 1, seen, false) : '[Getter/Setter]';
        push(parts, label + ': ' + shownValue);
      }
      if (keys.length > shownKeys) push(parts, '... ' + (keys.length - shownKeys) + ' more properties');
      seen.length--;
      return parts.length ? '{ ' + join(parts, ', ') + ' }' : '{}';
    } catch (e) {
      return '[uninspectable: ' + messageOf(e) + ']';
    }
  }
  function logger(level) {
    return function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) push(parts, inspect(arguments[i], 0, [], true));
      var text = join(parts, ' ');
      if (text.length > maxWireLogChars) text = '${OMITTED_LOG_SENTINEL}';
      // JSON text: the native side reads strings up to the first NUL character.
      hostLog(level, stringify(text));
    };
  }
  define('console', { log: logger('log'), info: logger('info'), warn: logger('warn'), error: logger('error') });

  // ---- bindings -----------------------------------------------------------
  function bindingError(text) {
    var info;
    try { info = parse(text); } catch (e) { info = { name: 'ToolError', message: 'invalid binding error', code: 'tool-error' }; }
    var err = new ErrorCtor(safeString(info.message));
    defineProperty(err, 'name', { value: safeString(info.name), writable: true, enumerable: false, configurable: true });
    defineProperty(err, 'code', { value: safeString(info.code), writable: true, enumerable: true, configurable: true });
    if (info.source !== undefined) {
      defineProperty(err, 'source', { value: safeString(info.source), writable: true, enumerable: true, configurable: true });
      defineProperty(err, 'reason', { value: safeString(info.message), writable: true, enumerable: true, configurable: true });
    }
    return err;
  }

  function listTools() {
    return apply(promiseResolve, PromiseCtor, [parse(toolsJson)]);
  }

  function describeTool(name) {
    if (typeof name !== 'string' || name.length === 0) {
      return apply(promiseReject, PromiseCtor, [new TypeErrorCtor('describeTool(name): tool name must be a non-empty string')]);
    }
    return apply(promiseThen, hostDescribe(name), [function (text) { return parse(text); }, function (text) { throw bindingError(text); }]);
  }

  function call(name, args) {
    if (typeof name !== 'string' || name.length === 0) {
      return apply(promiseThen, hostCall('', '', 'invalid-name'), [function (text) { return parse(text); }, function (text) { throw bindingError(text); }]);
    }
    var payload = args === undefined ? {} : args;
    var json;
    try { json = stringify(payload); } catch (e) {
      return apply(promiseThen, hostCall(name, '', 'not-json:' + messageOf(e)), [function (text) { return parse(text); }, function (text) { throw bindingError(text); }]);
    }
    if (json === undefined) json = 'null';
    return apply(promiseThen, hostCall(name, json, ''), [function (text) { return parse(text); }, function (text) { throw bindingError(text); }]);
  }

  define('listTools', listTools);
  define('describeTool', describeTool);
  define('call', call);

  // ---- return value: JSON, with non-JSON values described -----------------
  var tooLarge = {};
  function serialize(root) {
    var out = [], size = 0, stack = [];
    function emit(text) {
      size += text.length;
      if (size > maxResultChars) throw tooLarge;
      push(out, text);
    }
    function value(v, key, inArray, depth) {
      try {
        if (v !== null && (typeof v === 'object' || typeof v === 'bigint') && typeof v.toJSON === 'function') v = v.toJSON(key);
      } catch (e) {
        if (e === tooLarge) throw e;
        emit(stringify('[toJSON threw: ' + messageOf(e) + ']'));
        return;
      }
      switch (typeof v) {
        case 'string': emit(stringify(v)); return;
        case 'number': emit(numberIsFinite(v) ? stringify(v) : stringify(StringCtor(v))); return;
        case 'boolean': emit(v ? 'true' : 'false'); return;
        case 'undefined': emit(inArray || depth === 0 ? 'null' : '"[undefined]"'); return;
        case 'bigint': emit(stringify(StringCtor(v) + 'n')); return;
        case 'symbol': emit(stringify(apply(symbolToString, v, []))); return;
        case 'function': emit(stringify('[Function: ' + fnName(v) + ']')); return;
      }
      if (v === null) { emit('null'); return; }
      for (var s = 0; s < stack.length; s++) if (stack[s] === v) { emit('"[Circular]"'); return; }
      if (depth >= 200) { emit('"[Too deep]"'); return; }
      try {
        if (isError(v)) { emit(stringify(safeString(v.name) + ': ' + safeString(v.message))); return; }
        push(stack, v);
        if (isArray(v)) {
          emit('[');
          for (var i = 0, n = v.length; i < n; i++) {
            if (i > 0) emit(',');
            var item;
            try { item = v[i]; } catch (e) { if (e === tooLarge) throw e; item = '[threw: ' + messageOf(e) + ']'; }
            value(item, StringCtor(i), true, depth + 1);
          }
          emit(']');
        } else {
          var keys = objectKeys(v), first = true;
          emit('{');
          for (var k = 0; k < keys.length; k++) {
            var prop;
            try { prop = v[keys[k]]; } catch (e) { if (e === tooLarge) throw e; prop = '[threw: ' + messageOf(e) + ']'; }
            if (prop === undefined) continue;
            if (!first) emit(',');
            first = false;
            emit(stringify(keys[k]) + ':');
            value(prop, keys[k], false, depth + 1);
          }
          emit('}');
        }
        stack.length--;
      } catch (e) {
        if (e === tooLarge) throw e;
        throw new TypeErrorCtor('the return value cannot be serialized: ' + messageOf(e));
      }
    }
    value(root, '', false, 0);
    return join(out, '');
  }

  // ---- runner ---------------------------------------------------------------
  function readProp(o, key, fallback) { try { return o[key]; } catch (x) { return fallback; } }
  function errorInfo(e) {
    var info;
    if (isError(e)) {
      var stack = readProp(e, 'stack', undefined);
      info = { name: safeString(readProp(e, 'name', 'Error')), message: safeString(readProp(e, 'message', '[unreadable message]')) };
      if (typeof stack === 'string') info.stack = stack;
    } else {
      info = { name: 'Error', message: typeof e === 'string' ? e : 'Uncaught ' + inspect(e, 0, [], false) };
    }
    return stringify(info);
  }
  return function run(fn) {
    var started;
    try { started = typeof fn === 'function' ? fn() : fn; } catch (e) { hostDone('E' + errorInfo(e)); return; }
    apply(promiseThen, apply(promiseResolve, PromiseCtor, [started]), [
      function (v) {
        var text;
        try { text = serialize(v); } catch (e) {
          if (e === tooLarge) {
            hostDone('E' + stringify({ name: 'ResultTooLarge', message: 'the return value is larger than ' + maxResultChars + ' characters of JSON; return less data' }));
            return;
          }
          hostDone('E' + errorInfo(e));
          return;
        }
        hostDone('R' + text);
      },
      function (e) { hostDone('E' + errorInfo(e)); },
    ]);
  };
})`;

// ---------------------------------------------------------------------------
// One run.
// ---------------------------------------------------------------------------

type DoneOutcome = Extract<ChildMessage, { type: "done" }>["outcome"];

interface ErrorInfo {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

const LooseErrorSchema = z.object({ name: z.string(), message: z.string(), stack: z.string().optional() });

/** Keeps only the stack frames of the script itself without slicing; oversize stacks become a fixed sentinel. */
function trimStack(stack: string | undefined): string | undefined {
  if (stack === undefined) return undefined;
  const frames = stack.split("\n").filter((line) => line.includes(`${SCRIPT_FILE}:`));
  if (frames.length === 0) return undefined;
  const joined = frames.join("\n");
  return joined.length > MAX_WIRE_ERROR_CHARS ? OMITTED_ERROR_SENTINEL : joined;
}

function toErrorInfo(raw: unknown): ErrorInfo {
  const parsed = LooseErrorSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = typeof raw === "string" ? raw : "unknown error";
    return {
      name: "Error",
      message: msg.length > MAX_WIRE_ERROR_CHARS ? OMITTED_ERROR_SENTINEL : msg,
    };
  }
  const stack = trimStack(parsed.data.stack);
  const base = {
    name: parsed.data.name.length > MAX_WIRE_ERROR_NAME_CHARS ? OMITTED_ERROR_SENTINEL : parsed.data.name,
    message: parsed.data.message.length > MAX_WIRE_ERROR_CHARS ? OMITTED_ERROR_SENTINEL : parsed.data.message,
  };
  return stack === undefined ? base : { ...base, stack };
}

function isOutOfMemory(info: ErrorInfo): boolean {
  return /out of memory/i.test(info.message);
}

/**
 * The variant package's types describe its CommonJS entry, while ESM loads
 * its default export. Checked at runtime instead of cast.
 */
function syncVariant(candidate: unknown): QuickJSSyncVariant {
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "type" in candidate &&
    candidate.type === "sync" &&
    "importFFI" in candidate &&
    "importModuleLoader" in candidate
  ) {
    if (typeof candidate.importFFI === "function" && typeof candidate.importModuleLoader === "function")
      return candidate as QuickJSSyncVariant;
  }
  if (typeof candidate === "object" && candidate !== null && "default" in candidate)
    return syncVariant(candidate.default);
  throw new Error("the QuickJS variant package did not load as expected");
}

/**
 * Makes running out of memory fatal for the run. QuickJS-ng's own accounting (`runtime.setMemoryLimit`) undercounts
 * in this WASM build because `malloc_usable_size` is unavailable, so the hard limit is the maximum of the WebAssembly
 * memory itself. When every size the glue tries for one growth request is refused, the process exits immediately
 * with `OOM_EXIT_CODE` so no catch, finally, or later statement of the script runs.
 */
function exitOnRefusedGrowth(memory: WebAssembly.Memory): void {
  const grow = memory.grow.bind(memory);
  let refused = 0;
  memory.grow = (deltaPages) => {
    try {
      const previous = grow(deltaPages);
      refused = 0;
      return previous;
    } catch (err) {
      refused++;
      if (refused >= GROW_ATTEMPTS) process.exit(OOM_EXIT_CODE);
      throw err;
    }
  };
}

/** Pages of WASM memory a run may use: all of it, initial memory included, fits in `memoryBytes`. */
function memoryPages(memoryBytes: number): number {
  return Math.min(MAX_PAGES, Math.floor(memoryBytes / WASM_PAGE_BYTES));
}

class VmRun {
  readonly #rt: QuickJSRuntime;
  readonly #ctx: QuickJSContext;
  readonly #limits: SandboxLimits;
  readonly #toolsJson: string;
  readonly #deadline: number;
  readonly #pendingCalls = new Map<number, QuickJSDeferredPromise>();
  readonly #pendingDescribes = new Map<number, QuickJSDeferredPromise>();
  readonly #timer: ReturnType<typeof setTimeout>;
  #nextCallId = 1;
  #attemptedCalls = 0;
  #nextDescribeId = 1;
  #attemptedDescribes = 0;
  #logBytes = 0;
  #logCapped = false;
  #done = false;

  constructor(qjs: QuickJSWASMModule, start: StartMessage) {
    this.#limits = start.limits;
    this.#toolsJson = JSON.stringify(start.tools);
    this.#deadline = Date.now() + start.timeoutMs;
    this.#rt = qjs.newRuntime();
    this.#rt.setMemoryLimit(start.limits.memoryBytes);
    this.#rt.setMaxStackSize(start.limits.stackBytes);
    // Also stops a script that keeps running after the run ended, so the final message can flush.
    this.#rt.setInterruptHandler(() => this.#done || Date.now() > this.#deadline);
    this.#ctx = this.#rt.newContext();
    this.#timer = setTimeout(
      () =>
        this.#finish({
          ok: false,
          kind: "timeout",
          error: { name: "Timeout", message: `the script did not finish within ${start.timeoutMs} ms` },
        }),
      start.timeoutMs,
    );
  }

  begin(code: string): void {
    try {
      this.#begin(code);
    } catch (err) {
      this.#hostFailure(err);
    }
  }

  #begin(code: string): void {
    const ctx = this.#ctx;
    const shim = ctx.evalCode(SHIM, SHIM_FILE, { type: "global" });
    if (shim.error) {
      this.#fail(shim.error);
      return;
    }
    const natives = [
      this.#callNative(),
      this.#describeNative(),
      this.#logNative(),
      this.#doneNative(),
      ctx.newNumber(this.#limits.maxResultChars),
      ctx.newNumber(maxWireLogLineChars(this.#limits.maxLogLineChars)),
      ctx.newString(this.#toolsJson),
    ];
    const runner = ctx.callFunction(shim.value, ctx.undefined, natives);
    shim.value.dispose();
    for (const handle of natives) handle.dispose();
    if (runner.error) {
      this.#fail(runner.error);
      return;
    }

    const compiled = ctx.evalCode(`(async function () {${code}\n})`, SCRIPT_FILE, { type: "global" });
    if (compiled.error) {
      runner.value.dispose();
      this.#fail(compiled.error);
      return;
    }
    const started = ctx.callFunction(runner.value, ctx.undefined, compiled.value);
    runner.value.dispose();
    compiled.value.dispose();
    if (started.error) {
      this.#fail(started.error);
      return;
    }
    started.value.dispose();
    this.#drain();
  }

  reply(message: Extract<IncomingMessage, { type: "reply" | "describe_reply" }>): void {
    try {
      this.#reply(message);
    } catch (err) {
      this.#hostFailure(err);
    }
  }

  #reply(message: Extract<IncomingMessage, { type: "reply" | "describe_reply" }>): void {
    if (this.#done) return;
    const map = message.type === "reply" ? this.#pendingCalls : this.#pendingDescribes;
    const deferred = map.get(message.id);
    if (!deferred) return;
    map.delete(message.id);
    const { reply } = message;
    const text = (reply.ok ? JSON.stringify(reply.value) : JSON.stringify(reply.error)) ?? "null";
    const handle = this.#ctx.newString(text);
    if (reply.ok) deferred.resolve(handle);
    else deferred.reject(handle);
    handle.dispose();
    deferred.dispose();
    this.#drain();
  }

  #callNative(): QuickJSHandle {
    const ctx = this.#ctx;
    return ctx.newFunction("call", (toolHandle, argsHandle, clientErrorHandle) => {
      const tool = ctx.getString(toolHandle);
      const args = ctx.getString(argsHandle);
      const clientError = ctx.getString(clientErrorHandle);
      const deferred = ctx.newPromise();
      const handle = deferred.handle.dup();
      // Count every attempt BEFORE checking args or sending, including refused/invalid calls.
      this.#attemptedCalls++;
      if (this.#done) {
        this.#refuse(deferred, "cancelled", "the run has ended");
      } else if (this.#attemptedCalls > this.#limits.maxCalls) {
        this.#refuse(
          deferred,
          "tool-error",
          `binding call limit reached: a run may make at most ${this.#limits.maxCalls} calls`,
        );
      } else if (clientError === "invalid-name") {
        this.#refuse(deferred, "invalid-args", "call(name, args): tool name must be a non-empty string");
      } else if (clientError.startsWith("not-json:")) {
        this.#refuse(
          deferred,
          "invalid-args",
          `${tool}: the argument is not JSON-serializable: ${clientError.slice("not-json:".length)}`,
        );
      } else if (tool.length > 64) {
        this.#refuse(deferred, "invalid-args", "call(name, args): tool name is too long");
      } else if (args.length > this.#limits.maxArgsChars) {
        this.#refuse(
          deferred,
          "invalid-args",
          `the arguments of ${tool} are larger than ${this.#limits.maxArgsChars} characters of JSON`,
        );
      } else {
        const id = this.#nextCallId++;
        this.#pendingCalls.set(id, deferred);
        writeMessage({ type: "call", id, tool, args });
      }
      return handle;
    });
  }

  #describeNative(): QuickJSHandle {
    const ctx = this.#ctx;
    return ctx.newFunction("describe", (toolHandle) => {
      const tool = ctx.getString(toolHandle);
      const deferred = ctx.newPromise();
      const handle = deferred.handle.dup();
      this.#attemptedDescribes++;
      if (this.#done) {
        this.#refuse(deferred, "cancelled", "the run has ended");
      } else if (this.#attemptedDescribes > this.#limits.maxDescribeCalls) {
        this.#refuse(
          deferred,
          "tool-error",
          `describeTool limit reached: at most ${this.#limits.maxDescribeCalls} lookups per run`,
        );
      } else if (tool.length > 64) {
        this.#refuse(deferred, "invalid-args", "describeTool(name): tool name is too long");
      } else {
        const id = this.#nextDescribeId++;
        this.#pendingDescribes.set(id, deferred);
        writeMessage({ type: "describe", id, tool });
      }
      return handle;
    });
  }

  #refuse(deferred: QuickJSDeferredPromise, code: string, message: string): void {
    const handle = this.#ctx.newString(JSON.stringify({ name: "ToolError", code, message }));
    deferred.reject(handle);
    handle.dispose();
    deferred.dispose();
  }

  #logNative(): QuickJSHandle {
    const ctx = this.#ctx;
    return ctx.newFunction("log", (levelHandle, textHandle) => {
      if (this.#logCapped || this.#done) return;
      const rawLevel = ctx.getString(levelHandle);
      const level = rawLevel === "info" || rawLevel === "warn" || rawLevel === "error" ? rawLevel : "log";
      let decoded: unknown;
      try {
        decoded = JSON.parse(ctx.getString(textHandle));
      } catch {
        return;
      }
      if (typeof decoded !== "string") return;
      const wireLineCap = maxWireLogLineChars(this.#limits.maxLogLineChars);
      const wireBytesCap = maxWireLogBytes(this.#limits.maxLogBytes);
      let text = decoded;
      if (text.length > wireLineCap) text = OMITTED_LOG_SENTINEL;
      const bytes = Buffer.byteLength(text, "utf8") + 1;
      if (this.#logBytes + bytes > wireBytesCap) {
        this.#logCapped = true;
        writeMessage({
          type: "log",
          level: "warn",
          text: OMITTED_LOG_SENTINEL,
        });
        return;
      }
      this.#logBytes += bytes;
      writeMessage({ type: "log", level, text });
    });
  }

  #doneNative(): QuickJSHandle {
    const ctx = this.#ctx;
    return ctx.newFunction("done", (textHandle) => {
      const text = ctx.getString(textHandle);
      if (text.startsWith("R")) {
        const value = text.slice(1);
        if (value.length > this.#limits.maxResultChars) {
          this.#finish({
            ok: false,
            kind: "error",
            error: {
              name: "ResultTooLarge",
              message: `the return value is larger than ${this.#limits.maxResultChars} characters of JSON; return less data`,
            },
          });
          return;
        }
        this.#finish({ ok: true, value });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text.slice(1));
      } catch {
        raw = "the script failed with an unreadable error";
      }
      const info = toErrorInfo(raw);
      // An explicit memory error with no refused growth behind it (e.g. one allocation over the QuickJS limit).
      if (info.name === "InternalError" && isOutOfMemory(info)) {
        this.#finish({ ok: false, kind: "oom", error: info });
        return;
      }
      this.#finish({ ok: false, kind: "error", error: info });
    });
  }

  #drain(): void {
    if (this.#done) return;
    const jobs = this.#rt.executePendingJobs();
    if (jobs.error) {
      this.#fail(jobs.error);
      return;
    }
    jobs.dispose();
    if (
      !this.#done &&
      this.#pendingCalls.size === 0 &&
      this.#pendingDescribes.size === 0 &&
      !this.#rt.hasPendingJob()
    ) {
      this.#finish({
        ok: false,
        kind: "error",
        error: {
          name: "Deadlock",
          message:
            "the script is waiting for a promise that nothing can settle (there are no timers and no pending binding calls)",
        },
      });
    }
  }

  /** The VM threw past the shim: an interrupt (deadline), out of memory, a syntax error or a shim failure. */
  #fail(errorHandle: QuickJSHandle): void {
    let raw: unknown;
    try {
      raw = this.#ctx.dump(errorHandle);
    } catch {
      raw = "out of memory";
    }
    try {
      errorHandle.dispose();
    } catch {
      // The process exits after the run; a leaked handle does not matter then.
    }
    const info = toErrorInfo(raw);
    if (Date.now() > this.#deadline || info.message === "interrupted") {
      this.#finish({
        ok: false,
        kind: "timeout",
        error: { name: "Timeout", message: "the script did not finish within its time limit" },
      });
      return;
    }
    this.#finish({ ok: false, kind: isOutOfMemory(info) ? "oom" : "error", error: info });
  }

  /** A host-side exception (e.g. a WASM trap when an allocation inside the bindings layer fails). */
  #hostFailure(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    // Deep recursion that outruns the host stack before QuickJS's own check: the run ends, as a script error.
    if (err instanceof RangeError && /call stack/i.test(message)) {
      this.#finish({
        ok: false,
        kind: "error",
        error: { name: "RangeError", message: "Maximum call stack size exceeded" },
      });
      return;
    }
    const oom = /out of memory/i.test(message);
    this.#finish({
      ok: false,
      kind: oom ? "oom" : "error",
      error: {
        name: oom ? "InternalError" : "SandboxError",
        message: oom
          ? "out of memory"
          : message.length > MAX_WIRE_ERROR_CHARS
            ? OMITTED_ERROR_SENTINEL
            : message,
      },
    });
  }

  /**
   * Sends the outcome and exits. The runtime is not disposed: the process
   * ends here, and disposing a runtime with live objects aborts the WASM
   * module instead of returning.
   */
  #finish(outcome: DoneOutcome): void {
    if (this.#done) return;
    this.#done = true;
    clearTimeout(this.#timer);
    exitWith(outcome);
  }
}

// ---------------------------------------------------------------------------
// Main: read stdin lines, start on the first `start`, route replies.
// ---------------------------------------------------------------------------

let run: VmRun | undefined;
let started = false;
const early: Extract<IncomingMessage, { type: "reply" | "describe_reply" }>[] = [];
let buffered = "";

function readWasmBinary(wasmPath: string): ArrayBuffer {
  if (!existsSync(wasmPath) || !statSync(wasmPath).isFile()) {
    throw new Error(`QuickJS WASM artifact not found at ${wasmPath}`);
  }
  const bytes = readFileSync(wasmPath);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function onMessage(message: IncomingMessage): void {
  if (message.type === "start") {
    if (started) fatal("received a second start message");
    started = true;
    const pages = memoryPages(message.limits.memoryBytes);
    if (pages < INITIAL_PAGES) {
      exitWith({
        ok: false,
        kind: "oom",
        error: {
          name: "InternalError",
          message: `memoryBytes ${message.limits.memoryBytes} is below the ${INITIAL_PAGES * WASM_PAGE_BYTES} bytes the QuickJS build needs`,
        },
      });
      return;
    }
    let wasmBinary: ArrayBuffer;
    try {
      wasmBinary = readWasmBinary(message.wasmPath);
    } catch (err) {
      exitWith({
        ok: false,
        kind: "error",
        error: {
          name: "SandboxUnavailable",
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }
    const memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: pages });
    exitOnRefusedGrowth(memory);
    newQuickJSWASMModuleFromVariant(
      newVariant(syncVariant(variantModule), { wasmMemory: memory, wasmBinary }),
    ).then(
      (qjs) => {
        run = new VmRun(qjs, message);
        run.begin(message.code);
        for (const reply of early.splice(0)) run.reply(reply);
      },
      (err: unknown) => fatal(`could not load QuickJS: ${err instanceof Error ? err.message : String(err)}`),
    );
    return;
  }
  if (run) run.reply(message);
  else early.push(message);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  let nl = buffered.indexOf("\n");
  while (nl !== -1) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (line.trim() !== "") {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        fatal("received a message that is not JSON");
      }
      const parsed = ParentMessageSchema.safeParse(raw);
      if (!parsed.success) fatal("received an invalid message");
      onMessage(parsed.data);
    }
    nl = buffered.indexOf("\n");
  }
});
// The parent went away: nothing can reply any more.
process.stdin.on("end", () => process.exit(0));
