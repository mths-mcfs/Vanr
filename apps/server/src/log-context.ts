import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface LogContext {
  requestId?: string;
  runId?: string;
  processRunId?: string;
  workspaceId?: string;
}

const LOG_CONTEXT_KEYS = ["requestId", "runId", "processRunId", "workspaceId"] as const;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const storage = new AsyncLocalStorage<LogContext>();

export function getLogContext(): LogContext | undefined {
  return storage.getStore();
}

export function runWithLogContext<T>(patch: LogContext, fn: () => T): T {
  const parent = storage.getStore();
  let next: LogContext | undefined;
  for (const key of LOG_CONTEXT_KEYS) {
    const value = patch[key];
    if (typeof value === "string" && value.length > 0) {
      if (!next) next = { ...parent };
      next[key] = value;
    }
  }
  return next ? storage.run(next, fn) : fn();
}

export function sanitizeRequestId(raw: string | null | undefined): string {
  return typeof raw === "string" && REQUEST_ID_RE.test(raw) ? raw : randomUUID();
}
