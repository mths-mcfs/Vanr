// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Server Code Mode:
// - Added explicit `wasmPath` and compact `tools` metadata to `StartMessage`.
// - Added `describe` / `describe_reply` frames for on-demand single-tool schema lookup.
// - Added `maxDescribeCalls` limit and Vanr-specific binding error codes.

/**
 * Wire protocol between the sandbox parent (server process) and the sandbox
 * child process. Messages are newline-delimited JSON: parent -> child on the
 * child's stdin, child -> parent on the child's stdout.
 *
 * Each side validates what it receives. This file holds the parent side: the
 * schemas of child messages (the child is treated as hostile) and the types
 * of the messages the parent sends.
 */
import { z } from "zod";

/**
 * Exit code of a child whose engine ran out of memory: it exits from inside the refused memory growth, before any
 * more script code runs, so no `done` message comes. Must equal `OOM_EXIT_CODE` in child.ts.
 */
export const OOM_EXIT_CODE = 86;

/** Maximum accepted length of a script passed to `code_run`, in characters. */
export const MAX_CODE_CHARS = 64 * 1024;

/** Longest tool name a child may send. */
export const MAX_TOOL_NAME_CHARS = 64;

/** Display truncation limits enforced on the parent AFTER redaction. */
export const MAX_ERROR_NAME_CHARS = 200;
export const MAX_ERROR_CHARS = 10_000;

/**
 * Hard wire-protection caps enforced on the child without slicing.
 * Oversize values are replaced wholesale with a fixed non-secret sentinel so no secret
 * straddling a wire boundary can ever survive as a fragment.
 */
export const MAX_WIRE_ERROR_NAME_CHARS = 4_096;
export const MAX_WIRE_ERROR_CHARS = 65_536;
export const MIN_WIRE_LOG_LINE_CHARS = 65_536;
export const MIN_WIRE_LOG_BYTES = 1024 * 1024;
export const OMITTED_LOG_SENTINEL = "[omitted: log line exceeded max frame size]";
export const OMITTED_ERROR_SENTINEL = "[omitted: error exceeded max frame size]";

/** Hard wire-protection cap for one log line sent from child to parent before parent redaction. */
export function maxWireLogLineChars(maxLogLineChars: number): number {
  return Math.max(MIN_WIRE_LOG_LINE_CHARS, maxLogLineChars * 2);
}

/** Hard wire-protection cap for total log bytes sent from child to parent before parent redaction. */
export function maxWireLogBytes(maxLogBytes: number): number {
  return Math.max(MIN_WIRE_LOG_BYTES, maxLogBytes * 4);
}

export type LogLevel = "log" | "info" | "warn" | "error";

export interface BindingError {
  readonly name: "PermissionDenied" | "ToolError";
  readonly message: string;
  readonly code: string;
  readonly source?: string;
}

export type CallReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: BindingError };

export interface ToolSummary {
  readonly name: string;
  readonly description: string;
}

export interface ScriptError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

export type SandboxOutcome =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly kind: "error" | "timeout" | "oom" | "killed";
      readonly error: ScriptError;
    };

/** Limits of one run, sent to the child in the `start` message. */
export interface SandboxLimits {
  /** Ceiling of the WASM memory of the run, the memory the QuickJS build allocates up front included. */
  readonly memoryBytes: number;
  /** QuickJS stack limit (`runtime.setMaxStackSize`). */
  readonly stackBytes: number;
  /** Maximum binding calls per run (counted before enqueueing, including refused calls). */
  readonly maxCalls: number;
  /** Maximum `describeTool(name)` lookups per run. */
  readonly maxDescribeCalls: number;
  /** Maximum total console bytes per run; later lines are dropped. */
  readonly maxLogBytes: number;
  /** Maximum length of one console line, in characters. */
  readonly maxLogLineChars: number;
  /** Maximum length of the JSON-serialized return value, in characters. */
  readonly maxResultChars: number;
  /** Maximum length of the JSON-serialized arguments of one call, in characters. */
  readonly maxArgsChars: number;
}

/** First message of a run: what to execute and with which limits. */
export interface StartMessage {
  readonly type: "start";
  readonly code: string;
  /** Wall-clock budget left for the script when the message was sent. */
  readonly timeoutMs: number;
  /** Explicit filesystem path to the QuickJS-ng WASM binary. */
  readonly wasmPath: string;
  /** Compact metadata for `listTools()` inside the VM. */
  readonly tools: readonly ToolSummary[];
  readonly limits: SandboxLimits;
}

/** Answer to one binding call. */
export interface ReplyMessage {
  readonly type: "reply";
  readonly id: number;
  readonly reply: CallReply;
}

/** Answer to one `describeTool(name)` lookup. */
export interface DescribeReplyMessage {
  readonly type: "describe_reply";
  readonly id: number;
  readonly reply: CallReply;
}

export type ParentMessage = StartMessage | ReplyMessage | DescribeReplyMessage;

const ScriptErrorSchema = z.strictObject({
  name: z.string().max(MAX_WIRE_ERROR_NAME_CHARS),
  message: z.string().max(MAX_WIRE_ERROR_CHARS),
  stack: z.string().max(MAX_WIRE_ERROR_CHARS).optional(),
});

/**
 * Schema of child -> parent messages, built for the limits of one run so that
 * every string field is bounded.
 */
export function childMessageSchema(limits: SandboxLimits) {
  return z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("call"),
      id: z.number().int().min(1),
      tool: z.string().max(MAX_TOOL_NAME_CHARS),
      /** JSON text of the arguments. */
      args: z.string().max(limits.maxArgsChars),
    }),
    z.strictObject({
      type: z.literal("describe"),
      id: z.number().int().min(1),
      tool: z.string().max(MAX_TOOL_NAME_CHARS),
    }),
    z.strictObject({
      type: z.literal("log"),
      level: z.enum(["log", "info", "warn", "error"]),
      text: z.string().max(maxWireLogLineChars(limits.maxLogLineChars)),
    }),
    z.strictObject({
      type: z.literal("done"),
      outcome: z.discriminatedUnion("ok", [
        /** `value` is the JSON text of the return value. */
        z.strictObject({ ok: z.literal(true), value: z.string().max(limits.maxResultChars) }),
        z.strictObject({
          ok: z.literal(false),
          kind: z.enum(["error", "timeout", "oom"]),
          error: ScriptErrorSchema,
        }),
      ]),
    }),
  ]);
}

export type ChildMessage = z.infer<ReturnType<typeof childMessageSchema>>;

/** Message of any thrown value, without trusting its shape. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
