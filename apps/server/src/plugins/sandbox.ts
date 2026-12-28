import type { PluginKvEntry, PluginScope } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { isStorable } from "@vanr/engine/props";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import { log } from "../logger";
import type { CallReply, SandboxOutcome } from "../runtime/code-mode/protocol";
import { CodeRunAdmission, QuickJsSandbox } from "../runtime/code-mode/quickjs-sandbox";
import { configSecrets, createRedactor } from "../runtime/code-mode/redact";

const { pluginInstallations, pluginKv } = schema;

export const PLUGIN_SANDBOX_MEMORY_BYTES = 32 * 1024 * 1024;
export const PLUGIN_SANDBOX_MAX_TIMEOUT_MS = 10_000;
export const PLUGIN_DESK_MAX_TIMEOUT_MS = 5_000;
export const PLUGIN_KV_MAX_KEYS = 200;
export const PLUGIN_KV_MAX_VALUE_BYTES = 64 * 1024;
export const PLUGIN_KV_KEY_RE = /^[a-zA-Z0-9._:-]{1,120}$/;

const pluginAdmission = new CodeRunAdmission({ maxGlobal: 6, maxPerRun: 2 });
const pluginSandbox = new QuickJsSandbox({
  admission: pluginAdmission,
  maxCalls: 50,
  maxDescribeCalls: 0,
  maxLogBytes: 32 * 1024,
  maxLogLineChars: 2_000,
  maxResultChars: 64 * 1024,
  maxArgsChars: 128 * 1024,
});

export function assertValidKvKey(raw: string): string {
  if (!PLUGIN_KV_KEY_RE.test(raw)) {
    throw new HttpError(400, "plugin.invalid_kv_key", "KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
  }
  return raw;
}

export function assertValidKvValue(value: unknown): { normalized: unknown; bytes: number } {
  if (value === undefined) {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value must be valid JSON");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value must be JSON-serializable");
  }
  if (serialized === undefined) {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value must be valid JSON");
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > PLUGIN_KV_MAX_VALUE_BYTES) {
    throw new HttpError(413, "plugin.kv_value_too_large", "KV value exceeds 64 KiB", {
      limitBytes: PLUGIN_KV_MAX_VALUE_BYTES,
    });
  }
  const normalized = JSON.parse(serialized) as unknown;
  if (!isStorable(normalized)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value contains unstorable characters");
  }
  return { normalized, bytes };
}

export const toKvEntry = (row: typeof pluginKv.$inferSelect): PluginKvEntry => ({
  key: row.key,
  value: row.valueJson,
  updatedAt: row.updatedAt.toISOString(),
});

export async function listPluginKv(
  db: Db,
  workspaceId: string,
  installationId: string,
): Promise<PluginKvEntry[]> {
  const rows = await db
    .select()
    .from(pluginKv)
    .where(and(eq(pluginKv.workspaceId, workspaceId), eq(pluginKv.installationId, installationId)))
    .orderBy(asc(pluginKv.key));
  return rows.map(toKvEntry);
}

export async function getPluginKv(
  db: Db,
  workspaceId: string,
  installationId: string,
  key: string,
): Promise<PluginKvEntry | null> {
  assertValidKvKey(key);
  const [row] = await db
    .select()
    .from(pluginKv)
    .where(
      and(
        eq(pluginKv.workspaceId, workspaceId),
        eq(pluginKv.installationId, installationId),
        eq(pluginKv.key, key),
      ),
    );
  return row ? toKvEntry(row) : null;
}

export async function putPluginKvValue(
  db: Db,
  input: {
    workspaceId: string;
    installationId: string;
    key: string;
    value: unknown;
    now: Date;
    requireActive?: boolean;
    requireWriteScope?: boolean;
  },
): Promise<PluginKvEntry> {
  const key = assertValidKvKey(input.key);
  const { normalized } = assertValidKvValue(input.value);
  return db.transaction(async (tx) => {
    const [inst] = await tx
      .select({
        id: pluginInstallations.id,
        status: pluginInstallations.status,
        grantedScopes: pluginInstallations.grantedScopes,
      })
      .from(pluginInstallations)
      .where(
        and(
          eq(pluginInstallations.workspaceId, input.workspaceId),
          eq(pluginInstallations.id, input.installationId),
          isNull(pluginInstallations.uninstalledAt),
        ),
      )
      .for("update");
    if (!inst) throw new HttpError(404, "not_found", "Plugin not found");
    if (input.requireActive !== false && inst.status !== "active") {
      throw new HttpError(409, "plugin.paused", "Plugin is paused");
    }
    if (input.requireWriteScope && !inst.grantedScopes.includes("kv:write")) {
      throw new HttpError(403, "plugin.scope_missing", "Plugin lacks kv:write scope");
    }
    const [existing] = await tx
      .select({ key: pluginKv.key })
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.workspaceId, input.workspaceId),
          eq(pluginKv.installationId, input.installationId),
          eq(pluginKv.key, key),
        ),
      );
    if (!existing) {
      const [counted] = await tx
        .select({ total: count() })
        .from(pluginKv)
        .where(
          and(eq(pluginKv.workspaceId, input.workspaceId), eq(pluginKv.installationId, input.installationId)),
        );
      if ((counted?.total ?? 0) >= PLUGIN_KV_MAX_KEYS) {
        throw new HttpError(409, "plugin.kv_limit", "Plugin KV key limit reached", {
          limitKeys: PLUGIN_KV_MAX_KEYS,
        });
      }
    }
    const [row] = await tx
      .insert(pluginKv)
      .values({
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        key,
        valueJson: normalized,
        updatedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [pluginKv.installationId, pluginKv.key],
        set: { valueJson: normalized, updatedAt: input.now },
      })
      .returning();
    if (!row) throw new Error("plugin kv upsert returned nothing");
    return toKvEntry(row);
  });
}

export async function deletePluginKv(
  db: Db,
  workspaceId: string,
  installationId: string,
  key: string,
  opts?: { requireWriteScope?: boolean; requireActive?: boolean },
): Promise<boolean> {
  assertValidKvKey(key);
  return db.transaction(async (tx) => {
    const [inst] = await tx
      .select({
        id: pluginInstallations.id,
        status: pluginInstallations.status,
        grantedScopes: pluginInstallations.grantedScopes,
      })
      .from(pluginInstallations)
      .where(
        and(
          eq(pluginInstallations.workspaceId, workspaceId),
          eq(pluginInstallations.id, installationId),
          isNull(pluginInstallations.uninstalledAt),
        ),
      )
      .for("update");
    if (!inst) throw new HttpError(404, "not_found", "Plugin not found");
    if (opts?.requireActive && inst.status !== "active") {
      throw new HttpError(409, "plugin.paused", "Plugin is paused");
    }
    if (opts?.requireWriteScope && !inst.grantedScopes.includes("kv:write")) {
      throw new HttpError(403, "plugin.scope_missing", "Plugin lacks kv:write scope");
    }
    const removed = await tx
      .delete(pluginKv)
      .where(
        and(
          eq(pluginKv.workspaceId, workspaceId),
          eq(pluginKv.installationId, installationId),
          eq(pluginKv.key, key),
        ),
      )
      .returning({ key: pluginKv.key });
    return removed.length > 0;
  });
}

export type PluginScriptBindings =
  | { kind: "tool"; args: Record<string, unknown> }
  | { kind: "hook"; event: Record<string, unknown> }
  | {
      kind: "desk";
      payload: unknown;
      config: Record<string, unknown>;
      secrets: Record<string, string>;
    };

export interface PluginScriptRunInput {
  workspaceId: string;
  installationId: string;
  slug: string;
  label: string;
  code: string;
  bindings: PluginScriptBindings;
  grantedScopes: readonly PluginScope[];
  secretValues: readonly string[];
  timeoutMs?: number;
  maxTimeoutMs?: number;
  allowWrites?: boolean;
  redactResult?: boolean;
  signal?: AbortSignal;
  redact?: (text: string) => string;
}

export interface PluginScriptRunResult {
  outcome: SandboxOutcome;
  durationMs: number;
  redactText: (text: string) => string;
}

const jsLiteral = (value: unknown): string =>
  JSON.stringify(value ?? null)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

function buildPluginScript(code: string, bindings: PluginScriptBindings): string {
  const kvDecl = [
    "const kv = {",
    '  get: (key) => call("kv.get", { key }),',
    '  set: (key, value) => call("kv.set", { key, value }),',
    '  delete: (key) => call("kv.delete", { key }),',
    '  list: () => call("kv.list", {}),',
    "};",
  ].join("\n");
  const envDecl =
    bindings.kind === "tool"
      ? `const args = ${jsLiteral(bindings.args)};`
      : bindings.kind === "hook"
        ? `const event = ${jsLiteral(bindings.event)};`
        : [
            `const payload = ${jsLiteral(bindings.payload)};`,
            `const config = ${jsLiteral(bindings.config)};`,
            `const secrets = ${jsLiteral(bindings.secrets)};`,
          ].join("\n");
  return `${kvDecl}\n${envDecl}\n${code}`;
}

function denied(message: string, code = "missing_scope"): CallReply {
  return { ok: false, error: { name: "PermissionDenied", code, message } };
}

function toolErr(message: string, code = "invalid_args"): CallReply {
  return { ok: false, error: { name: "ToolError", code, message } };
}

function keyOf(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const key = (args as Record<string, unknown>).key;
  return typeof key === "string" && PLUGIN_KV_KEY_RE.test(key) ? key : null;
}

export function pluginRedactor(
  deps: AppDeps,
  secretValues: readonly string[],
  extra?: (text: string) => string,
): (text: string) => string {
  const base = createRedactor([...secretValues, ...configSecrets(deps.config)]);
  return extra ? (text: string) => extra(base(text)) : base;
}

function redactJsonValue(value: unknown, redactText: (text: string) => string): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, redactText));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactJsonValue(v, redactText);
    }
    return out;
  }
  return value;
}

export async function runPluginScript(
  deps: AppDeps,
  input: PluginScriptRunInput,
): Promise<PluginScriptRunResult> {
  const cap = input.maxTimeoutMs ?? PLUGIN_SANDBOX_MAX_TIMEOUT_MS;
  const timeoutMs = Math.max(100, Math.min(input.timeoutMs ?? 5_000, cap));
  const scopes = new Set(input.grantedScopes);
  const allowWrites = input.allowWrites !== false;
  const redactText = pluginRedactor(deps, input.secretValues, input.redact);
  const script = buildPluginScript(input.code, input.bindings);
  const startedAt = performance.now();

  const onCall = async (name: string, args: unknown): Promise<CallReply> => {
    try {
      if (name === "kv.get") {
        if (!scopes.has("kv:read")) return denied("Plugin lacks kv:read scope");
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const entry = await getPluginKv(deps.db, input.workspaceId, input.installationId, key);
        return { ok: true, value: entry ? entry.value : null };
      }
      if (name === "kv.list") {
        if (!scopes.has("kv:read")) return denied("Plugin lacks kv:read scope");
        const entries = await listPluginKv(deps.db, input.workspaceId, input.installationId);
        return { ok: true, value: entries };
      }
      if (name === "kv.set") {
        if (!scopes.has("kv:write")) return denied("Plugin lacks kv:write scope");
        if (!allowWrites) return denied("Plugin is paused; KV writes are blocked", "plugin_paused");
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const value =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>).value
            : undefined;
        await putPluginKvValue(deps.db, {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          key,
          value,
          now: deps.now(),
          requireActive: true,
          requireWriteScope: true,
        });
        return { ok: true, value: { ok: true, key } };
      }
      if (name === "kv.delete") {
        if (!scopes.has("kv:write")) return denied("Plugin lacks kv:write scope");
        if (!allowWrites) return denied("Plugin is paused; KV writes are blocked", "plugin_paused");
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const deleted = await deletePluginKv(deps.db, input.workspaceId, input.installationId, key, {
          requireActive: true,
          requireWriteScope: true,
        });
        return { ok: true, value: { ok: deleted, key } };
      }
      return denied(`Unknown host binding: ${name}`, "unknown_binding");
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      if (err instanceof HttpError && err.status === 403) return denied(msg);
      if (err instanceof HttpError && err.status === 409) return denied(msg, err.code);
      return toolErr(msg);
    }
  };

  const rawOutcome = await pluginSandbox.run(script, {
    runId: input.installationId,
    timeoutMs,
    memoryBytes: PLUGIN_SANDBOX_MEMORY_BYTES,
    signal: input.signal ?? new AbortController().signal,
    redact: redactText,
    onCall,
    onLog: (level, text) => {
      if (level === "error" || level === "warn") {
        log.warn("plugin.script_log", {
          plugin: input.slug,
          label: input.label,
          level,
          text,
        });
      }
    },
  });

  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  if (!rawOutcome.ok) return { outcome: rawOutcome, durationMs, redactText };
  if (input.redactResult === false) return { outcome: rawOutcome, durationMs, redactText };
  return {
    outcome: { ok: true, value: redactJsonValue(rawOutcome.value, redactText) },
    durationMs,
    redactText,
  };
}
