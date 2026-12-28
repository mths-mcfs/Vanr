import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type ZodType, z } from "zod";

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly params?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const unauthorized = () => new HttpError(401, "unauthorized", "Sign in to continue");
export const forbidden = (message = "You don't have permission to do that") =>
  new HttpError(403, "forbidden", message);
export const notFound = (what = "Not found") => new HttpError(404, "not_found", what);
export const badRequest = (message: string, params?: Record<string, unknown>) =>
  new HttpError(400, "invalid_request", message, params);
export const conflict = (code: string, message: string, params?: Record<string, unknown>) =>
  new HttpError(409, code, message, params);

export function errorBody(code: string, message: string, params?: Record<string, unknown>) {
  return { error: params ? { code, message, params } : { code, message } };
}

export const JSON_BODY_LIMIT = 1024 * 1024;

const tooLarge = (limit: number) =>
  new HttpError(413, "payload_too_large", "The request body is too large", { limitBytes: limit });

/** Rejects oversized Content-Length upfront and cancels stream once `limit` is exceeded. */
export async function readBodyText(req: Request, limit: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) throw tooLarge(limit);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw tooLarge(limit);
      chunks.push(next.value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** Only middleware-vetted bodies registered via `handOverBody` are reused; Hono's cache is ignored. */
const preRead = new WeakMap<Request, string>();

export function handOverBody(req: Request, text: string): void {
  preRead.set(req, text);
}

const isJsonType = (type: string | undefined) => /^application\/json\s*(?:;|$)/i.test(type ?? "");

/** Reads JSON up to `limit` (413/415); empty body becomes `{}`. */
export async function readJson<S extends ZodType>(
  c: Context,
  schema: S,
  limit = JSON_BODY_LIMIT,
): Promise<z.infer<S>> {
  const req = c.req.raw;
  const empty = !req.body || req.headers.get("content-length") === "0";
  if (!empty && !isJsonType(c.req.header("content-type")))
    throw new HttpError(415, "unsupported_media_type", "Send JSON (application/json)");
  const handed = preRead.get(req);
  let text = "";
  if (handed !== undefined) {
    if (Buffer.byteLength(handed) > limit) throw tooLarge(limit);
    text = handed;
  } else if (!empty) text = await readBodyText(req, limit);
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw badRequest("Body is not valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw badRequest("Invalid body", { issues: z.treeifyError(parsed.error) });
  }
  return parsed.data;
}

export function readQuery<S extends ZodType>(c: Context, schema: S): z.infer<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw badRequest("Invalid query", { issues: z.treeifyError(parsed.error) });
  return parsed.data;
}

export function param(c: Context, name: string): string {
  const value = c.req.param(name);
  if (!value) throw badRequest(`Missing ${name}`);
  return value;
}
