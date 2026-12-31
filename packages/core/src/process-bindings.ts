import type {
  ProcessArtifactKind,
  ProcessCustomerReturn,
  ProcessCustomerReturnKind,
  ProcessDeliverableDecl,
  ValueBinding,
} from "@vanr/contract";
import { PROCESS_ARTIFACT_KINDS, PROCESS_CUSTOMER_RETURN_KINDS } from "@vanr/contract";
import { z } from "zod";

export {
  PROCESS_ARTIFACT_KINDS,
  PROCESS_CUSTOMER_RETURN_KINDS,
  type ProcessArtifactKind,
  type ProcessCustomerReturn,
  type ProcessCustomerReturnKind,
  type ProcessDeliverableDecl,
  type ValueBinding,
};

export const PROCESS_SPEC_VERSION = 1;
export const PROCESS_SPEC_V2_VERSION = 2;
export const CUSTOMER_RETURN_TEXT_MAX = 8000;
export const CUSTOMER_RETURN_REASON_MAX = 2000;
export const MAX_JSON_DEPTH = 32;
export const MAX_PAYLOAD_JSON_CHARS = 256 * 1024;
export const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
export const STEP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const stepIdSchema = z.string().regex(STEP_ID_PATTERN);
export const specUsesBindings = (spec: { version: number }): boolean =>
  spec.version >= PROCESS_SPEC_V2_VERSION;

const CUSTOMER_RETURN_MAX = {
  text: CUSTOMER_RETURN_TEXT_MAX,
  reason: CUSTOMER_RETURN_REASON_MAX,
  summary: CUSTOMER_RETURN_TEXT_MAX,
} as const;

const BINDING_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;
const MAX_BINDING_PATH_CHARS = 200;
const MAX_BINDING_SEGMENTS = 32;
const INPUT_KEYS = new Set(["fromInput", "default"]);
const STEP_KEYS = new Set(["fromStep", "path", "default"]);
const SIZE_MSG = `Payload exceeds ${MAX_PAYLOAD_JSON_CHARS} serialized bytes`;
const DEPTH_MSG = `Payload exceeds ${MAX_JSON_DEPTH} levels`;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type Copied = { copy: JsonValue; height: number; size: number; lines: number };
type CopyFailReason =
  | "depth_exceeded"
  | "size_exceeded"
  | "invalid_binding"
  | "invalid_path"
  | "invalid_value";
type CopyFail = { reason: CopyFailReason; path: (string | number)[]; message: string };
type OnFail = (fail: CopyFail) => void;
type Metrics = { height: number; size: number; lines: number };

type BindingCopyMode = "forbid" | "ignore" | "parse";

interface CopyOptions {
  bindings: BindingCopyMode;
  defaultDepthOffset?: 0 | 1;
  onFail?: OnFail;
  path?: (string | number)[];
  resolve?: (
    binding: Record<string, unknown>,
    path: (string | number)[],
    depth: number,
  ) => Copied | undefined;
}

export const hasEnumerableSymbol = (value: object): boolean =>
  Object.getOwnPropertySymbols(value).some((sym) => Object.prototype.propertyIsEnumerable.call(value, sym));

export function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !hasEnumerableSymbol(value);
}

export function parseBindingPath(path: string): string[] | null {
  if (path.length === 0 || path.length > MAX_BINDING_PATH_CHARS) return null;
  const segments = path.split(".");
  if (segments.length > MAX_BINDING_SEGMENTS) return null;
  for (const segment of segments) {
    if (!BINDING_SEGMENT.test(segment) || FORBIDDEN_SEGMENTS.has(segment)) return null;
  }
  return segments;
}

export function isBindingCandidate(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && (Object.hasOwn(value, "fromInput") || Object.hasOwn(value, "fromStep"));
}

const report = (
  onFail: OnFail | undefined,
  reason: CopyFailReason,
  path: (string | number)[],
  message: string,
): undefined => {
  onFail?.({ reason, path, message });
  return undefined;
};

function addEntry(
  state: Metrics,
  out: { [key: string]: JsonValue },
  key: string,
  child: Copied,
  index: number,
  onFail: OnFail | undefined,
  path: (string | number)[],
): boolean {
  if (index === 0) {
    state.size = 3;
    state.lines = 2;
  }
  state.height = Math.max(state.height, child.height);
  state.lines += child.lines;
  state.size += 2 * child.lines + JSON.stringify(key).length + 2 + child.size + 1 + (index > 0 ? 1 : 0);
  if (state.size > MAX_PAYLOAD_JSON_CHARS) {
    report(onFail, "size_exceeded", path, SIZE_MSG);
    return false;
  }
  defineOwn(out, key, child.copy);
  return true;
}

function parseBindingObject(
  value: Record<string, unknown>,
  depth: number,
  active: Set<object>,
  onFail: OnFail | undefined,
  path: (string | number)[],
  defaultDepthOffset: 0 | 1,
): { copied: Copied; binding: ValueBinding; segments: string[]; defaultCopy?: Copied } | undefined {
  if (depth >= MAX_JSON_DEPTH) return report(onFail, "depth_exceeded", path, DEPTH_MSG);
  const hasFromInput = Object.hasOwn(value, "fromInput");
  if (hasFromInput && Object.hasOwn(value, "fromStep")) {
    return report(
      onFail,
      "invalid_binding",
      path,
      "A value binding cannot specify both fromInput and fromStep",
    );
  }
  const allowed = hasFromInput ? INPUT_KEYS : STEP_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      const msg =
        hasFromInput && key === "path"
          ? "A fromInput binding cannot specify path"
          : `Unrecognized key "${key}" in value binding`;
      return report(onFail, "invalid_binding", [...path, key], msg);
    }
  }

  const out: { [key: string]: JsonValue } = {};
  const state: Metrics = { height: 0, size: 2, lines: 1 };
  let entryIndex = 0;
  let binding: ValueBinding;
  let segments: string[];
  const strLeaf = (s: string): Copied => ({ copy: s, height: 0, size: JSON.stringify(s).length, lines: 1 });

  if (hasFromInput) {
    const rawPath = value.fromInput;
    const parsed = typeof rawPath === "string" ? parseBindingPath(rawPath) : null;
    if (parsed === null)
      return report(onFail, "invalid_path", [...path, "fromInput"], "Invalid binding path");
    if (!addEntry(state, out, "fromInput", strLeaf(rawPath as string), entryIndex++, onFail, path)) {
      return undefined;
    }
    binding = { fromInput: rawPath as string };
    segments = parsed;
  } else {
    const rawStep = value.fromStep;
    if (typeof rawStep !== "string" || !STEP_ID_PATTERN.test(rawStep) || FORBIDDEN_SEGMENTS.has(rawStep)) {
      return report(onFail, "invalid_binding", [...path, "fromStep"], "Invalid step id in value binding");
    }
    if (!Object.hasOwn(value, "path")) {
      return report(onFail, "invalid_binding", [...path, "path"], "A fromStep binding requires path");
    }
    const rawPath = value.path;
    const parsed = typeof rawPath === "string" ? parseBindingPath(rawPath) : null;
    if (parsed === null) return report(onFail, "invalid_path", [...path, "path"], "Invalid binding path");
    if (
      !addEntry(state, out, "fromStep", strLeaf(rawStep), entryIndex++, onFail, path) ||
      !addEntry(state, out, "path", strLeaf(rawPath as string), entryIndex++, onFail, path)
    ) {
      return undefined;
    }
    binding = { fromStep: rawStep, path: rawPath as string };
    segments = parsed;
  }

  let defaultCopy: Copied | undefined;
  if (Object.hasOwn(value, "default") && value.default !== undefined) {
    active.add(value);
    try {
      defaultCopy = copyJson(value.default, depth + defaultDepthOffset, active, new Map(), {
        bindings: "forbid",
        onFail,
        path: [...path, "default"],
      });
    } finally {
      active.delete(value);
    }
    if (defaultCopy === undefined) return undefined;
    if (!addEntry(state, out, "default", defaultCopy, entryIndex++, onFail, path)) return undefined;
    binding = { ...binding, default: defaultCopy.copy };
  }

  return {
    copied: { copy: out, height: state.height + 1, size: state.size, lines: state.lines },
    binding,
    segments,
    ...(defaultCopy === undefined ? {} : { defaultCopy }),
  };
}

export function copyJson(
  value: unknown,
  depth: number,
  active: Set<object>,
  done: Map<object, Copied>,
  options: CopyOptions = { bindings: "ignore" },
): Copied | undefined {
  const { onFail, path = [] } = options;
  if (value === null) return { copy: null, height: 0, size: 4, lines: 1 };
  if (typeof value === "boolean") return { copy: value, height: 0, size: value ? 4 : 5, lines: 1 };
  if (typeof value === "string") {
    const size = JSON.stringify(value).length;
    return size <= MAX_PAYLOAD_JSON_CHARS
      ? { copy: value, height: 0, size, lines: 1 }
      : report(onFail, "size_exceeded", path, SIZE_MSG);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { copy: value, height: 0, size: String(value).length, lines: 1 }
      : report(onFail, "invalid_value", path, "Expected a finite number");
  }
  if (typeof value !== "object") return report(onFail, "invalid_value", path, "Expected a JSON value");
  if (active.has(value)) return report(onFail, "invalid_value", path, "Payload contains a cycle");
  const known = done.get(value);
  if (known) {
    return depth + known.height <= MAX_JSON_DEPTH ? known : report(onFail, "depth_exceeded", path, DEPTH_MSG);
  }
  if (depth >= MAX_JSON_DEPTH) return report(onFail, "depth_exceeded", path, DEPTH_MSG);
  const proto = Object.getPrototypeOf(value);
  if ((!Array.isArray(value) && proto !== Object.prototype && proto !== null) || hasEnumerableSymbol(value)) {
    return report(onFail, "invalid_value", path, "Expected a plain JSON value");
  }

  if (!Array.isArray(value) && options.bindings !== "ignore" && isBindingCandidate(value)) {
    if (options.bindings === "forbid") {
      return report(onFail, "invalid_binding", path, "Nested value bindings are not allowed inside default");
    }
    if (options.resolve) {
      active.add(value);
      try {
        return options.resolve(value, path, depth);
      } finally {
        active.delete(value);
      }
    }
    const parsed = parseBindingObject(value, depth, active, onFail, path, options.defaultDepthOffset ?? 1);
    if (parsed === undefined) return undefined;
    done.set(value, parsed.copied);
    return parsed.copied;
  }

  active.add(value);
  try {
    const state: Metrics = { height: 0, size: 2, lines: 1 };
    let copy: JsonValue;
    if (Array.isArray(value)) {
      const items: JsonValue[] = [];
      if (value.length > 0) {
        state.size = 3;
        state.lines = 2;
      }
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) {
          return report(onFail, "invalid_value", [...path, i], "Payload array cannot contain holes");
        }
        const child = copyJson(value[i], depth + 1, active, done, { ...options, path: [...path, i] });
        if (child === undefined) return undefined;
        items.push(child.copy);
        state.height = Math.max(state.height, child.height);
        state.lines += child.lines;
        state.size += 2 * child.lines + child.size + 1 + (i > 0 ? 1 : 0);
        if (state.size > MAX_PAYLOAD_JSON_CHARS) return report(onFail, "size_exceeded", path, SIZE_MSG);
      }
      copy = items;
    } else {
      const keys = Object.keys(value);
      if (depth === -1 && keys.some((key) => key.length < 1 || key.length > 64)) {
        return report(onFail, "invalid_value", path, "Expected object keys of 1 to 64 characters");
      }
      const fields: { [key: string]: JsonValue } = {};
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        const child = copyJson((value as Record<string, unknown>)[key], depth + 1, active, done, {
          ...options,
          path: [...path, key],
        });
        if (child === undefined) return undefined;
        if (!addEntry(state, fields, key, child, i, onFail, path)) return undefined;
      }
      copy = fields;
    }
    const result = { copy, height: state.height + 1, size: state.size, lines: state.lines };
    if (!options.resolve) done.set(value, result);
    return result;
  } finally {
    active.delete(value);
  }
}

export const valueBindingSchema: z.ZodType<ValueBinding> = z
  .unknown()
  .transform((value, ctx): ValueBinding => {
    if (!isBindingCandidate(value)) {
      ctx.addIssue({
        code: "custom",
        message: "Expected a value binding with fromInput or fromStep and path",
      });
      return z.NEVER;
    }
    const fails: CopyFail[] = [];
    const parsed = parseBindingObject(value, -1, new Set(), (fail) => fails.push(fail), [], 1);
    if (parsed === undefined) {
      if (fails.length === 0) ctx.addIssue({ code: "custom", message: "Invalid value binding" });
      for (const fail of fails) ctx.addIssue({ code: "custom", message: fail.message, path: fail.path });
      return z.NEVER;
    }
    return parsed.binding;
  });

export const plainPayload = z.unknown().transform((value, ctx): { [key: string]: JsonValue } => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const copy = copyJson(value, -1, new Set(), new Map(), { bindings: "ignore" })?.copy;
    if (typeof copy === "object" && copy !== null && !Array.isArray(copy)) return copy;
  }
  ctx.addIssue({
    code: "custom",
    message: `Expected a plain JSON object with keys of 1 to 64 characters, no cycle, no hole, at most ${MAX_JSON_DEPTH} levels and ${MAX_PAYLOAD_JSON_CHARS} serialized bytes`,
  });
  return z.NEVER;
});

export const payloadWithBindings = z.unknown().transform((value, ctx): { [key: string]: JsonValue } => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const fails: CopyFail[] = [];
    const copy = copyJson(value, -1, new Set(), new Map(), {
      bindings: "parse",
      defaultDepthOffset: 1,
      onFail: (fail) => fails.push(fail),
      path: [],
    })?.copy;
    if (typeof copy === "object" && copy !== null && !Array.isArray(copy)) return copy;
    if (fails.some((f) => f.reason === "invalid_binding" || f.reason === "invalid_path")) {
      for (const fail of fails) ctx.addIssue({ code: "custom", message: fail.message, path: fail.path });
      return z.NEVER;
    }
  }
  ctx.addIssue({
    code: "custom",
    message: `Expected a plain JSON object with keys of 1 to 64 characters, no cycle, no hole, at most ${MAX_JSON_DEPTH} levels and ${MAX_PAYLOAD_JSON_CHARS} serialized bytes`,
  });
  return z.NEVER;
});

export const nonEmptyText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, "Expected a non-empty string");

export const textOrBinding = (max: number) =>
  z.union([
    nonEmptyText(max),
    valueBindingSchema.superRefine((binding, ctx) => {
      if (!Object.hasOwn(binding, "default") || binding.default === undefined) return;
      if (typeof binding.default !== "string" || binding.default.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "Expected a non-empty string default",
          path: ["default"],
        });
      } else if (binding.default.length > max) {
        ctx.addIssue({
          code: "custom",
          message: `Default exceeds ${max} characters`,
          path: ["default"],
        });
      }
    }),
  ]);

export const processDeliverableSchema = z.strictObject({
  key: stepIdSchema,
  kind: z.enum(PROCESS_ARTIFACT_KINDS),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  destinationId: z.string().min(1).max(64).nullable().optional(),
  required: z.boolean().optional(),
}) satisfies z.ZodType<ProcessDeliverableDecl>;

export const processDeliverablesSchema = z
  .union([z.literal("none"), z.array(processDeliverableSchema).max(50)])
  .superRefine((value, ctx) => {
    if (value === "none") return;
    const seen = new Set<string>();
    for (let i = 0; i < value.length; i++) {
      const key = value[i]?.key;
      if (key === undefined) continue;
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", message: `Deliverable key "${key}" is used twice`, path: [i, "key"] });
      }
      seen.add(key);
    }
  });

export const processCustomerReturnSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none"), reason: nonEmptyText(CUSTOMER_RETURN_REASON_MAX).optional() }),
  z.strictObject({ kind: z.literal("reply"), text: textOrBinding(CUSTOMER_RETURN_TEXT_MAX) }),
  z.strictObject({
    kind: z.literal("handoff"),
    reason: textOrBinding(CUSTOMER_RETURN_REASON_MAX),
    summary: textOrBinding(CUSTOMER_RETURN_TEXT_MAX).optional(),
  }),
]) satisfies z.ZodType<ProcessCustomerReturn>;

export interface CollectedBinding {
  binding: ValueBinding;
  path: (string | number)[];
}

export function collectBindings(
  value: unknown,
  basePath: (string | number)[] = [],
  active: Set<object> = new Set(),
): CollectedBinding[] {
  if (typeof value !== "object" || value === null || active.has(value)) return [];
  if (!Array.isArray(value) && isBindingCandidate(value)) {
    return [{ binding: value as ValueBinding, path: basePath }];
  }
  active.add(value);
  try {
    const found: CollectedBinding[] = [];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (Object.hasOwn(value, i)) found.push(...collectBindings(value[i], [...basePath, i], active));
      }
    } else if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        found.push(...collectBindings(value[key], [...basePath, key], active));
      }
    }
    return found;
  } finally {
    active.delete(value);
  }
}

export interface BindingValidationIssue {
  code:
    | "desk_missing_customer_return"
    | "unknown_step"
    | "binding_not_upstream"
    | "binding_missing_context_step";
  message: string;
  stepIds: string[];
  path?: (string | number)[];
}

export function validateSpecBindings(
  spec: {
    version: number;
    triggers: readonly { kind: string }[];
    steps: readonly {
      id: string;
      kind: string;
      context?: { steps?: readonly string[] };
      config: Record<string, unknown>;
    }[];
    customerReturn?: ProcessCustomerReturn;
  },
  ids: ReadonlySet<string>,
  reached: ReadonlySet<string>,
  upstream: ReadonlyMap<string, ReadonlySet<string>>,
): BindingValidationIssue[] {
  const issues: BindingValidationIssue[] = [];
  if (spec.triggers.some((t) => t.kind === "desk") && spec.customerReturn === undefined) {
    issues.push({
      code: "desk_missing_customer_return",
      message: 'A process with a "desk" trigger must declare customerReturn',
      stepIds: [],
      path: ["customerReturn"],
    });
  }
  if (specUsesBindings(spec)) {
    for (let i = 0; i < spec.steps.length; i++) {
      const step = spec.steps[i];
      if (step === undefined) continue;
      const collected =
        step.kind === "mutate_workspace" || step.kind === "connector_action"
          ? collectBindings(step.config.input, ["steps", i, "config", "input"])
          : step.kind === "browser_task"
            ? collectBindings(step.config, ["steps", i, "config"])
            : [];
      for (const { binding, path } of collected) {
        if (binding.fromStep === undefined) continue;
        if (!ids.has(binding.fromStep)) {
          issues.push({
            code: "unknown_step",
            message: `Step "${step.id}" binds to unknown step "${binding.fromStep}"`,
            stepIds: [step.id, binding.fromStep],
            path,
          });
        } else if (!upstream.get(step.id)?.has(binding.fromStep)) {
          issues.push({
            code: "binding_not_upstream",
            message: `Step "${step.id}" binds to "${binding.fromStep}", which does not run before it`,
            stepIds: [step.id],
            path,
          });
        } else if (!step.context?.steps?.includes(binding.fromStep)) {
          issues.push({
            code: "binding_missing_context_step",
            message: `Step "${step.id}" binds to "${binding.fromStep}" without declaring it in context.steps`,
            stepIds: [step.id],
            path,
          });
        }
      }
    }
  }
  const ret = spec.customerReturn;
  const returnFields: readonly (readonly [string, string | ValueBinding | undefined])[] =
    ret?.kind === "reply"
      ? [["text", ret.text]]
      : ret?.kind === "handoff"
        ? [
            ["reason", ret.reason],
            ["summary", ret.summary],
          ]
        : [];
  for (const [field, value] of returnFields) {
    if (value === undefined || typeof value === "string" || value.fromStep === undefined) continue;
    if (!ids.has(value.fromStep) || !reached.has(value.fromStep)) {
      issues.push({
        code: "unknown_step",
        message: `customerReturn.${field} binds to missing or unreachable step "${value.fromStep}"`,
        stepIds: [value.fromStep],
        path: ["customerReturn", field],
      });
    }
  }
  return issues;
}

export type BindingResolutionErrorCode =
  | "invalid_binding"
  | "invalid_path"
  | "missing_value"
  | "invalid_root"
  | "invalid_customer_return_value"
  | "depth_exceeded"
  | "size_exceeded";

export class BindingResolutionError extends Error {
  readonly code: BindingResolutionErrorCode;
  readonly path: readonly (string | number)[];

  constructor(code: BindingResolutionErrorCode, message: string, path: readonly (string | number)[] = []) {
    super(message);
    this.name = "BindingResolutionError";
    this.code = code;
    this.path = path;
  }
}

export interface BindingScope {
  input: Record<string, unknown>;
  steps: Record<string, Record<string, unknown>>;
}

export type ResolvedCustomerReturn =
  | { kind: "none"; reason?: string }
  | { kind: "reply"; text: string }
  | { kind: "handoff"; reason: string; summary?: string };

const toResolutionError = (fail: CopyFail | undefined, fallback: string, path: (string | number)[]) =>
  fail
    ? new BindingResolutionError(
        fail.reason === "invalid_value" ? "invalid_binding" : fail.reason,
        fail.message,
        fail.path,
      )
    : new BindingResolutionError("invalid_binding", fallback, path);

function runCopy(
  value: unknown,
  depth: number,
  options: Omit<CopyOptions, "onFail">,
  fallback: string,
): Copied {
  let failure: CopyFail | undefined;
  const copied = copyJson(value, depth, new Set(), new Map(), {
    ...options,
    onFail: (fail) => {
      failure ??= fail;
    },
  });
  if (copied === undefined) throw toResolutionError(failure, fallback, options.path ?? []);
  return copied;
}

function readAtPath(root: unknown, segments: readonly string[], path: readonly (string | number)[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new BindingResolutionError("invalid_path", `Forbidden binding segment "${segment}"`, path);
    }
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!CANONICAL_INDEX.test(segment)) return undefined;
      const index = Number(segment);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= current.length ||
        !Object.hasOwn(current, index)
      ) {
        return undefined;
      }
      current = current[index];
    } else {
      const proto = Object.getPrototypeOf(current);
      if ((proto !== Object.prototype && proto !== null) || !Object.hasOwn(current, segment))
        return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

function resolveBindingCopied(
  raw: Record<string, unknown>,
  scope: BindingScope,
  path: (string | number)[],
  depth: number,
): Copied {
  let failure: CopyFail | undefined;
  const parsed = parseBindingObject(raw, depth, new Set(), (fail) => (failure ??= fail), path, 0);
  if (parsed === undefined) throw toResolutionError(failure, "Invalid value binding", path);
  const source =
    parsed.binding.fromInput !== undefined
      ? scope.input
      : Object.hasOwn(scope.steps, parsed.binding.fromStep)
        ? scope.steps[parsed.binding.fromStep]
        : undefined;
  const resolved = readAtPath(source, parsed.segments, path);
  if (resolved === undefined) {
    if (parsed.defaultCopy !== undefined) return parsed.defaultCopy;
    throw new BindingResolutionError(
      "missing_value",
      `Binding at path "${parsed.segments.join(".")}" resolved to undefined`,
      path,
    );
  }
  return runCopy(resolved, depth, { bindings: "ignore", path }, "Binding resolved to an invalid JSON value");
}

export function resolveInputBindings(
  rawInput: Record<string, unknown> | undefined,
  scope: BindingScope,
): Record<string, unknown> {
  if (rawInput === undefined) return {};
  if (!isPlainObject(rawInput)) {
    throw new BindingResolutionError("invalid_root", "Input must be a plain object", []);
  }
  if (isBindingCandidate(rawInput)) {
    const resolved = resolveBindingCopied(rawInput, scope, [], -1).copy;
    if (!isPlainObject(resolved)) {
      throw new BindingResolutionError(
        "invalid_root",
        "Root input binding must resolve to a plain object",
        [],
      );
    }
    return resolved;
  }
  const copied = runCopy(
    rawInput,
    -1,
    {
      bindings: "parse",
      path: [],
      resolve: (binding, path, depth) => resolveBindingCopied(binding, scope, path, depth),
    },
    "Failed to resolve input bindings",
  );
  if (!isPlainObject(copied.copy)) {
    throw new BindingResolutionError("invalid_root", "Resolved input must be a plain object", []);
  }
  return copied.copy;
}

export function resolveTextBinding(
  value: unknown,
  scope: BindingScope,
  path: (string | number)[],
  max: number,
): string {
  const resolved =
    typeof value === "string"
      ? value
      : isBindingCandidate(value)
        ? resolveBindingCopied(value, scope, path, 0).copy
        : value;
  if (typeof resolved !== "string" || resolved.trim().length === 0) {
    throw new BindingResolutionError(
      "invalid_binding",
      `${path.join(".")} must resolve to a non-empty string`,
      path,
    );
  }
  if (resolved.length > max) {
    throw new BindingResolutionError("invalid_binding", `${path.join(".")} exceeds ${max} characters`, path);
  }
  return resolved;
}

function resolveReturnField(
  value: unknown,
  scope: BindingScope,
  field: "text" | "reason" | "summary",
): string {
  const path: (string | number)[] = ["customerReturn", field];
  const resolved =
    typeof value === "string"
      ? value
      : isBindingCandidate(value)
        ? resolveBindingCopied(value, scope, path, 0).copy
        : value;
  const max = CUSTOMER_RETURN_MAX[field];
  if (typeof resolved !== "string" || resolved.trim().length === 0) {
    throw new BindingResolutionError(
      "invalid_customer_return_value",
      `customerReturn.${field} must resolve to a non-empty string`,
      path,
    );
  }
  if (resolved.length > max) {
    throw new BindingResolutionError(
      "invalid_customer_return_value",
      `customerReturn.${field} exceeds ${max} characters`,
      path,
    );
  }
  return resolved;
}

export function resolveCustomerReturn(
  customerReturn: ProcessCustomerReturn,
  scope: BindingScope,
): ResolvedCustomerReturn {
  switch (customerReturn.kind) {
    case "none":
      return customerReturn.reason === undefined
        ? { kind: "none" }
        : { kind: "none", reason: resolveReturnField(customerReturn.reason, scope, "reason") };
    case "reply":
      return { kind: "reply", text: resolveReturnField(customerReturn.text, scope, "text") };
    case "handoff": {
      const reason = resolveReturnField(customerReturn.reason, scope, "reason");
      if (customerReturn.summary === undefined) return { kind: "handoff", reason };
      return {
        kind: "handoff",
        reason,
        summary: resolveReturnField(customerReturn.summary, scope, "summary"),
      };
    }
  }
}
