// External messaging channel bridges (Chatwoot, UAZAPI, Z-API):
// - Admin-only (`configure`) management with channel ACL, agent visibility/audience, and personal-plan checks.
// - Destination-bound credentials (rejects credential-bearing baseUrl; changing destination requires new tokens).
// - Transactional FOR UPDATE serialization with monotonic `version` on PATCH and secret rotation.
// - Provider-accurate fail-closed inbound auth: Chatwoot HMAC-SHA256 (`timestamp.rawBytes` + skew),
//   UAZAPI/Z-API constant-time path-embedded token or header secret verification.
// - Atomic receipt + message commit inside a single transaction (recoverable on partial failure).
// - Strict per-conversation thread isolation + per-conversation auto-reply serialization so external contacts
//   never read main-feed channel history or share an agent run.
// - Re-verification of bridge revocation, version, allowlist, and channel/agent/creator ACLs at outbound dispatch.
// - Bounded response streaming (16 KiB cap), no credential-forwarding redirects (`redirect: "manual"`),
//   SSRF-guarded outbound calls (`integrations/net.ts`), and per-bridge inbound/outbound rate & concurrency limits.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CreateExternalChannelBridgeInput,
  ExternalChannelBridge,
  ExternalChannelBridgeCreated,
  ExternalChannelProvider,
  ExternalChannelSecretRotated,
  ExternalChannelTestResult,
  UpdateExternalChannelBridgeInput,
} from "@vanr/contract";
import { can, EXTERNAL_CHANNEL_PROVIDERS } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { injectionNotice, injectionSignals } from "@vanr/engine/injection";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { agentInWorkspace, requireActiveAgent } from "../agents";
import { agentCanPost, canReadChannel } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { badRequest, forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { postMessage } from "../messages";
import { personalPlanError, requireCanTalk, withPlanOwner } from "../runners/plans";
import { talkBlock } from "../runtime/route";
import { checkServerUrl, guardedFetch, netPolicy, type Resolver } from "./net";
import { outsideText } from "./outside-text";

const {
  agents,
  channels,
  externalChannelBridges,
  externalChannelConversations,
  externalChannelEvents,
  members,
  messages,
  threads,
} = schema;

export type ExternalChannelBridgeRow = typeof externalChannelBridges.$inferSelect;
export type ExternalChannelEventRow = typeof externalChannelEvents.$inferSelect;

/** Maximum webhook payload size (256 KiB); larger bodies are rejected with 413 before buffering. */
export const MAX_EXTERNAL_WEBHOOK_BODY = 256 * 1024;
/** Maximum Chatwoot HMAC timestamp skew allowed (5 minutes). */
export const CHATWOOT_MAX_SKEW_SECONDS = 300;
/** Maximum inbound external message body length stored in Vanr. */
const MAX_INBOUND_TEXT = 16_000;
/** Hard byte ceiling when reading upstream provider HTTP responses (never unbounded `res.text()`). */
export const MAX_PROVIDER_RESPONSE_BYTES = 16 * 1024;
/** Outbound HTTP timeout for provider API calls. */
const OUTBOUND_TIMEOUT_MS = 15_000;
/** Maximum allowlist entries per bridge. */
export const MAX_ALLOWLIST_ENTRIES = 200;
/** Bounded outbound retry attempts on transient network / 5xx / 429 failures. */
const DEFAULT_MAX_OUTBOUND_ATTEMPTS = 3;
const DEFAULT_OUTBOUND_RETRY_MS = 250;

export interface ExternalChannelLimits {
  inboundMaxPerWindow: number;
  inboundWindowMs: number;
  inboundMaxConcurrent: number;
  outboundMaxPerWindow: number;
  outboundWindowMs: number;
  maxOutboundAttempts: number;
  outboundRetryDelayMs: number;
}

const DEFAULT_LIMITS: ExternalChannelLimits = {
  inboundMaxPerWindow: 60,
  inboundWindowMs: 60_000,
  inboundMaxConcurrent: 8,
  outboundMaxPerWindow: 30,
  outboundWindowMs: 60_000,
  maxOutboundAttempts: DEFAULT_MAX_OUTBOUND_ATTEMPTS,
  outboundRetryDelayMs: DEFAULT_OUTBOUND_RETRY_MS,
};

let activeLimits: ExternalChannelLimits = { ...DEFAULT_LIMITS };
const inboundWindows = new Map<string, number[]>();
const inboundInFlight = new Map<string, number>();
const outboundWindows = new Map<string, number[]>();
/** Serializes auto-reply runs per `(bridgeId, externalConversationKey)` while keeping distinct contacts parallel. */
const conversationQueues = new Map<string, Promise<void>>();

/** Test hook to configure deterministic rate/retry limits without wall-clock sleeps. */
export function configureExternalChannelLimitsForTest(patch?: Partial<ExternalChannelLimits>): void {
  activeLimits = patch ? { ...DEFAULT_LIMITS, ...patch } : { ...DEFAULT_LIMITS };
  inboundWindows.clear();
  inboundInFlight.clear();
  outboundWindows.clear();
}

function consumeRateWindow(
  map: Map<string, number[]>,
  key: string,
  nowMs: number,
  windowMs: number,
  max: number,
): boolean {
  const cutoff = nowMs - windowMs;
  const list = (map.get(key) ?? []).filter((t) => t > cutoff);
  if (list.length >= max) {
    map.set(key, list);
    return false;
  }
  list.push(nowMs);
  map.set(key, list);
  return true;
}

function enqueueConversationWork<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = conversationQueues.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  const tail = next.then(
    () => {
      if (conversationQueues.get(key) === tail) conversationQueues.delete(key);
    },
    () => {
      if (conversationQueues.get(key) === tail) conversationQueues.delete(key);
    },
  );
  conversationQueues.set(key, tail);
  return next;
}

export interface ExternalChannelSecrets {
  apiToken: string;
  webhookSecret: string;
  accountId?: string;
  inboxId?: string;
  instanceId?: string;
  clientToken?: string;
}

export interface ExternalChannelRuntimeOpts {
  fetch?: typeof fetch;
  resolve?: Resolver;
  /** Test hook injected right before outbound dispatch to simulate mid-run state changes or crashes. */
  beforeOutboundDispatch?: () => Promise<void>;
}

const sealers = new Map<string, Sealer>();
function bridgeSealer(deps: AppDeps): Sealer {
  const key = deps.config.authSecret;
  let sealer = sealers.get(key);
  if (!sealer) {
    sealer = createSealer(key, "external-channels");
    sealers.set(key, sealer);
  }
  return sealer;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

function sealSecrets(deps: AppDeps, secrets: ExternalChannelSecrets): string {
  return bridgeSealer(deps).seal(JSON.stringify(secrets));
}

function openSecrets(deps: AppDeps, sealed: string): ExternalChannelSecrets {
  const parsed = JSON.parse(bridgeSealer(deps).open(sealed)) as Partial<ExternalChannelSecrets>;
  return {
    apiToken: typeof parsed.apiToken === "string" ? parsed.apiToken : "",
    webhookSecret: typeof parsed.webhookSecret === "string" ? parsed.webhookSecret : "",
    ...(typeof parsed.accountId === "string" && parsed.accountId ? { accountId: parsed.accountId } : {}),
    ...(typeof parsed.inboxId === "string" && parsed.inboxId ? { inboxId: parsed.inboxId } : {}),
    ...(typeof parsed.instanceId === "string" && parsed.instanceId ? { instanceId: parsed.instanceId } : {}),
    ...(typeof parsed.clientToken === "string" && parsed.clientToken
      ? { clientToken: parsed.clientToken }
      : {}),
  };
}

function secretValues(secrets: ExternalChannelSecrets): string[] {
  return [secrets.apiToken, secrets.webhookSecret, secrets.clientToken ?? ""].filter(Boolean);
}

/** Constant-time equality over SHA-256 digests so neither value nor length leaks via timing. */
function timingSafeSecretHashMatch(presented: string, expectedSha256Hex: string): boolean {
  if (!presented || !/^[0-9a-f]{64}$/i.test(expectedSha256Hex)) return false;
  const presentedDigest = createHash("sha256").update(presented, "utf8").digest();
  const expectedDigest = Buffer.from(expectedSha256Hex, "hex");
  return presentedDigest.length === expectedDigest.length && timingSafeEqual(presentedDigest, expectedDigest);
}

/** Constant-time comparison of two hex digests (32-byte SHA-256 HMAC). */
function timingSafeHexDigestEqual(providedHex: string, expectedHex: string): boolean {
  const clean = providedHex
    .trim()
    .toLowerCase()
    .replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(clean) || !/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  return timingSafeEqual(Buffer.from(clean, "hex"), Buffer.from(expectedHex, "hex"));
}

/**
 * Canonicalizes an external sender identifier (WhatsApp JID, phone number, email, or contact ID)
 * for allowlist storage and matching. Strips WhatsApp JID suffixes and phone punctuation.
 */
export function normalizeExternalSender(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withoutJid = trimmed.replace(/@(?:s\.whatsapp\.net|c\.us|lid|g\.us)$/i, "");
  if (withoutJid.includes("@")) return withoutJid.toLowerCase();
  const digits = withoutJid.replace(/\D/g, "");
  if (/^\+?[\d\s().-]+$/.test(withoutJid) && digits.length >= 7) return digits;
  return withoutJid.toLowerCase();
}

export function normalizeAllowlist(entries: readonly string[] | undefined): string[] {
  if (!entries) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeExternalSender(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Empty allowlist is default-deny: outbound auto-replies require an explicit normalized sender match. */
export function isSenderAllowlisted(allowlist: readonly string[], senderId: string): boolean {
  if (allowlist.length === 0) return false;
  const target = normalizeExternalSender(senderId);
  if (!target) return false;
  return allowlist.some((entry) => normalizeExternalSender(entry) === target);
}

export function webhookUrlFor(deps: AppDeps, bridgeId: string): string {
  const base = deps.config.publicUrl.replace(/\/+$/, "");
  return `${base}/api/v1/hooks/external-channels/${bridgeId}`;
}

/**
 * One-time tokenized callback URL for providers whose dashboards accept only a callback URL without
 * custom delivery headers (UAZAPI and Z-API). Chatwoot uses HMAC headers, so it returns null.
 */
export function tokenizedWebhookUrlFor(
  deps: AppDeps,
  provider: ExternalChannelProvider,
  bridgeId: string,
  webhookSecret: string,
): string | null {
  if (provider === "chatwoot") return null;
  return `${webhookUrlFor(deps, bridgeId)}/${encodeURIComponent(webhookSecret)}`;
}

/** Redacts any path-embedded webhook token before a path is written to logs or error bodies. */
export function redactExternalWebhookPath(path: string): string {
  return path.replace(/^(\/api\/v1\/hooks\/external-channels\/[^/]+)\/[^/]+/, "$1/[redacted]");
}

export function toExternalChannelBridge(
  deps: AppDeps,
  row: ExternalChannelBridgeRow,
  secrets?: ExternalChannelSecrets,
): ExternalChannelBridge {
  const opened = secrets ?? openSecrets(deps, row.sealedSecret);
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    channelId: row.channelId,
    agentId: row.agentId,
    baseUrl: row.baseUrl,
    allowlist: row.allowlistJson,
    autoReplyEnabled: row.autoReplyEnabled,
    enabled: row.enabled,
    version: row.version,
    webhookUrl: webhookUrlFor(deps, row.id),
    webhookSecretConfigured: Boolean(row.webhookSecretHash),
    apiTokenConfigured: Boolean(opened.apiToken),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function makeGuardedFetch(deps: AppDeps, opts?: ExternalChannelRuntimeOpts): typeof fetch {
  const policy = netPolicy(deps.config.integrations);
  return guardedFetch(
    opts?.fetch ?? deps.fetchExternal,
    policy.allowPrivate,
    opts?.resolve ?? policy.resolve,
    policy.allowPlaintext,
  );
}

/**
 * Validates and normalizes `baseUrl` via Vanr's SSRF guard, rejecting embedded credentials, query strings,
 * and Z-API credential-bearing `/instances/.../token/...` path segments so plaintext secrets never sit in `baseUrl`.
 */
async function normalizeAndValidateBaseUrl(
  deps: AppDeps,
  provider: ExternalChannelProvider,
  rawUrl: string,
  opts?: ExternalChannelRuntimeOpts,
): Promise<string> {
  const policy = netPolicy(deps.config.integrations);
  const url = await checkServerUrl(
    rawUrl,
    policy.allowPrivate,
    opts?.resolve ?? policy.resolve,
    policy.allowPlaintext,
  );
  if (url.search) throw badRequest("Remove query parameters from the base URL", { field: "baseUrl" });
  if (
    /\/token\/[^/]+/i.test(url.pathname) ||
    (provider === "zapi" && /\/instances\/[^/]+/i.test(url.pathname))
  ) {
    throw badRequest(
      "Do not embed instance or token segments in the base URL; pass instanceId and apiToken separately",
      { field: "baseUrl" },
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Reads an upstream response body with a strict byte ceiling, cancelling the stream once exceeded. */
export async function readCappedResponseText(
  res: Response,
  limit = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = limit - size;
      if (remaining <= 0) break;
      if (next.value.byteLength >= remaining) {
        chunks.push(next.value.subarray(0, remaining));
        size += remaining;
        break;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/**
 * Executes an outbound provider HTTP call with `redirect: "manual"` so credentials and reply bodies are NEVER
 * forwarded on 301/302/307/308 redirects, while still validating redirect targets against SSRF policy.
 */
async function sendProviderRequest(
  deps: AppDeps,
  url: string,
  init: RequestInit,
  opts?: ExternalChannelRuntimeOpts,
): Promise<Response> {
  const send = makeGuardedFetch(deps, opts);
  const res = await send(url, { ...init, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    res.body?.cancel().catch(() => {});
    if (location) {
      const policy = netPolicy(deps.config.integrations);
      const target = new URL(location, url);
      await checkServerUrl(
        target.toString(),
        policy.allowPrivate,
        opts?.resolve ?? policy.resolve,
        policy.allowPlaintext,
      );
    }
    throw new HttpError(
      400,
      "redirect_blocked",
      "Redirects are not allowed on external channel API requests",
    );
  }
  return res;
}

/** Enforces channel read/write ACL, active agent, non-personal-plan, and agent audience checks for admin CRUD. */
async function assertAdminCanBindBridge(
  db: Db,
  workspaceId: string,
  actorUserId: string,
  channelId: string,
  agentId: string,
) {
  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)));
  if (!channel || channel.archivedAt !== null || channel.kind !== "channel") {
    throw notFound("Channel not found in this workspace");
  }
  if (!(await canReadChannel(db, { workspaceId, userId: actorUserId, channelId: channel.id }))) {
    throw notFound("Channel not found in this workspace");
  }

  const agent = await agentInWorkspace(db, workspaceId, agentId);
  requireActiveAgent(agent);
  if (!(await agentCanPost(db, channel, agent.id))) {
    throw forbidden("The selected agent must be a member of that private channel");
  }
  const talker = await withPlanOwner(db, agent);
  if (talker.planOwnerUserId !== null) {
    throw personalPlanError();
  }
  await requireCanTalk(db, agent, actorUserId);
  return { channel, agent };
}

type LiveAuthorization =
  | {
      ok: true;
      channel: typeof channels.$inferSelect;
      agent: typeof agents.$inferSelect;
    }
  | { ok: false; reason: string; inboundBlocked: boolean };

/**
 * Re-verifies bridge authorization at use time (webhook arrival AND outbound dispatch):
 * - Bridge creator must still be an active workspace member with `configure` permission and channel access
 *   (NEVER falls back to an arbitrary workspace owner).
 * - Target channel must still exist, be unarchived, and allow the agent to post (`agentCanPost`).
 * - Target agent must still be unarchived, NOT bound to any human's personal plan, and reachable by creator.
 */
async function verifyBridgeAuthorizationAtUse(
  db: Db,
  bridge: ExternalChannelBridgeRow,
): Promise<LiveAuthorization> {
  if (!bridge.createdBy) {
    return { ok: false, reason: "creator_missing", inboundBlocked: true };
  }
  const [creator] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, bridge.workspaceId), eq(members.userId, bridge.createdBy)))
    .limit(1);
  if (!creator || !can(creator.role, "configure")) {
    return { ok: false, reason: "creator_unauthorized", inboundBlocked: true };
  }

  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.id, bridge.channelId), eq(channels.workspaceId, bridge.workspaceId)));
  if (!channel || channel.archivedAt !== null || channel.kind !== "channel") {
    return { ok: false, reason: "channel_unavailable", inboundBlocked: true };
  }
  if (
    !(await canReadChannel(db, {
      workspaceId: bridge.workspaceId,
      userId: bridge.createdBy,
      channelId: channel.id,
    }))
  ) {
    return { ok: false, reason: "creator_channel_access_revoked", inboundBlocked: true };
  }

  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, bridge.agentId), eq(agents.workspaceId, bridge.workspaceId)));
  if (!agent) {
    return { ok: false, reason: "agent_unavailable", inboundBlocked: true };
  }
  if (!(await agentCanPost(db, channel, agent.id))) {
    return { ok: false, reason: "agent_not_in_channel", inboundBlocked: true };
  }
  if (agent.archivedAt !== null) {
    return { ok: false, reason: "agent_archived", inboundBlocked: false };
  }
  const talker = await withPlanOwner(db, agent);
  if (talker.planOwnerUserId !== null) {
    return { ok: false, reason: "agent_personal_plan", inboundBlocked: false };
  }
  if (talkBlock(talker, bridge.createdBy) !== null) {
    return { ok: false, reason: "agent_audience_restricted", inboundBlocked: false };
  }
  return { ok: true, channel, agent };
}

export async function externalChannelBridgeById(
  db: Db,
  workspaceId: string,
  bridgeId: string,
): Promise<ExternalChannelBridgeRow> {
  const [row] = await db
    .select()
    .from(externalChannelBridges)
    .where(and(eq(externalChannelBridges.id, bridgeId), eq(externalChannelBridges.workspaceId, workspaceId)));
  if (!row) throw notFound("External channel bridge not found");
  return row;
}

export async function listExternalChannelBridges(
  deps: AppDeps,
  workspaceId: string,
): Promise<ExternalChannelBridge[]> {
  const rows = await deps.db
    .select()
    .from(externalChannelBridges)
    .where(eq(externalChannelBridges.workspaceId, workspaceId))
    .orderBy(desc(externalChannelBridges.createdAt));
  return rows.map((row) => toExternalChannelBridge(deps, row));
}

export async function createExternalChannelBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  input: CreateExternalChannelBridgeInput,
  opts?: ExternalChannelRuntimeOpts,
): Promise<ExternalChannelBridgeCreated> {
  if (!EXTERNAL_CHANNEL_PROVIDERS.includes(input.provider)) {
    throw badRequest("Unsupported external channel provider", { field: "provider" });
  }
  await assertAdminCanBindBridge(deps.db, me.workspaceId, me.userId, input.channelId, input.agentId);

  const baseUrl = await normalizeAndValidateBaseUrl(deps, input.provider, input.baseUrl, opts);
  const apiToken = input.apiToken.trim();
  if (!apiToken) throw badRequest("API token is required", { field: "apiToken" });
  if (input.provider === "zapi" && !input.instanceId?.trim()) {
    throw badRequest("Z-API instanceId is required", { field: "instanceId" });
  }

  const webhookSecret = input.webhookSecret?.trim() || generateWebhookSecret();
  if (webhookSecret.length < 16) {
    throw badRequest("Webhook secret must be at least 16 characters", { field: "webhookSecret" });
  }

  const secrets: ExternalChannelSecrets = {
    apiToken,
    webhookSecret,
    ...(input.accountId?.trim() ? { accountId: input.accountId.trim() } : {}),
    ...(input.inboxId?.trim() ? { inboxId: input.inboxId.trim() } : {}),
    ...(input.instanceId?.trim() ? { instanceId: input.instanceId.trim() } : {}),
    ...(input.clientToken?.trim() ? { clientToken: input.clientToken.trim() } : {}),
  };

  const allowlist = normalizeAllowlist(input.allowlist);
  const now = deps.now();
  const [inserted] = await deps.db
    .insert(externalChannelBridges)
    .values({
      id: newId("ecb"),
      workspaceId: me.workspaceId,
      provider: input.provider,
      label: input.label.trim(),
      channelId: input.channelId,
      agentId: input.agentId,
      baseUrl,
      sealedSecret: sealSecrets(deps, secrets),
      webhookSecretHash: sha256Hex(webhookSecret),
      allowlistJson: allowlist,
      autoReplyEnabled: input.autoReplyEnabled ?? false,
      enabled: input.enabled ?? true,
      version: 1,
      createdBy: me.userId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!inserted) throw new Error("Failed to create external channel bridge");
  return {
    bridge: toExternalChannelBridge(deps, inserted, secrets),
    webhookSecret,
    tokenizedWebhookUrl: tokenizedWebhookUrlFor(deps, inserted.provider, inserted.id, webhookSecret),
  };
}

export async function updateExternalChannelBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  input: UpdateExternalChannelBridgeInput,
  opts?: ExternalChannelRuntimeOpts,
): Promise<ExternalChannelBridge> {
  // Pre-validate baseUrl syntax/SSRF outside the DB row lock when supplied.
  const preExisting = await externalChannelBridgeById(deps.db, me.workspaceId, bridgeId);
  const nextBaseUrlCandidate =
    input.baseUrl !== undefined
      ? await normalizeAndValidateBaseUrl(deps, preExisting.provider, input.baseUrl, opts)
      : undefined;

  return deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(externalChannelBridges)
      .where(
        and(eq(externalChannelBridges.id, bridgeId), eq(externalChannelBridges.workspaceId, me.workspaceId)),
      )
      .for("update");
    if (!existing) throw notFound("External channel bridge not found");

    const targetChannelId = input.channelId ?? existing.channelId;
    const targetAgentId = input.agentId ?? existing.agentId;
    // Re-check channel & agent ACLs whenever channel/agent changes OR bridge is being enabled/auto-reply enabled.
    if (
      input.channelId !== undefined ||
      input.agentId !== undefined ||
      input.enabled === true ||
      input.autoReplyEnabled === true
    ) {
      await assertAdminCanBindBridge(
        tx as unknown as Db,
        me.workspaceId,
        me.userId,
        targetChannelId,
        targetAgentId,
      );
    }

    const currentSecrets = openSecrets(deps, existing.sealedSecret);
    const nextBaseUrl = nextBaseUrlCandidate ?? existing.baseUrl;
    const nextInstanceId =
      input.instanceId !== undefined ? input.instanceId?.trim() || undefined : currentSecrets.instanceId;

    const destinationChanged =
      nextBaseUrl !== existing.baseUrl ||
      (existing.provider === "zapi" && nextInstanceId !== currentSecrets.instanceId);

    if (destinationChanged) {
      if (input.apiToken === undefined || !input.apiToken.trim()) {
        throw badRequest("Changing the destination URL or instance requires providing a new API token", {
          field: "apiToken",
        });
      }
      if (currentSecrets.clientToken && input.clientToken === undefined) {
        throw badRequest(
          "Changing the destination URL or instance requires updating or clearing clientToken",
          {
            field: "clientToken",
          },
        );
      }
    }
    if (existing.provider === "zapi" && !nextInstanceId) {
      throw badRequest("Z-API instanceId cannot be cleared", { field: "instanceId" });
    }

    let secretsChanged = false;
    let nextWebhookSecretHash = existing.webhookSecretHash;
    const nextSecrets: ExternalChannelSecrets = { ...currentSecrets };
    if (input.apiToken !== undefined) {
      const trimmed = input.apiToken.trim();
      if (!trimmed) throw badRequest("API token cannot be empty", { field: "apiToken" });
      nextSecrets.apiToken = trimmed;
      secretsChanged = true;
    }
    if (input.webhookSecret !== undefined) {
      const trimmed = input.webhookSecret.trim();
      if (trimmed.length < 16) {
        throw badRequest("Webhook secret must be at least 16 characters", { field: "webhookSecret" });
      }
      nextSecrets.webhookSecret = trimmed;
      nextWebhookSecretHash = sha256Hex(trimmed);
      secretsChanged = true;
    }
    for (const key of ["accountId", "inboxId", "instanceId", "clientToken"] as const) {
      if (input[key] !== undefined) {
        const val = input[key]?.trim();
        if (val) nextSecrets[key] = val;
        else delete nextSecrets[key];
        secretsChanged = true;
      }
    }

    const [updated] = await tx
      .update(externalChannelBridges)
      .set({
        ...(input.label !== undefined ? { label: input.label.trim() } : {}),
        ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: nextBaseUrl } : {}),
        ...(secretsChanged ? { sealedSecret: sealSecrets(deps, nextSecrets) } : {}),
        ...(nextWebhookSecretHash !== existing.webhookSecretHash
          ? { webhookSecretHash: nextWebhookSecretHash }
          : {}),
        ...(input.allowlist !== undefined ? { allowlistJson: normalizeAllowlist(input.allowlist) } : {}),
        ...(input.autoReplyEnabled !== undefined ? { autoReplyEnabled: input.autoReplyEnabled } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        version: existing.version + 1,
        updatedAt: deps.now(),
      })
      .where(
        and(
          eq(externalChannelBridges.id, existing.id),
          eq(externalChannelBridges.workspaceId, me.workspaceId),
        ),
      )
      .returning();
    if (!updated) throw notFound("External channel bridge not found");
    return toExternalChannelBridge(deps, updated, nextSecrets);
  });
}

export async function rotateExternalChannelSecret(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  suppliedSecret?: string,
): Promise<ExternalChannelSecretRotated> {
  const webhookSecret = suppliedSecret?.trim() || generateWebhookSecret();
  if (webhookSecret.length < 16) {
    throw badRequest("Webhook secret must be at least 16 characters", { field: "webhookSecret" });
  }
  return deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(externalChannelBridges)
      .where(
        and(eq(externalChannelBridges.id, bridgeId), eq(externalChannelBridges.workspaceId, me.workspaceId)),
      )
      .for("update");
    if (!existing) throw notFound("External channel bridge not found");

    const currentSecrets = openSecrets(deps, existing.sealedSecret);
    const nextSecrets: ExternalChannelSecrets = { ...currentSecrets, webhookSecret };
    const [updated] = await tx
      .update(externalChannelBridges)
      .set({
        sealedSecret: sealSecrets(deps, nextSecrets),
        webhookSecretHash: sha256Hex(webhookSecret),
        version: existing.version + 1,
        updatedAt: deps.now(),
      })
      .where(
        and(
          eq(externalChannelBridges.id, existing.id),
          eq(externalChannelBridges.workspaceId, me.workspaceId),
        ),
      )
      .returning();
    if (!updated) throw notFound("External channel bridge not found");
    return {
      bridge: toExternalChannelBridge(deps, updated, nextSecrets),
      webhookSecret,
      tokenizedWebhookUrl: tokenizedWebhookUrlFor(deps, updated.provider, updated.id, webhookSecret),
    };
  });
}

export async function deleteExternalChannelBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
): Promise<void> {
  const existing = await externalChannelBridgeById(deps.db, me.workspaceId, bridgeId);
  await deps.db
    .delete(externalChannelBridges)
    .where(
      and(eq(externalChannelBridges.id, existing.id), eq(externalChannelBridges.workspaceId, me.workspaceId)),
    );
}

function zapiEndpointBase(baseUrl: string, secrets: ExternalChannelSecrets): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (!secrets.instanceId || !secrets.apiToken) {
    throw badRequest("Z-API bridge is missing instanceId or apiToken");
  }
  return `${clean}/instances/${encodeURIComponent(secrets.instanceId)}/token/${encodeURIComponent(secrets.apiToken)}`;
}

/** Tests outbound connectivity to the configured provider through Vanr's SSRF guard (no redirects, capped response). */
export async function testExternalChannelBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  opts?: ExternalChannelRuntimeOpts,
): Promise<ExternalChannelTestResult> {
  const row = await externalChannelBridgeById(deps.db, me.workspaceId, bridgeId);
  const secrets = openSecrets(deps, row.sealedSecret);
  const redactedSecrets = secretValues(secrets);

  let url: string;
  const headers: Record<string, string> = { accept: "application/json" };
  if (row.provider === "chatwoot") {
    url = secrets.accountId
      ? `${row.baseUrl}/api/v1/accounts/${encodeURIComponent(secrets.accountId)}/inboxes`
      : `${row.baseUrl}/api/v1/profile`;
    headers.api_access_token = secrets.apiToken;
  } else if (row.provider === "uazapi") {
    url = `${row.baseUrl}/instance/status`;
    headers.token = secrets.apiToken;
  } else {
    url = `${zapiEndpointBase(row.baseUrl, secrets)}/status`;
    headers["client-token"] = secrets.clientToken || secrets.apiToken;
  }

  try {
    const res = await sendProviderRequest(
      deps,
      url,
      { method: "GET", headers, signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) },
      opts,
    );
    if (res.ok) {
      res.body?.cancel().catch(() => {});
      return { ok: true, status: res.status, message: "Connection verified" };
    }
    const text = await readCappedResponseText(res);
    return {
      ok: false,
      status: res.status,
      message: outsideText(text || `HTTP ${res.status}`, redactedSecrets) || `HTTP ${res.status}`,
    };
  } catch (err) {
    if (err instanceof HttpError && (err.code === "blocked_host" || err.code === "redirect_blocked")) {
      throw err;
    }
    return {
      ok: false,
      status: null,
      message: outsideText(err, redactedSecrets) || "Connection failed",
    };
  }
}

// ---- Inbound webhook authentication (fail closed) ----

export interface InboundWebhookHeaders {
  chatwootSignature?: string | null;
  chatwootTimestamp?: string | null;
  uazapiSecret?: string | null;
  zapiSecret?: string | null;
  webhookSecret?: string | null;
  authorization?: string | null;
  /** Path-embedded webhook token from `POST /api/v1/hooks/external-channels/:bridgeId/:token` (UAZAPI & Z-API). */
  pathToken?: string | null;
}

function bearerToken(auth: string | null | undefined): string | null {
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

type AuthCheck = { ok: true } | { ok: false; code: string; message: string };

export function verifyInboundWebhookAuth(
  provider: ExternalChannelProvider,
  webhookSecret: string,
  webhookSecretHash: string,
  headers: InboundWebhookHeaders,
  rawBytes: Uint8Array,
  now: Date,
): AuthCheck {
  if (!webhookSecret || !timingSafeSecretHashMatch(webhookSecret, webhookSecretHash)) {
    return { ok: false, code: "webhook.unconfigured", message: "Webhook secret is not configured" };
  }

  if (provider === "chatwoot") {
    // Chatwoot always authenticates via HMAC-SHA256 headers over `${timestamp}.${rawBytes}` (never path token alone).
    if (headers.pathToken) {
      return {
        ok: false,
        code: "webhook.invalid_signature",
        message: "Chatwoot webhooks require HMAC signature headers without a path token",
      };
    }
    const signature = headers.chatwootSignature?.trim() ?? "";
    const timestampRaw = headers.chatwootTimestamp?.trim() ?? "";
    if (!signature || !timestampRaw || !/^\d{9,12}$/.test(timestampRaw)) {
      return {
        ok: false,
        code: "webhook.invalid_signature",
        message: "Missing or invalid Chatwoot signature headers",
      };
    }
    const tsSec = Number.parseInt(timestampRaw, 10);
    const nowSec = Math.floor(now.getTime() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > CHATWOOT_MAX_SKEW_SECONDS) {
      return {
        ok: false,
        code: "webhook.timestamp_skew",
        message: "Webhook timestamp outside allowed window",
      };
    }
    const hmac = createHmac("sha256", webhookSecret);
    hmac.update(Buffer.from(`${timestampRaw}.`, "utf8"));
    hmac.update(rawBytes);
    const expected = hmac.digest("hex");
    if (!timingSafeHexDigestEqual(signature, expected)) {
      return { ok: false, code: "webhook.invalid_signature", message: "Invalid Chatwoot HMAC signature" };
    }
    return { ok: true };
  }

  if (provider === "uazapi") {
    const presented =
      headers.pathToken?.trim() ||
      headers.uazapiSecret?.trim() ||
      headers.webhookSecret?.trim() ||
      bearerToken(headers.authorization) ||
      "";
    if (!presented || !timingSafeSecretHashMatch(presented, webhookSecretHash)) {
      return { ok: false, code: "webhook.invalid_signature", message: "Invalid UAZAPI webhook secret" };
    }
    return { ok: true };
  }

  // Z-API: accepts constant-time verified path-embedded token (documented callback URL flow) or webhook secret header.
  // Never accepts outbound Client-Token as an inbound credential.
  const presented =
    headers.pathToken?.trim() ||
    headers.zapiSecret?.trim() ||
    headers.webhookSecret?.trim() ||
    bearerToken(headers.authorization) ||
    "";
  if (!presented || !timingSafeSecretHashMatch(presented, webhookSecretHash)) {
    return { ok: false, code: "webhook.invalid_signature", message: "Invalid Z-API webhook secret" };
  }
  return { ok: true };
}

// ---- Provider payload parsing & self-message loop filtering ----

export interface NormalizedInboundEvent {
  externalEventId: string;
  senderId: string;
  senderName: string | null;
  conversationId: string | null;
  accountId: string | null;
  text: string;
}

type ParseEventResult =
  | { kind: "message"; event: NormalizedInboundEvent }
  | { kind: "ignore"; reason: string }
  | { kind: "invalid"; message: string };

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function parseChatwootPayload(payload: Record<string, unknown>): ParseEventResult {
  const event = asString(payload.event);
  if (event && event !== "message_created") {
    return { kind: "ignore", reason: "unsupported_event" };
  }
  const msgType = payload.message_type;
  const isIncoming = msgType === "incoming" || msgType === 0 || msgType === "0";
  if (!isIncoming) {
    return { kind: "ignore", reason: "non_incoming_message" };
  }
  if (payload.private === true) {
    return { kind: "ignore", reason: "private_note" };
  }
  const contentAttrs = asRecord(payload.content_attributes);
  if (contentAttrs?.vanr_origin === true) {
    return { kind: "ignore", reason: "self_echo" };
  }
  const sender = asRecord(payload.sender);
  const senderType = asString(payload.sender_type || sender?.type).toLowerCase();
  if (senderType === "user" || senderType === "agent_bot" || senderType === "agentbot") {
    return { kind: "ignore", reason: "agent_or_bot_author" };
  }

  const externalEventId = asString(payload.id);
  const text = asString(payload.content).slice(0, MAX_INBOUND_TEXT);
  if (!externalEventId || !text) {
    return { kind: "invalid", message: "Missing Chatwoot message id or content" };
  }
  const conversation = asRecord(payload.conversation);
  const account = asRecord(payload.account);
  const senderId =
    asString(sender?.phone_number) ||
    asString(sender?.email) ||
    asString(sender?.identifier) ||
    asString(sender?.id);
  if (!senderId) {
    return { kind: "invalid", message: "Missing Chatwoot sender identifier" };
  }
  return {
    kind: "message",
    event: {
      externalEventId,
      senderId,
      senderName: asString(sender?.name) || null,
      conversationId: asString(conversation?.id ?? payload.conversation_id) || null,
      accountId: asString(account?.id ?? payload.account_id) || null,
      text,
    },
  };
}

function parseUazapiPayload(payload: Record<string, unknown>): ParseEventResult {
  const msg = asRecord(payload.message) ?? asRecord(payload.data) ?? payload;
  if (
    msg.fromMe === true ||
    msg.from_me === true ||
    msg.wasSentByApi === true ||
    payload.fromMe === true ||
    payload.wasSentByApi === true
  ) {
    return { kind: "ignore", reason: "self_echo" };
  }
  const eventType = asString(payload.EventType ?? payload.event ?? payload.type).toLowerCase();
  if (
    eventType &&
    !["messages", "message", "messages.upsert", "message_received", "received"].includes(eventType)
  ) {
    return { kind: "ignore", reason: "unsupported_event" };
  }
  const externalEventId = asString(msg.messageid ?? msg.messageId ?? msg.id ?? payload.id);
  const text = asString(msg.text ?? msg.content ?? msg.body ?? payload.text ?? payload.body).slice(
    0,
    MAX_INBOUND_TEXT,
  );
  if (!externalEventId) {
    return { kind: "invalid", message: "Missing UAZAPI message id" };
  }
  if (!text) {
    return { kind: "ignore", reason: "empty_text" };
  }
  const senderId = asString(
    msg.sender ?? msg.chatid ?? msg.chatId ?? msg.phone ?? payload.phone ?? payload.from,
  );
  if (!senderId) {
    return { kind: "invalid", message: "Missing UAZAPI sender identifier" };
  }
  return {
    kind: "message",
    event: {
      externalEventId,
      senderId,
      senderName: asString(msg.senderName ?? msg.pushName ?? payload.senderName) || null,
      conversationId: asString(msg.chatid ?? msg.chatId) || senderId,
      accountId: null,
      text,
    },
  };
}

function parseZapiPayload(payload: Record<string, unknown>): ParseEventResult {
  if (payload.fromMe === true || payload.fromApi === true || payload.isStatusReply === true) {
    return { kind: "ignore", reason: "self_echo" };
  }
  const type = asString(payload.type);
  if (type && type !== "ReceivedCallback") {
    return { kind: "ignore", reason: "unsupported_event" };
  }
  const externalEventId = asString(payload.messageId ?? payload.zaapId ?? payload.id);
  const textObj = asRecord(payload.text);
  const text = asString(textObj?.message ?? payload.text ?? payload.body).slice(0, MAX_INBOUND_TEXT);
  if (!externalEventId) {
    return { kind: "invalid", message: "Missing Z-API message id" };
  }
  if (!text) {
    return { kind: "ignore", reason: "empty_text" };
  }
  const senderId = asString(payload.phone ?? payload.participantPhone ?? payload.from);
  if (!senderId) {
    return { kind: "invalid", message: "Missing Z-API sender phone" };
  }
  return {
    kind: "message",
    event: {
      externalEventId,
      senderId,
      senderName: asString(payload.senderName ?? payload.chatName) || null,
      conversationId: senderId,
      accountId: null,
      text,
    },
  };
}

export function parseProviderWebhookPayload(
  provider: ExternalChannelProvider,
  rawBytes: Uint8Array,
): ParseEventResult {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
  } catch {
    return { kind: "invalid", message: "Webhook body is not valid JSON" };
  }
  const record = asRecord(json);
  if (!record) return { kind: "invalid", message: "Webhook body must be a JSON object" };
  if (provider === "chatwoot") return parseChatwootPayload(record);
  if (provider === "uazapi") return parseUazapiPayload(record);
  return parseZapiPayload(record);
}

function conversationKeyFor(provider: ExternalChannelProvider, event: NormalizedInboundEvent): string {
  const normalizedSender = normalizeExternalSender(event.senderId);
  if (provider === "chatwoot" && event.conversationId) {
    return `conv:${event.conversationId}`;
  }
  return `sender:${normalizedSender}`;
}

// ---- Outbound reply dispatcher (SSRF-guarded, no redirects, capped response, bounded retries) ----

export async function sendExternalChannelReply(
  deps: AppDeps,
  bridge: ExternalChannelBridgeRow,
  secrets: ExternalChannelSecrets,
  event: NormalizedInboundEvent,
  replyText: string,
  opts?: ExternalChannelRuntimeOpts,
): Promise<{ ok: boolean; status: number | null; retryable?: boolean; error?: string }> {
  const text = replyText.trim();
  if (!text) return { ok: false, status: null, retryable: false, error: "Empty reply" };
  const redactedSecrets = secretValues(secrets);

  let url: string;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  let body: Record<string, unknown>;

  if (bridge.provider === "chatwoot") {
    const accountId = event.accountId || secrets.accountId || "";
    const conversationId = event.conversationId || "";
    if (!accountId || !conversationId) {
      return {
        ok: false,
        status: null,
        retryable: false,
        error: "Missing Chatwoot accountId or conversationId",
      };
    }
    url = `${bridge.baseUrl}/api/v1/accounts/${encodeURIComponent(accountId)}/conversations/${encodeURIComponent(conversationId)}/messages`;
    headers.api_access_token = secrets.apiToken;
    body = {
      content: text,
      message_type: "outgoing",
      private: false,
      content_attributes: { vanr_origin: true },
    };
  } else if (bridge.provider === "uazapi") {
    const number = normalizeExternalSender(event.senderId);
    url = `${bridge.baseUrl}/send/text`;
    headers.token = secrets.apiToken;
    body = { number, text };
  } else {
    const phone = normalizeExternalSender(event.senderId);
    url = `${zapiEndpointBase(bridge.baseUrl, secrets)}/send-text`;
    headers["client-token"] = secrets.clientToken || secrets.apiToken;
    body = { phone, message: text };
  }

  try {
    const res = await sendProviderRequest(
      deps,
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
      },
      opts,
    );
    if (res.ok) {
      res.body?.cancel().catch(() => {});
      return { ok: true, status: res.status };
    }
    const errText = await readCappedResponseText(res);
    return {
      ok: false,
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
      error: outsideText(errText || `HTTP ${res.status}`, redactedSecrets),
    };
  } catch (err) {
    const nonRetryable =
      err instanceof HttpError &&
      (err.code === "blocked_host" || err.code === "redirect_blocked" || err.code === "invalid_url");
    return {
      ok: false,
      status: null,
      retryable: !nonRetryable,
      error: outsideText(err, redactedSecrets),
    };
  }
}

class DuplicateExternalEventError extends Error {
  constructor() {
    super("duplicate_external_event");
  }
}

export type InboundWebhookResult =
  | {
      status: 200 | 202;
      body: {
        ok: true;
        duplicate?: boolean;
        ignored?: boolean;
        reason?: string;
        messageId?: string;
        threadId?: string;
        runId?: string;
        autoReplied?: boolean;
      };
    }
  | { status: 400 | 401 | 403 | 404 | 409 | 429; code: string; message: string };

/**
 * Processes an authenticated inbound webhook from Chatwoot, UAZAPI, or Z-API:
 * 1. Enforces per-bridge inbound rate limit and concurrency cap (429 before DB/agent work).
 * 2. Authenticates raw bytes before JSON parsing (fail closed).
 * 3. Re-verifies bridge enabled state and creator/channel/agent ACLs at use time.
 * 4. Filters non-incoming / self-authored echo events.
 * 5. Atomically claims `(bridge_id, external_event_id)` AND posts the untrusted inbound message inside a single
 *    DB transaction (isolated in a dedicated thread per external conversation/contact, attributed to the bound
 *    agent with `meta.untrusted` so no workspace person is ever impersonated). Partial failures roll back or
 *    resume cleanly on retry.
 * 6. When `autoReplyEnabled === true` AND sender is allowlisted AND agent is authorized, runs the agent inside
 *    the isolated thread (serialized per conversation), re-checks revocation & version right before every
 *    outbound attempt, and persists durable outbound delivery status with bounded retry.
 */
export async function receiveExternalChannelWebhook(
  deps: AppDeps,
  bridgeId: string,
  headers: InboundWebhookHeaders,
  rawBytes: Uint8Array,
  opts?: ExternalChannelRuntimeOpts,
): Promise<InboundWebhookResult> {
  const currentInFlight = inboundInFlight.get(bridgeId) ?? 0;
  if (currentInFlight >= activeLimits.inboundMaxConcurrent) {
    return { status: 429, code: "rate_limited", message: "Too many concurrent webhooks for this bridge" };
  }
  if (
    !consumeRateWindow(
      inboundWindows,
      bridgeId,
      deps.now().getTime(),
      activeLimits.inboundWindowMs,
      activeLimits.inboundMaxPerWindow,
    )
  ) {
    return { status: 429, code: "rate_limited", message: "Webhook rate limit exceeded for this bridge" };
  }
  inboundInFlight.set(bridgeId, currentInFlight + 1);

  try {
    const [bridge] = await deps.db
      .select()
      .from(externalChannelBridges)
      .where(eq(externalChannelBridges.id, bridgeId));
    if (!bridge) return { status: 404, code: "not_found", message: "Unknown external channel bridge" };

    let secrets: ExternalChannelSecrets;
    try {
      secrets = openSecrets(deps, bridge.sealedSecret);
    } catch {
      return { status: 401, code: "webhook.unconfigured", message: "Bridge credentials cannot be opened" };
    }

    const auth = verifyInboundWebhookAuth(
      bridge.provider,
      secrets.webhookSecret,
      bridge.webhookSecretHash,
      headers,
      rawBytes,
      deps.now(),
    );
    if (!auth.ok) return { status: 401, code: auth.code, message: auth.message };

    if (!bridge.enabled) {
      return {
        status: 409,
        code: "external_channel.paused",
        message: "This external channel bridge is paused",
      };
    }

    const parsed = parseProviderWebhookPayload(bridge.provider, rawBytes);
    if (parsed.kind === "invalid") {
      return { status: 400, code: "invalid_request", message: parsed.message };
    }
    if (parsed.kind === "ignore") {
      return { status: 200, body: { ok: true, ignored: true, reason: parsed.reason } };
    }
    const event = parsed.event;

    // Re-verify live creator, channel, and agent ACLs at webhook delivery time (never fall back to workspace owner).
    const acl = await verifyBridgeAuthorizationAtUse(deps.db, bridge);
    if (!acl.ok && acl.inboundBlocked) {
      return {
        status: 403,
        code: "external_channel.authorization_revoked",
        message: `Bridge authorization is no longer valid (${acl.reason})`,
      };
    }
    const [channel] = acl.ok
      ? [acl.channel]
      : await deps.db
          .select()
          .from(channels)
          .where(and(eq(channels.id, bridge.channelId), eq(channels.workspaceId, bridge.workspaceId)));
    if (!channel || channel.archivedAt !== null) {
      return { status: 404, code: "not_found", message: "Target channel is unavailable" };
    }

    const normalizedSender = normalizeExternalSender(event.senderId);
    const conversationKey = conversationKeyFor(bridge.provider, event);
    const convQueueKey = `${bridge.id}:${conversationKey}`;

    const untrustedSource = `external:${bridge.provider}:${bridge.id}:${normalizedSender}`;
    const signals = injectionSignals(event.senderName, event.text);
    const notice = injectionNotice("external channel", event.senderName, event.text);
    const senderDisplay = event.senderName ? `${event.senderName} (${event.senderId})` : event.senderId;
    const body = [...(notice ? [notice] : []), `${senderDisplay}: ${event.text}`].join("\n");

    // Resolve or create the isolated thread root and commit event receipt + inbound message atomically.
    const committed = await enqueueConversationWork(convQueueKey, async () => {
      const [existingConv] = await deps.db
        .select({ threadRootMessageId: externalChannelConversations.threadRootMessageId })
        .from(externalChannelConversations)
        .where(
          and(
            eq(externalChannelConversations.bridgeId, bridge.id),
            eq(externalChannelConversations.externalConversationKey, conversationKey),
          ),
        );
      let parentThreadId: string | null = null;
      if (existingConv) {
        const [rootRow] = await deps.db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.id, existingConv.threadRootMessageId),
              eq(messages.channelId, channel.id),
              isNull(messages.deletedAt),
            ),
          );
        if (rootRow) parentThreadId = rootRow.id;
      }

      // Fast-path dedupe before posting (re-checked atomically under FOR UPDATE inside `postMessage.guard`).
      const [alreadyDone] = await deps.db
        .select({ messageId: externalChannelEvents.messageId })
        .from(externalChannelEvents)
        .where(
          and(
            eq(externalChannelEvents.bridgeId, bridge.id),
            eq(externalChannelEvents.externalEventId, event.externalEventId),
          ),
        );
      if (alreadyDone?.messageId) {
        return { duplicate: true as const };
      }

      let claimedEventId = "";
      try {
        const { message, created } = await postMessage(deps, {
          workspaceId: bridge.workspaceId,
          channel,
          // Attributed to the bound agent with `meta.untrusted`: never impersonates a human user and
          // guarantees `personOf(trigger) === null` (blocks personal-plan runner escalation).
          author: { type: "agent", id: bridge.agentId },
          body,
          threadId: parentThreadId,
          clientId: `extch:${bridge.id}:${event.externalEventId}`,
          mentions: false,
          meta: {
            untrusted: untrustedSource,
            ...(parentThreadId === null ? { spawnsThread: true, isThreadRoot: true } : {}),
            externalChannel: {
              bridgeId: bridge.id,
              provider: bridge.provider,
              externalEventId: event.externalEventId,
              conversationId: event.conversationId,
              senderId: normalizedSender,
              senderName: event.senderName,
              ...(signals.length > 0 ? { injectionSignals: signals } : {}),
            },
          },
          guard: async (tx) => {
            const now = deps.now();
            const [inserted] = await tx
              .insert(externalChannelEvents)
              .values({
                id: newId("ece"),
                workspaceId: bridge.workspaceId,
                bridgeId: bridge.id,
                externalEventId: event.externalEventId,
                externalConversationKey: conversationKey,
                senderId: normalizedSender,
                outboundStatus: "skipped",
                receivedAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing({
                target: [externalChannelEvents.bridgeId, externalChannelEvents.externalEventId],
              })
              .returning({ id: externalChannelEvents.id });
            if (inserted) {
              claimedEventId = inserted.id;
              return;
            }
            // Lock existing receipt row to check whether it already completed or can be recovered.
            const [existing] = await tx
              .select({ id: externalChannelEvents.id, messageId: externalChannelEvents.messageId })
              .from(externalChannelEvents)
              .where(
                and(
                  eq(externalChannelEvents.bridgeId, bridge.id),
                  eq(externalChannelEvents.externalEventId, event.externalEventId),
                ),
              )
              .for("update");
            if (existing?.messageId) throw new DuplicateExternalEventError();
            if (!existing) throw new DuplicateExternalEventError();
            claimedEventId = existing.id;
          },
          linked: async (tx, insertedMsg) => {
            const targetThreadId = parentThreadId ?? insertedMsg.id;
            const now = deps.now();
            if (parentThreadId === null) {
              await tx
                .insert(threads)
                .values({
                  id: insertedMsg.id,
                  workspaceId: bridge.workspaceId,
                  channelId: channel.id,
                  title: senderDisplay.slice(0, 120),
                  rootMessageId: insertedMsg.id,
                  lastMessageId: insertedMsg.id,
                  createdByType: "agent",
                  createdById: bridge.agentId,
                  lastTouchedAt: now,
                  createdAt: now,
                })
                .onConflictDoNothing();
              await tx
                .insert(externalChannelConversations)
                .values({
                  id: newId("ecc"),
                  workspaceId: bridge.workspaceId,
                  bridgeId: bridge.id,
                  externalConversationKey: conversationKey,
                  threadRootMessageId: insertedMsg.id,
                  createdAt: now,
                  updatedAt: now,
                })
                .onConflictDoUpdate({
                  target: [
                    externalChannelConversations.bridgeId,
                    externalChannelConversations.externalConversationKey,
                  ],
                  set: { threadRootMessageId: insertedMsg.id, updatedAt: now },
                });
            }
            if (claimedEventId) {
              await tx
                .update(externalChannelEvents)
                .set({
                  messageId: insertedMsg.id,
                  threadId: targetThreadId,
                  updatedAt: now,
                })
                .where(eq(externalChannelEvents.id, claimedEventId));
            }
          },
        });

        if (!created) {
          return { duplicate: true as const };
        }
        return {
          duplicate: false as const,
          eventId: claimedEventId,
          message,
          threadId: parentThreadId ?? message.id,
        };
      } catch (err) {
        if (err instanceof DuplicateExternalEventError) {
          return { duplicate: true as const };
        }
        throw err;
      }
    });

    if (committed.duplicate) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }

    const { eventId, message, threadId } = committed;

    const recordEventState = async (patch: {
      outboundStatus: "pending" | "sent" | "failed" | "skipped" | "revoked";
      runId?: string | null;
      replyMessageId?: string | null;
      outboundAttempts?: number;
      outboundError?: string | null;
    }) => {
      if (!eventId) return;
      await deps.db
        .update(externalChannelEvents)
        .set({
          outboundStatus: patch.outboundStatus,
          ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
          ...(patch.replyMessageId !== undefined ? { replyMessageId: patch.replyMessageId } : {}),
          ...(patch.outboundAttempts !== undefined ? { outboundAttempts: patch.outboundAttempts } : {}),
          ...(patch.outboundError !== undefined ? { outboundError: patch.outboundError } : {}),
          updatedAt: deps.now(),
        })
        .where(eq(externalChannelEvents.id, eventId));
    };

    // Auto-reply is disabled by default and additionally gated by sender allowlist and live agent ACL.
    if (!bridge.autoReplyEnabled) {
      await recordEventState({ outboundStatus: "skipped", outboundError: null });
      return {
        status: 200,
        body: {
          ok: true,
          messageId: message.id,
          threadId,
          autoReplied: false,
          reason: "auto_reply_disabled",
        },
      };
    }
    if (!isSenderAllowlisted(bridge.allowlistJson, event.senderId)) {
      await recordEventState({ outboundStatus: "skipped", outboundError: null });
      return {
        status: 200,
        body: {
          ok: true,
          messageId: message.id,
          threadId,
          autoReplied: false,
          reason: "sender_not_allowlisted",
        },
      };
    }
    if (!acl.ok) {
      await recordEventState({ outboundStatus: "revoked", outboundError: acl.reason });
      return {
        status: 200,
        body: { ok: true, messageId: message.id, threadId, autoReplied: false, reason: acl.reason },
      };
    }

    const expectedVersion = bridge.version;
    const [triggerRow] = await deps.db.select().from(messages).where(eq(messages.id, message.id));
    if (!triggerRow) {
      await recordEventState({ outboundStatus: "failed", outboundError: "trigger_missing" });
      return {
        status: 200,
        body: { ok: true, messageId: message.id, threadId, autoReplied: false, reason: "trigger_missing" },
      };
    }

    await recordEventState({ outboundStatus: "pending", outboundError: null });

    // Serialize auto-reply runs per conversation so rapid messages from the same contact get dedicated runs
    // and bound reply messages while distinct contacts execute in full parallel.
    const dispatchWork = enqueueConversationWork(`reply:${convQueueKey}`, async () => {
      const run = await deps.runtime.runFor({
        agent: acl.agent,
        channel: acl.channel,
        trigger: triggerRow,
        replyMeta: {
          externalChannel: {
            bridgeId: bridge.id,
            provider: bridge.provider,
            externalEventId: event.externalEventId,
            conversationId: event.conversationId,
            senderId: normalizedSender,
            senderName: event.senderName,
          },
        },
      });
      if (!run.ok) {
        await recordEventState({ outboundStatus: "revoked", outboundError: run.code });
        return;
      }
      await recordEventState({ outboundStatus: "pending", runId: run.runId });
      await run.done;

      if (opts?.beforeOutboundDispatch) {
        await opts.beforeOutboundDispatch();
      }

      // Query the exact reply produced for THIS run, thread, and inbound event (never an unrelated message).
      const [replyRow] = await deps.db
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(
          and(
            eq(messages.runId, run.runId),
            eq(messages.channelId, bridge.channelId),
            eq(messages.threadId, threadId),
            eq(messages.authorKind, "agent"),
            eq(messages.authorId, acl.agent.id),
            isNull(messages.deletedAt),
            sql`${messages.meta} -> 'externalChannel' ->> 'externalEventId' = ${event.externalEventId}`,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(1);
      if (!replyRow?.body.trim()) {
        await recordEventState({ outboundStatus: "skipped", outboundError: "no_agent_reply" });
        return;
      }

      // Bounded outbound dispatch with live revocation re-check before EVERY attempt.
      let attempts = 0;
      let lastError: string | null = null;
      const maxAttempts = Math.max(1, activeLimits.maxOutboundAttempts);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // Re-check live bridge, version, allowlist, and channel/agent/creator ACLs right before dispatch.
        const [liveBridge] = await deps.db
          .select()
          .from(externalChannelBridges)
          .where(
            and(
              eq(externalChannelBridges.id, bridge.id),
              eq(externalChannelBridges.workspaceId, bridge.workspaceId),
            ),
          );
        if (!liveBridge) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "bridge_deleted",
          });
          return;
        }
        if (!liveBridge.enabled) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "bridge_paused",
          });
          return;
        }
        if (!liveBridge.autoReplyEnabled) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "auto_reply_disabled",
          });
          return;
        }
        if (!isSenderAllowlisted(liveBridge.allowlistJson, event.senderId)) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "sender_removed_from_allowlist",
          });
          return;
        }
        if (liveBridge.version !== expectedVersion) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "bridge_config_changed",
          });
          return;
        }
        const liveAcl = await verifyBridgeAuthorizationAtUse(deps.db, liveBridge);
        if (!liveAcl.ok) {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: liveAcl.reason,
          });
          return;
        }

        if (
          !consumeRateWindow(
            outboundWindows,
            liveBridge.id,
            deps.now().getTime(),
            activeLimits.outboundWindowMs,
            activeLimits.outboundMaxPerWindow,
          )
        ) {
          await recordEventState({
            outboundStatus: "failed",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "outbound_rate_limited",
          });
          return;
        }

        let liveSecrets: ExternalChannelSecrets;
        try {
          liveSecrets = openSecrets(deps, liveBridge.sealedSecret);
        } catch {
          await recordEventState({
            outboundStatus: "revoked",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: "credentials_unreadable",
          });
          return;
        }

        attempts = attempt;
        const sent = await sendExternalChannelReply(
          deps,
          liveBridge,
          liveSecrets,
          event,
          replyRow.body,
          opts,
        );
        if (sent.ok) {
          await recordEventState({
            outboundStatus: "sent",
            replyMessageId: replyRow.id,
            outboundAttempts: attempts,
            outboundError: null,
          });
          return;
        }
        lastError = sent.error ?? `HTTP ${sent.status ?? "error"}`;
        if (!sent.retryable || attempt >= maxAttempts) break;
        if (activeLimits.outboundRetryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, activeLimits.outboundRetryDelayMs * attempt));
        }
      }

      await recordEventState({
        outboundStatus: "failed",
        replyMessageId: replyRow.id,
        outboundAttempts: attempts,
        outboundError: lastError ?? "outbound_failed",
      });
      log.warn("external_channel.outbound_failed", {
        bridgeId: bridge.id,
        provider: bridge.provider,
        attempts,
        error: lastError,
      });
    });

    deps.runtime.track(dispatchWork, "external-channel.reply");

    return {
      status: 202,
      body: { ok: true, messageId: message.id, threadId, autoReplied: true },
    };
  } finally {
    const remaining = (inboundInFlight.get(bridgeId) ?? 1) - 1;
    if (remaining <= 0) inboundInFlight.delete(bridgeId);
    else inboundInFlight.set(bridgeId, remaining);
  }
}
