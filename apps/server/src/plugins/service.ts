import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  PluginCatalogEntry,
  PluginInstallation,
  PluginInstallInput,
  PluginManifest,
  PluginManifestConnector,
  PluginPatchInput,
  PluginProcessTemplateApplyInput,
  PluginProcessTemplateApplyResult,
  PluginProvisionedRefs,
  PluginScope,
  PluginSecretsInput,
  PluginToken,
  PluginTokenCreated,
  PluginTokenInput,
  PluginToolAccess,
  PluginToolInvokeInput,
  PluginToolInvokeResult,
  PluginUiSession,
  PluginWebhookDelivery,
  ProcessSpecDocument,
} from "@vanr/contract";
import { can, PLUGIN_SCOPES } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { canonicalJson } from "@vanr/engine/effects";
import { newId, sha256Hex } from "@vanr/engine/ids";
import { PLUGIN_CATALOG, pluginCatalogEntry } from "@vanr/engine/plugin-catalog";
import { parsePluginCard, validatePluginManifest } from "@vanr/engine/plugin-manifest";
import { validateProcessSpec } from "@vanr/engine/process-spec";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from "../http";
import { integrationSealer } from "../integrations/connectors";
import { checkServerUrl, netPolicy, type Resolver } from "../integrations/net";
import { argsValidator } from "../integrations/tools";
import { sectorProcessAccess, specHash, stillManages } from "../processes/service";
import { processChanged } from "../realtime/signals";
import {
  createPluginOpAuthorizer,
  type KvOp,
  type PluginTx,
  pluginRedactor,
  runPluginScript,
} from "./sandbox";
import { openPluginSecrets, PLUGIN_TOKEN_PREFIX, type PluginRow, sealerOf } from "./secrets";

export { deriveWebhookSecret, openPluginSecrets, PLUGIN_TOKEN_PREFIX, type PluginRow } from "./secrets";

const {
  agentGrants,
  connections,
  pluginInstallations,
  pluginKv,
  pluginTokens,
  pluginWebhookDeliveries,
  processes,
  processVersions,
  sectorGrants,
  sectors,
  skills,
} = schema;

export interface ProvisionedConnectorRef {
  id: string;
  name: string;
  apiKeySecret?: string;
  defaultToolAccess?: PluginToolAccess;
}

type StoredProvisionedRefs = PluginProvisionedRefs & {
  connectors?: ProvisionedConnectorRef[];
};

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const PLUGIN_TOKEN_TTL_DAYS = 90;
const UI_SESSION_TTL_MS = 60 * 60_000;
const MAX_SECRET_KEYS = 32;
const MIN_SECRET_VALUE_LEN = 6;
const MAX_SECRET_VALUE_BYTES = 8 * 1024;
const SECRET_KEY_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const MAX_TOOL_CONTENT_CHARS = 20_000;
const MAX_DELIVERIES_LIMIT = 100;

export const listPluginCatalog = (): PluginCatalogEntry[] => [...PLUGIN_CATALOG];

function validateSecretsRecord(input: Record<string, string | null>): void {
  const entries = Object.entries(input);
  if (entries.length > MAX_SECRET_KEYS) {
    throw badRequest(`At most ${MAX_SECRET_KEYS} secrets are allowed`, { field: "secrets" });
  }
  for (const [key, value] of entries) {
    if (!SECRET_KEY_RE.test(key)) {
      throw badRequest(`Invalid secret key "${key}"`, { field: "secrets" });
    }
    if (value !== null) {
      if (value.length < MIN_SECRET_VALUE_LEN) {
        throw badRequest(`Secret "${key}" must be at least ${MIN_SECRET_VALUE_LEN} characters`, {
          field: "secrets",
        });
      }
      if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
        throw badRequest(`Secret "${key}" exceeds ${MAX_SECRET_VALUE_BYTES} bytes`, { field: "secrets" });
      }
    }
  }
}

function sealPluginSecrets(deps: AppDeps, secrets: Record<string, string>): string | null {
  const keys = Object.keys(secrets);
  if (keys.length === 0) return null;
  if (keys.length > MAX_SECRET_KEYS) {
    throw badRequest(`At most ${MAX_SECRET_KEYS} secrets are allowed`, { field: "secrets" });
  }
  return sealerOf(deps).seal(JSON.stringify(secrets));
}

export function intersectScopes(
  requested: readonly PluginScope[] | undefined,
  declared: readonly PluginScope[],
): PluginScope[] {
  const allowed = new Set<PluginScope>(declared);
  const picked = requested ? new Set<PluginScope>(requested) : allowed;
  return PLUGIN_SCOPES.filter((scope) => allowed.has(scope) && picked.has(scope));
}

function stripUrlOrigin(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}

function stripUrlCredentials(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw;
  }
}

function sanitizeManifestForMember(
  manifest: PluginManifest,
  redact: ((text: string) => string) | null,
): PluginManifest {
  const safeText = (text: string) => (redact ? redact(text) : "");
  return {
    ...manifest,
    ...(manifest.connectors
      ? {
          connectors: manifest.connectors.map((c) => ({
            ...c,
            serverUrl: stripUrlOrigin(c.serverUrl),
          })),
        }
      : {}),
    ...(manifest.webhooks
      ? {
          webhooks: manifest.webhooks.map((w) => ({
            ...w,
            url: stripUrlOrigin(w.url),
          })),
        }
      : {}),
    ...(manifest.tools ? { tools: manifest.tools.map((t) => ({ ...t, code: "" })) } : {}),
    ...(manifest.hooks ? { hooks: manifest.hooks.map((h) => ({ ...h, code: "" })) } : {}),
    ...(manifest.deskAdapter
      ? {
          deskAdapter: {
            ...manifest.deskAdapter,
            inboundCode: "",
            outboundCode: "",
          },
        }
      : {}),
    ...(manifest.skills ? { skills: manifest.skills.map((s) => ({ ...s, body: safeText(s.body) })) } : {}),
    ...(manifest.ui
      ? {
          ui: {
            ...manifest.ui,
            ...(manifest.ui.html !== undefined ? { html: safeText(manifest.ui.html) } : {}),
            ...(manifest.ui.url !== undefined
              ? {
                  url: redact
                    ? redact(stripUrlCredentials(manifest.ui.url))
                    : stripUrlOrigin(manifest.ui.url),
                }
              : {}),
          },
        }
      : {}),
  };
}

export async function validateManifestUrls(
  deps: AppDeps,
  manifest: PluginManifest,
  opts?: { resolve?: Resolver },
): Promise<void> {
  const policy = netPolicy(deps.config.integrations);
  const resolve = opts?.resolve ?? policy.resolve;
  const checkCleanUrl = async (raw: string, forbidQuery: boolean) => {
    await checkServerUrl(raw, policy.allowPrivate, resolve, policy.allowPlaintext);
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      throw badRequest("Plugin manifest URLs cannot include embedded credentials", { field: "manifest" });
    }
    if (forbidQuery && parsed.search.length > 0) {
      throw badRequest("Plugin connector and webhook URLs cannot include query parameters", {
        field: "manifest",
      });
    }
  };
  for (const c of manifest.connectors ?? []) await checkCleanUrl(c.serverUrl, true);
  for (const w of manifest.webhooks ?? []) await checkCleanUrl(w.url, true);
  if (manifest.ui?.url) await checkCleanUrl(manifest.ui.url, false);
}

export function toPluginInstallation(
  deps: AppDeps,
  row: PluginRow,
  opts?: { memberView?: boolean },
): PluginInstallation {
  let secretMap: Record<string, string> = {};
  let secretsReadable = true;
  if (row.sealedSecrets) {
    try {
      secretMap = openPluginSecrets(deps, row.sealedSecrets);
    } catch {
      secretMap = {};
      secretsReadable = false;
    }
  }
  const secretKeys = opts?.memberView ? [] : Object.keys(secretMap).sort();
  const rawManifest = row.manifestJson;
  const m = opts?.memberView
    ? sanitizeManifestForMember(
        rawManifest,
        secretsReadable ? pluginRedactor(deps, Object.values(secretMap).filter(Boolean)) : null,
      )
    : rawManifest;
  const provisioned: PluginProvisionedRefs = {
    connectionIds: row.provisionedJson?.connectionIds ?? [],
    skillIds: row.provisionedJson?.skillIds ?? [],
  };
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    version: row.version,
    description: m.description,
    status: row.status,
    manifest: m,
    manifestHash: row.manifestHash,
    grantedScopes: row.grantedScopes,
    secretKeys,
    provisioned,
    hasUi: m.ui !== undefined,
    hasDeskAdapter: m.deskAdapter !== undefined,
    toolCount: m.tools?.length ?? 0,
    hookCount: m.hooks?.length ?? 0,
    webhookCount: m.webhooks?.length ?? 0,
    installedBy: row.installedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function requireValidManifest(raw: unknown): { manifest: PluginManifest; hash: string } {
  const checked = validatePluginManifest(raw);
  if (!checked.ok) {
    throw new HttpError(
      400,
      "plugin.invalid_manifest",
      `Invalid plugin manifest: ${checked.problems.join("; ")}`,
      { problems: checked.problems },
    );
  }
  return { manifest: checked.manifest, hash: checked.hash };
}

async function lockPluginRow(tx: Tx, workspaceId: string, pluginId: string): Promise<PluginRow> {
  const [cur] = await tx
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        eq(pluginInstallations.id, pluginId),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .for("update");
  if (!cur) throw notFound("Plugin not found");
  return cur;
}

export const toPluginToken = (row: typeof pluginTokens.$inferSelect): PluginToken => ({
  id: row.id,
  installationId: row.installationId,
  name: row.name,
  hint: row.hint,
  scopes: row.scopes,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
});

export const toPluginDelivery = (
  row: typeof pluginWebhookDeliveries.$inferSelect,
): PluginWebhookDelivery => ({
  id: row.id,
  installationId: row.installationId,
  kind: row.kind,
  webhookName: row.webhookName,
  eventId: row.eventId,
  eventType: row.eventType,
  status: row.status,
  attempts: row.attempts,
  httpStatus: row.httpStatus,
  error: row.error,
  deliveredAt: row.deliveredAt.toISOString(),
});

export async function pluginRowById(db: Db | Tx, workspaceId: string, pluginId: string): Promise<PluginRow> {
  const [row] = await db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        eq(pluginInstallations.id, pluginId),
        isNull(pluginInstallations.uninstalledAt),
      ),
    );
  if (!row) throw notFound("Plugin not found");
  return row;
}

export { pluginProvisionedSkillIds } from "./skills";

export async function listPlugins(
  deps: AppDeps,
  workspaceId: string,
  opts?: { memberView?: boolean },
): Promise<PluginInstallation[]> {
  const rows = await deps.db
    .select()
    .from(pluginInstallations)
    .where(and(eq(pluginInstallations.workspaceId, workspaceId), isNull(pluginInstallations.uninstalledAt)))
    .orderBy(desc(pluginInstallations.createdAt));
  return rows.map((row) => toPluginInstallation(deps, row, opts));
}

export async function getPlugin(
  deps: AppDeps,
  workspaceId: string,
  pluginId: string,
  opts?: { memberView?: boolean },
): Promise<PluginInstallation> {
  return toPluginInstallation(deps, await pluginRowById(deps.db, workspaceId, pluginId), opts);
}

async function provisionSkills(
  deps: AppDeps,
  tx: Tx,
  workspaceId: string,
  manifest: PluginManifest,
  installationId: string,
  secrets: Record<string, string>,
  byUserId: string,
  now: Date,
): Promise<string[]> {
  const skillIds: string[] = [];
  const orderedSkills = [...(manifest.skills ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const redact = pluginRedactor(deps, Object.values(secrets).filter(Boolean));
  if (orderedSkills.length > 0) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`plugin_skills:${workspaceId}`}, 0))`,
    );
  }
  for (const item of orderedSkills) {
    const candidates = [
      item.name,
      `${item.name}-${manifest.slug}`.slice(0, 120),
      `${item.name}-${installationId.slice(-6)}`.slice(0, 120),
    ];
    let insertedId: string | null = null;
    for (const candidate of candidates) {
      const [existing] = await tx
        .select({ id: skills.id })
        .from(skills)
        .where(and(eq(skills.workspaceId, workspaceId), eq(skills.name, candidate)))
        .limit(1);
      if (existing) continue;
      const [row] = await tx
        .insert(skills)
        .values({
          id: newId("skl"),
          workspaceId,
          name: candidate,
          description: item.description,
          source: "custom",
          body: redact(item.body),
          createdBy: byUserId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: skills.id });
      if (row) {
        insertedId = row.id;
        break;
      }
    }
    if (!insertedId) {
      throw conflict("plugin.skill_name_taken", `Skill name "${item.name}" is already taken`);
    }
    skillIds.push(insertedId);
  }
  return skillIds;
}

async function syncProvisionedSkills(
  deps: AppDeps,
  tx: Tx,
  cur: PluginRow,
  secrets: Record<string, string>,
  now: Date,
): Promise<void> {
  const skillIds = cur.provisionedJson?.skillIds ?? [];
  if (skillIds.length === 0) return;
  const redact = pluginRedactor(deps, Object.values(secrets).filter(Boolean));
  const rows = await tx
    .select({ id: skills.id, body: skills.body })
    .from(skills)
    .where(and(eq(skills.workspaceId, cur.workspaceId), inArray(skills.id, skillIds)));
  for (const row of rows) {
    const nextBody = redact(row.body);
    if (nextBody !== row.body) {
      await tx
        .update(skills)
        .set({ body: nextBody, updatedAt: now })
        .where(and(eq(skills.workspaceId, cur.workspaceId), eq(skills.id, row.id)));
    }
  }
}

function resolveConnectorApiKey(
  conn: Pick<PluginManifestConnector, "id" | "auth">,
  secrets: Record<string, string>,
  preferredKey?: string,
): { keyName: string; value: string } {
  const keyName = preferredKey && preferredKey !== "api_key" ? preferredKey : conn.id;
  if (conn.auth !== "api_key") return { keyName, value: "" };
  const val = secrets[keyName];
  return {
    keyName,
    value: typeof val === "string" && val.trim().length > 0 ? val : "",
  };
}

function provisionedConnectorsOf(row: PluginRow): ProvisionedConnectorRef[] {
  const raw = row.provisionedJson as StoredProvisionedRefs | null | undefined;
  if (Array.isArray(raw?.connectors)) return raw.connectors;
  const ids = raw?.connectionIds ?? [];
  const defs = row.manifestJson.connectors ?? [];
  return ids.flatMap((id, i) => {
    const def = defs[i];
    if (!def) return [];
    return [
      {
        id,
        name: def.id,
        ...(def.auth === "api_key" ? { apiKeySecret: def.id } : {}),
        ...(def.defaultToolAccess ? { defaultToolAccess: def.defaultToolAccess } : {}),
      },
    ];
  });
}

async function syncProvisionedConnections(
  deps: AppDeps,
  tx: Tx,
  cur: PluginRow,
  manifest: PluginManifest,
  nextStatus: PluginRow["status"],
  secrets: Record<string, string>,
  now: Date,
): Promise<void> {
  const refs = provisionedConnectorsOf(cur);
  if (refs.length === 0) return;
  const defs = new Map((manifest.connectors ?? []).map((c) => [c.id, c]));
  const sealer = integrationSealer(deps);
  for (const ref of refs) {
    const def = defs.get(ref.name);
    if (!def) {
      await tx
        .update(connections)
        .set({ status: "reauth_required", updatedAt: now })
        .where(
          and(
            eq(connections.workspaceId, cur.workspaceId),
            eq(connections.id, ref.id),
            isNull(connections.revokedAt),
          ),
        );
      continue;
    }
    if (def.auth === "none") {
      await tx
        .update(connections)
        .set({
          secret: sealer.seal(JSON.stringify({ kind: "none" })),
          status: nextStatus === "active" ? "active" : "reauth_required",
          updatedAt: now,
        })
        .where(
          and(
            eq(connections.workspaceId, cur.workspaceId),
            eq(connections.id, ref.id),
            isNull(connections.revokedAt),
          ),
        );
      continue;
    }
    if (def.auth === "api_key") {
      const { value } = resolveConnectorApiKey(def, secrets, ref.apiKeySecret);
      await tx
        .update(connections)
        .set({
          secret: value ? sealer.seal(JSON.stringify({ kind: "api_key", apiKey: value })) : null,
          status: nextStatus === "active" && value ? "active" : "reauth_required",
          updatedAt: now,
        })
        .where(
          and(
            eq(connections.workspaceId, cur.workspaceId),
            eq(connections.id, ref.id),
            isNull(connections.revokedAt),
          ),
        );
      continue;
    }
    if (nextStatus !== "active") {
      await tx
        .update(connections)
        .set({ status: "reauth_required", updatedAt: now })
        .where(
          and(
            eq(connections.workspaceId, cur.workspaceId),
            eq(connections.id, ref.id),
            isNull(connections.revokedAt),
          ),
        );
    }
  }
}

async function provisionConnectors(
  deps: AppDeps,
  tx: Tx,
  workspaceId: string,
  manifest: PluginManifest,
  secrets: Record<string, string>,
  byUserId: string,
  now: Date,
): Promise<{ connectionIds: string[]; connectors: ProvisionedConnectorRef[] }> {
  const connectionIds: string[] = [];
  const connectorRefs: ProvisionedConnectorRef[] = [];
  const sealer = integrationSealer(deps);
  for (const conn of manifest.connectors ?? []) {
    const resolved = resolveConnectorApiKey(conn, secrets);
    const sealed =
      conn.auth === "none"
        ? sealer.seal(JSON.stringify({ kind: "none" }))
        : resolved.value
          ? sealer.seal(JSON.stringify({ kind: "api_key", apiKey: resolved.value }))
          : null;
    const status = conn.auth === "none" || resolved.value ? "active" : "pending";
    const [row] = await tx
      .insert(connections)
      .values({
        id: newId("con"),
        workspaceId,
        connector: "custom",
        custom: true,
        label: conn.label,
        serverUrl: conn.serverUrl,
        authKind: conn.auth,
        secret: sealed,
        tools: [],
        status,
        createdBy: byUserId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: connections.id });
    if (row) {
      connectionIds.push(row.id);
      connectorRefs.push({
        id: row.id,
        name: conn.id,
        ...(conn.auth === "api_key" ? { apiKeySecret: resolved.keyName } : {}),
        ...(conn.defaultToolAccess ? { defaultToolAccess: conn.defaultToolAccess } : {}),
      });
    }
  }
  return { connectionIds, connectors: connectorRefs };
}

export async function installPlugin(
  deps: AppDeps,
  me: WorkspaceMember,
  input: PluginInstallInput,
  opts?: { resolve?: Resolver },
): Promise<PluginInstallation> {
  const hasCatalog = Boolean(input.catalogSlug);
  const hasManifest = input.manifest !== undefined;
  if (hasCatalog === hasManifest) {
    throw badRequest("Provide exactly one of catalogSlug or manifest");
  }
  let rawManifest: unknown = input.manifest;
  if (input.catalogSlug) {
    const entry = pluginCatalogEntry(input.catalogSlug);
    if (!entry) throw notFound("Plugin catalog entry not found");
    rawManifest = entry.manifest;
  }
  const { manifest, hash } = requireValidManifest(rawManifest);
  await validateManifestUrls(deps, manifest, opts);

  const secretsInput = input.secrets ?? {};
  validateSecretsRecord(secretsInput);
  const initialSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(secretsInput)) {
    if (typeof v === "string") initialSecrets[k] = v;
  }
  const sealedSecrets = sealPluginSecrets(deps, initialSecrets);
  const grantedScopes = intersectScopes(input.grantedScopes, manifest.permissions);
  const now = deps.now();
  const id = newId("plg");

  let row: PluginRow;
  try {
    row = await deps.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(pluginInstallations)
        .values({
          id,
          workspaceId: me.workspaceId,
          slug: manifest.slug,
          name: manifest.name,
          version: manifest.version,
          status: "active",
          manifestJson: manifest,
          manifestHash: hash,
          grantedScopes,
          sealedSecrets,
          provisionedJson: { connectionIds: [], skillIds: [] },
          installedBy: me.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new Error("plugin insert returned nothing");
      const skillIds = await provisionSkills(
        deps,
        tx,
        me.workspaceId,
        manifest,
        id,
        initialSecrets,
        me.userId,
        now,
      );
      const { connectionIds, connectors: connectorRefs } = await provisionConnectors(
        deps,
        tx,
        me.workspaceId,
        manifest,
        initialSecrets,
        me.userId,
        now,
      );
      const provisioned: StoredProvisionedRefs = { connectionIds, skillIds, connectors: connectorRefs };
      const [updated] = await tx
        .update(pluginInstallations)
        .set({ provisionedJson: provisioned })
        .where(eq(pluginInstallations.id, id))
        .returning();
      return updated ?? { ...inserted, provisionedJson: provisioned };
    });
  } catch (err) {
    if (pgCode(err) === "23505") {
      throw conflict("plugin.slug_taken", "A plugin with this slug is already installed", {
        slug: manifest.slug,
      });
    }
    throw err;
  }
  deps.hub.toWorkspace(me.workspaceId, { type: "plugin.updated", pluginId: row.id });
  return toPluginInstallation(deps, row);
}

export async function patchPlugin(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  input: PluginPatchInput,
  opts?: { resolve?: Resolver },
): Promise<PluginInstallation> {
  let nextValidated: { manifest: PluginManifest; hash: string } | null = null;
  if (input.manifest !== undefined) {
    nextValidated = requireValidManifest(input.manifest);
    await validateManifestUrls(deps, nextValidated.manifest, opts);
  }
  const updated = await deps.db.transaction(async (tx) => {
    const cur = await lockPluginRow(tx, me.workspaceId, pluginId);
    if (nextValidated) {
      if (nextValidated.manifest.slug !== cur.slug) {
        throw badRequest("Plugin slug cannot be changed", { field: "manifest" });
      }
      if (
        canonicalJson(cur.manifestJson.connectors ?? []) !==
          canonicalJson(nextValidated.manifest.connectors ?? []) ||
        canonicalJson(cur.manifestJson.skills ?? []) !== canonicalJson(nextValidated.manifest.skills ?? [])
      ) {
        throw new HttpError(
          400,
          "plugin.resource_change_unsupported",
          "Uninstall and reinstall the plugin to change connector or skill definitions",
        );
      }
    }
    const manifest = nextValidated?.manifest ?? cur.manifestJson;
    const hash = nextValidated?.hash ?? cur.manifestHash;
    const nextStatus = input.status ?? cur.status;
    const grantedScopes = intersectScopes(input.grantedScopes ?? cur.grantedScopes, manifest.permissions);
    const now = deps.now();
    const [row] = await tx
      .update(pluginInstallations)
      .set({
        status: nextStatus,
        name: manifest.name,
        version: manifest.version,
        manifestJson: manifest,
        manifestHash: hash,
        grantedScopes,
        updatedAt: now,
      })
      .where(eq(pluginInstallations.id, cur.id))
      .returning();
    let secrets: Record<string, string> = {};
    if (cur.sealedSecrets) {
      try {
        secrets = openPluginSecrets(deps, cur.sealedSecrets);
      } catch {
        secrets = {};
      }
    }
    await syncProvisionedConnections(deps, tx, cur, manifest, nextStatus, secrets, now);
    return row ?? cur;
  });
  deps.hub.toWorkspace(me.workspaceId, { type: "plugin.updated", pluginId: updated.id });
  return toPluginInstallation(deps, updated);
}

export async function uninstallPlugin(deps: AppDeps, me: WorkspaceMember, pluginId: string): Promise<void> {
  const now = deps.now();
  await deps.db.transaction(async (tx) => {
    const cur = await lockPluginRow(tx, me.workspaceId, pluginId);

    await tx
      .update(pluginInstallations)
      .set({ uninstalledAt: now, status: "paused", sealedSecrets: null, updatedAt: now })
      .where(eq(pluginInstallations.id, cur.id));

    await tx
      .update(pluginTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(pluginTokens.workspaceId, me.workspaceId),
          eq(pluginTokens.installationId, cur.id),
          isNull(pluginTokens.revokedAt),
        ),
      );

    await tx
      .delete(pluginKv)
      .where(and(eq(pluginKv.workspaceId, me.workspaceId), eq(pluginKv.installationId, cur.id)));

    await tx
      .update(sectorGrants)
      .set({ revokedAt: now, revokedBy: me.userId })
      .where(
        and(
          eq(sectorGrants.workspaceId, me.workspaceId),
          eq(sectorGrants.resourceKind, "plugin"),
          eq(sectorGrants.resourceId, cur.id),
          isNull(sectorGrants.revokedAt),
        ),
      );

    const connIds = cur.provisionedJson?.connectionIds ?? [];
    if (connIds.length > 0) {
      await tx
        .update(connections)
        .set({ revokedAt: now, secret: null, status: "reauth_required", updatedAt: now })
        .where(
          and(
            eq(connections.workspaceId, me.workspaceId),
            inArray(connections.id, connIds),
            isNull(connections.revokedAt),
          ),
        );
      await tx
        .update(sectorGrants)
        .set({ revokedAt: now, revokedBy: me.userId })
        .where(
          and(
            eq(sectorGrants.workspaceId, me.workspaceId),
            eq(sectorGrants.resourceKind, "connection"),
            inArray(sectorGrants.resourceId, connIds),
            isNull(sectorGrants.revokedAt),
          ),
        );
      await tx
        .delete(agentGrants)
        .where(and(eq(agentGrants.workspaceId, me.workspaceId), inArray(agentGrants.connectionId, connIds)));
    }

    const skillIds = cur.provisionedJson?.skillIds ?? [];
    if (skillIds.length > 0) {
      await tx
        .delete(skills)
        .where(and(eq(skills.workspaceId, me.workspaceId), inArray(skills.id, skillIds)));
    }
  });
  deps.hub.toWorkspace(me.workspaceId, { type: "plugin.updated", pluginId });
}

export async function updatePluginSecrets(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  input: PluginSecretsInput,
): Promise<PluginInstallation> {
  validateSecretsRecord(input.secrets);
  const updated = await deps.db.transaction(async (tx) => {
    const cur = await lockPluginRow(tx, me.workspaceId, pluginId);
    const next = openPluginSecrets(deps, cur.sealedSecrets);
    for (const [key, value] of Object.entries(input.secrets)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const sealed = sealPluginSecrets(deps, next);
    const now = deps.now();
    const [row] = await tx
      .update(pluginInstallations)
      .set({ sealedSecrets: sealed, updatedAt: now })
      .where(eq(pluginInstallations.id, cur.id))
      .returning();
    await syncProvisionedConnections(deps, tx, cur, cur.manifestJson, cur.status, next, now);
    await syncProvisionedSkills(deps, tx, cur, next, now);
    return row ?? cur;
  });
  deps.hub.toWorkspace(me.workspaceId, { type: "plugin.updated", pluginId: updated.id });
  return toPluginInstallation(deps, updated);
}

export async function listPluginTokens(
  deps: AppDeps,
  workspaceId: string,
  pluginId: string,
): Promise<PluginToken[]> {
  await pluginRowById(deps.db, workspaceId, pluginId);
  const rows = await deps.db
    .select()
    .from(pluginTokens)
    .where(
      and(
        eq(pluginTokens.workspaceId, workspaceId),
        eq(pluginTokens.installationId, pluginId),
        isNull(pluginTokens.revokedAt),
      ),
    )
    .orderBy(desc(pluginTokens.createdAt));
  return rows.map(toPluginToken);
}

export async function createPluginToken(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  input: PluginTokenInput,
): Promise<PluginTokenCreated> {
  const uniqueScopes = [...new Set(input.scopes)];
  if (uniqueScopes.length === 0) throw badRequest("Select at least one scope", { field: "scopes" });
  const now = deps.now();
  const token = `${PLUGIN_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  const tokenHash = sha256Hex(token);
  const hint = `${PLUGIN_TOKEN_PREFIX}…${token.slice(-6)}`;
  const expiresAt = new Date(now.getTime() + PLUGIN_TOKEN_TTL_DAYS * 86_400_000);
  const row = await deps.db.transaction(async (tx) => {
    const inst = await lockPluginRow(tx, me.workspaceId, pluginId);
    const allowed = new Set<PluginScope>(inst.grantedScopes);
    const missing = uniqueScopes.filter((s) => !allowed.has(s));
    if (missing.length > 0) {
      throw new HttpError(403, "plugin.scope_not_granted", `Scopes not granted: ${missing.join(", ")}`, {
        scopes: missing,
      });
    }
    const [inserted] = await tx
      .insert(pluginTokens)
      .values({
        id: newId("ptk"),
        workspaceId: me.workspaceId,
        installationId: inst.id,
        name: input.name.trim(),
        tokenHash,
        hint,
        scopes: uniqueScopes,
        createdBy: me.userId,
        createdAt: now,
        expiresAt,
      })
      .returning();
    if (!inserted) throw new Error("plugin token insert returned nothing");
    return inserted;
  });
  return { ...toPluginToken(row), token };
}

export async function revokePluginToken(
  deps: AppDeps,
  workspaceId: string,
  pluginId: string,
  tokenId: string,
): Promise<void> {
  await pluginRowById(deps.db, workspaceId, pluginId);
  const removed = await deps.db
    .update(pluginTokens)
    .set({ revokedAt: deps.now() })
    .where(
      and(
        eq(pluginTokens.workspaceId, workspaceId),
        eq(pluginTokens.installationId, pluginId),
        eq(pluginTokens.id, tokenId),
        isNull(pluginTokens.revokedAt),
      ),
    )
    .returning({ id: pluginTokens.id });
  if (removed.length === 0) throw notFound("Token not found");
}

export async function listPluginDeliveries(
  deps: AppDeps,
  workspaceId: string,
  pluginId: string,
): Promise<PluginWebhookDelivery[]> {
  await pluginRowById(deps.db, workspaceId, pluginId);
  const rows = await deps.db
    .select()
    .from(pluginWebhookDeliveries)
    .where(
      and(
        eq(pluginWebhookDeliveries.workspaceId, workspaceId),
        eq(pluginWebhookDeliveries.installationId, pluginId),
      ),
    )
    .orderBy(desc(pluginWebhookDeliveries.deliveredAt))
    .limit(MAX_DELIVERIES_LIMIT);
  return rows.map(toPluginDelivery);
}

interface UiSessionClaims {
  installationId: string;
  pluginId: string;
  workspaceId: string;
  userId: string;
  manifestHash: string;
  allowTools: string[];
  allowKv: boolean;
  allowKvWrite: boolean;
  exp: number;
}

export interface VerifiedPluginUiSession {
  row: PluginRow;
  valid: true;
  installationId: string;
  workspaceId: string;
  userId: string;
  manifestHash: string;
  allowTools: string[];
  allowKv: boolean;
  allowKvWrite: boolean;
  expiresAtMs: number;
}

function uiSessionKey(deps: AppDeps): Buffer {
  return Buffer.from(hkdfSync("sha256", deps.config.authSecret, "vanr-plugin-ui", "session", 32));
}

function signUiSessionPayload(deps: AppDeps, payload: UiSessionClaims): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", uiSessionKey(deps)).update(data, "utf8").digest("base64url");
  return `${data}.${sig}`;
}

export async function createPluginUiSession(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
): Promise<PluginUiSession> {
  const row = await pluginRowById(deps.db, me.workspaceId, pluginId);
  if (row.status !== "active") throw conflict("plugin.paused", "Plugin is paused");
  const ui = row.manifestJson.ui;
  if (!ui) throw notFound("Plugin does not declare a UI");
  const declaredTools = new Set((row.manifestJson.tools ?? []).map((t) => t.name));
  const allowTools = (ui.allowTools ?? []).filter((name) => declaredTools.has(name));
  const allowKv = Boolean(ui.allowKv && row.grantedScopes.includes("kv:read"));
  const allowKvWrite = Boolean(ui.allowKv && row.grantedScopes.includes("kv:write"));
  let secretValues: string[] = [];
  if (row.sealedSecrets) {
    try {
      secretValues = Object.values(openPluginSecrets(deps, row.sealedSecrets)).filter(Boolean);
    } catch {
      throw new HttpError(500, "plugin.secrets_unreadable", "Plugin secrets could not be decrypted");
    }
  }
  const redact = pluginRedactor(deps, secretValues);
  const expiresAt = new Date(deps.now().getTime() + UI_SESSION_TTL_MS);
  const sessionToken = signUiSessionPayload(deps, {
    installationId: row.id,
    pluginId: row.id,
    workspaceId: me.workspaceId,
    userId: me.userId,
    manifestHash: row.manifestHash,
    allowTools,
    allowKv,
    allowKvWrite,
    exp: expiresAt.getTime(),
  });
  return {
    installationId: row.id,
    pluginSlug: row.slug,
    pluginName: row.name,
    title: ui.title,
    description: ui.description ?? null,
    slot: ui.slot,
    html: ui.html !== undefined ? redact(ui.html) : null,
    url: ui.url !== undefined ? redact(stripUrlCredentials(ui.url)) : null,
    allowTools,
    allowKv,
    allowKvWrite,
    sessionToken,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function verifyPluginUiSession(
  deps: AppDeps,
  input: { workspaceId: string; pluginId: string; userId: string; token: string },
): Promise<VerifiedPluginUiSession> {
  const dot = input.token.indexOf(".");
  if (dot <= 0 || dot === input.token.length - 1 || input.token.indexOf(".", dot + 1) !== -1) {
    throw unauthorized();
  }
  const data = input.token.slice(0, dot);
  const sigB64 = input.token.slice(dot + 1);
  const expectedSig = createHmac("sha256", uiSessionKey(deps)).update(data, "utf8").digest();
  let presentedSig: Buffer;
  try {
    presentedSig = Buffer.from(sigB64, "base64url");
  } catch {
    throw unauthorized();
  }
  if (presentedSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(presentedSig, expectedSig)) {
    throw unauthorized();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    throw unauthorized();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unauthorized();
  const c = parsed as Record<string, unknown>;
  if (
    typeof c.pluginId !== "string" ||
    typeof c.workspaceId !== "string" ||
    typeof c.userId !== "string" ||
    typeof c.manifestHash !== "string" ||
    typeof c.allowKv !== "boolean" ||
    typeof c.allowKvWrite !== "boolean" ||
    typeof c.exp !== "number" ||
    !Number.isFinite(c.exp) ||
    !Array.isArray(c.allowTools) ||
    !c.allowTools.every((t) => typeof t === "string")
  ) {
    throw unauthorized();
  }
  if (c.exp <= deps.now().getTime()) throw unauthorized();
  if (c.workspaceId !== input.workspaceId || c.pluginId !== input.pluginId || c.userId !== input.userId) {
    throw forbidden("Plugin UI session does not match this request");
  }
  const [row] = await deps.db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, input.workspaceId),
        eq(pluginInstallations.id, input.pluginId),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  if (!row) throw unauthorized();
  if (row.status !== "active") throw forbidden("Plugin is paused");
  if (row.manifestHash !== c.manifestHash) throw forbidden("Plugin UI session was superseded");
  const ui = row.manifestJson.ui;
  if (!ui) throw forbidden("Plugin no longer declares a UI");
  const declaredTools = new Set((row.manifestJson.tools ?? []).map((t) => t.name));
  const liveUiTools = new Set((ui.allowTools ?? []).filter((n) => declaredTools.has(n)));
  const allowTools = (c.allowTools as string[]).filter((n) => liveUiTools.has(n));
  const allowKv = c.allowKv && Boolean(ui.allowKv && row.grantedScopes.includes("kv:read"));
  const allowKvWrite = c.allowKvWrite && Boolean(ui.allowKv && row.grantedScopes.includes("kv:write"));
  return {
    row,
    valid: true,
    installationId: row.id,
    workspaceId: row.workspaceId,
    userId: c.userId,
    manifestHash: row.manifestHash,
    allowTools,
    allowKv,
    allowKvWrite,
    expiresAtMs: c.exp,
  };
}

export async function invokePluginTool(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  input: PluginToolInvokeInput,
  opts?: { uiSession?: VerifiedPluginUiSession },
): Promise<PluginToolInvokeResult> {
  const uiSession = opts?.uiSession;
  const row = uiSession?.row ?? (await pluginRowById(deps.db, me.workspaceId, pluginId));
  const tool = (row.manifestJson.tools ?? []).find((t) => t.name === input.tool);
  if (!tool) throw notFound("Plugin tool not found");
  if (uiSession) {
    if (!uiSession.allowTools.includes(tool.name)) {
      throw forbidden("This plugin tool is not allowed by the UI session");
    }
    if (row.status !== "active") {
      throw forbidden("Plugin is paused");
    }
  } else if (!can(me.role, "configure")) {
    throw forbidden("Admin permission or a valid plugin UI session is required");
  }
  if (tool.access !== "read" && row.status !== "active") {
    throw conflict("plugin.paused", "Plugin is paused");
  }
  const validator = argsValidator(tool.inputSchema);
  const parsedArgs = validator.safeParse(input.args ?? {});
  if (!parsedArgs.success) {
    throw badRequest(`Invalid tool arguments: ${parsedArgs.error.issues[0]?.message ?? "invalid input"}`, {
      field: "args",
    });
  }
  let secretValues: string[] = [];
  if (row.sealedSecrets) {
    try {
      secretValues = Object.values(openPluginSecrets(deps, row.sealedSecrets)).filter(Boolean);
    } catch {
      return {
        ok: false,
        content: "Plugin credentials could not be opened",
        isError: true,
        card: null,
        durationMs: 0,
      };
    }
  }
  const readOnly = tool.access === "read";
  const requireActive = uiSession ? true : !readOnly;
  const pinnedHash = uiSession?.manifestHash ?? row.manifestHash;
  const baseAuthorize = createPluginOpAuthorizer({
    workspaceId: me.workspaceId,
    sectorId: null,
    installationId: row.id,
    expectedManifestHash: pinnedHash,
    readOnly,
    requireActive,
  });
  const authorizeOp = uiSession
    ? async (tx: PluginTx, op: KvOp) => {
        await baseAuthorize(tx, op);
        if (deps.now().getTime() >= uiSession.expiresAtMs) throw unauthorized();
      }
    : baseAuthorize;
  const run = await runPluginScript(deps, {
    workspaceId: me.workspaceId,
    installationId: row.id,
    slug: row.slug,
    label: `tool:${tool.name}`,
    code: tool.code,
    bindings: { kind: "tool", args: parsedArgs.data },
    grantedScopes: row.grantedScopes,
    secretValues,
    timeoutMs: tool.timeoutMs,
    allowWrites: !readOnly && row.status === "active",
    readOnly,
    expectedManifestHash: pinnedHash,
    authorizeOp,
  });
  const redact = run.redactText ?? pluginRedactor(deps, secretValues);
  if (!run.outcome.ok) {
    const msg = redact(`${run.outcome.error.name}: ${run.outcome.error.message}`).slice(
      0,
      MAX_TOOL_CONTENT_CHARS,
    );
    return { ok: false, content: msg, isError: true, card: null, durationMs: run.durationMs };
  }
  const card = parsePluginCard(run.outcome.value);
  const content = redact(JSON.stringify(run.outcome.value) ?? "null").slice(0, MAX_TOOL_CONTENT_CHARS);
  return { ok: true, content, isError: false, card, durationMs: run.durationMs };
}

export async function applyPluginProcessTemplate(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  templateIndex: number,
  input: PluginProcessTemplateApplyInput,
): Promise<PluginProcessTemplateApplyResult> {
  if (!Number.isInteger(templateIndex) || templateIndex < 0) {
    throw notFound("Process template not found");
  }
  const access = await sectorProcessAccess(deps.db, me, input.sectorId);
  if (!access.manage) {
    throw forbidden("Only the sector's leads and workspace admins change its processes");
  }
  const at = deps.now();
  const published = await deps.db.transaction(async (tx) => {
    const [sector] = await tx
      .select({ archivedAt: sectors.archivedAt })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, input.sectorId)))
      .for("share");
    if (!sector) throw notFound("Sector not found");
    if (sector.archivedAt) throw conflict("sector.archived", "The sector is archived");
    await stillManages(tx, me.workspaceId, input.sectorId, me.userId);
    const [row] = await tx
      .select()
      .from(pluginInstallations)
      .where(
        and(
          eq(pluginInstallations.workspaceId, me.workspaceId),
          eq(pluginInstallations.id, pluginId),
          isNull(pluginInstallations.uninstalledAt),
        ),
      )
      .for("share");
    if (!row) throw notFound("Plugin not found");
    if (row.status !== "active") throw conflict("plugin.paused", "Plugin is paused");
    const templates = row.manifestJson.processTemplates ?? [];
    const template = templates[templateIndex];
    if (!template) throw notFound("Process template not found");
    const name = input.name?.trim() || template.name;
    const spec = { ...template.spec, name };
    const checked = validateProcessSpec(spec);
    if (!checked.ok) {
      throw new HttpError(400, "process.invalid_spec", "The process template spec is invalid", {
        issues: checked.issues,
      });
    }
    const [proc] = await tx
      .insert(processes)
      .values({
        id: newId("prc"),
        workspaceId: me.workspaceId,
        sectorId: input.sectorId,
        name,
        description: template.description ?? "",
        status: "active",
        version: 1,
        draftSpec: null,
        createdBy: me.userId,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!proc) throw new Error("process insert returned nothing");
    const [version] = await tx
      .insert(processVersions)
      .values({
        id: newId("prv"),
        workspaceId: me.workspaceId,
        processId: proc.id,
        n: 1,
        spec: checked.spec as ProcessSpecDocument,
        specHash: specHash(checked.spec),
        author: { type: "person", id: me.userId },
        note: `Applied from plugin ${row.slug}`,
        restoredFrom: null,
        createdAt: at,
      })
      .returning();
    if (!version) throw new Error("process version insert returned nothing");
    return { row: proc, version };
  });
  await processChanged(deps, me.workspaceId, {
    processId: published.row.id,
    sectorId: published.row.sectorId,
  }).catch(() => {});
  return {
    processId: published.row.id,
    sectorId: published.row.sectorId,
    name: published.row.name,
    version: published.version.n,
  };
}
