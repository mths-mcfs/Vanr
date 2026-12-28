import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { badRequest, HttpError } from "../http";
import { type InboundEvent, type InboundParse, MAX_TEXT, safeHttpUrl } from "../integrations/desk-media";
import { checkServerUrl, netPolicy, type Resolver } from "../integrations/net";
import {
  createPluginOpAuthorizer,
  PLUGIN_DESK_MAX_TIMEOUT_MS,
  type PluginTx,
  runPluginScript,
} from "./sandbox";
import { openPluginSecrets, type PluginRow } from "./secrets";

const { pluginInstallations } = schema;

export interface PluginInboundEvent extends InboundEvent {
  externalKey?: string;
}

export interface PluginOutboundRequest {
  url: string;
  method: "POST" | "PUT" | "PATCH" | "GET";
  headers: Record<string, string>;
  body: unknown;
  secretValues: string[];
  manifestHash: string;
}

const attachmentSchema = z.object({
  kind: z.string().trim().min(1).max(40),
  id: z.string().max(200).optional(),
  name: z.string().max(200).optional(),
  mimeType: z.string().max(120).optional(),
  url: z.string().max(2000).optional(),
  size: z.number().int().nonnegative().optional(),
});

const inboundOutputSchema = z.object({
  externalKey: z.string().trim().min(1).max(200).optional(),
  externalMessageId: z.string().trim().min(1).max(200).nullable().optional(),
  contactHandle: z.string().trim().min(1).max(200).optional(),
  contactName: z.string().trim().max(200).nullable().optional(),
  senderId: z.string().trim().min(1).max(200).optional(),
  senderName: z.string().trim().max(200).nullable().optional(),
  chatId: z.string().trim().min(1).max(200).nullable().optional(),
  accountRef: z.string().trim().max(200).nullable().optional(),
  text: z.string().max(MAX_TEXT),
  isGroup: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(10).optional(),
});

const outboundOutputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  method: z.enum(["POST", "PUT", "PATCH", "GET"]).default("POST"),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.unknown(),
});

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const REDACTED_MARKER_RE = /\[redacted\]/i;

function redactDeskText(
  text: string,
  redactBase: (value: string) => string,
  secretValues: readonly string[],
): string {
  let out = redactBase(text);
  const forms = new Set<string>();
  for (const s of secretValues) {
    if (!s) continue;
    forms.add(s);
    const enc = encodeURIComponent(s);
    if (enc) forms.add(enc);
  }
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    out = out.split(form).join("[REDACTED]");
  }
  return out;
}

function redactDeskValue(
  value: unknown,
  redactBase: (value: string) => string,
  secretValues: readonly string[],
): unknown {
  if (typeof value === "string") return redactDeskText(value, redactBase, secretValues);
  if (Array.isArray(value)) return value.map((item) => redactDeskValue(item, redactBase, secretValues));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeskValue(v, redactBase, secretValues);
    }
    return out;
  }
  return value;
}

function mergeDeskSecrets(
  pluginSecrets: Record<string, string>,
  bridgeSecrets: Record<string, string>,
): Record<string, string> {
  const merged = { ...pluginSecrets };
  for (const [k, v] of Object.entries(bridgeSecrets)) {
    if (typeof v === "string" && v.trim().length > 0) merged[k] = v;
  }
  return merged;
}

export async function requireActiveDeskPlugin(
  db: Db | PluginTx,
  workspaceId: string,
  pluginInstallationId: string | null | undefined,
  opts?: { lock?: "share"; expectedManifestHash?: string },
): Promise<PluginRow> {
  if (!pluginInstallationId?.trim()) {
    throw badRequest("pluginInstallationId is required for plugin_adapter bridges", {
      field: "pluginInstallationId",
    });
  }
  const query = db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        eq(pluginInstallations.id, pluginInstallationId.trim()),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  const [row] = await (opts?.lock === "share" ? query.for("share") : query);
  if (!row) {
    throw badRequest("Plugin installation is not active in this workspace", {
      field: "pluginInstallationId",
    });
  }
  if (!row.manifestJson.deskAdapter) {
    throw badRequest("Plugin does not declare a deskAdapter", { field: "pluginInstallationId" });
  }
  if (!row.grantedScopes.includes("desk:bridge")) {
    throw new HttpError(403, "plugin.scope_missing", "Plugin lacks desk:bridge scope");
  }
  if (opts?.expectedManifestHash !== undefined && row.manifestHash !== opts.expectedManifestHash) {
    throw new HttpError(409, "plugin.manifest_changed", "Plugin manifest changed during execution");
  }
  return row;
}

export async function runPluginDeskInbound(
  deps: AppDeps,
  bridge: {
    id: string;
    workspaceId: string;
    pluginInstallationId: string | null;
    baseUrl: string | null;
    accountRef: string | null;
  },
  rawBytes: Uint8Array,
  bridgeSecrets: Record<string, string>,
): Promise<
  | { kind: "messages"; events: PluginInboundEvent[]; manifestHash: string }
  | Extract<InboundParse, { kind: "ignore" | "invalid" }>
  | { kind: "unavailable"; message: string }
> {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
  } catch {
    return { kind: "invalid", message: "Webhook body is not valid JSON" };
  }
  let row: PluginRow;
  try {
    row = await requireActiveDeskPlugin(deps.db, bridge.workspaceId, bridge.pluginInstallationId);
  } catch (err) {
    return { kind: "unavailable", message: err instanceof Error ? err.message : "Plugin unavailable" };
  }
  const adapter = row.manifestJson.deskAdapter;
  if (!adapter) return { kind: "unavailable", message: "Plugin does not declare a deskAdapter" };
  const hasCustomBaseUrl = Boolean(bridge.baseUrl?.trim());
  const pluginSecrets =
    !hasCustomBaseUrl && row.sealedSecrets ? openPluginSecrets(deps, row.sealedSecrets) : {};
  const mergedSecrets = mergeDeskSecrets(pluginSecrets, bridgeSecrets);
  const secretValues = Object.values(mergedSecrets).filter(Boolean);
  const res = await runPluginScript(deps, {
    workspaceId: row.workspaceId,
    installationId: row.id,
    slug: row.slug,
    label: `desk_inbound:${bridge.id}`,
    code: adapter.inboundCode,
    bindings: {
      kind: "desk",
      payload,
      config: { baseUrl: bridge.baseUrl, accountRef: bridge.accountRef },
      secrets: mergedSecrets,
    },
    grantedScopes: row.grantedScopes,
    secretValues,
    timeoutMs: adapter.timeoutMs ?? PLUGIN_DESK_MAX_TIMEOUT_MS,
    maxTimeoutMs: PLUGIN_DESK_MAX_TIMEOUT_MS,
    allowWrites: false,
    readOnly: true,
    redactResult: false,
    expectedManifestHash: row.manifestHash,
    authorizeOp: createPluginOpAuthorizer({
      workspaceId: row.workspaceId,
      sectorId: null,
      installationId: row.id,
      expectedManifestHash: row.manifestHash,
      readOnly: true,
      requireActive: true,
      requiredScope: "desk:bridge",
    }),
  });
  if (!res.outcome.ok) {
    return {
      kind: "invalid",
      message: redactDeskText(
        `Desk adapter failed: ${res.outcome.error.message}`,
        res.redactText,
        secretValues,
      ),
    };
  }
  if (res.outcome.value === null || res.outcome.value === undefined) {
    return { kind: "ignore", reason: "adapter_ignored" };
  }
  const rawParsed = inboundOutputSchema.safeParse(res.outcome.value);
  if (!rawParsed.success) {
    return {
      kind: "invalid",
      message: `Desk adapter returned invalid event: ${rawParsed.error.issues[0]?.message ?? "invalid shape"}`,
    };
  }
  const rawV = rawParsed.data;
  const rawObj =
    res.outcome.value && typeof res.outcome.value === "object" && !Array.isArray(res.outcome.value)
      ? (res.outcome.value as Record<string, unknown>)
      : null;
  const routingKeys = [
    "externalKey",
    "externalMessageId",
    "contactHandle",
    "senderId",
    "chatId",
    "accountRef",
  ] as const;
  for (const key of routingKeys) {
    const untrimmed = rawObj?.[key];
    if (
      typeof untrimmed === "string" &&
      (REDACTED_MARKER_RE.test(untrimmed) ||
        redactDeskText(untrimmed, res.redactText, secretValues) !== untrimmed)
    ) {
      return {
        kind: "invalid",
        message: "Desk adapter routing identifier cannot contain secret or redacted values",
      };
    }
    const trimmed = rawV[key];
    if (
      typeof trimmed === "string" &&
      (REDACTED_MARKER_RE.test(trimmed) || redactDeskText(trimmed, res.redactText, secretValues) !== trimmed)
    ) {
      return {
        kind: "invalid",
        message: "Desk adapter routing identifier cannot contain secret or redacted values",
      };
    }
  }
  const redactedOutput = redactDeskValue(res.outcome.value, res.redactText, secretValues);
  const parsed = inboundOutputSchema.safeParse(redactedOutput);
  if (!parsed.success) {
    return {
      kind: "invalid",
      message: `Desk adapter returned invalid event: ${parsed.error.issues[0]?.message ?? "invalid shape"}`,
    };
  }
  const v = parsed.data;
  for (const key of routingKeys) {
    const val = v[key];
    if (typeof val === "string" && (REDACTED_MARKER_RE.test(val) || val !== rawV[key])) {
      return {
        kind: "invalid",
        message: "Desk adapter routing identifier cannot contain secret or redacted values",
      };
    }
  }
  const senderId = v.senderId ?? v.contactHandle ?? v.externalKey;
  if (!senderId) return { kind: "invalid", message: "Desk adapter event missing senderId or contactHandle" };
  const externalMessageId =
    v.externalMessageId ?? `plg:${bridge.id}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  const attachments: T.DeskAttachment[] = (v.attachments ?? []).flatMap((a) => {
    if (a.url === undefined) return [a];
    const safe = safeHttpUrl(a.url);
    return safe ? [{ ...a, url: safe }] : [{ ...a, url: undefined }];
  });
  const text = v.text.trim();
  if (!text && attachments.length === 0) return { kind: "ignore", reason: "empty_text" };
  const ev: PluginInboundEvent = {
    externalMessageId,
    senderId,
    senderName: v.senderName ?? v.contactName ?? null,
    chatId: v.chatId ?? v.externalKey ?? senderId,
    accountRef: v.accountRef ?? null,
    isGroup: v.isGroup ?? false,
    text,
    ...(v.externalKey ? { externalKey: v.externalKey } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
  return { kind: "messages", events: [ev], manifestHash: row.manifestHash };
}

export async function runPluginDeskOutbound(
  deps: AppDeps,
  bridge: {
    id: string;
    workspaceId: string;
    pluginInstallationId: string | null;
    baseUrl: string | null;
    accountRef: string | null;
  },
  bridgeSecrets: Record<string, string>,
  payload: {
    target: string;
    text: string;
    attachments: readonly T.DeskAttachment[];
    isGroup: boolean;
  },
  opts?: { resolve?: Resolver },
): Promise<PluginOutboundRequest> {
  const row = await requireActiveDeskPlugin(deps.db, bridge.workspaceId, bridge.pluginInstallationId);
  const adapter = row.manifestJson.deskAdapter;
  if (!adapter) throw badRequest("Plugin does not declare a deskAdapter");
  const hasCustomBaseUrl = Boolean(bridge.baseUrl?.trim());
  const pluginSecrets =
    !hasCustomBaseUrl && row.sealedSecrets ? openPluginSecrets(deps, row.sealedSecrets) : {};
  const mergedSecrets = mergeDeskSecrets(pluginSecrets, bridgeSecrets);
  const secretValues = Object.values(mergedSecrets).filter(Boolean);
  const res = await runPluginScript(deps, {
    workspaceId: row.workspaceId,
    installationId: row.id,
    slug: row.slug,
    label: `desk_outbound:${bridge.id}`,
    code: adapter.outboundCode,
    bindings: {
      kind: "desk",
      payload,
      config: { baseUrl: bridge.baseUrl, accountRef: bridge.accountRef },
      secrets: mergedSecrets,
    },
    grantedScopes: row.grantedScopes,
    secretValues,
    timeoutMs: adapter.timeoutMs ?? PLUGIN_DESK_MAX_TIMEOUT_MS,
    maxTimeoutMs: PLUGIN_DESK_MAX_TIMEOUT_MS,
    allowWrites: false,
    readOnly: true,
    redactResult: false,
    expectedManifestHash: row.manifestHash,
    authorizeOp: createPluginOpAuthorizer({
      workspaceId: row.workspaceId,
      sectorId: null,
      installationId: row.id,
      expectedManifestHash: row.manifestHash,
      readOnly: true,
      requireActive: true,
      requiredScope: "desk:bridge",
    }),
  });
  if (!res.outcome.ok) {
    throw new HttpError(
      502,
      "desk.plugin_adapter_failed",
      redactDeskText(`Desk adapter failed: ${res.outcome.error.message}`, res.redactText, secretValues),
    );
  }
  const parsed = outboundOutputSchema.safeParse(res.outcome.value);
  if (!parsed.success) {
    throw new HttpError(
      502,
      "desk.plugin_adapter_invalid",
      `Desk adapter returned invalid outbound request: ${parsed.error.issues[0]?.message ?? "invalid shape"}`,
    );
  }
  const policy = netPolicy(deps.config.integrations);
  let checkedUrl: URL;
  try {
    checkedUrl = await checkServerUrl(
      parsed.data.url,
      policy.allowPrivate,
      opts?.resolve ?? policy.resolve,
      policy.allowPlaintext,
    );
  } catch (err) {
    if (err instanceof HttpError) {
      throw new HttpError(err.status, err.code, redactDeskText(err.message, res.redactText, secretValues));
    }
    throw new Error(
      redactDeskText(err instanceof Error ? err.message : String(err), res.redactText, secretValues),
    );
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.data.headers)) {
    const lower = k.toLowerCase();
    if (!HEADER_NAME_RE.test(k) || lower === "host" || lower === "content-length") continue;
    if (/[\r\n\0]/.test(v)) continue;
    headers[k] = v;
  }
  return {
    url: checkedUrl.toString(),
    method: parsed.data.method,
    headers,
    body: parsed.data.body,
    secretValues,
    manifestHash: row.manifestHash,
  };
}
