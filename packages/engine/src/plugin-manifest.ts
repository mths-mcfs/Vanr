import { PLUGIN_MANIFEST_VERSION, PLUGIN_SCOPES, type PluginManifest } from "@vanr/contract";
import { z } from "zod";
import { canonicalJson } from "./effects.ts";
import { sha256Hex } from "./ids.ts";
import { parsePluginCard } from "./plugin-card.ts";
import { validateProcessSpec } from "./process-spec.ts";
import { skillProblems } from "./skill-md.ts";

export { parsePluginCard };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const IDENTIFIER_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const EVENT_PATTERN_RE = /^(\*|[a-z][a-z0-9_]*(\.(\*|[a-z][a-z0-9_]*))*)$/;

const MAX_CODE_CHARS = 32_000;
const MAX_HTML_CHARS = 128_000;
const MAX_URL_CHARS = 2_048;

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const identifierSchema = z.string().regex(IDENTIFIER_RE, "must match ^[a-z][a-z0-9_-]{0,47}$");
const httpUrlSchema = z
  .string()
  .min(1)
  .max(MAX_URL_CHARS)
  .refine(isHttpUrl, "must use http or https URL scheme");
const timeoutSchema = z.number().int().min(100).max(10_000);
const codeSchema = z.string().min(1).max(MAX_CODE_CHARS);
const eventPatternSchema = z.string().min(1).max(80).regex(EVENT_PATTERN_RE, "invalid event pattern");
const toolAccessSchema = z.enum(["read", "write", "approval"]);
const authKindSchema = z.enum(["oauth", "api_key", "none"]);
const uiSlotSchema = z.enum(["app", "settings"]);
const cardToneSchema = z.enum(["neutral", "info", "success", "warning", "danger"]);

const connectorSchema = z.strictObject({
  id: identifierSchema,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500).optional(),
  serverUrl: httpUrlSchema,
  auth: authKindSchema,
  defaultToolAccess: toolAccessSchema.optional(),
});

const skillSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(1_024),
  body: z.string().trim().min(1).max(MAX_CODE_CHARS),
  license: z.string().trim().min(1).max(120).nullable().optional(),
});

const processTemplateSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500).optional(),
  spec: z.record(z.string(), z.unknown()),
});

const webhookSchema = z.strictObject({
  name: identifierSchema,
  url: httpUrlSchema,
  events: z.array(eventPatternSchema).min(1).max(20),
  untrusted: z.boolean().optional(),
});

const toolSchema = z.strictObject({
  name: identifierSchema,
  description: z.string().trim().min(1).max(500),
  access: toolAccessSchema,
  inputSchema: z.record(z.string(), z.unknown()),
  code: codeSchema,
  timeoutMs: timeoutSchema.optional(),
});

const hookSchema = z.strictObject({
  name: identifierSchema,
  events: z.array(eventPatternSchema).min(1).max(20),
  untrusted: z.boolean().optional(),
  code: codeSchema,
  timeoutMs: timeoutSchema.optional(),
});

const deskAdapterSchema = z.strictObject({
  platformLabel: z.string().trim().min(1).max(60),
  inboundCode: codeSchema,
  outboundCode: codeSchema,
  timeoutMs: timeoutSchema.optional(),
});

const uiSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300).optional(),
  slot: uiSlotSchema,
  html: z.string().min(1).max(MAX_HTML_CHARS).optional(),
  url: httpUrlSchema.optional(),
  allowTools: z.array(identifierSchema).max(20).optional(),
  allowKv: z.boolean().optional(),
});

const manifestSchema = z.strictObject({
  manifestVersion: z.literal(PLUGIN_MANIFEST_VERSION),
  slug: z.string().regex(SLUG_RE, "must match ^[a-z0-9][a-z0-9-]{1,47}$"),
  name: z.string().trim().min(1).max(80),
  version: z.string().regex(VERSION_RE, "must be a valid semver string"),
  description: z.string().trim().min(1).max(500),
  author: z.string().trim().min(1).max(120).optional(),
  icon: z.string().trim().min(1).max(64).optional(),
  accentColor: z.string().regex(HEX_COLOR_RE, "must be a #RRGGBB hex color").optional(),
  permissions: z.array(z.enum(PLUGIN_SCOPES)).max(PLUGIN_SCOPES.length),
  connectors: z.array(connectorSchema).max(5).optional(),
  skills: z.array(skillSchema).max(10).optional(),
  processTemplates: z.array(processTemplateSchema).max(10).optional(),
  webhooks: z.array(webhookSchema).max(10).optional(),
  tools: z.array(toolSchema).max(20).optional(),
  hooks: z.array(hookSchema).max(10).optional(),
  deskAdapter: deskAdapterSchema.optional(),
  ui: uiSchema.optional(),
});

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((segment) => String(segment)).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

function collectDuplicateProblems(field: string, names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates].map((name) => `${field}: duplicate identifier '${name}'`);
}

export function pluginManifestHash(manifest: PluginManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

export function validatePluginManifest(
  raw: unknown,
): { ok: true; manifest: PluginManifest; hash: string } | { ok: false; problems: string[] } {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, problems: formatZodIssues(parsed.error) };

  const data = parsed.data;
  const problems: string[] = [];

  const identifierGroups: readonly [string, readonly string[] | undefined][] = [
    ["connectors", data.connectors?.map((c) => c.id)],
    ["webhooks", data.webhooks?.map((w) => w.name)],
    ["tools", data.tools?.map((t) => t.name)],
    ["hooks", data.hooks?.map((h) => h.name)],
  ];
  for (const [field, names] of identifierGroups) {
    if (names) problems.push(...collectDuplicateProblems(field, names));
  }

  for (const [i, skill] of (data.skills ?? []).entries()) {
    for (const msg of skillProblems(skill)) {
      problems.push(`skills[${i}]: ${msg}`);
    }
  }

  const normalizedTemplates = data.processTemplates?.map((tpl, i) => {
    const result = validateProcessSpec(tpl.spec);
    if (!result.ok) {
      for (const issue of result.issues) {
        problems.push(`processTemplates[${i}].spec: ${issue.message}`);
      }
      return tpl;
    }
    return { ...tpl, spec: result.spec as Record<string, unknown> };
  });

  const permissions = new Set(data.permissions);
  const hasEvents = (data.webhooks?.length ?? 0) > 0 || (data.hooks?.length ?? 0) > 0;
  if (hasEvents && !permissions.has("events:subscribe")) {
    problems.push("permissions: 'events:subscribe' is required when webhooks or hooks are declared");
  }
  if (data.deskAdapter !== undefined && !permissions.has("desk:bridge")) {
    problems.push("permissions: 'desk:bridge' is required when deskAdapter is declared");
  }
  if (data.ui) {
    const hasHtml = data.ui.html !== undefined;
    const hasUrl = data.ui.url !== undefined;
    if (hasUrl) {
      problems.push("ui.url: remote UI frames are not supported; provide inline ui.html");
    }
    if (!hasHtml) {
      problems.push("ui: must specify inline 'html'");
    }
    if (data.ui.allowKv && !permissions.has("kv:read")) {
      problems.push("permissions: 'kv:read' is required when ui.allowKv is true");
    }
    const toolNames = new Set((data.tools ?? []).map((t) => t.name));
    for (const toolName of data.ui.allowTools ?? []) {
      if (!toolNames.has(toolName)) {
        problems.push(`ui.allowTools: unknown tool '${toolName}'`);
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems };

  const manifest: PluginManifest = normalizedTemplates
    ? { ...data, processTemplates: normalizedTemplates }
    : data;

  let hash: string;
  try {
    hash = pluginManifestHash(manifest);
  } catch (err) {
    return {
      ok: false,
      problems: [`manifest is not canonical JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  return { ok: true, manifest, hash };
}
