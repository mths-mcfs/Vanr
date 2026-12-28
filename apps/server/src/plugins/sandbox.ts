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
import { sectorStopped } from "../sectors";
import { openPluginSecretValues } from "./secrets";

const { pluginInstallations, pluginKv, sectorGrants, sectors } = schema;

export type PluginTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type KvOp = "kv:read" | "kv:write";
export type PluginOpAuthorizer = (tx: PluginTx, op: KvOp) => Promise<void>;

export function createPluginOpAuthorizer(input: {
  workspaceId: string;
  sectorId: string | null;
  installationId: string;
  expectedManifestHash: string;
  readOnly: boolean;
  requireActive?: boolean;
  requiredScope?: PluginScope;
  signal?: AbortSignal;
}): PluginOpAuthorizer {
  return async (tx, op) => {
    throwIfPluginAborted(input.signal);
    if (op === "kv:write" && input.readOnly) {
      throw new HttpError(403, "read_only_tool", "Read-only tools cannot mutate KV");
    }
    if (input.sectorId !== null) {
      const [sector] = await tx
        .select({ status: sectors.status, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, input.workspaceId), eq(sectors.id, input.sectorId)))
        .for("share");
      if (!sector || sectorStopped(sector)) {
        throw new HttpError(409, "sector.paused", "The sector is paused or archived");
      }
    }
    const instQuery = tx
      .select({
        id: pluginInstallations.id,
        status: pluginInstallations.status,
        manifestHash: pluginInstallations.manifestHash,
        grantedScopes: pluginInstallations.grantedScopes,
      })
      .from(pluginInstallations)
      .where(
        and(
          eq(pluginInstallations.workspaceId, input.workspaceId),
          eq(pluginInstallations.id, input.installationId),
          isNull(pluginInstallations.uninstalledAt),
        ),
      );
    const [inst] = await (op === "kv:write" ? instQuery.for("update") : instQuery.for("share"));
    if (!inst) throw new HttpError(404, "not_found", "Plugin not found");
    if ((input.requireActive !== false || op === "kv:write") && inst.status !== "active") {
      throw new HttpError(409, "plugin.paused", "Plugin is paused");
    }
    if (inst.manifestHash !== input.expectedManifestHash) {
      throw new HttpError(409, "plugin.manifest_changed", "Plugin manifest changed during execution");
    }
    if (input.requiredScope && !inst.grantedScopes.includes(input.requiredScope)) {
      throw new HttpError(403, "plugin.scope_missing", `Plugin lacks ${input.requiredScope} scope`);
    }
    if (!inst.grantedScopes.includes(op)) {
      throw new HttpError(403, "plugin.scope_missing", `Plugin lacks ${op} scope`);
    }
    if (input.sectorId !== null) {
      const [grant] = await tx
        .select({ mode: sectorGrants.mode })
        .from(sectorGrants)
        .where(
          and(
            eq(sectorGrants.workspaceId, input.workspaceId),
            eq(sectorGrants.sectorId, input.sectorId),
            eq(sectorGrants.resourceKind, "plugin"),
            eq(sectorGrants.resourceId, input.installationId),
            isNull(sectorGrants.revokedAt),
          ),
        )
        .for("share");
      if (!grant) {
        throw new HttpError(403, "plugin.grant_revoked", "Sector grant for this plugin was revoked");
      }
      if (op === "kv:write" && grant.mode === "read") {
        throw new HttpError(403, "plugin.grant_read_only", "Sector grant only allows reads");
      }
    }
    throwIfPluginAborted(input.signal);
  };
}

export const PLUGIN_SANDBOX_MEMORY_BYTES = 32 * 1024 * 1024;
export const PLUGIN_SANDBOX_MAX_TIMEOUT_MS = 10_000;
export const PLUGIN_DESK_MAX_TIMEOUT_MS = 5_000;
export const PLUGIN_KV_MAX_KEYS = 200;
export const PLUGIN_KV_MAX_VALUE_BYTES = 64 * 1024;
export const PLUGIN_KV_MAX_APPEND_LEN = 500;
export const PLUGIN_KV_DEFAULT_APPEND_LEN = 50;
export const PLUGIN_KV_KEY_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const DELTA_KEY_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DELTA_KEYS = 50;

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

export function throwIfPluginAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HttpError(409, "plugin.aborted", "Plugin execution was aborted");
  }
}

export function assertNoSecretInKv(text: string, secretValues: readonly string[] | undefined): void {
  if (!secretValues || secretValues.length === 0) return;
  for (const secret of secretValues) {
    if (secret.length === 0) continue;
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (text.includes(secret) || text.includes(escaped)) {
      throw new HttpError(400, "plugin.secret_in_kv", "Plugin KV cannot store secret values");
    }
  }
}

export function assertValidKvValue(
  value: unknown,
  secretValues?: readonly string[],
): { normalized: unknown; bytes: number; serialized: string } {
  if (value === undefined || value === null) {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value must be non-null JSON");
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
  assertNoSecretInKv(serialized, secretValues);
  const normalized = JSON.parse(serialized) as unknown;
  if (!isStorable(normalized)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "KV value contains unstorable characters");
  }
  return { normalized, bytes, serialized };
}

export const toKvEntry = (row: typeof pluginKv.$inferSelect): PluginKvEntry => ({
  key: row.key,
  value: row.valueJson,
  updatedAt: row.updatedAt.toISOString(),
});

export interface KvAuthOptions {
  workspaceId: string;
  installationId: string;
  requireActive?: boolean;
  requireScope?: boolean;
  expectedManifestHash?: string;
  signal?: AbortSignal;
  authorizeOp?: PluginOpAuthorizer;
}

async function authorizeKvTx(tx: PluginTx, opts: KvAuthOptions, op: KvOp): Promise<void> {
  throwIfPluginAborted(opts.signal);
  if (opts.authorizeOp) {
    await opts.authorizeOp(tx, op);
    throwIfPluginAborted(opts.signal);
    return;
  }
  const query = tx
    .select({
      id: pluginInstallations.id,
      status: pluginInstallations.status,
      manifestHash: pluginInstallations.manifestHash,
      grantedScopes: pluginInstallations.grantedScopes,
    })
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, opts.workspaceId),
        eq(pluginInstallations.id, opts.installationId),
        isNull(pluginInstallations.uninstalledAt),
      ),
    );
  const [inst] = await (op === "kv:write" ? query.for("update") : query.for("share"));
  if (!inst) throw new HttpError(404, "not_found", "Plugin not found");
  if (opts.requireActive && inst.status !== "active") {
    throw new HttpError(409, "plugin.paused", "Plugin is paused");
  }
  if (opts.expectedManifestHash && inst.manifestHash !== opts.expectedManifestHash) {
    throw new HttpError(409, "plugin.manifest_changed", "Plugin manifest changed during execution");
  }
  if (opts.requireScope && !inst.grantedScopes.includes(op)) {
    throw new HttpError(403, "plugin.scope_missing", `Plugin lacks ${op} scope`);
  }
  throwIfPluginAborted(opts.signal);
}

async function upsertKvWithLimit(
  tx: PluginTx,
  input: { workspaceId: string; installationId: string; key: string; value: unknown; now: Date },
  existing: boolean,
): Promise<PluginKvEntry> {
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
      key: input.key,
      valueJson: input.value,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: [pluginKv.installationId, pluginKv.key],
      set: { valueJson: input.value, updatedAt: input.now },
    })
    .returning();
  if (!row) throw new Error("plugin kv upsert returned nothing");
  return toKvEntry(row);
}

export async function listPluginKv(
  db: Db,
  workspaceId: string,
  installationId: string,
  opts?: Omit<KvAuthOptions, "workspaceId" | "installationId">,
): Promise<PluginKvEntry[]> {
  if (opts?.authorizeOp || opts?.expectedManifestHash || opts?.requireScope || opts?.signal) {
    return db.transaction(async (tx) => {
      await authorizeKvTx(tx, { workspaceId, installationId, ...opts }, "kv:read");
      const rows = await tx
        .select()
        .from(pluginKv)
        .where(and(eq(pluginKv.workspaceId, workspaceId), eq(pluginKv.installationId, installationId)))
        .orderBy(asc(pluginKv.key));
      return rows.map(toKvEntry);
    });
  }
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
  opts?: Omit<KvAuthOptions, "workspaceId" | "installationId">,
): Promise<PluginKvEntry | null> {
  assertValidKvKey(key);
  if (opts?.authorizeOp || opts?.expectedManifestHash || opts?.requireScope || opts?.signal) {
    return db.transaction(async (tx) => {
      await authorizeKvTx(tx, { workspaceId, installationId, ...opts }, "kv:read");
      const [row] = await tx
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
    });
  }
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

async function resolveTxSecretValues(
  tx: PluginTx,
  workspaceId: string,
  installationId: string,
  explicit?: readonly string[],
  openSecrets?: (sealed: string) => readonly string[],
): Promise<readonly string[] | undefined> {
  if (!openSecrets) return explicit;
  const [row] = await tx
    .select({ sealedSecrets: pluginInstallations.sealedSecrets })
    .from(pluginInstallations)
    .where(and(eq(pluginInstallations.workspaceId, workspaceId), eq(pluginInstallations.id, installationId)))
    .limit(1);
  if (!row?.sealedSecrets) return explicit;
  const opened = openSecrets(row.sealedSecrets).filter(Boolean);
  if (opened.length === 0) return explicit;
  return explicit && explicit.length > 0 ? [...explicit, ...opened] : opened;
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
    expectedManifestHash?: string;
    signal?: AbortSignal;
    authorizeOp?: PluginOpAuthorizer;
    secretValues?: readonly string[];
    openSecrets?: (sealed: string) => readonly string[];
  },
): Promise<PluginKvEntry> {
  const key = assertValidKvKey(input.key);
  assertNoSecretInKv(key, input.secretValues);
  assertValidKvValue(input.value, input.secretValues);
  return db.transaction(async (tx) => {
    await authorizeKvTx(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        requireActive: input.requireActive !== false,
        requireScope: input.requireWriteScope,
        expectedManifestHash: input.expectedManifestHash,
        signal: input.signal,
        authorizeOp: input.authorizeOp,
      },
      "kv:write",
    );
    const secrets = await resolveTxSecretValues(
      tx,
      input.workspaceId,
      input.installationId,
      input.secretValues,
      input.openSecrets,
    );
    assertNoSecretInKv(key, secrets);
    const { normalized } = assertValidKvValue(input.value, secrets);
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
    return upsertKvWithLimit(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        key,
        value: normalized,
        now: input.now,
      },
      Boolean(existing),
    );
  });
}

export async function deletePluginKv(
  db: Db,
  workspaceId: string,
  installationId: string,
  key: string,
  opts?: {
    requireWriteScope?: boolean;
    requireActive?: boolean;
    expectedManifestHash?: string;
    signal?: AbortSignal;
    authorizeOp?: PluginOpAuthorizer;
  },
): Promise<boolean> {
  assertValidKvKey(key);
  return db.transaction(async (tx) => {
    await authorizeKvTx(
      tx,
      {
        workspaceId,
        installationId,
        requireActive: opts?.requireActive,
        requireScope: opts?.requireWriteScope,
        expectedManifestHash: opts?.expectedManifestHash,
        signal: opts?.signal,
        authorizeOp: opts?.authorizeOp,
      },
      "kv:write",
    );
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type ParsedIncrement = { kind: "number"; delta: number } | { kind: "map"; entries: [string, number][] };

export type StagedKvOp =
  | { kind: "set"; key: string; value: unknown }
  | { kind: "delete"; key: string }
  | { kind: "increment"; key: string; parsed: ParsedIncrement }
  | { kind: "append"; key: string; item: unknown; limit: number };

function parseIncrementDeltas(raw: unknown): ParsedIncrement {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new HttpError(400, "plugin.invalid_kv_value", "Increment delta must be a finite number");
    }
    return { kind: "number", delta: raw };
  }
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "Increment deltas must be a number or plain object");
  }
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_DELTA_KEYS) {
    throw new HttpError(
      400,
      "plugin.invalid_kv_value",
      `Increment map must have 1 to ${MAX_DELTA_KEYS} keys`,
    );
  }
  const entries: [string, number][] = [];
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k) || !DELTA_KEY_RE.test(k)) {
      throw new HttpError(400, "plugin.invalid_kv_value", `Invalid increment field "${k}"`);
    }
    const v = raw[k];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new HttpError(400, "plugin.invalid_kv_value", `Increment field "${k}" must be a finite number`);
    }
    entries.push([k, v]);
  }
  return { kind: "map", entries };
}

function parseAppendLimit(maxLen: unknown): number {
  const rawMax = maxLen === undefined ? PLUGIN_KV_DEFAULT_APPEND_LEN : maxLen;
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "maxLen must be a finite number");
  }
  return Math.max(1, Math.min(PLUGIN_KV_MAX_APPEND_LEN, Math.floor(rawMax)));
}

function computeIncrementValue(
  hasExisting: boolean,
  currentValue: unknown,
  parsed: ParsedIncrement,
): unknown {
  if (parsed.kind === "number") {
    const base = hasExisting ? currentValue : 0;
    if (typeof base !== "number" || !Number.isFinite(base)) {
      throw new HttpError(400, "plugin.invalid_kv_value", "Cannot increment non-numeric KV value");
    }
    const sum = base + parsed.delta;
    if (!Number.isFinite(sum)) {
      throw new HttpError(400, "plugin.invalid_kv_value", "Increment result must be a finite number");
    }
    return sum;
  }
  const base = hasExisting ? currentValue : {};
  if (!isPlainRecord(base)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "Cannot increment non-object KV value");
  }
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) {
    if (!FORBIDDEN_KEYS.has(k)) next[k] = v;
  }
  for (const [k, delta] of parsed.entries) {
    const cur = Object.hasOwn(next, k) ? next[k] : 0;
    if (typeof cur !== "number" || !Number.isFinite(cur)) {
      throw new HttpError(400, "plugin.invalid_kv_value", `Cannot increment non-numeric field "${k}"`);
    }
    const sum = cur + delta;
    if (!Number.isFinite(sum)) {
      throw new HttpError(400, "plugin.invalid_kv_value", `Increment overflow on field "${k}"`);
    }
    next[k] = sum;
  }
  return next;
}

function computeAppendValue(
  hasExisting: boolean,
  currentValue: unknown,
  item: unknown,
  limit: number,
): unknown {
  const base = hasExisting ? currentValue : [];
  if (!Array.isArray(base)) {
    throw new HttpError(400, "plugin.invalid_kv_value", "Cannot append to non-array KV value");
  }
  return [...base, item].slice(-limit);
}

export async function applyStagedKvOpsTx(
  tx: PluginTx,
  input: {
    workspaceId: string;
    installationId: string;
    ops: readonly StagedKvOp[];
    now: Date;
    secretValues?: readonly string[];
  },
): Promise<void> {
  for (const op of input.ops) {
    if (op.kind === "set") {
      assertNoSecretInKv(op.key, input.secretValues);
      const { normalized } = assertValidKvValue(op.value, input.secretValues);
      const [existing] = await tx
        .select({ key: pluginKv.key })
        .from(pluginKv)
        .where(
          and(
            eq(pluginKv.workspaceId, input.workspaceId),
            eq(pluginKv.installationId, input.installationId),
            eq(pluginKv.key, op.key),
          ),
        );
      await upsertKvWithLimit(
        tx,
        {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          key: op.key,
          value: normalized,
          now: input.now,
        },
        Boolean(existing),
      );
      continue;
    }
    if (op.kind === "delete") {
      await tx
        .delete(pluginKv)
        .where(
          and(
            eq(pluginKv.workspaceId, input.workspaceId),
            eq(pluginKv.installationId, input.installationId),
            eq(pluginKv.key, op.key),
          ),
        );
      continue;
    }
    assertNoSecretInKv(op.key, input.secretValues);
    const [existing] = await tx
      .select({ valueJson: pluginKv.valueJson })
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.workspaceId, input.workspaceId),
          eq(pluginKv.installationId, input.installationId),
          eq(pluginKv.key, op.key),
        ),
      );
    const nextRaw =
      op.kind === "increment"
        ? computeIncrementValue(Boolean(existing), existing?.valueJson, op.parsed)
        : computeAppendValue(Boolean(existing), existing?.valueJson, op.item, op.limit);
    const { normalized } = assertValidKvValue(nextRaw, input.secretValues);
    await upsertKvWithLimit(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        key: op.key,
        value: normalized,
        now: input.now,
      },
      Boolean(existing),
    );
  }
}

export async function incrementPluginKv(
  db: Db,
  input: {
    workspaceId: string;
    installationId: string;
    key: string;
    deltas: unknown;
    now: Date;
    requireActive?: boolean;
    requireWriteScope?: boolean;
    expectedManifestHash?: string;
    signal?: AbortSignal;
    authorizeOp?: PluginOpAuthorizer;
    secretValues?: readonly string[];
    openSecrets?: (sealed: string) => readonly string[];
  },
): Promise<PluginKvEntry> {
  const key = assertValidKvKey(input.key);
  assertNoSecretInKv(key, input.secretValues);
  const parsed = parseIncrementDeltas(input.deltas);
  return db.transaction(async (tx) => {
    await authorizeKvTx(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        requireActive: input.requireActive !== false,
        requireScope: input.requireWriteScope,
        expectedManifestHash: input.expectedManifestHash,
        signal: input.signal,
        authorizeOp: input.authorizeOp,
      },
      "kv:write",
    );
    const secrets = await resolveTxSecretValues(
      tx,
      input.workspaceId,
      input.installationId,
      input.secretValues,
      input.openSecrets,
    );
    assertNoSecretInKv(key, secrets);
    const [existing] = await tx
      .select({ valueJson: pluginKv.valueJson })
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.workspaceId, input.workspaceId),
          eq(pluginKv.installationId, input.installationId),
          eq(pluginKv.key, key),
        ),
      );
    const nextRaw = computeIncrementValue(Boolean(existing), existing?.valueJson, parsed);
    const { normalized } = assertValidKvValue(nextRaw, secrets);
    return upsertKvWithLimit(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        key,
        value: normalized,
        now: input.now,
      },
      Boolean(existing),
    );
  });
}

export async function appendPluginKv(
  db: Db,
  input: {
    workspaceId: string;
    installationId: string;
    key: string;
    item: unknown;
    maxLen?: unknown;
    now: Date;
    requireActive?: boolean;
    requireWriteScope?: boolean;
    expectedManifestHash?: string;
    signal?: AbortSignal;
    authorizeOp?: PluginOpAuthorizer;
    secretValues?: readonly string[];
    openSecrets?: (sealed: string) => readonly string[];
  },
): Promise<PluginKvEntry> {
  const key = assertValidKvKey(input.key);
  assertNoSecretInKv(key, input.secretValues);
  const { normalized: item } = assertValidKvValue(input.item, input.secretValues);
  const limit = parseAppendLimit(input.maxLen);
  return db.transaction(async (tx) => {
    await authorizeKvTx(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        requireActive: input.requireActive !== false,
        requireScope: input.requireWriteScope,
        expectedManifestHash: input.expectedManifestHash,
        signal: input.signal,
        authorizeOp: input.authorizeOp,
      },
      "kv:write",
    );
    const secrets = await resolveTxSecretValues(
      tx,
      input.workspaceId,
      input.installationId,
      input.secretValues,
      input.openSecrets,
    );
    assertNoSecretInKv(key, secrets);
    const [existing] = await tx
      .select({ valueJson: pluginKv.valueJson })
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.workspaceId, input.workspaceId),
          eq(pluginKv.installationId, input.installationId),
          eq(pluginKv.key, key),
        ),
      );
    const next = computeAppendValue(Boolean(existing), existing?.valueJson, item, limit);
    const { normalized } = assertValidKvValue(next, secrets);
    return upsertKvWithLimit(
      tx,
      {
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        key,
        value: normalized,
        now: input.now,
      },
      Boolean(existing),
    );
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
  readOnly?: boolean;
  stageWrites?: boolean;
  expectedManifestHash?: string;
  authorizeOp?: PluginOpAuthorizer;
  redactResult?: boolean;
  signal?: AbortSignal;
  redact?: (text: string) => string;
}

export interface PluginScriptRunResult {
  outcome: SandboxOutcome;
  durationMs: number;
  redactText: (text: string) => string;
  stagedOps?: StagedKvOp[];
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
    '  increment: (key, deltas) => call("kv.increment", { key, deltas }),',
    '  append: (key, item, maxLen) => call("kv.append", { key, item, maxLen }),',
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

function overlayStagedOps(
  base: readonly PluginKvEntry[],
  ops: readonly StagedKvOp[],
  nowIso: string,
  secretValues: readonly string[],
): PluginKvEntry[] {
  const map = new Map<string, PluginKvEntry>();
  for (const entry of base) map.set(entry.key, entry);
  for (const op of ops) {
    if (op.kind === "set") {
      map.set(op.key, { key: op.key, value: op.value, updatedAt: nowIso });
      continue;
    }
    if (op.kind === "delete") {
      map.delete(op.key);
      continue;
    }
    const cur = map.get(op.key);
    const nextRaw =
      op.kind === "increment"
        ? computeIncrementValue(cur !== undefined, cur?.value, op.parsed)
        : computeAppendValue(cur !== undefined, cur?.value, op.item, op.limit);
    const { normalized } = assertValidKvValue(nextRaw, secretValues);
    map.set(op.key, { key: op.key, value: normalized, updatedAt: nowIso });
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export async function runPluginScript(
  deps: AppDeps,
  input: PluginScriptRunInput,
): Promise<PluginScriptRunResult> {
  const cap = input.maxTimeoutMs ?? PLUGIN_SANDBOX_MAX_TIMEOUT_MS;
  const timeoutMs = Math.max(100, Math.min(input.timeoutMs ?? 5_000, cap));
  const scopes = new Set(input.grantedScopes);
  const allowWrites = input.allowWrites !== false;
  const readOnly = input.readOnly === true;
  const stageWrites = input.stageWrites === true;
  const stagedOps: StagedKvOp[] = [];
  const redactText = pluginRedactor(deps, input.secretValues, input.redact);
  const script = buildPluginScript(input.code, input.bindings);
  const startedAt = performance.now();

  const onCall = async (name: string, args: unknown, callSignal: AbortSignal): Promise<CallReply> => {
    const opSignal = input.signal ? AbortSignal.any([input.signal, callSignal]) : callSignal;
    const authOpts = {
      requireScope: true,
      expectedManifestHash: input.expectedManifestHash,
      signal: opSignal,
      authorizeOp: input.authorizeOp,
    };
    const requireWriteAllowed = (): CallReply | null => {
      if (readOnly) return denied("Read-only tools cannot mutate KV", "read_only_tool");
      if (!scopes.has("kv:write")) return denied("Plugin lacks kv:write scope");
      if (!allowWrites) return denied("Plugin is paused; KV writes are blocked", "plugin_paused");
      return null;
    };
    try {
      throwIfPluginAborted(opSignal);
      if (name === "kv.get") {
        if (!scopes.has("kv:read")) return denied("Plugin lacks kv:read scope");
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const entry = await getPluginKv(deps.db, input.workspaceId, input.installationId, key, authOpts);
        if (!stageWrites || stagedOps.length === 0) {
          return { ok: true, value: entry ? entry.value : null };
        }
        const keyOps = stagedOps.filter((op) => op.key === key);
        const overlaid = overlayStagedOps(
          entry ? [entry] : [],
          keyOps,
          deps.now().toISOString(),
          input.secretValues,
        );
        return { ok: true, value: overlaid[0] ? overlaid[0].value : null };
      }
      if (name === "kv.list") {
        if (!scopes.has("kv:read")) return denied("Plugin lacks kv:read scope");
        const entries = await listPluginKv(deps.db, input.workspaceId, input.installationId, authOpts);
        if (!stageWrites || stagedOps.length === 0) {
          return { ok: true, value: entries };
        }
        return {
          ok: true,
          value: overlayStagedOps(entries, stagedOps, deps.now().toISOString(), input.secretValues),
        };
      }
      if (name === "kv.set") {
        const blocked = requireWriteAllowed();
        if (blocked) return blocked;
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const value = isPlainRecord(args) ? args.value : undefined;
        if (stageWrites) {
          assertNoSecretInKv(key, input.secretValues);
          const { normalized } = assertValidKvValue(value, input.secretValues);
          stagedOps.push({ kind: "set", key, value: normalized });
          return { ok: true, value: { ok: true, key } };
        }
        await putPluginKvValue(deps.db, {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          key,
          value,
          now: deps.now(),
          requireActive: true,
          requireWriteScope: true,
          expectedManifestHash: input.expectedManifestHash,
          signal: opSignal,
          authorizeOp: input.authorizeOp,
          secretValues: input.secretValues,
          openSecrets: (sealed) => openPluginSecretValues(deps, sealed),
        });
        return { ok: true, value: { ok: true, key } };
      }
      if (name === "kv.delete") {
        const blocked = requireWriteAllowed();
        if (blocked) return blocked;
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        if (stageWrites) {
          stagedOps.push({ kind: "delete", key });
          return { ok: true, value: { ok: true, key } };
        }
        await deletePluginKv(deps.db, input.workspaceId, input.installationId, key, {
          requireActive: true,
          requireWriteScope: true,
          expectedManifestHash: input.expectedManifestHash,
          signal: opSignal,
          authorizeOp: input.authorizeOp,
        });
        return { ok: true, value: { ok: true, key } };
      }
      if (name === "kv.increment") {
        const blocked = requireWriteAllowed();
        if (blocked) return blocked;
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const deltas = isPlainRecord(args) ? args.deltas : undefined;
        if (stageWrites) {
          assertNoSecretInKv(key, input.secretValues);
          const parsed = parseIncrementDeltas(deltas);
          stagedOps.push({ kind: "increment", key, parsed });
          return { ok: true, value: { ok: true } };
        }
        await incrementPluginKv(deps.db, {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          key,
          deltas,
          now: deps.now(),
          requireActive: true,
          requireWriteScope: true,
          expectedManifestHash: input.expectedManifestHash,
          signal: opSignal,
          authorizeOp: input.authorizeOp,
          secretValues: input.secretValues,
          openSecrets: (sealed) => openPluginSecretValues(deps, sealed),
        });
        return { ok: true, value: { ok: true } };
      }
      if (name === "kv.append") {
        const blocked = requireWriteAllowed();
        if (blocked) return blocked;
        const key = keyOf(args);
        if (!key) return toolErr("KV key must match ^[a-zA-Z0-9._:-]{1,120}$");
        const item = isPlainRecord(args) ? args.item : undefined;
        const maxLen = isPlainRecord(args) ? args.maxLen : undefined;
        if (stageWrites) {
          assertNoSecretInKv(key, input.secretValues);
          const { normalized } = assertValidKvValue(item, input.secretValues);
          const limit = parseAppendLimit(maxLen);
          stagedOps.push({ kind: "append", key, item: normalized, limit });
          return { ok: true, value: { ok: true } };
        }
        await appendPluginKv(deps.db, {
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          key,
          item,
          maxLen,
          now: deps.now(),
          requireActive: true,
          requireWriteScope: true,
          expectedManifestHash: input.expectedManifestHash,
          signal: opSignal,
          authorizeOp: input.authorizeOp,
          secretValues: input.secretValues,
          openSecrets: (sealed) => openPluginSecretValues(deps, sealed),
        });
        return { ok: true, value: { ok: true } };
      }
      return denied(`Unknown host binding: ${name}`, "unknown_binding");
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      if (err instanceof HttpError && err.status === 403) return denied(msg, err.code);
      if (err instanceof HttpError && err.status === 409) return denied(msg, err.code);
      if (err instanceof HttpError && err.status === 400) return toolErr(msg, err.code);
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
  const staged = stageWrites ? { stagedOps } : {};
  if (!rawOutcome.ok) return { outcome: rawOutcome, durationMs, redactText, ...staged };
  if (input.redactResult === false) return { outcome: rawOutcome, durationMs, redactText, ...staged };
  return {
    outcome: { ok: true, value: redactJsonValue(rawOutcome.value, redactText) },
    durationMs,
    redactText,
    ...staged,
  };
}
