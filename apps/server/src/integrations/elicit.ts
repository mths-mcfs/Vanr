// MCP elicitation forms: only flat forms (up to 5 fields, 6 options) are prompted; other schemas decline and unsupported request kinds fail.
import type { schema } from "@vanr/engine/db";
import type { McpInputRequests, McpInputResponses } from "./mcp";

const MAX_FIELDS = 5;
const MAX_CHOICES = 6;
const MAX_TEXT = 2000;
const YES = "Yes";
const NO = "No";
const YES_WORDS = new Set(["yes", "y", "true", "confirm", "sim", "s"]);
const NO_WORDS = new Set(["no", "n", "false", "decline", "não", "nao"]);

type FormField = schema.StoredFormField;
type FieldKind = FormField["kind"];
export type InputForm = schema.StoredInputForm;

export interface Forms {
  forms: InputForm[];
  declined: string[];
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

function parseValue(field: FormField, raw: unknown): unknown {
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
  // The option as the server wrote it, spaces and all: the server compares it to its own list.
  if (field.kind === "choice")
    return field.choices.find((c) => c === raw) ?? field.choices.find((c) => c === text);
  if (field.kind === "number" || field.kind === "integer") {
    if (!/^-?\d+(\.\d+)?$/.test(text)) return undefined;
    const n = Number(text);
    if (!Number.isFinite(n) || (field.kind === "integer" && !Number.isInteger(n))) return undefined;
    return n;
  }
  if (text.length > MAX_TEXT) return undefined;
  return text;
}

/** Returns null if any required field is empty or invalid so no partial data is sent. */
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

export function declinedResponses(keys: readonly string[]): McpInputResponses {
  return Object.fromEntries(keys.map((k) => [k, { action: "decline" as const }]));
}

type Ask = (text: string, choices: string[]) => Promise<{ answer: string } | null>;

export async function askForms(ask: Ask, label: string, forms: Forms): Promise<McpInputResponses> {
  const out: McpInputResponses = declinedResponses(forms.declined);
  for (const form of forms.forms) {
    const values: Record<string, unknown> = {};
    for (const field of form.fields) {
      const text =
        form.fields.length === 1 ? `${label}: ${form.message}` : `${label}: ${form.message}\n${field.title}`;
      const choices = field.kind === "boolean" ? [YES, NO] : field.kind === "choice" ? field.choices : [];
      const res = await ask(text, choices);
      if (!res) return { ...out, [form.key]: { action: "cancel" } };
      values[field.key] = res.answer;
    }
    const content = contentOf(form, values);
    out[form.key] = content ? { action: "accept", content } : { action: "decline" };
  }
  return out;
}
