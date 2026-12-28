import { hkdfSync, randomBytes } from "node:crypto";
import type {
  PluginCatalogEntry,
  PluginInstallation,
  PluginInstallInput,
  PluginManifest,
  PluginPatchInput,
  PluginProvisionedRefs,
  PluginScope,
  PluginSecretsInput,
  PluginToken,
  PluginTokenCreated,
  PluginTokenInput,
  PluginToolInvokeInput,
  PluginToolInvokeResult,
  PluginUiSession,
  PluginWebhookDelivery,
} from "@vanr/contract";
import { can, PLUGIN_SCOPES } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId, sha256Hex } from "@vanr/engine/ids";
import { PLUGIN_CATALOG, pluginCatalogEntry } from "@vanr/engine/plugin-catalog";
import { parsePluginCard, validatePluginManifest } from "@vanr/engine/plugin-manifest";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../http";
import { integrationSealer } from "../integrations/connectors";
import { checkServerUrl, netPolicy, type Resolver } from "../integrations/net";
import { argsValidator } from "../integrations/tools";
import { pluginRedactor, runPluginScript } from "./sandbox";

const {
  connections,
  pluginInstallations,
  pluginKv,
  pluginTokens,
  pluginWebhookDeliveries,
  sectorGrants,
  skills,
} = schema;

export type PluginRow = typeof pluginInstallations.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const PLUGIN_TOKEN_PREFIX = "vanrplg_";
const PLUGIN_TOKEN_TTL_DAYS = 90;
const UI_SESSION_TTL_MS = 60 * 60_000;
const MAX_SECRET_KEYS = 32;
const MAX_SECRET_VALUE_BYTES = 8 * 1024;
const SECRET_KEY_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const MAX_TOOL_CONTENT_CHARS = 20_000;
const MAX_DELIVERIES_LIMIT = 100;

const sealers = new Map<string, Sealer>();
const sealerOf = (deps: AppDeps): Sealer => {
  let s = sealers.get(deps.config.authSecret);
  if (!s) {
    s = createSealer(deps.config.authSecret, "plugins");
    sealers.set(deps.config.authSecret, s);
  }
  return s;
};

export const listPluginCatalog = (): PluginCatalogEntry[] => [...PLUGIN_CATALOG];

export function deriveWebhookSecret(deps: AppDeps, installationId: string, webhookName: string): string {
  return Buffer.from(
    hkdfSync("sha256", deps.config.authSecret, "vanr-plugin-webhook", `${installationId}:${webhookName}`, 32),
  ).toString("base64url");
}

function validateSecretsRecord(input: Record<string, string | null>): void {
  const entries = Object.entries(input);
  if (entries.length > MAX_SECRET_KEYS) {
    throw badRequest(`At most ${MAX_SECRET_KEYS} secrets are allowed`, { field: "secrets" });
  }
  for (const [key, value] of entries) {
    if (!SECRET_KEY_RE.test(key)) {
      throw badRequest(`Invalid secret key "${key}"`, { field: "secrets" });
    }
    if (value !== null && Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
      throw badRequest(`Secret "${key}" exceeds ${MAX_SECRET_VALUE_BYTES} bytes`, { field: "secrets" });
    }
  }
}

export function openPluginSecrets(deps: AppDeps, sealed: string | null): Record<string, string> {
  if (!sealed) return {};
  const parsed: unknown = JSON.parse(sealerOf(deps).open(sealed));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid sealed plugin secrets");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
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

export async function validateManifestUrls(
  deps: AppDeps,
  manifest: PluginManifest,
  opts?: { resolve?: Resolver },
): Promise<void> {
  const policy = netPolicy(deps.config.integrations);
  const resolve = opts?.resolve ?? policy.resolve;
  const urls: string[] = [];
  for (const c of manifest.connectors ?? []) urls.push(c.serverUrl);
  for (const w of manifest.webhooks ?? []) urls.push(w.url);
  if (manifest.ui?.url) urls.push(manifest.ui.url);
  for (const raw of urls) {
    await checkServerUrl(raw, policy.allowPrivate, resolve, policy.allowPlaintext);
  }
}

export function toPluginInstallation(deps: AppDeps, row: PluginRow): PluginInstallation {
  let secretKeys: string[] = [];
  if (row.sealedSecrets) {
    try {
      secretKeys = Object.keys(openPluginSecrets(deps, row.sealedSecrets)).sort();
    } catch {
      secretKeys = [];
    }
  }
  const m = row.manifestJson;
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
  webhookName: row.webhookName,
  eventId: row.eventId,
  eventType: row.eventType,
  status: row.status,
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

export async function listPlugins(deps: AppDeps, workspaceId: string): Promise<PluginInstallation[]> {
  const rows = await deps.db
    .select()
    .from(pluginInstallations)
    .where(and(eq(pluginInstallations.workspaceId, workspaceId), isNull(pluginInstallations.uninstalledAt)))
    .orderBy(desc(pluginInstallations.createdAt));
  return rows.map((row) => toPluginInstallation(deps, row));
}

export async function getPlugin(
  deps: AppDeps,
  workspaceId: string,
  pluginId: string,
): Promise<PluginInstallation> {
  return toPluginInstallation(deps, await pluginRowById(deps.db, workspaceId, pluginId));
}

async function provisionSkills(
  tx: Tx,
  workspaceId: string,
  manifest: PluginManifest,
  installationId: string,
  byUserId: string,
  now: Date,
): Promise<string[]> {
  const skillIds: string[] = [];
  for (const item of manifest.skills ?? []) {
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
          body: item.body,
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

async function provisionConnectors(
  deps: AppDeps,
  tx: Tx,
  workspaceId: string,
  manifest: PluginManifest,
  secrets: Record<string, string>,
  byUserId: string,
  now: Date,
): Promise<string[]> {
  const connectionIds: string[] = [];
  const sealer = integrationSealer(deps);
  for (const conn of manifest.connectors ?? []) {
    const apiKey =
      conn.auth === "api_key"
        ? (secrets[conn.id] ?? secrets[`${conn.id}_api_key`] ?? secrets.api_key ?? "")
        : "";
    const sealed =
      conn.auth === "none"
        ? sealer.seal(JSON.stringify({ kind: "none" }))
        : apiKey
          ? sealer.seal(JSON.stringify({ kind: "api_key", apiKey }))
          : null;
    const status = conn.auth === "none" || apiKey ? "active" : "pending";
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
    if (row) connectionIds.push(row.id);
  }
  return connectionIds;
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
      const skillIds = await provisionSkills(tx, me.workspaceId, manifest, id, me.userId, now);
      const connectionIds = await provisionConnectors(
        deps,
        tx,
        me.workspaceId,
        manifest,
        initialSecrets,
        me.userId,
        now,
      );
      const provisioned: PluginProvisionedRefs = { connectionIds, skillIds };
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
    if (nextValidated && nextValidated.manifest.slug !== cur.slug) {
      throw badRequest("Plugin slug cannot be changed", { field: "manifest" });
    }
    const manifest = nextValidated?.manifest ?? cur.manifestJson;
    const hash = nextValidated?.hash ?? cur.manifestHash;
    const grantedScopes = intersectScopes(input.grantedScopes ?? cur.grantedScopes, manifest.permissions);
    const [row] = await tx
      .update(pluginInstallations)
      .set({
        status: input.status ?? cur.status,
        name: manifest.name,
        version: manifest.version,
        manifestJson: manifest,
        manifestHash: hash,
        grantedScopes,
        updatedAt: deps.now(),
      })
      .where(eq(pluginInstallations.id, cur.id))
      .returning();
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
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(connections.workspaceId, me.workspaceId),
            inArray(connections.id, connIds),
            isNull(connections.revokedAt),
          ),
        );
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
    const [row] = await tx
      .update(pluginInstallations)
      .set({ sealedSecrets: sealed, updatedAt: deps.now() })
      .where(eq(pluginInstallations.id, cur.id))
      .returning();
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

function signUiSessionPayload(deps: AppDeps, payload: Record<string, unknown>): string {
  const key = Buffer.from(hkdfSync("sha256", deps.config.authSecret, "vanr-plugin-ui", "session", 32));
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = Buffer.from(hkdfSync("sha256", key, "vanr-plugin-ui-sig", data, 32)).toString("base64url");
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
  const allowKv = Boolean(ui.allowKv) && row.grantedScopes.includes("kv:read");
  const expiresAt = new Date(deps.now().getTime() + UI_SESSION_TTL_MS);
  const sessionToken = signUiSessionPayload(deps, {
    installationId: row.id,
    workspaceId: me.workspaceId,
    userId: me.userId,
    allowTools,
    allowKv,
    exp: expiresAt.getTime(),
  });
  return {
    installationId: row.id,
    pluginSlug: row.slug,
    pluginName: row.name,
    title: ui.title,
    description: ui.description ?? null,
    slot: ui.slot,
    html: ui.html ?? null,
    url: ui.url ?? null,
    allowTools,
    allowKv,
    sessionToken,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function invokePluginTool(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
  input: PluginToolInvokeInput,
): Promise<PluginToolInvokeResult> {
  const row = await pluginRowById(deps.db, me.workspaceId, pluginId);
  const tool = (row.manifestJson.tools ?? []).find((t) => t.name === input.tool);
  if (!tool) throw notFound("Plugin tool not found");
  const isAdmin = can(me.role, "configure");
  if (!isAdmin && !(row.manifestJson.ui?.allowTools ?? []).includes(tool.name)) {
    throw forbidden("This plugin tool is not exposed to workspace members");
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
    allowWrites: row.status === "active",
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

export async function canMemberWritePluginKv(
  deps: AppDeps,
  me: WorkspaceMember,
  pluginId: string,
): Promise<PluginRow> {
  const row = await pluginRowById(deps.db, me.workspaceId, pluginId);
  if (row.status !== "active") throw conflict("plugin.paused", "Plugin is paused");
  if (!row.grantedScopes.includes("kv:write")) {
    throw new HttpError(403, "plugin.scope_missing", "Plugin lacks kv:write scope");
  }
  if (!can(me.role, "configure") && row.manifestJson.ui?.allowKv !== true) {
    throw forbidden("Members cannot write KV entries for this plugin");
  }
  return row;
}
