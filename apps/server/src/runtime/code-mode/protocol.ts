// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Server Code Mode:
// - Added explicit `wasmPath` and compact `tools` metadata to `StartMessage`.
// - Added `describe` / `describe_reply` frames for on-demand single-tool schema lookup.
// - Added `maxDescribeCalls` limit and Vanr-specific binding error codes.

import { z } from "zod";

/** Must match `OOM_EXIT_CODE` in child.ts; no `done` frame follows refused memory growth. */
export const OOM_EXIT_CODE = 86;

export const MAX_CODE_CHARS = 64 * 1024;

export const MAX_TOOL_NAME_CHARS = 64;

export const MAX_ERROR_NAME_CHARS = 200;
export const MAX_ERROR_CHARS = 10_000;

/** Wire caps replace oversize values with a sentinel so boundary secrets never fragment. */
export const MAX_WIRE_ERROR_NAME_CHARS = 4_096;
export const MAX_WIRE_ERROR_CHARS = 65_536;
export const MIN_WIRE_LOG_LINE_CHARS = 65_536;
export const MIN_WIRE_LOG_BYTES = 1024 * 1024;
export const OMITTED_LOG_SENTINEL = "[omitted: log line exceeded max frame size]";
export const OMITTED_ERROR_SENTINEL = "[omitted: error exceeded max frame size]";

export function maxWireLogLineChars(maxLogLineChars: number): number {
  return Math.max(MIN_WIRE_LOG_LINE_CHARS, maxLogLineChars * 2);
}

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

export interface SandboxLimits {
  readonly memoryBytes: number;
  readonly stackBytes: number;
  readonly maxCalls: number;
  readonly maxDescribeCalls: number;
  readonly maxLogBytes: number;
  readonly maxLogLineChars: number;
  readonly maxResultChars: number;
  readonly maxArgsChars: number;
}

export interface StartMessage {
  readonly type: "start";
  readonly code: string;
  readonly timeoutMs: number;
  readonly wasmPath: string;
  readonly tools: readonly ToolSummary[];
  readonly limits: SandboxLimits;
}

export interface ReplyMessage {
  readonly type: "reply";
  readonly id: number;
  readonly reply: CallReply;
}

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

export function childMessageSchema(limits: SandboxLimits) {
  return z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("call"),
      id: z.number().int().min(1),
      tool: z.string().max(MAX_TOOL_NAME_CHARS),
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

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
