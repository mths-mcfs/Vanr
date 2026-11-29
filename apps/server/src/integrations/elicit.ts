// An MCP server's questions: the MRTR `input_required`, or a long task stopped in `input_required`, brings
// `inputRequests`. Each form `elicitation/create` becomes a question in the conversation; the answer goes back to the
// server under the same key. Only a flat form is fulfilled (text, number, integer, yes/no, a list of up to 6
// options, at most 5 fields): the rest is declined without asking. A request of another kind (sampling, roots) was
// not declared in the client's capabilities and the server may not send it; if it does, the call fails.
import type { schema } from "@vanr/engine/db";
import type { McpInputRequests, McpInputResponses } from "./mcp";

export const MAX_FIELDS = 5;
export const MAX_CHOICES = 6;
const MAX_TEXT = 2000;
/** The server doesn't speak the reader's language: the yes/no options are the product's default. */
export const YES = "Yes";
export const NO = "No";
const YES_WORDS = new Set(["yes", "y", "true", "confirm", "sim", "s"]);
const NO_WORDS = new Set(["no", "n", "false", "decline", "não", "nao"]);

export type FormField = schema.StoredFormField;
export type FieldKind = FormField["kind"];
/** A form `elicitation/create`, as the screen and the card show it. */
export type InputForm = schema.StoredInputForm;

export interface Forms {
  forms: InputForm[];
  /** Form keys that can't be fulfilled (a schema outside the flat shape): they are declined. */
  declined: string[];
  /** Requests of another kind (sampling, roots, elicitation by URL): the call fails. */
  unsupported: string[];
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function fieldOf(key: string, raw: unknown, required: boolean): FormField | null {
  if (!raw || typeof raw !== "object" || key.length > 100) return null;
  const p = raw as { type?: unknown; title?: unknown; description?: unknown; enum?: unknown };
  const title = str(p.title, 200) || str(p.description, 200) || key;
  if (p.type === "string" && Array.isArray(p.enum)) {
    const choices = p.enum.filter(
      (c): c is string => typeof c === "string" && c.length > 0 && c.length <= 80,
    );
    if (choices.length === 0 || choices.length !== p.enum.length || choices.length > MAX_CHOICES) return null;
    return { key, title, kind: "choice", choices, required };
  }
  const kinds: Record<string, FieldKind> = {
    string: "text",
    number: "number",
    integer: "integer",
    boolean: "boolean",
  };
  const kind = typeof p.type === "string" ? kinds[p.type] : undefined;
  return kind ? { key, title, kind, choices: [], required } : null;
}

/** Reads the server's requests. Nothing here trusts the server: size and shape are checked. */
export function formsOf(requests: McpInputRequests): Forms {
  const out: Forms = { forms: [], declined: [], unsupported: [] };
  for (const [key, req] of Object.entries(requests)) {
    const params = (req.params ?? {}) as { mode?: unknown; message?: unknown; requestedSchema?: unknown };
    if (req.method !== "elicitation/create" || (params.mode !== undefined && params.mode !== "form")) {
      out.unsupported.push(req.method === "elicitation/create" ? "elicitation/create (url)" : req.method);
      continue;
    }
    const schema = (params.requestedSchema ?? {}) as { properties?: unknown; required?: unknown };
    const props =
      schema.properties && typeof schema.properties === "object"
        ? Object.entries(schema.properties as Record<string, unknown>)
        : [];
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = props.map(([k, v]) => fieldOf(k, v, required.has(k)));
    const message = str(params.message, 1000);
    if (!message || props.length === 0 || props.length > MAX_FIELDS || fields.some((f) => f === null)) {
      out.declined.push(key);
      continue;
    }
    out.forms.push({ key, message, fields: fields as FormField[] });
  }
  return out;
}

/** Turns a text answer into the field's value; undefined when it doesn't fit. */
export function parseValue(field: FormField, raw: unknown): unknown {
  if (field.kind === "boolean") {
    if (typeof raw === "boolean") return raw;
    const w = String(raw ?? "")
      .trim()
      .toLowerCase();
    if (YES_WORDS.has(w)) return true;
    if (NO_WORDS.has(w)) return false;
    return undefined;
  }
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (field.kind === "choice") return field.choices.includes(text) ? text : undefined;
  if (field.kind === "number" || field.kind === "integer") {
    if (!/^-?\d+(\.\d+)?$/.test(text)) return undefined;
    const n = Number(text);
    if (!Number.isFinite(n) || (field.kind === "integer" && !Number.isInteger(n))) return undefined;
    return n;
  }
  if (text.length > MAX_TEXT) return undefined;
  return text;
}

/**
 * The form's content from the answers per field. A required field left empty, or a value that doesn't fit: null
 * (the whole answer is refused, so no half-filled data is sent).
 */
export function contentOf(form: InputForm, values: Record<string, unknown>): Record<string, unknown> | null {
  const content: Record<string, unknown> = {};
  for (const field of form.fields) {
    const raw = values[field.key];
    if (raw === undefined || raw === null || raw === "") {
      if (field.required) return null;
      continue;
    }
    const v = parseValue(field, raw);
    if (v === undefined || (field.required && v === "")) return null;
    content[field.key] = v;
  }
  return content;
}

/** Decline answers for what isn't asked. */
export function declinedResponses(keys: readonly string[]): McpInputResponses {
  return Object.fromEntries(keys.map((k) => [k, { action: "decline" as const }]));
}

type Ask = (text: string, choices: string[]) => Promise<{ answer: string } | null>;

/**
 * Asks each field in the conversation (one card per field) and builds the answers. No answer in time: `cancel`;
 * an answer that doesn't fit: `decline`.
 */
export async function askForms(ask: Ask, label: string, forms: Forms): Promise<McpInputResponses> {
  const out: McpInputResponses = declinedResponses(forms.declined);
  for (const form of forms.forms) {
    const values: Record<string, unknown> = {};
    let action: "accept" | "decline" | "cancel" = "accept";
    for (const field of form.fields) {
      const text =
        form.fields.length === 1 ? `${label}: ${form.message}` : `${label}: ${form.message}\n${field.title}`;
      const choices = field.kind === "boolean" ? [YES, NO] : field.kind === "choice" ? field.choices : [];
      const res = await ask(text, choices);
      if (!res) {
        action = "cancel";
        break;
      }
      values[field.key] = res.answer;
    }
    const content = action === "accept" ? contentOf(form, values) : null;
    out[form.key] = content
      ? { action: "accept", content }
      : { action: action === "cancel" ? "cancel" : "decline" };
  }
  return out;
}
