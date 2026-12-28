// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Runner Local Code Mode:
// - Adapted for embedded QuickJS WASM on both Node 22+ and Bun.
// - Added CODE_MODE_CHILD_FLAG, scratchDir metadata, and local op names.

import { z } from "zod";

export const CODE_MODE_CHILD_FLAG = "--vanr-code-mode-child";

/** Exit code on QuickJS WASM OOM before catch/finally; matches child.ts. */
export const OOM_EXIT_CODE = 86;

export const MAX_CODE_CHARS = 100_000;

export const RUNNER_CODE_TOOLS = ["read", "grep", "glob", "edit", "write", "bash", "undo"] as const;
export type RunnerCodeTool = (typeof RUNNER_CODE_TOOLS)[number];

export const MAX_ERROR_NAME_CHARS = 200;
export const MAX_ERROR_CHARS = 16_000;

/** Oversize wire values become fixed sentinels to prevent boundary leaks. */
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
  readonly maxLogBytes: number;
  readonly maxLogLineChars: number;
  readonly maxResultChars: number;
  readonly maxArgsChars: number;
}

export interface StartMessage {
  readonly type: "start";
  readonly code: string;
  readonly timeoutMs: number;
  readonly scratchDir: string;
  readonly limits: SandboxLimits;
}

export interface ReplyMessage {
  readonly type: "reply";
  readonly id: number;
  readonly reply: CallReply;
}

export type ParentMessage = StartMessage | ReplyMessage;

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
      tool: z.enum(RUNNER_CODE_TOOLS),
      args: z.string().max(limits.maxArgsChars),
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
