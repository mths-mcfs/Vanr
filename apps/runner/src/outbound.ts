// Every frame the runner sends is assembled here. The rule is to mask: every string of the frame, at any depth,
// goes through the secret mask, except
//   (a) a value of a closed set the protocol schema defines (a literal, an enum, the discriminator of a union),
//       derived from the schema itself and kept only when the value is one of that set; and
//   (b) an id the runner generated or the server sent in its request, listed in EXEMPT_IDS with the reason.
// Keys of an object the protocol defines are not data and stay; keys of a free value (a tool input) are masked.
// A field new in the protocol is masked without anyone listing it. Then every string and list is cut to its
// limit in the schema, and the frame is validated with that schema before it leaves. A frame that still fails
// becomes the minimal valid frame of its type (built from the ids and the error only, masked the same way), or
// is not sent, as INVALID says for each type.
import { types } from "node:util";
import { type JobSnapshot, type RunnerFrame, runnerFrame } from "@vanr/engine/runner-protocol";
import type { z } from "zod";
import { maskSecrets, StreamMasker } from "./secrets";

export type Masks = [string, string][];

/**
 * (b): the strings that go as they are, by `type:path`. Each is an id the runner made or the server sent: it
 * is how the server matches the frame to what it asked, and the runner did not read it from a CLI, a file or a
 * page.
 */
export const EXEMPT_IDS: Record<string, string> = {
  "hello:session": "the single-use session the server issued for this connection",
  "hello:jobs[].jobId": "the job id the server chose in job.start",
  "result:id": "the request id the server sent",
  "output:id": "the request id the server sent",
  "harness.event:id": "the request id the server sent",
  "harness.tool:id": "the request id the server sent",
  "harness.tool:callId": "made by the runner (randomUUID) for this tool call",
  "job.event:jobId": "the job id the server chose in job.start",
  "job.done:job.jobId": "the job id the server chose in job.start",
  "live_view.frame:agentId": "the agent id the server sent with the request",
  "live_view.stream_ended:agentId": "the agent id the server sent with the request",
  "live_view.dialog:agentId": "the agent id the server sent with the request",
  "live_view.dialog:dialog.id":
    "made by the runner (a counter) for this dialog; the person's answer names it",
};

/**
 * The free values (`z.unknown()`) whose keys stay: `result.data` is the result of an op, whose keys are the
 * result interfaces of the protocol (ExecResult, ReadResult, …), not data. Every string in it is masked.
 */
export const PROTOCOL_KEYS = new Set(["result:data"]);

// ---- the schema ----

type Def = {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  options?: z.ZodType[];
  discriminator?: string;
  values?: unknown[];
  entries?: Record<string, unknown>;
  checks?: { _zod: { def: { check: string; maximum?: number } } }[];
};
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: Def } })._zod.def;
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional"]);

/** The closed set of a literal or an enum schema, or `null` when the schema is not one. */
function closedSet(schema: z.ZodType): unknown[] | null {
  const d = defOf(schema);
  if (d.type === "literal") return d.values ?? [];
  if (d.type === "enum") return Object.values(d.entries ?? {});
  return null;
}

/** The values a union option takes at `key` (its discriminator). */
function valuesAt(option: z.ZodType, key: string): unknown[] {
  const d = defOf(option);
  if (d.type === "object") {
    const at = d.shape?.[key];
    return at ? (closedSet(at) ?? []) : [];
  }
  if (d.type === "union") return (d.options ?? []).flatMap((o) => valuesAt(o, key));
  return [];
}

function maxOf(schema: z.ZodType): number | null {
  for (const c of defOf(schema).checks ?? [])
    if (c._zod.def.check === "max_length") return c._zod.def.maximum ?? null;
  return null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const maskText = (text: string, masks: Masks): string =>
  masks.length === 0 ? text : maskSecrets(text, masks);

function setProp(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    out[key] = value;
  }
}

// ---- the walk ----

const DEPTH_MAX = 64;
const TOO_DEEP = "[too deep]";

/**
 * A free value (one the schema does not describe) with each string masked, keys too unless `keepKeys`, without
 * recursion: below `DEPTH_MAX` levels a value becomes a marker (a CLI can send a list nested 100,000 times).
 */
export function maskDeep(value: unknown, masks: Masks, keepKeys = false): unknown {
  if (typeof value === "string") return maskText(value, masks);
  if (value === null || typeof value !== "object") return value;
  const rootOut: unknown[] | Record<string, unknown> = Array.isArray(value) ? new Array(value.length) : {};
  const stack: { src: object; dst: unknown[] | Record<string, unknown>; depth: number }[] = [
    { src: value, dst: rootOut, depth: 0 },
  ];
  while (stack.length > 0) {
    const { src, dst, depth } = stack.pop() as (typeof stack)[number];
    const nextDepth = depth + 1;
    if (Array.isArray(src)) {
      const out = dst as unknown[];
      for (let i = 0; i < src.length; i++) {
        if (!(i in src)) continue;
        const item = src[i];
        if (typeof item === "string") out[i] = maskText(item, masks);
        else if (item === null || typeof item !== "object") out[i] = item;
        else if (nextDepth >= DEPTH_MAX) out[i] = TOO_DEEP;
        else {
          const child: unknown[] | Record<string, unknown> = Array.isArray(item)
            ? new Array(item.length)
            : {};
          out[i] = child;
          stack.push({ src: item, dst: child, depth: nextDepth });
        }
      }
    } else {
      const rec = src as Record<string, unknown>;
      const out = dst as Record<string, unknown>;
      const keys = Object.keys(rec);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i] as string;
        const key = keepKeys ? k : maskText(k, masks);
        const item = rec[k];
        if (typeof item === "string") setProp(out, key, maskText(item, masks));
        else if (item === null || typeof item !== "object") setProp(out, key, item);
        else if (nextDepth >= DEPTH_MAX) setProp(out, key, TOO_DEEP);
        else {
          const child: unknown[] | Record<string, unknown> = Array.isArray(item)
            ? new Array(item.length)
            : {};
          setProp(out, key, child);
          stack.push({ src: item, dst: child, depth: nextDepth });
        }
      }
    }
  }
  return rootOut;
}

const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

type CompiledNode =
  | { kind: "wrapped"; inner: CompiledNode }
  | { kind: "closed"; values: Set<unknown> }
  | { kind: "string"; exempt: boolean; max: number | null }
  | { kind: "object"; shape: Map<string, CompiledNode> }
  | { kind: "array"; element: CompiledNode; max: number | null }
  | { kind: "discriminated"; key: string; byValue: Map<unknown, CompiledNode> }
  | { kind: "union"; options: { schema: z.ZodType; node: CompiledNode }[] }
  | { kind: "primitive" }
  | { kind: "free"; keepKeys: boolean };

/** Precompiles a Zod schema into a static walker tree so per-frame walks skip `_zod.def` reflection. */
function compileNode(schema: z.ZodType, path: string, frameType: string): CompiledNode {
  let unwrapped = schema;
  let d = defOf(unwrapped);
  let isWrapped = false;
  while (WRAPPERS.has(d.type) && d.innerType) {
    isWrapped = true;
    unwrapped = d.innerType;
    d = defOf(unwrapped);
  }
  const inner = compileUnwrapped(unwrapped, d, path, frameType);
  return isWrapped ? { kind: "wrapped", inner } : inner;
}

function compileUnwrapped(schema: z.ZodType, d: Def, path: string, frameType: string): CompiledNode {
  const set = closedSet(schema);
  if (set) return { kind: "closed", values: new Set(set) };
  switch (d.type) {
    case "string":
      return {
        kind: "string",
        exempt: `${frameType}:${path}` in EXEMPT_IDS,
        max: maxOf(schema),
      };
    case "object": {
      const shape = new Map<string, CompiledNode>();
      for (const [k, v] of Object.entries(d.shape ?? {})) {
        shape.set(k, compileNode(v, join(path, k), frameType));
      }
      return { kind: "object", shape };
    }
    case "array":
      if (!d.element) return { kind: "free", keepKeys: false };
      return {
        kind: "array",
        element: compileNode(d.element, `${path}[]`, frameType),
        max: maxOf(schema),
      };
    case "union": {
      const options = d.options ?? [];
      const key = d.discriminator;
      if (key !== undefined) {
        const byValue = new Map<unknown, CompiledNode>();
        for (const o of options) {
          const vals = valuesAt(o, key);
          if (key === "type" && path === "") {
            for (const v of vals) {
              if (!byValue.has(v)) {
                byValue.set(v, compileNode(o, path, typeof v === "string" ? v : frameType));
              }
            }
          } else {
            const compiled = compileNode(o, path, frameType);
            for (const v of vals) {
              if (!byValue.has(v)) byValue.set(v, compiled);
            }
          }
        }
        return { kind: "discriminated", key, byValue };
      }
      return {
        kind: "union",
        options: options.map((o) => ({ schema: o, node: compileNode(o, path, frameType) })),
      };
    }
    case "number":
    case "boolean":
    case "bigint":
    case "null":
    case "undefined":
      return { kind: "primitive" };
    default:
      return { kind: "free", keepKeys: PROTOCOL_KEYS.has(`${frameType}:${path}`) };
  }
}

const COMPILED_FRAME = compileNode(runnerFrame, "", "");

/** The value shaped by its compiled schema: masked by default, exempt per (a) and (b), cut to limits. */
function walkCompiled(node: CompiledNode, value: unknown, masks: Masks): unknown {
  switch (node.kind) {
    case "wrapped":
      return value === undefined || value === null ? value : walkCompiled(node.inner, value, masks);
    case "closed":
      return node.values.has(value) ? value : maskDeep(value, masks);
    case "string": {
      if (typeof value !== "string") return maskDeep(value, masks);
      if (node.exempt) return value;
      const masked = maskText(value, masks);
      return node.max === null || masked.length <= node.max ? masked : masked.slice(0, node.max);
    }
    case "object": {
      if (!isRecord(value)) return maskDeep(value, masks);
      const out: Record<string, unknown> = {};
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i] as string;
        const field = node.shape.get(k);
        if (field !== undefined) out[k] = walkCompiled(field, value[k], masks);
        else setProp(out, maskText(k, masks), maskDeep(value[k], masks));
      }
      return out;
    }
    case "array": {
      if (!Array.isArray(value)) return maskDeep(value, masks);
      const len = node.max !== null && value.length > node.max ? node.max : value.length;
      const out = new Array(len);
      const element = node.element;
      for (let i = 0; i < len; i++) out[i] = walkCompiled(element, value[i], masks);
      return out;
    }
    case "discriminated": {
      if (!isRecord(value)) return maskDeep(value, masks);
      const option = node.byValue.get(value[node.key]);
      return option !== undefined ? walkCompiled(option, value, masks) : maskDeep(value, masks);
    }
    case "union": {
      for (let i = 0; i < node.options.length; i++) {
        const opt = node.options[i] as (typeof node.options)[number];
        if (opt.schema.safeParse(value).success) return walkCompiled(opt.node, value, masks);
      }
      return maskDeep(value, masks);
    }
    case "primitive":
      // A number is not text and stays; anything else in its place is masked like a free value.
      if (typeof value === "string") return maskText(value, masks);
      return value !== null && typeof value === "object" ? maskDeep(value, masks) : value;
    case "free":
      return maskDeep(value, masks, node.keepKeys);
  }
}

/** The frame with every string masked (but the exemptions) and cut; not validated yet. */
function shapeFrame(frame: unknown, masks: Masks): unknown {
  return walkCompiled(COMPILED_FRAME, frame, masks);
}

// ---- the exemptions, listed (for the tests and the review) ----

/** Every string path of each frame type, with what the walk does with it: `masked`, `closed` (a) or `id` (b). */
export function framePaths(): Map<string, Map<string, "masked" | "closed" | "id" | "free">> {
  const out = new Map<string, Map<string, "masked" | "closed" | "id" | "free">>();
  const visit = (
    type: string,
    schema: z.ZodType,
    path: string,
    into: Map<string, "masked" | "closed" | "id" | "free">,
  ) => {
    const d = defOf(schema);
    if (WRAPPERS.has(d.type) && d.innerType) return visit(type, d.innerType, path, into);
    if (closedSet(schema)) return void into.set(path, "closed");
    if (d.type === "string") into.set(path, `${type}:${path}` in EXEMPT_IDS ? "id" : "masked");
    else if (d.type === "object")
      for (const [k, v] of Object.entries(d.shape ?? {})) visit(type, v, join(path, k), into);
    else if (d.type === "array" && d.element) visit(type, d.element, `${path}[]`, into);
    else if (d.type === "union") for (const o of d.options ?? []) visit(type, o, path, into);
    else if (!["number", "boolean", "bigint", "null", "undefined"].includes(d.type)) into.set(path, "free");
  };
  for (const option of FRAME_OPTIONS) {
    const type = String(valuesAt(option, "type")[0]);
    const into = out.get(type) ?? new Map();
    visit(type, option, "", into);
    out.set(type, into);
  }
  return out;
}

/** Each object schema of a frame (the two `result` frames apart), cached once. */
const FRAME_OPTIONS: z.ZodType[] = (() => {
  const out: z.ZodType[] = [];
  const add = (s: z.ZodType) => {
    const d = defOf(s);
    if (d.type === "union") for (const o of d.options ?? []) add(o);
    else out.push(s);
  };
  add(runnerFrame);
  return out;
})();

const OPTION_BY_TYPE = (() => {
  const out = new Map<unknown, z.ZodType | Map<unknown, z.ZodType>>();
  for (const o of FRAME_OPTIONS) {
    const okVals = valuesAt(o, "ok");
    for (const t of valuesAt(o, "type")) {
      if (okVals.length > 0) {
        let byOk = out.get(t);
        if (!(byOk instanceof Map)) {
          byOk = new Map<unknown, z.ZodType>();
          out.set(t, byOk);
        }
        for (const ok of okVals) byOk.set(ok, o);
      } else {
        out.set(t, o);
      }
    }
  }
  return out;
})();

/** The most jobs a `hello` carries (the rest goes as `job.done` after the welcome). */
export const HELLO_JOBS_MAX = (() => {
  const hello = OPTION_BY_TYPE.get("hello");
  const jobs = hello && !(hello instanceof Map) ? defOf(hello).shape?.jobs : undefined;
  return (jobs && maxOf(jobs)) ?? 200;
})();

// ---- an invalid frame ----

const ID_MAX = 64;
const idOf = (v: unknown): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= ID_MAX ? v : null;
const field = (frame: unknown, key: string): unknown => (isRecord(frame) ? frame[key] : undefined);

/**
 * What goes in place of an invalid frame, by type. First the frame is repaired: only the part that failed goes
 * (an item of a list, an optional field, a nullable one set to null, a required one set to the neutral value
 * of its type), the rest stays as it is, since the server stores what it gets (a hello overwrites the
 * environment's row, a job.done finishes the task); the outcome (`status`, `exitCode`, `ok`) changes only when
 * it is the field that failed. What cannot be repaired (a closed value, an id) becomes the form below, built only from the frame's ids and the error; `null`: the frame is dropped
 * and the runner goes on (the log says it). A frame over the socket's size limit is invalid too (see fit).
 */
export const INVALID: Record<RunnerFrame["type"], string> = {
  hello:
    "each failing field neutral (unknown, none, paused); a failing job leaves the hello and goes after the welcome",
  pong: "a pong with at = 0",
  result:
    "an internal error with the request id; dropped without a valid id (the server's request times out)",
  output: "a stderr piece that says a piece could not be sent",
  "job.event": "a line that says the event could not be sent",
  "job.done":
    "the failing field dropped (usage, diff, an item); the job failed with the error only without a valid status",
  "runner.state": "dropped; the state goes again in the next hello",
  "cli.changed": "the failing CLI left out; dropped if nothing is left",
  "harness.event": "a text that says the event could not be sent",
  "harness.tool": "the tool call with an empty input",
  "access.changed": "the failing folder left out; no access if the tools fail",
  "sandbox.changed": "the sandbox unavailable, with the error as the reason",
  "live_view.frame": "dropped (the next frame replaces it); a 0 size would misplace the person's clicks",
  "live_view.stream_ended": "the stream ended with reason error; dropped without a valid agent id",
  "live_view.dialog":
    "the dialog shown as closed (handing back answers it); dropped without a valid agent id",
};

const NO_TOOLS = { claude: false, codex: false, commands: false, browser: false };
/** The neutral value of each field of a hello, for the one that fails. */
const HELLO_NEUTRAL: Record<string, unknown> = {
  version: "unknown",
  protocol: 0,
  os: "unknown",
  arch: "unknown",
  hostname: "unknown",
  workDir: null,
  paused: true,
  access: { folders: [], tools: NO_TOOLS },
  browser: false,
  executors: [],
  cli: {},
  jobs: [],
  sandbox: { state: "unavailable", engine: null, reason: null },
  codeMode: false,
  features: [],
};

// The values of `process.platform` and `process.arch`: a closed set Node defines.
const OS_NAMES = new Set([
  "aix",
  "android",
  "cygwin",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
]);
const ARCH_NAMES = new Set([
  "arm",
  "arm64",
  "ia32",
  "loong64",
  "mips",
  "mipsel",
  "ppc",
  "ppc64",
  "riscv64",
  "s390",
  "s390x",
  "x64",
]);
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * The hello of a runner that does not know its secrets yet (it just started, or every read failed): nothing in
 * it is text from outside. Closed values, numbers and booleans stay; the version, the system and the features
 * stay only when they are what the runner itself makes (a version number, a Node platform, a known feature);
 * the session is the server's. The host name, the work folder, the folders, the CLI states, the sandbox's
 * reason and the jobs go neutral, and the real hello follows once the secrets are read (a new connection: the
 * server reads only the first hello of each one).
 */
export function neutralHello(
  frame: Extract<RunnerFrame, { type: "hello" }>,
  features: readonly string[],
): RunnerFrame {
  return {
    type: "hello",
    ...(frame.session !== undefined ? { session: frame.session } : {}),
    version: VERSION_RE.test(frame.version) ? frame.version : "unknown",
    protocol: frame.protocol,
    os: OS_NAMES.has(frame.os) ? frame.os : "unknown",
    arch: ARCH_NAMES.has(frame.arch) ? frame.arch : "unknown",
    hostname: "unknown",
    workDir: null,
    paused: frame.paused,
    access: { folders: [], tools: frame.access.tools },
    browser: frame.browser,
    executors: frame.executors,
    cli: {},
    jobs: [],
    sandbox: { ...frame.sandbox, reason: null },
    ...(frame.codeMode === true ? { codeMode: true } : {}),
    features: frame.features.filter((f) => features.includes(f)),
  };
}

function minimal(type: string, frame: unknown, why: string): unknown {
  const id = idOf(field(frame, "id"));
  const at = new Date().toISOString();
  switch (type) {
    case "pong":
      return { type, at: 0 };
    case "result":
      return id && { type, id, ok: false, error: { code: "internal", message: why } };
    case "output":
      return id && { type, id, stream: "stderr", chunk: `[${why}]` };
    case "job.event": {
      const jobId = idOf(field(frame, "jobId"));
      return jobId && { type, jobId, kind: "line", line: why, at };
    }
    case "job.done": {
      const jobId = idOf(field(field(frame, "job"), "jobId"));
      return (
        jobId && {
          type,
          job: {
            jobId,
            status: "failed",
            exitCode: null,
            result: why,
            files: [],
            session: null,
            startedAt: null,
            endedAt: at,
            denied: [],
            blocked: [],
          },
        }
      );
    }
    case "harness.event":
      return id && { type, id, event: { kind: "text", text: why } };
    case "harness.tool": {
      const callId = idOf(field(frame, "callId"));
      const name = field(frame, "name");
      return (
        id && callId && { type, id, callId, name: typeof name === "string" ? name : "unknown", input: {} }
      );
    }
    case "access.changed":
      return { type, access: { folders: [], tools: NO_TOOLS } };
    case "sandbox.changed":
      return { type, sandbox: { state: "unavailable", engine: null, reason: why } };
    case "live_view.stream_ended": {
      const agentId = idOf(field(frame, "agentId"));
      return agentId && { type, agentId, reason: "error" };
    }
    case "live_view.dialog": {
      const agentId = idOf(field(frame, "agentId"));
      return agentId && { type, agentId, dialog: null };
    }
    default:
      return null;
  }
}

/** The frame's own schema (the option of the union its `type`, and `ok`, choose). */
function optionOf(frame: unknown): z.ZodType | undefined {
  const entry = OPTION_BY_TYPE.get(field(frame, "type"));
  return entry instanceof Map ? entry.get(field(frame, "ok")) : entry;
}

type Fix =
  | { holder: unknown[]; key: number; how: "remove" }
  | { holder: Record<string, unknown>; key: string; how: "delete" | "null" }
  | { holder: Record<string, unknown>; key: string; how: "set"; value: unknown };

/**
 * Where the part of `frame` at an issue's path can be taken out: the deepest item of a list, optional field
 * (or field with a default) or nullable field on the way. A job that fails leaves a hello whole, and a hello's
 * field with no such place becomes its neutral value. `null`: nothing to take out (the frame is replaced).
 */
const NONE = Symbol("no neutral value");

/**
 * Required fields whose neutral value would do harm on the other side, so a frame that fails there is not
 * repaired: the size of a live frame is how the viewer maps the person's clicks onto the page (0 would put
 * every click at the left edge); the next frame replaces a dropped one.
 */
export const NO_NEUTRAL = new Set(["live_view.frame:width", "live_view.frame:height"]);

/**
 * The neutral value of a schema's type: a list `[]`, a text `""`, a number 0, a record `{}`, and an object
 * made of the neutral values of its required fields (an optional one left out, a nullable one null). `NONE`
 * when some part has none (an enum, a literal, a boolean, a free value).
 */
function neutralOf(schema: z.ZodType): unknown {
  const d = defOf(schema);
  if (d.type === "array") return [];
  if (d.type === "record") return {};
  if (d.type === "string") return "";
  if (d.type === "number") return 0;
  if (d.type !== "object") return NONE;
  const out: Record<string, unknown> = {};
  for (const [k, field] of Object.entries(d.shape ?? {})) {
    const f = defOf(field);
    if (f.type === "optional" || f.type === "default") continue;
    if (f.type === "nullable") {
      out[k] = null;
      continue;
    }
    const v = neutralOf(field);
    if (v === NONE) return NONE;
    out[k] = v;
  }
  return out;
}

function fixAt(frame: Record<string, unknown>, path: PropertyKey[]): Fix | null {
  if (
    frame.type === "hello" &&
    path[0] === "jobs" &&
    typeof path[1] === "number" &&
    Array.isArray(frame.jobs)
  )
    return { holder: frame.jobs, key: path[1], how: "remove" };
  let schema = optionOf(frame);
  let holder: unknown = frame;
  let best: Fix | null = null;
  // The failing field itself, when the walk reaches it: where a required field gets its neutral value.
  let last: { holder: Record<string, unknown>; key: string; schema: z.ZodType; at: string } | null = null;
  const steps: string[] = [];
  for (const key of path) {
    if (!schema || holder === null || typeof holder !== "object") break;
    steps.push(typeof key === "number" ? "[]" : String(key));
    let d = defOf(schema);
    while (WRAPPERS.has(d.type) && d.innerType) d = defOf(d.innerType);
    const child = d.type === "object" ? d.shape?.[String(key)] : d.type === "array" ? d.element : undefined;
    if (Array.isArray(holder) && typeof key === "number") best = { holder, key, how: "remove" };
    else if (isRecord(holder) && typeof key === "string")
      for (
        let c = child ? defOf(child) : undefined;
        c && WRAPPERS.has(c.type);
        c = c.innerType && defOf(c.innerType)
      ) {
        if (c.type === "optional" || c.type === "default") best = { holder, key, how: "delete" };
        else if (c.type === "nullable") best = { holder, key, how: "null" };
      }
    last =
      isRecord(holder) && typeof key === "string" && child
        ? { holder, key, schema: child, at: steps.join(".").replace(/\.\[\]/g, "[]") }
        : null;
    holder = (holder as Record<PropertyKey, unknown>)[key as string];
    schema = child;
  }
  if (best) return best;
  // A required field with no optional part around it takes the neutral value of its type: the rest of the
  // frame, and its outcome (`status`, `exitCode`, `ok`), stay. A closed value (an enum, a literal, a boolean),
  // an id and a free value have no neutral one.
  if (last && path.length === steps.length) {
    const neutral = neutralOf(last.schema);
    const at = `${String(frame.type)}:${last.at}`;
    const id = at in EXEMPT_IDS || NO_NEUTRAL.has(at);
    if (neutral !== NONE && !id && JSON.stringify(last.holder[last.key]) !== JSON.stringify(neutral))
      return { holder: last.holder, key: last.key, how: "set", value: neutral };
  }
  const top = path[0];
  if (frame.type === "hello" && typeof top === "string" && top in HELLO_NEUTRAL)
    return { holder: frame, key: top, how: "set", value: structuredClone(HELLO_NEUTRAL[top]) };
  return null;
}

/**
 * Takes out, in one pass, the place of every issue (the items of a list are filtered at once, from the last),
 * and goes again until the frame is valid or nothing is left to take out. No count limits it: each pass takes
 * something out of a finite frame.
 */
function repair(frame: Record<string, unknown>): RunnerFrame | null {
  for (;;) {
    const parsed = runnerFrame.safeParse(frame);
    if (parsed.success) return parsed.data;
    const fixes: Fix[] = [];
    for (const issue of parsed.error.issues) {
      const fix = fixAt(frame, issue.path);
      if (!fix) return null;
      fixes.push(fix);
    }
    const removals = new Map<unknown[], Set<number>>();
    for (const fix of fixes) {
      if (fix.how === "remove")
        removals.set(fix.holder, (removals.get(fix.holder) ?? new Set()).add(fix.key));
      else if (fix.how === "delete") delete fix.holder[fix.key];
      else if (fix.how === "null") fix.holder[fix.key] = null;
      else if (fix.how === "set") fix.holder[fix.key] = fix.value;
    }
    for (const [list, at] of removals) for (const i of [...at].sort((a, b) => b - a)) list.splice(i, 1);
  }
}

function validated(shaped: unknown): RunnerFrame | null {
  const parsed = runnerFrame.safeParse(shaped);
  return parsed.success ? parsed.data : null;
}

const OMIT = Symbol("wire-omit");
const WIRE_ABORT = Symbol("wire-abort");
const TO_WIRE_RECURSION_MAX = 512;

function unwrapToWire(value: unknown, key: string): unknown {
  if (value === null) return null;
  let t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value as number) ? ((value as number) === 0 ? 0 : value) : null;
  if (t === "bigint") return (value as bigint).toString();
  if (t !== "object") return OMIT;

  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") {
    value = toJSON.call(value, key);
    if (value === null) return null;
    t = typeof value;
    if (t === "string" || t === "boolean") return value;
    if (t === "number")
      return Number.isFinite(value as number) ? ((value as number) === 0 ? 0 : value) : null;
    if (t === "bigint") return (value as bigint).toString();
    if (t !== "object") return OMIT;
  }

  if (types.isBoxedPrimitive(value)) {
    if (types.isNumberObject(value)) {
      const n = Number(value);
      return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
    }
    if (types.isStringObject(value)) return String(value);
    if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
    if (types.isBigIntObject(value)) throw WIRE_ABORT;
  }
  return value;
}

type WireIterFrame =
  | { kind: "array"; src: unknown[]; out: unknown[]; idx: number; len: number }
  | {
      kind: "object";
      src: Record<string, unknown>;
      out: Record<string, unknown>;
      keys: string[];
      idx: number;
    };

function makeWireIterFrame(obj: object): WireIterFrame {
  if (Array.isArray(obj)) {
    return { kind: "array", src: obj, out: new Array(obj.length), idx: 0, len: obj.length };
  }
  const rec = obj as Record<string, unknown>;
  return { kind: "object", src: rec, out: {}, keys: Object.keys(rec), idx: 0 };
}

function toWireIterative(rootObj: object, ancestors: Set<object>): unknown {
  const rootFrame = makeWireIterFrame(rootObj);
  ancestors.add(rootObj);
  const stack: WireIterFrame[] = [rootFrame];
  try {
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as WireIterFrame;
      if (top.kind === "array") {
        if (top.idx >= top.len) {
          ancestors.delete(top.src);
          stack.pop();
          continue;
        }
        const i = top.idx++;
        if (!(i in top.src)) {
          top.out[i] = null;
          continue;
        }
        const norm = unwrapToWire(top.src[i], String(i));
        if (norm === OMIT) {
          top.out[i] = null;
        } else if (norm === null || typeof norm !== "object") {
          top.out[i] = norm;
        } else {
          if (ancestors.has(norm)) throw WIRE_ABORT;
          ancestors.add(norm);
          const child = makeWireIterFrame(norm);
          top.out[i] = child.out;
          stack.push(child);
        }
      } else {
        if (top.idx >= top.keys.length) {
          ancestors.delete(top.src);
          stack.pop();
          continue;
        }
        const k = top.keys[top.idx++] as string;
        const norm = unwrapToWire(top.src[k], k);
        if (norm === OMIT) continue;
        if (norm === null || typeof norm !== "object") {
          setProp(top.out, k, norm);
        } else {
          if (ancestors.has(norm)) throw WIRE_ABORT;
          ancestors.add(norm);
          const child = makeWireIterFrame(norm);
          setProp(top.out, k, child.out);
          stack.push(child);
        }
      }
    }
  } finally {
    for (let i = stack.length - 1; i >= 0; i--) ancestors.delete((stack[i] as WireIterFrame).src);
  }
  return rootFrame.out;
}

function toWireRec(value: unknown, key: string, ancestors: Set<object>, depth: number): unknown {
  const norm = unwrapToWire(value, key);
  if (norm === null || typeof norm !== "object") return norm;
  if (ancestors.has(norm)) throw WIRE_ABORT;
  if (depth >= TO_WIRE_RECURSION_MAX) return toWireIterative(norm, ancestors);
  ancestors.add(norm);
  try {
    if (Array.isArray(norm)) {
      const len = norm.length;
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        if (!(i in norm)) {
          out[i] = null;
          continue;
        }
        const item = toWireRec(norm[i], String(i), ancestors, depth + 1);
        out[i] = item === OMIT ? null : item;
      }
      return out;
    }
    const rec = norm as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(rec);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      const item = toWireRec(rec[k], k, ancestors, depth + 1);
      if (item !== OMIT) setProp(out, k, item);
    }
    return out;
  } finally {
    ancestors.delete(norm);
  }
}

/**
 * In-memory normalizer matching `JSON.stringify(value, bigintReplacer)` + `JSON.parse`: calls `.toJSON(key)`,
 * normalizes `-0` to `0`, `NaN`/`Infinity` to `null`, `bigint` to string, omits `undefined`/functions/symbols
 * in objects (converting them and sparse array holes to `null` in arrays), unwraps boxed primitives, accepts
 * shared DAG references while rejecting true cycles (`null`), and switches to an iterative stack past depth 512.
 */
export function toWireFast(value: unknown): unknown {
  try {
    const out = toWireRec(value, "", new Set<object>(), 0);
    return out === OMIT ? null : out;
  } catch {
    return null;
  }
}

/**
 * The frame as it goes to the server: as the wire will carry it, masked (all but the exemptions), cut to the
 * schema, valid. A frame that still fails the schema is repaired or replaced as INVALID says for its type (or
 * `null`: it is not sent).
 */
export function assemble(frame: RunnerFrame, masks: Masks): RunnerFrame | null {
  const wire = toWireFast(frame);
  const shaped = wire === null ? null : shapeFrame(wire, masks);
  const parsed = runnerFrame.safeParse(shaped);
  if (parsed.success) return parsed.data;
  // The error text names where the frame failed and how, not the value; it is masked like any other text.
  const issue = parsed.error.issues[0];
  const why = `The runner could not send this ${frame.type} (${issue ? `${issue.path.join(".")}: ${issue.code}` : "invalid"})`;
  if (isRecord(shaped)) {
    const repaired = repair(shaped);
    // A cli.changed with nothing left would erase what the server knows: it does not go.
    if (shaped.type === "cli.changed")
      return repaired?.type === "cli.changed" && Object.keys(repaired.cli).length ? repaired : null;
    if (repaired) return repaired;
  }
  const fallback = minimal(frame.type, frame, why);
  return fallback ? validated(shapeFrame(toWireFast(fallback), masks)) : null;
}

/** A job snapshot as it goes to the server (in `job.done`, `hello` and `job.status`), masked and valid. */
export function assembleSnapshot(job: JobSnapshot, masks: Masks): JobSnapshot {
  const frame = assemble({ type: "job.done", job }, masks);
  if (frame?.type !== "job.done") throw new Error("a job.done frame with a valid job id always assembles");
  return frame.job;
}

// ---- the size of a frame ----

/**
 * The most a frame takes on the socket, in bytes. The server closes the runner's socket over 4 MiB
 * (its `MAX_FRAME` for this socket counts characters: a byte count is never smaller).
 */
export const FRAME_BYTES_MAX = 4 * 1024 * 1024;
/** What the jobs of a hello may take, with room for the rest; the jobs that do not fit go after the welcome. */
export const HELLO_JOBS_BYTES = 1024 * 1024;
const CUT_MARK = "\n[cut by the runner: the frame was over the size limit]";
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** The longest string of a value, where it is, without recursion. */
function longest(
  value: unknown,
): { holder: Record<PropertyKey, unknown>; key: PropertyKey; size: number } | null {
  let best: { holder: Record<PropertyKey, unknown>; key: PropertyKey; size: number } | null = null;
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    for (const [k, item] of Object.entries(v)) {
      if (typeof item === "string") {
        const size = item.length;
        if (!best || size > best.size)
          best = { holder: v as Record<PropertyKey, unknown>, key: Array.isArray(v) ? Number(k) : k, size };
      } else if (item !== null && typeof item === "object") stack.push(item);
    }
  }
  return best;
}

/**
 * A valid frame over the size limit, made to fit, or `null`: a hello leaves its last jobs out (they go after
 * the welcome), a result becomes `too_large`, a browser frame is dropped (the next one replaces it), and any
 * other frame has its longest strings cut, marked, until it fits (a job.done with a huge diff goes with the
 * diff cut, not lost).
 */
function fit(frame: RunnerFrame, masks: Masks): RunnerFrame | null {
  if (frame.type === "live_view.frame") return null;
  if (frame.type === "result")
    return assemble(
      {
        type: "result",
        id: frame.id,
        ok: false,
        error: { code: "too_large", message: "The result was over the frame size limit" },
      },
      masks,
    );
  const out = structuredClone(frame);
  if (out.type === "hello") while (out.jobs.length && bytes(out) > FRAME_BYTES_MAX) out.jobs.pop();
  for (let i = 0; i < 64 && bytes(out) > FRAME_BYTES_MAX; i++) {
    const at = longest(out);
    if (!at || at.size <= CUT_MARK.length) break;
    const text = at.holder[at.key as string] as string;
    at.holder[at.key as string] = text.slice(0, Math.floor(text.length / 2)) + CUT_MARK;
  }
  const parsed = runnerFrame.safeParse(out);
  return parsed.success && bytes(parsed.data) <= FRAME_BYTES_MAX ? parsed.data : null;
}

const fitsFrameBytes = (json: string) =>
  json.length * 3 <= FRAME_BYTES_MAX || Buffer.byteLength(json) <= FRAME_BYTES_MAX;

export interface SerializedFrame {
  frame: RunnerFrame;
  json: string;
}

/**
 * The one way a frame becomes what goes on the socket: assembled (masked, cut, valid), serialized, and made
 * to fit the socket's size limit. Returns both the post-`fit` frame and its JSON string, or `null`.
 */
export function prepare(frame: RunnerFrame, masks: Masks): SerializedFrame | null {
  const out = assemble(frame, masks);
  if (!out) return null;
  const json = JSON.stringify(out);
  if (fitsFrameBytes(json)) return { frame: out, json };
  const fitted = fit(out, masks);
  return fitted ? { frame: fitted, json: JSON.stringify(fitted) } : null;
}

/**
 * The one way a frame becomes what goes on the socket: assembled (masked, cut, valid), serialized, and made
 * to fit the socket's size limit. `null`: nothing goes.
 */
export function serialize(frame: RunnerFrame, masks: Masks): string | null {
  return prepare(frame, masks)?.json ?? null;
}

// ---- flows ----

/**
 * Frames that carry pieces of one text (the text deltas of a harness turn, the output of a command, the lines
 * of a job) go through one stream masker per flow, so a secret split between two frames does not go out in
 * either; `end` gives the tail it held, which goes before the flow's last frame. The masks are read again at
 * each piece (`masks()`): a secret that appears in the middle of a flow masks what comes after it.
 */
export class Flows {
  private readonly open = new Map<string, StreamMasker>();

  constructor(private readonly masks: () => Masks) {}

  push(key: string, text: string): string {
    let m = this.open.get(key);
    if (!m) {
      m = new StreamMasker(this.masks);
      this.open.set(key, m);
    }
    return m.push(text);
  }

  end(key: string): string {
    const m = this.open.get(key);
    this.open.delete(key);
    return m ? m.end() : "";
  }

  keys(): string[] {
    return [...this.open.keys()];
  }
}
