import { SERVER_ERROR_CODES } from "./error-codes.ts";

export type ServerErrorCode = (typeof SERVER_ERROR_CODES)[number];

/** `invalid_response` exists only client-side; the other codes match server errors. */
export type ClientErrorCode = "canceled" | "invalid_response" | "network" | "timeout";

/** `http_<status>` when no envelope or unknown code is returned. */
export type ErrorCode = ClientErrorCode | ServerErrorCode | `http_${number}`;

const KNOWN: ReadonlySet<string> = new Set(SERVER_ERROR_CODES);

export const isServerErrorCode = (code: string): code is ServerErrorCode => KNOWN.has(code);

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  "network",
  "timeout",
  "rate_limit",
  "overloaded",
  "offline",
  "unreachable",
]);

export interface ApiErrorInit {
  status: number;
  code: ErrorCode;
  message: string;
  rawCode?: string;
  params?: Record<string, unknown>;
  cause?: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly rawCode: string;
  readonly params: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(init: ApiErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.rawCode = init.rawCode ?? init.code;
    this.params = init.params;
    this.retryable = RETRYABLE_CODES.has(this.code) || RETRYABLE_STATUS.has(init.status);
  }
}

export const isApiError = (err: unknown): err is ApiError => err instanceof ApiError;

export const isStaleVersion = (err: unknown): boolean =>
  isApiError(err) && err.status === 409 && err.code === "version.stale";
