// External messaging channel bridges (Chatwoot, UAZAPI, Z-API):
// - Admin-only (`configure`) management with channel ACL, agent visibility/audience, and personal-plan checks
//   on create, EVERY traffic-affecting PATCH, and secret rotation (transferring live authority to the editor,
//   while keeping disable/pause/delete allowed for workspace admins).
// - Destination-bound credentials + monotonic `destination_epoch` AND mandatory inbound credential rotation/rebind
//   on destination/instance changes so old-destination callbacks cannot authenticate into a new epoch; Z-API
//   callbacks additionally validate `payload.instanceId` against the bridge's configured instance.
// - Preserves WhatsApp `@lid` and `@g.us` namespaces in conversation keys, allowlist checks, and outbound targets.
// - Transactional FOR UPDATE serialization with monotonic `version` on PATCH and secret rotation.
// - Verified socket peer IP extraction (honoring forwarded headers ONLY from configured `trustedProxies`) and
//   bounded, TTL-pruned unauthenticated admission limiting executed BEFORE buffering request bodies; per-bridge
//   authenticated rate & concurrency quota charged ONLY AFTER authentication succeeds.
// - Transactional `FOR SHARE` authorization fencing inside BOTH the receipt commit transaction and the post-DNS
//   outbound HTTP handoff, plus per-bridge active AbortControllers aborted immediately on PATCH/rotate/DELETE.
// - Crash-safe outbound state machine: commits `outbound_status = 'sending'` BEFORE launching HTTP with stable
//   idempotency keys (`Idempotency-Key`, Chatwoot `vanr_event_id`); recovery resumes only `'pending'` receipts and
//   transitions expired `'sending'` rows to terminal `'ambiguous'` without blind duplicate customer messages.
// - Strict per-conversation thread isolation, isolated `runtime.ts` admission scope + filtered prompt history,
//   and `externalIsolated: true` withholding `recall_compacted_history` so internal staff turns never leak.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CreateExternalChannelBridgeInput,
  ExternalChannelBridge,
  ExternalChannelBridgeCreated,
  ExternalChannelBridgeUpdated,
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
import { and, asc, desc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { agentInWorkspace, requireActiveAgent } from "../agents";
import { agentCanPost, canReadChannel } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { badRequest, forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { postMessage } from "../messages";
import { personalPlanError, requireCanTalk, withPlanOwner } from "../runners/plans";
import { talkBlock } from "../runtime/route";
import { checkServerUrl, netPolicy, preparePinnedRequest, type Resolver } from "./net";
import { outsideText } from "./outside-text";

const {
  agents,
  channelMemberships,
  channels,
  externalChannelBridges,
  externalChannelConversations,
  externalChannelEvents,
  members,
  messages,
  runners,
  threads,
} = schema;

export type ExternalChannelBridgeRow = typeof externalChannelBridges.$inferSelect;
export type ExternalChannelEventRow = typeof externalChannelEvents.$inferSelect;
type ExternalChannelOutboundPayload = NonNullable<ExternalChannelEventRow["outboundPayloadJson"]>;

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
/** Lease duration for a claimed outbound delivery before recovery may reclaim/reconcile it. */
const DEFAULT_OUTBOUND_CLAIM_LEASE_MS = 60_000;

export interface ExternalChannelLimits {
  unauthMaxPerWindow: number;
  unauthWindowMs: number;
  unauthMaxBuckets: number;
  inboundMaxPerWindow: number;
  inboundWindowMs: number;
  inboundMaxConcurrent: number;
  inboundMaxBuckets: number;
  outboundMaxPerWindow: number;
  outboundWindowMs: number;
  outboundMaxBuckets: number;
  maxOutboundAttempts: number;
  outboundRetryDelayMs: number;
  outboundClaimLeaseMs: number;
}

const DEFAULT_LIMITS: ExternalChannelLimits = {
  unauthMaxPerWindow: 120,
  unauthWindowMs: 60_000,
  unauthMaxBuckets: 2048,
  inboundMaxPerWindow: 60,
  inboundWindowMs: 60_000,
  inboundMaxConcurrent: 8,
  inboundMaxBuckets: 4096,
  outboundMaxPerWindow: 30,
  outboundWindowMs: 60_000,
  outboundMaxBuckets: 4096,
  maxOutboundAttempts: DEFAULT_MAX_OUTBOUND_ATTEMPTS,
  outboundRetryDelayMs: DEFAULT_OUTBOUND_RETRY_MS,
  outboundClaimLeaseMs: DEFAULT_OUTBOUND_CLAIM_LEASE_MS,
};

let activeLimits: ExternalChannelLimits = { ...DEFAULT_LIMITS };
let rateCheckCounter = 0;

/** Bounded, TTL-pruned admission limiter for unauthenticated requests (keyed by verified client IP, never bridgeId). */
const unauthWindows = new Map<string, number[]>();
/** Bounded, TTL-pruned per-bridge rate window charged ONLY AFTER webhook authentication succeeds. */
const inboundWindows = new Map<string, number[]>();
/** In-flight authenticated webhook counter per bridge. */
const inboundInFlight = new Map<string, number>();
/** Bounded, TTL-pruned per-bridge outbound rate window. */
const outboundWindows = new Map<string, number[]>();
/** Serializes work per `(bridgeId, destinationEpoch, externalConversationKey)` while keeping contacts parallel. */
const conversationQueues = new Map<string, Promise<void>>();
/** In-process active claim guard preventing overlapping workers for the same `external_channel_events.id`. */
const activeEventClaims = new Set<string>();
/** Active outbound AbortControllers per bridge so PATCH/rotate/DELETE abort in-flight DNS & HTTP immediately. */
const activeBridgeControllers = new Map<string, Set<AbortController>>();

/** Test hook to configure deterministic rate/retry/lease limits without wall-clock sleeps. */
export function configureExternalChannelLimitsForTest(patch?: Partial<ExternalChannelLimits>): void {
  activeLimits = patch ? { ...DEFAULT_LIMITS, ...patch } : { ...DEFAULT_LIMITS };
  unauthWindows.clear();
  inboundWindows.clear();
  inboundInFlight.clear();
  outboundWindows.clear();
  rateCheckCounter = 0;
}

/** Read-only test inspection helper for rate limiter bounding & capacity isolation assertions. */
export function getExternalChannelRateLimiterStatsForTest(): {
  unauthBucketCount: number;
  inboundBucketCount: number;
  inboundInFlightCount: number;
  outboundBucketCount: number;
} {
  return {
    unauthBucketCount: unauthWindows.size,
    inboundBucketCount: inboundWindows.size,
    inboundInFlightCount: inboundInFlight.size,
    outboundBucketCount: outboundWindows.size,
  };
}

function normalizePeerIp(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  const bare = trimmed.replace(/^\[|\]$/g, "");
  return bare.replace(/^::ffff:/i, "").toLowerCase();
}

/**
 * Resolves the verified client IP for unauthenticated admission limiting:
 * - Always starts from the verified socket peer address (`srv.requestIP(req)?.address`).
 * - Honors `X-Forwarded-For` / `X-Real-IP` ONLY when the socket peer matches a configured `trustedProxies`
 *   entry, walking `X-Forwarded-For` right-to-left to the first untrusted hop so spoofed left-most headers
 *   can never bypass admission limits.
 */
export function resolveVerifiedClientAddress(
  peerAddress: string | null | undefined,
  headers: { xForwardedFor?: string | null; xRealIp?: string | null },
  trustedProxies: readonly string[],
): string {
  const peer = normalizePeerIp(peerAddress);
  if (peer && trustedProxies.length > 0) {
    const trusted = new Set(trustedProxies.map((p) => normalizePeerIp(p)).filter(Boolean));
    if (trusted.has(peer)) {
      const hops = headers.xForwardedFor
        ?.split(",")
        .map((part) => normalizePeerIp(part))
        .filter(Boolean);
      if (hops && hops.length > 0) {
        for (let i = hops.length - 1; i >= 0; i--) {
          const hop = hops[i];
          if (hop && !trusted.has(hop)) return hop;
        }
        return hops[0] ?? peer;
      }
      const realIp = normalizePeerIp(headers.xRealIp);
      if (realIp) return realIp;
    }
  }
  return peer || "unknown";
}

function pruneExpiredBuckets(map: Map<string, number[]>, cutoff: number): void {
  for (const [k, timestamps] of map) {
    const newest = timestamps[timestamps.length - 1];
    if (newest === undefined || newest <= cutoff) {
      map.delete(k);
    }
  }
}

function consumeBoundedRateWindow(
  map: Map<string, number[]>,
  key: string,
  nowMs: number,
  windowMs: number,
  max: number,
  maxBuckets: number,
): boolean {
  const cutoff = nowMs - windowMs;
  rateCheckCounter = (rateCheckCounter + 1) & 0x3f;
  if (rateCheckCounter === 0 || map.size >= maxBuckets) {
    pruneExpiredBuckets(map, cutoff);
  }
  const existing = map.get(key);
  if (!existing && map.size >= maxBuckets) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  const list = (existing ?? []).filter((t) => t > cutoff);
  if (list.length >= max) {
    map.delete(key);
    map.set(key, list);
    return false;
  }
  list.push(nowMs);
  map.delete(key);
  map.set(key, list);
  return true;
}

/** Runs the bounded unauthenticated admission check keyed by verified client IP BEFORE reading request bodies. */
export function admitUnauthenticatedWebhook(
  deps: AppDeps,
  clientKey: string,
): { ok: true } | { ok: false; status: 429; code: string; message: string } {
  const normalized = normalizePeerIp(clientKey) || "unknown";
  const ok = consumeBoundedRateWindow(
    unauthWindows,
    normalized,
    deps.now().getTime(),
    activeLimits.unauthWindowMs,
    activeLimits.unauthMaxPerWindow,
    activeLimits.unauthMaxBuckets,
  );
  if (!ok) {
    return {
      status: 429,
      ok: false,
      code: "rate_limited",
      message: "Too many webhook requests from this client",
    };
  }
  return { ok: true };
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

class BridgeRevokedAbortError extends Error {
  constructor(readonly reason: string) {
    super(`Bridge revoked: ${reason}`);
    this.name = "BridgeRevokedAbortError";
  }
}

function registerBridgeAbortController(bridgeId: string): {
  controller: AbortController;
  release: () => void;
} {
  const controller = new AbortController();
  let set = activeBridgeControllers.get(bridgeId);
  if (!set) {
    set = new Set();
    activeBridgeControllers.set(bridgeId, set);
  }
  set.add(controller);
  return {
    controller,
    release: () => {
      const current = activeBridgeControllers.get(bridgeId);
      if (!current) return;
      current.delete(controller);
      if (current.size === 0) activeBridgeControllers.delete(bridgeId);
    },
  };
}

function abortInFlightBridgeWork(bridgeId: string, reason: string): void {
  const set = activeBridgeControllers.get(bridgeId);
  if (!set || set.size === 0) return;
  for (const controller of [...set]) {
    if (!controller.signal.aborted) {
      controller.abort(new BridgeRevokedAbortError(reason));
    }
  }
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
  /** Test hook injected right before receipt commit transaction starts (after pre-checks). */
  beforeReceiptCommit?: () => Promise<void>;
  /** Test hook injected right after atomic receipt commit and before scheduling outbound dispatch. */
  afterReceiptCommit?: () => Promise<void>;
  /** Test hook injected right before outbound dispatch starts (after agent run completes). */
  beforeOutboundDispatch?: () => Promise<void>;
  /** Test hook injected right after async DNS resolves and immediately before the final pre-send gate. */
  afterDnsBeforeSend?: () => Promise<void>;
  /** Test hook injected right after durable `'sending'` commits and before the `FOR SHARE` send fence starts. */
  afterSendingCommitted?: () => Promise<void>;
  /** Test hook injected while holding the final `FOR SHARE` lock right before launching `prepared.send()`. */
  insideFencedSendBeforeLaunch?: () => Promise<void>;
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
 * Canonicalizes an external sender or chat identifier for allowlist storage, conversation keys, and matching.
 * Strips standard phone JID suffixes (`@s.whatsapp.net`, `@c.us`) to phone digits while preserving WhatsApp
 * `@lid` and group `@g.us` namespaces intact so LIDs and groups never collide with phone numbers.
 */
export function normalizeExternalSender(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withoutPhoneJid = trimmed.replace(/@(?:s\.whatsapp\.net|c\.us)$/i, "");
  if (withoutPhoneJid.includes("@")) return withoutPhoneJid.toLowerCase();
  const digits = withoutPhoneJid.replace(/\D/g, "");
  if (/^\+?[\d\s().-]+$/.test(withoutPhoneJid) && digits.length >= 7) return digits;
  return withoutPhoneJid.toLowerCase();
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

/** Empty allowlist is default-deny: outbound auto-replies require an explicit normalized match. */
export function isSenderAllowlisted(allowlist: readonly string[], senderId: string): boolean {
  if (allowlist.length === 0) return false;
  const target = normalizeExternalSender(senderId);
  if (!target) return false;
  return allowlist.some((entry) => normalizeExternalSender(entry) === target);
}

/** Computes the exact normalized outbound recipient for an event (preserving `@lid` and `@g.us`). */
export function outboundTargetFor(
  provider: ExternalChannelProvider,
  event: Pick<NormalizedInboundEvent, "senderId" | "conversationId" | "chatId" | "isGroup">,
): string {
  if (provider === "chatwoot") {
    return normalizeExternalSender(event.senderId);
  }
  if (event.isGroup) {
    return (event.chatId || event.conversationId || event.senderId).trim().toLowerCase();
  }
  return normalizeExternalSender(event.chatId || event.senderId);
}

/**
 * Evaluates whether outbound auto-reply is permitted for an inbound event:
 * - Group chats are default-deny: an individual participant's phone in `allowlist` NEVER authorizes
 *   replying into a multi-party group chat; the group `chatId` itself (e.g. `120363...@g.us`) must be
 *   explicitly allowlisted.
 * - 1:1 chats match `allowlist` against the ACTUAL outbound recipient (`outboundTargetFor`), keeping
 *   WhatsApp `@lid` identifiers completely distinct from numeric phone JIDs.
 */
export function checkOutboundAllowlist(
  provider: ExternalChannelProvider,
  allowlist: readonly string[],
  event: Pick<NormalizedInboundEvent, "senderId" | "conversationId" | "chatId" | "isGroup">,
): { allowed: true } | { allowed: false; reason: string } {
  if (event.isGroup) {
    if (event.chatId && isSenderAllowlisted(allowlist, event.chatId)) {
      return { allowed: true };
    }
    return { allowed: false, reason: "group_chat_not_allowlisted" };
  }
  const recipient = outboundTargetFor(provider, event);
  if (recipient && isSenderAllowlisted(allowlist, recipient)) return { allowed: true };
  return { allowed: false, reason: "sender_not_allowlisted" };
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

/** Best-effort variant of `readCappedResponseText` for diagnostic error bodies after status headers arrive. */
async function readBestEffortResponseText(
  res: Response,
  limit = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  try {
    return await readCappedResponseText(res, limit);
  } catch {
    return "";
  }
}

type FencedSendResult =
  | { kind: "response"; res: Response }
  | { kind: "revoked"; reason: string; deleted: boolean };

/**
 * Executes an outbound provider HTTP call with:
 * 1. Async DNS resolution & SSRF IP pinning FIRST (`preparePinnedRequest`), racing against `init.signal`.
 * 2. Optional `runFencedSend` wrapper that acquires `FOR SHARE` row locks on bridge + ACL tables AFTER DNS
 *    completes, re-verifies all invariants, and launches `prepared.send()` while holding the fence.
 * 3. `redirect: "manual"` so credentials and reply bodies are NEVER forwarded on 3xx redirects, while still
 *    validating any `Location` header against SSRF policy.
 */
async function sendProviderRequest(
  deps: AppDeps,
  url: string,
  init: RequestInit,
  opts?: ExternalChannelRuntimeOpts,
  runFencedSend?: (launch: () => Promise<Response>) => Promise<FencedSendResult>,
  onLaunch?: () => void,
): Promise<FencedSendResult> {
  const basePolicy = netPolicy(deps.config.integrations);
  const policy = { ...basePolicy, ...(opts?.resolve ? { resolve: opts.resolve } : {}) };
  const prepared = await preparePinnedRequest(opts?.fetch ?? deps.fetchExternal, url, init, policy);

  if (opts?.afterDnsBeforeSend) {
    await opts.afterDnsBeforeSend();
  }

  const launch = async () => {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    onLaunch?.();
    return prepared.send();
  };

  const out: FencedSendResult = runFencedSend
    ? await runFencedSend(launch)
    : { kind: "response", res: await launch() };

  if (out.kind === "revoked") return out;

  const { res } = out;
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    res.body?.cancel().catch(() => {});
    if (location) {
      const target = new URL(location, url);
      await checkServerUrl(target.toString(), policy.allowPrivate, policy.resolve, policy.allowPlaintext);
    }
    throw new HttpError(
      400,
      "redirect_blocked",
      "Redirects are not allowed on external channel API requests",
    );
  }
  return { kind: "response", res };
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
  | { ok: false; reason: string };

/**
 * Re-verifies bridge authorization at use time (webhook arrival, committing receipt tx, AND outbound handoff):
 * - Acting owner (`createdBy`) must still be an active workspace member with `configure` permission and
 *   channel read access (NEVER falls back to an arbitrary workspace owner).
 * - Target channel must still exist, be unarchived, and allow the agent to post.
 * - Target agent must still exist, be unarchived, NOT bound to any human's personal plan, and reachable by
 *   `createdBy`.
 * When `lockForShare` is true (inside a PostgreSQL transaction), acquires `FOR SHARE` row locks across
 * `members`, `channels`, `channel_memberships`, `agents`, and `runners` so concurrent revocations serialize.
 */
async function verifyBridgeAuthorizationAtUse(
  db: Db,
  bridge: ExternalChannelBridgeRow,
  opts?: { lockForShare?: boolean },
): Promise<LiveAuthorization> {
  if (!bridge.createdBy) {
    return { ok: false, reason: "creator_missing" };
  }
  const lock = opts?.lockForShare === true;

  const creatorQuery = db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, bridge.workspaceId), eq(members.userId, bridge.createdBy)))
    .limit(1);
  const [creator] = lock ? await creatorQuery.for("share") : await creatorQuery;
  if (!creator || !can(creator.role, "configure")) {
    return { ok: false, reason: "creator_unauthorized" };
  }

  const channelQuery = db
    .select()
    .from(channels)
    .where(and(eq(channels.id, bridge.channelId), eq(channels.workspaceId, bridge.workspaceId)));
  const [channel] = lock ? await channelQuery.for("share") : await channelQuery;
  if (!channel || channel.archivedAt !== null || channel.kind !== "channel") {
    return { ok: false, reason: "channel_unavailable" };
  }

  if (lock) {
    if (channel.visibility === "private") {
      const [creatorMem] = await db
        .select({ memberId: channelMemberships.memberId })
        .from(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, channel.id),
            eq(channelMemberships.memberType, "person"),
            eq(channelMemberships.memberId, bridge.createdBy),
          ),
        )
        .for("share");
      if (!creatorMem) {
        return { ok: false, reason: "creator_channel_access_revoked" };
      }
    }
  } else if (
    !(await canReadChannel(db, {
      workspaceId: bridge.workspaceId,
      userId: bridge.createdBy,
      channelId: channel.id,
    }))
  ) {
    return { ok: false, reason: "creator_channel_access_revoked" };
  }

  const agentQuery = db
    .select()
    .from(agents)
    .where(and(eq(agents.id, bridge.agentId), eq(agents.workspaceId, bridge.workspaceId)));
  const [agent] = lock ? await agentQuery.for("share") : await agentQuery;
  if (!agent) {
    return { ok: false, reason: "agent_unavailable" };
  }

  if (lock) {
    if (channel.visibility === "private") {
      const [agentMem] = await db
        .select({ memberId: channelMemberships.memberId })
        .from(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, channel.id),
            eq(channelMemberships.memberType, "agent"),
            eq(channelMemberships.memberId, agent.id),
          ),
        )
        .for("share");
      if (!agentMem) {
        return { ok: false, reason: "agent_not_in_channel" };
      }
    }
  } else if (!(await agentCanPost(db, channel, agent.id))) {
    return { ok: false, reason: "agent_not_in_channel" };
  }

  if (agent.archivedAt !== null) {
    return { ok: false, reason: "agent_archived" };
  }

  let planOwnerUserId: string | null = null;
  if (agent.harnessKind !== "model" && agent.environmentId) {
    const runnerQuery = db
      .select({ pairedByUserId: runners.pairedByUserId })
      .from(runners)
      .where(and(eq(runners.id, agent.environmentId), isNull(runners.removedAt)));
    const [runnerRow] = lock ? await runnerQuery.for("share") : await runnerQuery;
    planOwnerUserId = runnerRow?.pairedByUserId ?? null;
  }
  if (planOwnerUserId !== null) {
    return { ok: false, reason: "agent_personal_plan" };
  }
  if (talkBlock({ ...agent, planOwnerUserId }, bridge.createdBy) !== null) {
    return { ok: false, reason: "agent_audience_restricted" };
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
      destinationEpoch: 1,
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
): Promise<ExternalChannelBridgeUpdated> {
  // Pre-validate baseUrl syntax/SSRF outside the DB row lock when supplied.
  const preExisting = await externalChannelBridgeById(deps.db, me.workspaceId, bridgeId);
  const nextBaseUrlCandidate =
    input.baseUrl !== undefined
      ? await normalizeAndValidateBaseUrl(deps, preExisting.provider, input.baseUrl, opts)
      : undefined;

  const result = await deps.db.transaction(async (tx) => {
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

    // Require full channel & agent resource authorization on EVERY traffic-affecting edit while keeping
    // pause/disable (`enabled: false`, `autoReplyEnabled: false`) and label-only edits open to workspace admins
    // even if the bound channel or agent is already archived/restricted.
    const isTrafficAffecting =
      input.channelId !== undefined ||
      input.agentId !== undefined ||
      input.baseUrl !== undefined ||
      input.apiToken !== undefined ||
      input.accountId !== undefined ||
      input.inboxId !== undefined ||
      input.instanceId !== undefined ||
      input.clientToken !== undefined ||
      input.webhookSecret !== undefined ||
      input.allowlist !== undefined ||
      input.enabled === true ||
      input.autoReplyEnabled === true;

    if (isTrafficAffecting) {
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
    const nextAccountId =
      input.accountId !== undefined ? input.accountId?.trim() || undefined : currentSecrets.accountId;
    const nextApiToken = input.apiToken !== undefined ? input.apiToken.trim() : currentSecrets.apiToken;
    if (input.apiToken !== undefined && !nextApiToken) {
      throw badRequest("API token cannot be empty", { field: "apiToken" });
    }

    // UAZAPI selects the WhatsApp instance by `apiToken` behind a shared `baseUrl`, so replacing `apiToken`
    // switches instances and MUST advance `destinationEpoch` and rotate the inbound webhook token.
    // Chatwoot switching an existing `accountId` likewise switches destination namespaces.
    const uazapiInstanceChanged = existing.provider === "uazapi" && nextApiToken !== currentSecrets.apiToken;
    const chatwootAccountChanged =
      existing.provider === "chatwoot" &&
      input.accountId !== undefined &&
      currentSecrets.accountId !== undefined &&
      nextAccountId !== currentSecrets.accountId;

    const destinationChanged =
      nextBaseUrl !== existing.baseUrl ||
      (existing.provider === "zapi" && nextInstanceId !== currentSecrets.instanceId) ||
      uazapiInstanceChanged ||
      chatwootAccountChanged;

    if (destinationChanged) {
      if (input.apiToken === undefined || !nextApiToken) {
        throw badRequest("Changing the destination URL or instance requires providing a new API token", {
          field: "apiToken",
        });
      }
      if (timingSafeSecretHashMatch(nextApiToken, sha256Hex(currentSecrets.apiToken))) {
        throw badRequest(
          "Changing the destination URL, instance, or account requires providing a different API token",
          { field: "apiToken" },
        );
      }
      if (currentSecrets.clientToken && input.clientToken === undefined) {
        throw badRequest(
          "Changing the destination URL or instance requires updating or clearing clientToken",
          { field: "clientToken" },
        );
      }
      if (existing.provider === "chatwoot" && input.webhookSecret === undefined) {
        throw badRequest(
          "Changing the Chatwoot destination URL or account requires providing a new webhook signing secret",
          { field: "webhookSecret" },
        );
      }
    }
    if (existing.provider === "zapi" && !nextInstanceId) {
      throw badRequest("Z-API instanceId cannot be cleared", { field: "instanceId" });
    }

    let secretsChanged = false;
    let nextWebhookSecretHash = existing.webhookSecretHash;
    let rotatedWebhookSecret: string | undefined;
    const nextSecrets: ExternalChannelSecrets = { ...currentSecrets };
    if (input.apiToken !== undefined) {
      nextSecrets.apiToken = nextApiToken;
      secretsChanged = true;
    }
    if (input.webhookSecret !== undefined) {
      const trimmed = input.webhookSecret.trim();
      if (trimmed.length < 16) {
        throw badRequest("Webhook secret must be at least 16 characters", { field: "webhookSecret" });
      }
      const nextHash = sha256Hex(trimmed);
      if (destinationChanged && nextHash === existing.webhookSecretHash) {
        throw badRequest(
          "Changing the destination URL or instance requires a different webhook secret so old-destination callbacks cannot authenticate",
          { field: "webhookSecret" },
        );
      }
      nextSecrets.webhookSecret = trimmed;
      nextWebhookSecretHash = nextHash;
      if (destinationChanged) rotatedWebhookSecret = trimmed;
      secretsChanged = true;
    } else if (destinationChanged) {
      // Automatically bind a fresh inbound webhook token for UAZAPI/Z-API when changing destination/instance.
      const freshSecret = generateWebhookSecret();
      nextSecrets.webhookSecret = freshSecret;
      nextWebhookSecretHash = sha256Hex(freshSecret);
      rotatedWebhookSecret = freshSecret;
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
        ...(destinationChanged ? { destinationEpoch: existing.destinationEpoch + 1 } : {}),
        ...(isTrafficAffecting ? { createdBy: me.userId } : {}),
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
      response: {
        bridge: toExternalChannelBridge(deps, updated, nextSecrets),
        ...(rotatedWebhookSecret !== undefined
          ? {
              webhookSecret: rotatedWebhookSecret,
              tokenizedWebhookUrl: tokenizedWebhookUrlFor(
                deps,
                updated.provider,
                updated.id,
                rotatedWebhookSecret,
              ),
            }
          : {}),
      } satisfies ExternalChannelBridgeUpdated,
      abortReason:
        input.enabled === false
          ? "bridge_paused"
          : input.autoReplyEnabled === false
            ? "auto_reply_disabled"
            : "bridge_config_changed",
    };
  });

  // Immediately cancel any in-flight DNS / outbound send for this bridge now that the new version committed.
  abortInFlightBridgeWork(bridgeId, result.abortReason);
  return result.response;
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
  const rotated = await deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(externalChannelBridges)
      .where(
        and(eq(externalChannelBridges.id, bridgeId), eq(externalChannelBridges.workspaceId, me.workspaceId)),
      )
      .for("update");
    if (!existing) throw notFound("External channel bridge not found");

    // Secret rotation is traffic-affecting: enforce channel & agent ACLs and update live authority.
    await assertAdminCanBindBridge(
      tx as unknown as Db,
      me.workspaceId,
      me.userId,
      existing.channelId,
      existing.agentId,
    );

    const currentSecrets = openSecrets(deps, existing.sealedSecret);
    const nextSecrets: ExternalChannelSecrets = { ...currentSecrets, webhookSecret };
    const [updated] = await tx
      .update(externalChannelBridges)
      .set({
        sealedSecret: sealSecrets(deps, nextSecrets),
        webhookSecretHash: sha256Hex(webhookSecret),
        createdBy: me.userId,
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

  abortInFlightBridgeWork(bridgeId, "bridge_config_changed");
  return rotated;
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
  abortInFlightBridgeWork(existing.id, "bridge_deleted");
  inboundWindows.delete(existing.id);
  outboundWindows.delete(existing.id);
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
    const out = await sendProviderRequest(
      deps,
      url,
      { method: "GET", headers, signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) },
      opts,
    );
    if (out.kind === "revoked") {
      return { ok: false, status: null, message: out.reason };
    }
    const { res } = out;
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
  /** Verified client peer IP for the bounded unauthenticated admission limiter. */
  clientKey?: string | null;
  /** True when the HTTP route already executed `admitUnauthenticatedWebhook` before buffering body bytes. */
  unauthAdmitted?: boolean;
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
  chatId: string | null;
  accountId: string | null;
  instanceId: string | null;
  isGroup: boolean;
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
      chatId: null,
      accountId: asString(account?.id ?? payload.account_id) || null,
      instanceId: null,
      isGroup: false,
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
  const chatId = asString(msg.chatid ?? msg.chatId ?? payload.chatid ?? payload.chatId) || null;
  const senderId = asString(
    msg.sender ?? msg.participant ?? msg.phone ?? payload.phone ?? payload.from ?? chatId,
  );
  if (!senderId) {
    return { kind: "invalid", message: "Missing UAZAPI sender identifier" };
  }
  const isGroup =
    msg.isGroup === true ||
    msg.is_group === true ||
    payload.isGroup === true ||
    (chatId !== null && /@g\.us$/i.test(chatId)) ||
    /@g\.us$/i.test(senderId);
  return {
    kind: "message",
    event: {
      externalEventId,
      senderId,
      senderName: asString(msg.senderName ?? msg.pushName ?? payload.senderName) || null,
      conversationId: chatId || senderId,
      chatId,
      accountId: null,
      instanceId: null,
      isGroup,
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
  const chatId = asString(payload.chatId ?? payload.phone ?? payload.from) || null;
  const isGroup =
    payload.isGroup === true ||
    (chatId !== null && /(?:@g\.us|-group)$/i.test(chatId)) ||
    /(?:@g\.us|-group)$/i.test(asString(payload.phone));
  const senderId = asString(
    isGroup
      ? (payload.participantPhone ?? payload.senderPhone ?? payload.phone)
      : (payload.phone ?? payload.participantPhone ?? payload.from),
  );
  if (!senderId) {
    return { kind: "invalid", message: "Missing Z-API sender phone" };
  }
  return {
    kind: "message",
    event: {
      externalEventId,
      senderId,
      senderName: asString(payload.senderName ?? payload.chatName) || null,
      conversationId: chatId || senderId,
      chatId,
      accountId: null,
      instanceId: asString(payload.instanceId ?? payload.instance_id) || null,
      isGroup,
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

/**
 * Computes the provider-accurate conversation key:
 * - Chatwoot: scoped by `account.id` + `conversation.id` so distinct accounts never collide.
 * - UAZAPI / Z-API: uses `group:<chatId>` for group chats and `chat:<normalizedChatId>` for 1:1 chats,
 *   preserving `@lid` so LIDs never collide with numeric phone JIDs.
 */
export function conversationKeyFor(
  provider: ExternalChannelProvider,
  event: Pick<NormalizedInboundEvent, "senderId" | "conversationId" | "chatId" | "accountId" | "isGroup">,
  fallbackAccountId?: string,
): string {
  const normalizedSender = normalizeExternalSender(event.senderId);
  if (provider === "chatwoot") {
    const accountId = event.accountId || fallbackAccountId || "";
    const prefix = accountId ? `acct:${accountId}:` : "";
    if (event.conversationId) return `${prefix}conv:${event.conversationId}`;
    return `${prefix}sender:${normalizedSender}`;
  }
  if (event.isGroup) {
    const groupId = (event.chatId || event.conversationId || event.senderId).trim().toLowerCase();
    return `group:${groupId}`;
  }
  if (event.chatId) {
    const normChat = normalizeExternalSender(event.chatId);
    return `chat:${normChat || event.chatId.trim().toLowerCase()}`;
  }
  return `sender:${normalizedSender}`;
}

// ---- Outbound reply dispatcher (fenced DNS->FOR SHARE->pinned send, idempotency keys, no redirects) ----

export async function sendExternalChannelReply(
  deps: AppDeps,
  bridge: ExternalChannelBridgeRow,
  secrets: ExternalChannelSecrets,
  event: NormalizedInboundEvent,
  replyText: string,
  opts?: ExternalChannelRuntimeOpts,
  handoff?: {
    eventId?: string;
    signal?: AbortSignal;
    runFencedSend?: (launch: () => Promise<Response>) => Promise<FencedSendResult>;
  },
): Promise<{
  ok: boolean;
  status: number | null;
  retryable?: boolean;
  ambiguous?: boolean;
  revoked?: boolean;
  deleted?: boolean;
  aborted?: boolean;
  error?: string;
}> {
  const text = replyText.trim();
  if (!text) return { ok: false, status: null, retryable: false, error: "Empty reply" };
  const redactedSecrets = secretValues(secrets);
  const idempotencyKey = handoff?.eventId ? `vanr-extch-${handoff.eventId}` : undefined;

  let url: string;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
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
      content_attributes: {
        vanr_origin: true,
        ...(handoff?.eventId ? { vanr_event_id: handoff.eventId } : {}),
      },
    };
  } else if (bridge.provider === "uazapi") {
    const number = outboundTargetFor("uazapi", event);
    url = `${bridge.baseUrl}/send/text`;
    headers.token = secrets.apiToken;
    body = { number, text };
  } else {
    const phone = outboundTargetFor("zapi", event);
    url = `${zapiEndpointBase(bridge.baseUrl, secrets)}/send-text`;
    headers["client-token"] = secrets.clientToken || secrets.apiToken;
    body = { phone, message: text };
  }

  const timeoutSignal = AbortSignal.timeout(OUTBOUND_TIMEOUT_MS);
  const signal = handoff?.signal ? AbortSignal.any([handoff.signal, timeoutSignal]) : timeoutSignal;
  let launched = false;

  try {
    const out = await sendProviderRequest(
      deps,
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      },
      opts,
      handoff?.runFencedSend,
      () => {
        launched = true;
      },
    );
    if (out.kind === "revoked") {
      return {
        ok: false,
        status: null,
        retryable: false,
        revoked: true,
        deleted: out.deleted,
        error: out.reason,
      };
    }
    const { res } = out;
    if (res.ok) {
      res.body?.cancel().catch(() => {});
      return { ok: true, status: res.status };
    }
    // Classify delivery strictly from the received HTTP status: a mid-body stream drop/close while reading
    // diagnostic error text must NEVER fall into the post-launch catch and turn a confirmed 408/429/4xx into `ambiguous`.
    const errText = await readBestEffortResponseText(res);
    // Only 429 (rate-limited) and 408 (request timeout before acceptance) prove the provider rejected the POST
    // without executing it. 5xx responses (e.g. 500/502/503/504) are uncertain post-dispatch outcomes because
    // providers do not guarantee server-side POST deduplication: mark them `ambiguous` instead of blind-retrying.
    if (res.status === 429 || res.status === 408) {
      return {
        ok: false,
        status: res.status,
        retryable: true,
        ambiguous: false,
        error: outsideText(errText || `HTTP ${res.status}`, redactedSecrets),
      };
    }
    if (res.status >= 500) {
      return {
        ok: false,
        status: res.status,
        retryable: false,
        ambiguous: true,
        error: outsideText(errText || `HTTP ${res.status}`, redactedSecrets),
      };
    }
    return {
      ok: false,
      status: res.status,
      retryable: false,
      ambiguous: false,
      error: outsideText(errText || `HTTP ${res.status}`, redactedSecrets),
    };
  } catch (err) {
    if (err instanceof BridgeRevokedAbortError) {
      return {
        ok: false,
        status: null,
        retryable: false,
        revoked: true,
        deleted: err.reason === "bridge_deleted",
        aborted: true,
        error: err.reason,
      };
    }
    if (handoff?.signal?.aborted) {
      const reason =
        handoff.signal.reason instanceof BridgeRevokedAbortError
          ? handoff.signal.reason.reason
          : "bridge_revoked";
      return {
        ok: false,
        status: null,
        retryable: false,
        revoked: true,
        deleted: reason === "bridge_deleted",
        aborted: true,
        error: reason,
      };
    }
    const preDispatchPolicyError =
      err instanceof HttpError &&
      (err.code === "blocked_host" ||
        err.code === "redirect_blocked" ||
        err.code === "invalid_url" ||
        err.code === "unreachable");
    if (preDispatchPolicyError || !launched) {
      return {
        ok: false,
        status: null,
        retryable: false,
        ambiguous: false,
        error: outsideText(err, redactedSecrets),
      };
    }
    // Transport/timeout error AFTER the HTTP request was launched: outcome is uncertain, never blind-retry.
    return {
      ok: false,
      status: null,
      retryable: false,
      ambiguous: true,
      error: outsideText(err, redactedSecrets),
    };
  }
}

// ---- Outbound gate & recoverable pending delivery worker ----

async function evaluateLiveBridgeGate(
  db: Db,
  bridgeId: string,
  workspaceId: string,
  expectedVersion: number,
  expectedDestinationEpoch: number,
  event: NormalizedInboundEvent,
  opts?: { expectedBaseUrl?: string; lockForShare?: boolean },
): Promise<
  | {
      ok: true;
      bridge: ExternalChannelBridgeRow;
      channel: typeof channels.$inferSelect;
      agent: typeof agents.$inferSelect;
    }
  | { ok: false; reason: string; deleted: boolean }
> {
  const bridgeQuery = db
    .select()
    .from(externalChannelBridges)
    .where(and(eq(externalChannelBridges.id, bridgeId), eq(externalChannelBridges.workspaceId, workspaceId)));
  const [liveBridge] = opts?.lockForShare ? await bridgeQuery.for("share") : await bridgeQuery;
  if (!liveBridge) return { ok: false, reason: "bridge_deleted", deleted: true };
  if (!liveBridge.enabled) return { ok: false, reason: "bridge_paused", deleted: false };
  if (!liveBridge.autoReplyEnabled) return { ok: false, reason: "auto_reply_disabled", deleted: false };
  const allow = checkOutboundAllowlist(liveBridge.provider, liveBridge.allowlistJson, event);
  if (!allow.allowed) {
    return {
      ok: false,
      reason:
        allow.reason === "group_chat_not_allowlisted"
          ? "group_chat_not_allowlisted"
          : "sender_removed_from_allowlist",
      deleted: false,
    };
  }
  if (
    liveBridge.version !== expectedVersion ||
    liveBridge.destinationEpoch !== expectedDestinationEpoch ||
    (opts?.expectedBaseUrl !== undefined && liveBridge.baseUrl !== opts.expectedBaseUrl)
  ) {
    return { ok: false, reason: "bridge_config_changed", deleted: false };
  }
  const liveAcl = await verifyBridgeAuthorizationAtUse(db, liveBridge, { lockForShare: opts?.lockForShare });
  if (!liveAcl.ok) return { ok: false, reason: liveAcl.reason, deleted: false };
  return { ok: true, bridge: liveBridge, channel: liveAcl.channel, agent: liveAcl.agent };
}

/**
 * Atomically claims a committed `pending` outbound event via compare-and-set on `outbound_claimed_at` so
 * concurrent webhook replays and recovery sweeps never double-run or double-send.
 * Never claims `'sending'` rows (those are reconciled to terminal `'ambiguous'` once their lease expires).
 */
async function tryClaimPendingEvent(
  deps: AppDeps,
  eventId: string,
  opts?: { forceExpired?: boolean },
): Promise<ExternalChannelEventRow | null> {
  if (activeEventClaims.has(eventId)) return null;
  const now = deps.now();
  const staleBefore = new Date(now.getTime() - activeLimits.outboundClaimLeaseMs);
  const leaseCond = opts?.forceExpired
    ? sql`true`
    : or(
        isNull(externalChannelEvents.outboundClaimedAt),
        lte(externalChannelEvents.outboundClaimedAt, staleBefore),
      );

  const [claimed] = await deps.db
    .update(externalChannelEvents)
    .set({ outboundClaimedAt: now, updatedAt: now })
    .where(
      and(
        eq(externalChannelEvents.id, eventId),
        eq(externalChannelEvents.outboundStatus, "pending"),
        isNotNull(externalChannelEvents.messageId),
        isNotNull(externalChannelEvents.outboundPayloadJson),
        leaseCond,
      ),
    )
    .returning();
  if (!claimed) return null;
  activeEventClaims.add(claimed.id);
  return claimed;
}

async function safeUpdateEventState(
  deps: AppDeps,
  eventId: string,
  patch: {
    outboundStatus: "pending" | "sending" | "sent" | "failed" | "ambiguous" | "skipped" | "revoked";
    runId?: string | null;
    replyMessageId?: string | null;
    outboundAttempts?: number;
    outboundError?: string | null;
    clearClaim?: boolean;
  },
): Promise<void> {
  if (!eventId) return;
  await deps.db
    .update(externalChannelEvents)
    .set({
      outboundStatus: patch.outboundStatus,
      ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
      ...(patch.replyMessageId !== undefined ? { replyMessageId: patch.replyMessageId } : {}),
      ...(patch.outboundAttempts !== undefined ? { outboundAttempts: patch.outboundAttempts } : {}),
      ...(patch.outboundError !== undefined ? { outboundError: patch.outboundError } : {}),
      ...(patch.clearClaim ? { outboundClaimedAt: null } : {}),
      updatedAt: deps.now(),
    })
    .where(eq(externalChannelEvents.id, eventId));
}

function schedulePendingExternalDispatch(
  deps: AppDeps,
  claimed: ExternalChannelEventRow,
  opts?: ExternalChannelRuntimeOpts,
): Promise<void> {
  const convKey = claimed.externalConversationKey ?? claimed.id;
  const queueKey = `reply:${claimed.bridgeId}:e${claimed.destinationEpoch}:${convKey}`;

  const work = enqueueConversationWork(queueKey, async () => {
    let settled = false;
    let enteredSending = false;
    const finishState = async (patch: Parameters<typeof safeUpdateEventState>[2]) => {
      const terminal = patch.outboundStatus !== "pending" && patch.outboundStatus !== "sending";
      await safeUpdateEventState(deps, claimed.id, {
        ...patch,
        clearClaim: terminal,
      });
      if (terminal) settled = true;
    };

    try {
      const payload = claimed.outboundPayloadJson;
      if (!payload || !claimed.messageId || !claimed.threadId) {
        await finishState({ outboundStatus: "failed", outboundError: "missing_outbound_intent" });
        return;
      }

      const { expectedVersion, event } = payload;
      const initialGate = await evaluateLiveBridgeGate(
        deps.db,
        claimed.bridgeId,
        claimed.workspaceId,
        expectedVersion,
        claimed.destinationEpoch,
        event,
      );
      if (!initialGate.ok) {
        if (initialGate.deleted) {
          log.info("external_channel.outbound_aborted_bridge_deleted", {
            bridgeId: claimed.bridgeId,
            eventId: claimed.id,
          });
          settled = true;
          return;
        }
        await finishState({ outboundStatus: "revoked", outboundError: initialGate.reason });
        return;
      }

      const { bridge, channel, agent } = initialGate;
      const normalizedSender = normalizeExternalSender(event.senderId);

      // Look up an already-produced bound reply if a previous attempt crashed after agent reply but before HTTP send.
      const findBoundReply = async (runId: string) => {
        const [replyRow] = await deps.db
          .select({ id: messages.id, body: messages.body })
          .from(messages)
          .where(
            and(
              eq(messages.runId, runId),
              eq(messages.channelId, bridge.channelId),
              eq(messages.threadId, claimed.threadId!),
              eq(messages.authorKind, "agent"),
              eq(messages.authorId, agent.id),
              isNull(messages.deletedAt),
              sql`${messages.meta} -> 'externalChannel' ->> 'bridgeId' = ${bridge.id}`,
              sql`${messages.meta} -> 'externalChannel' ->> 'externalEventId' = ${event.externalEventId}`,
            ),
          )
          .orderBy(desc(messages.createdAt), desc(messages.id))
          .limit(1);
        return replyRow ?? null;
      };

      let replyRow = claimed.runId ? await findBoundReply(claimed.runId) : null;

      if (!replyRow) {
        const [triggerRow] = await deps.db
          .select()
          .from(messages)
          .where(and(eq(messages.id, claimed.messageId), isNull(messages.deletedAt)));
        if (!triggerRow) {
          await finishState({ outboundStatus: "failed", outboundError: "trigger_missing" });
          return;
        }

        // Run in an isolated runtime admission scope (`external:${bridge.id}`) with filtered thread history
        // and `externalIsolated: true` (withholding `recall_compacted_history`) so internal staff messages
        // and staff compaction archives NEVER steer, join, or leak into outbound customer replies.
        const run = await deps.runtime.runFor({
          agent,
          channel,
          trigger: triggerRow,
          admissionScope: `external:${bridge.id}`,
          externalIsolated: true,
          historyFilter: (row) => {
            const ext = (row.meta as Record<string, unknown> | null)?.externalChannel as
              | { bridgeId?: unknown; destinationEpoch?: unknown }
              | undefined;
            if (!ext || ext.bridgeId !== bridge.id) return false;
            if (
              typeof ext.destinationEpoch === "number" &&
              ext.destinationEpoch !== bridge.destinationEpoch
            ) {
              return false;
            }
            return true;
          },
          replyMeta: {
            externalChannel: {
              bridgeId: bridge.id,
              destinationEpoch: bridge.destinationEpoch,
              provider: bridge.provider,
              externalEventId: event.externalEventId,
              conversationId: event.conversationId,
              chatId: event.chatId,
              senderId: normalizedSender,
              senderName: event.senderName,
              ...(event.isGroup ? { isGroup: true } : {}),
            },
          },
        });
        if (!run.ok) {
          await finishState({ outboundStatus: "revoked", outboundError: run.code });
          return;
        }
        await safeUpdateEventState(deps, claimed.id, { outboundStatus: "pending", runId: run.runId });
        await run.done;
        replyRow = await findBoundReply(run.runId);
      }

      if (opts?.beforeOutboundDispatch) {
        await opts.beforeOutboundDispatch();
      }

      if (!replyRow?.body.trim()) {
        await finishState({ outboundStatus: "skipped", outboundError: "no_agent_reply" });
        return;
      }

      // Bounded outbound dispatch: register per-bridge AbortController, run DNS FIRST, commit durable
      // `outbound_status = 'sending'` BEFORE launching HTTP, and hold `FOR SHARE` row locks across
      // `prepared.send()` so concurrent revocations serialize cleanly on PostgreSQL.
      let attempts = claimed.outboundAttempts;
      let lastError: string | null = null;
      const maxAttempts = Math.max(1, activeLimits.maxOutboundAttempts);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const bridgeAbort = registerBridgeAbortController(bridge.id);
        try {
          const preDnsGate = await evaluateLiveBridgeGate(
            deps.db,
            bridge.id,
            bridge.workspaceId,
            expectedVersion,
            claimed.destinationEpoch,
            event,
          );
          if (!preDnsGate.ok) {
            if (preDnsGate.deleted) {
              log.info("external_channel.outbound_aborted_bridge_deleted", {
                bridgeId: bridge.id,
                eventId: claimed.id,
              });
              settled = true;
              return;
            }
            await finishState({
              outboundStatus: "revoked",
              replyMessageId: replyRow.id,
              outboundAttempts: attempts,
              outboundError: preDnsGate.reason,
            });
            return;
          }

          const liveBridge = preDnsGate.bridge;
          if (
            !consumeBoundedRateWindow(
              outboundWindows,
              liveBridge.id,
              deps.now().getTime(),
              activeLimits.outboundWindowMs,
              activeLimits.outboundMaxPerWindow,
              activeLimits.outboundMaxBuckets,
            )
          ) {
            await finishState({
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
            await finishState({
              outboundStatus: "revoked",
              replyMessageId: replyRow.id,
              outboundAttempts: attempts,
              outboundError: "credentials_unreadable",
            });
            return;
          }

          const prevAttempts = attempts;
          const runFencedSend = async (launch: () => Promise<Response>): Promise<FencedSendResult> => {
            if (bridgeAbort.controller.signal.aborted) {
              const reason =
                bridgeAbort.controller.signal.reason instanceof BridgeRevokedAbortError
                  ? bridgeAbort.controller.signal.reason.reason
                  : "bridge_revoked";
              return { kind: "revoked", reason, deleted: reason === "bridge_deleted" };
            }

            // Step A: Durably commit `outbound_status = 'sending'` BEFORE launching HTTP so a hard crash
            // after provider acceptance NEVER reverts to `'pending'` and NEVER causes a blind redelivery.
            const committedSending = await deps.db.transaction(async (tx) => {
              const gate = await evaluateLiveBridgeGate(
                tx as unknown as Db,
                bridge.id,
                bridge.workspaceId,
                expectedVersion,
                claimed.destinationEpoch,
                event,
                { expectedBaseUrl: liveBridge.baseUrl, lockForShare: true },
              );
              if (!gate.ok) {
                return { ok: false as const, reason: gate.reason, deleted: gate.deleted };
              }
              if (bridgeAbort.controller.signal.aborted) {
                const reason =
                  bridgeAbort.controller.signal.reason instanceof BridgeRevokedAbortError
                    ? bridgeAbort.controller.signal.reason.reason
                    : "bridge_revoked";
                return { ok: false as const, reason, deleted: reason === "bridge_deleted" };
              }
              const now = deps.now();
              await tx
                .update(externalChannelEvents)
                .set({
                  outboundStatus: "sending",
                  replyMessageId: replyRow.id,
                  outboundAttempts: prevAttempts + 1,
                  outboundClaimedAt: now,
                  updatedAt: now,
                })
                .where(eq(externalChannelEvents.id, claimed.id));
              return { ok: true as const };
            });

            if (!committedSending.ok) {
              return { kind: "revoked", reason: committedSending.reason, deleted: committedSending.deleted };
            }
            enteredSending = true;

            if (opts?.afterSendingCommitted) {
              await opts.afterSendingCommitted();
            }

            // Step B: Hold `FOR SHARE` row locks across `external_channel_bridges` and ALL ACL tables while
            // re-verifying invariants and launching the pinned HTTP request, closing the pre-send TOCTOU window.
            return deps.db.transaction(async (tx) => {
              const finalGate = await evaluateLiveBridgeGate(
                tx as unknown as Db,
                bridge.id,
                bridge.workspaceId,
                expectedVersion,
                claimed.destinationEpoch,
                event,
                { expectedBaseUrl: liveBridge.baseUrl, lockForShare: true },
              );
              if (!finalGate.ok) {
                return { kind: "revoked" as const, reason: finalGate.reason, deleted: finalGate.deleted };
              }
              if (bridgeAbort.controller.signal.aborted) {
                const reason =
                  bridgeAbort.controller.signal.reason instanceof BridgeRevokedAbortError
                    ? bridgeAbort.controller.signal.reason.reason
                    : "bridge_revoked";
                return { kind: "revoked" as const, reason, deleted: reason === "bridge_deleted" };
              }
              if (opts?.insideFencedSendBeforeLaunch) {
                await opts.insideFencedSendBeforeLaunch();
              }
              const res = await launch();
              return { kind: "response" as const, res };
            });
          };

          const sent = await sendExternalChannelReply(
            deps,
            liveBridge,
            liveSecrets,
            event,
            replyRow.body,
            opts,
            { eventId: claimed.id, signal: bridgeAbort.controller.signal, runFencedSend },
          );

          if (sent.revoked) {
            // Re-read live gate when aborted mid-DNS so the recorded revocation reason is exact.
            let reason = sent.error ?? "bridge_revoked";
            let deleted = sent.deleted === true;
            if (sent.aborted) {
              const postAbort = await evaluateLiveBridgeGate(
                deps.db,
                bridge.id,
                bridge.workspaceId,
                expectedVersion,
                claimed.destinationEpoch,
                event,
              );
              if (!postAbort.ok) {
                reason = postAbort.reason;
                deleted = postAbort.deleted;
              }
            }
            if (deleted) {
              log.info("external_channel.outbound_aborted_bridge_deleted", {
                bridgeId: bridge.id,
                eventId: claimed.id,
              });
              settled = true;
              return;
            }
            // Zero HTTP request launched when revoked at gate -> restore exact prior attempt count.
            await finishState({
              outboundStatus: "revoked",
              replyMessageId: replyRow.id,
              outboundAttempts: prevAttempts,
              outboundError: reason,
            });
            return;
          }

          attempts = prevAttempts + 1;
          if (sent.ok) {
            await finishState({
              outboundStatus: "sent",
              replyMessageId: replyRow.id,
              outboundAttempts: attempts,
              outboundError: null,
            });
            return;
          }
          lastError = sent.error ?? `HTTP ${sent.status ?? "error"}`;
          if (sent.ambiguous) {
            await finishState({
              outboundStatus: "ambiguous",
              replyMessageId: replyRow.id,
              outboundAttempts: attempts,
              outboundError: lastError,
            });
            log.warn("external_channel.outbound_ambiguous", {
              bridgeId: bridge.id,
              provider: bridge.provider,
              attempts,
              error: lastError,
            });
            return;
          }
          if (!sent.retryable || attempt >= maxAttempts) break;
          if (activeLimits.outboundRetryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, activeLimits.outboundRetryDelayMs * attempt));
          }
        } finally {
          bridgeAbort.release();
        }
      }

      await finishState({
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
    } finally {
      activeEventClaims.delete(claimed.id);
      if (!settled) {
        if (enteredSending) {
          // Process/worker failed AFTER committing `'sending'`: never revert to `'pending'` and never blind-resend.
          await deps.db
            .update(externalChannelEvents)
            .set({
              outboundStatus: "ambiguous",
              outboundError: "ambiguous_send_after_crash",
              outboundClaimedAt: null,
              updatedAt: deps.now(),
            })
            .where(
              and(
                eq(externalChannelEvents.id, claimed.id),
                eq(externalChannelEvents.outboundStatus, "sending"),
              ),
            )
            .catch(() => {});
        } else {
          // Worker crashed BEFORE committing `'sending'`: release lease so replay or sweep can recover cleanly.
          await deps.db
            .update(externalChannelEvents)
            .set({ outboundClaimedAt: null, updatedAt: deps.now() })
            .where(
              and(
                eq(externalChannelEvents.id, claimed.id),
                eq(externalChannelEvents.outboundStatus, "pending"),
              ),
            )
            .catch(() => {});
        }
      }
    }
  });

  deps.runtime.track(work, "external-channel.reply");
  return work;
}

/**
 * Recovers committed `pending` outbound deliveries whose in-flight claim is missing or expired (e.g., after a
 * server crash between receipt commit and outbound dispatch), AND reconciles expired `sending` deliveries
 * (crash after provider POST launch, before acknowledgement) to terminal `ambiguous` WITHOUT blind redelivery.
 */
export async function recoverPendingExternalDeliveries(
  deps: AppDeps,
  opts?: ExternalChannelRuntimeOpts & { limit?: number; forceExpired?: boolean },
): Promise<number> {
  const now = deps.now();
  const staleBefore = new Date(now.getTime() - activeLimits.outboundClaimLeaseMs);
  const leaseCond = opts?.forceExpired
    ? sql`true`
    : or(
        isNull(externalChannelEvents.outboundClaimedAt),
        lte(externalChannelEvents.outboundClaimedAt, staleBefore),
      );

  // 1) Reconcile stale `'sending'` rows whose worker crashed mid-HTTP to terminal `'ambiguous'` (zero redelivery!).
  const staleSending = await deps.db
    .select({ id: externalChannelEvents.id, bridgeId: externalChannelEvents.bridgeId })
    .from(externalChannelEvents)
    .where(and(eq(externalChannelEvents.outboundStatus, "sending"), leaseCond))
    .orderBy(asc(externalChannelEvents.receivedAt))
    .limit(opts?.limit ?? 50);

  for (const row of staleSending) {
    if (activeEventClaims.has(row.id)) continue;
    const [marked] = await deps.db
      .update(externalChannelEvents)
      .set({
        outboundStatus: "ambiguous",
        outboundError: "ambiguous_send_after_crash",
        outboundClaimedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(externalChannelEvents.id, row.id),
          eq(externalChannelEvents.outboundStatus, "sending"),
          leaseCond,
        ),
      )
      .returning({ id: externalChannelEvents.id });
    if (marked) {
      log.warn("external_channel.outbound_ambiguous_after_crash", {
        bridgeId: row.bridgeId,
        eventId: row.id,
      });
    }
  }

  // 2) Resume ONLY `'pending'` receipts (interrupted BEFORE HTTP send started) via atomic CAS claiming.
  const due = await deps.db
    .select({ id: externalChannelEvents.id })
    .from(externalChannelEvents)
    .where(
      and(
        eq(externalChannelEvents.outboundStatus, "pending"),
        isNotNull(externalChannelEvents.messageId),
        isNotNull(externalChannelEvents.outboundPayloadJson),
        leaseCond,
      ),
    )
    .orderBy(asc(externalChannelEvents.receivedAt))
    .limit(opts?.limit ?? 50);

  let recovered = 0;
  for (const row of due) {
    const claimed = await tryClaimPendingEvent(deps, row.id, { forceExpired: opts?.forceExpired });
    if (!claimed) continue;
    schedulePendingExternalDispatch(deps, claimed, opts);
    recovered++;
  }
  return recovered;
}

class DuplicateExternalEventError extends Error {
  constructor() {
    super("duplicate_external_event");
  }
}

class ReceiptAuthorizationRevokedError extends Error {
  constructor(
    readonly reason: string,
    readonly paused: boolean = false,
  ) {
    super(reason);
  }
}

export type InboundWebhookResult =
  | {
      status: 200 | 202;
      body: {
        ok: true;
        duplicate?: boolean;
        recovered?: boolean;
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
 * 1. Enforces a bounded, TTL-pruned unauthenticated admission limiter keyed by verified client IP (when not
 *    already checked before body buffering in the HTTP route).
 * 2. Authenticates raw bytes before JSON parsing (fail closed).
 * 3. Charges per-bridge authenticated rate & concurrency limits ONLY AFTER authentication succeeds.
 * 4. Verifies Z-API `payload.instanceId` against the bridge's configured instanceId (403 on mismatch).
 * 5. Re-verifies bridge enabled state and live creator/channel/agent ACLs both before queueing AND under
 *    `FOR SHARE` row locks inside `postMessage`'s committing transaction (`guard`).
 * 6. Atomically claims `(bridge_id, destination_epoch, external_event_id)`, posts the untrusted inbound message
 *    in its isolated conversation thread, AND persists recoverable `pending` outbound intent in one transaction.
 * 7. On replay of a committed `pending` receipt whose claim is missing/expired, atomically CAS-claims and resumes
 *    outbound dispatch without duplicating messages; never replays `'sending'`/`'ambiguous'`/`'sent'` rows.
 */
export async function receiveExternalChannelWebhook(
  deps: AppDeps,
  bridgeId: string,
  headers: InboundWebhookHeaders,
  rawBytes: Uint8Array,
  opts?: ExternalChannelRuntimeOpts,
): Promise<InboundWebhookResult> {
  if (!headers.unauthAdmitted) {
    const admitted = admitUnauthenticatedWebhook(deps, headers.clientKey ?? "unknown");
    if (!admitted.ok) {
      return { status: admitted.status, code: admitted.code, message: admitted.message };
    }
  }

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

  // Charge per-bridge authenticated quota and concurrency ONLY AFTER signature/token verification succeeds.
  const currentInFlight = inboundInFlight.get(bridge.id) ?? 0;
  if (currentInFlight >= activeLimits.inboundMaxConcurrent) {
    return { status: 429, code: "rate_limited", message: "Too many concurrent webhooks for this bridge" };
  }
  if (
    !consumeBoundedRateWindow(
      inboundWindows,
      bridge.id,
      deps.now().getTime(),
      activeLimits.inboundWindowMs,
      activeLimits.inboundMaxPerWindow,
      activeLimits.inboundMaxBuckets,
    )
  ) {
    return { status: 429, code: "rate_limited", message: "Webhook rate limit exceeded for this bridge" };
  }
  inboundInFlight.set(bridge.id, currentInFlight + 1);

  try {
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

    // Z-API binds callbacks to the configured instanceId so callbacks from another/old instance fail closed.
    if (
      bridge.provider === "zapi" &&
      event.instanceId &&
      secrets.instanceId &&
      event.instanceId !== secrets.instanceId
    ) {
      return {
        status: 403,
        code: "external_channel.instance_mismatch",
        message: "Webhook instanceId does not match the configured Z-API instance",
      };
    }

    // Re-verify live creator, channel, and agent ACLs at webhook receipt before queueing.
    const acl = await verifyBridgeAuthorizationAtUse(deps.db, bridge);
    if (!acl.ok) {
      return {
        status: 403,
        code: "external_channel.authorization_revoked",
        message: `Bridge authorization is no longer valid (${acl.reason})`,
      };
    }
    const { channel } = acl;

    const normalizedSender = normalizeExternalSender(event.senderId);
    const conversationKey = conversationKeyFor(bridge.provider, event, secrets.accountId);
    const convQueueKey = `${bridge.id}:e${bridge.destinationEpoch}:${conversationKey}`;

    const allowCheck = bridge.autoReplyEnabled
      ? checkOutboundAllowlist(bridge.provider, bridge.allowlistJson, event)
      : ({ allowed: false, reason: "auto_reply_disabled" } as const);
    const wantsAutoReply = allowCheck.allowed;
    const initialSkipReason = allowCheck.allowed ? null : allowCheck.reason;

    const untrustedSource = `external:${bridge.provider}:${bridge.id}:${normalizedSender}`;
    const signals = injectionSignals(event.senderName, event.text);
    const notice = injectionNotice("external channel", event.senderName, event.text);
    const senderDisplay = event.senderName ? `${event.senderName} (${event.senderId})` : event.senderId;
    const body = [...(notice ? [notice] : []), `${senderDisplay}: ${event.text}`].join("\n");

    const outboundIntent: ExternalChannelOutboundPayload | null = wantsAutoReply
      ? { expectedVersion: bridge.version, event }
      : null;

    // Resolve or create the isolated thread root and commit receipt + inbound message + pending intent atomically,
    // re-verifying bridge version/enabled and live ACLs under `FOR SHARE` inside the committing transaction.
    const committed = await enqueueConversationWork(convQueueKey, async () => {
      if (opts?.beforeReceiptCommit) {
        await opts.beforeReceiptCommit();
      }

      const [existingEvent] = await deps.db
        .select()
        .from(externalChannelEvents)
        .where(
          and(
            eq(externalChannelEvents.bridgeId, bridge.id),
            eq(externalChannelEvents.destinationEpoch, bridge.destinationEpoch),
            eq(externalChannelEvents.externalEventId, event.externalEventId),
          ),
        );
      if (existingEvent?.messageId) {
        return { duplicate: true as const, existingEvent };
      }

      const [existingConv] = await deps.db
        .select({
          channelId: externalChannelConversations.channelId,
          threadRootMessageId: externalChannelConversations.threadRootMessageId,
        })
        .from(externalChannelConversations)
        .where(
          and(
            eq(externalChannelConversations.bridgeId, bridge.id),
            eq(externalChannelConversations.destinationEpoch, bridge.destinationEpoch),
            eq(externalChannelConversations.externalConversationKey, conversationKey),
          ),
        );
      let parentThreadId: string | null = null;
      if (existingConv && existingConv.channelId === channel.id) {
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
          clientId: `extch:${bridge.id}:e${bridge.destinationEpoch}:${event.externalEventId}`,
          mentions: false,
          meta: {
            untrusted: untrustedSource,
            ...(parentThreadId === null ? { spawnsThread: true, isThreadRoot: true } : {}),
            externalChannel: {
              bridgeId: bridge.id,
              destinationEpoch: bridge.destinationEpoch,
              provider: bridge.provider,
              externalEventId: event.externalEventId,
              conversationId: event.conversationId,
              chatId: event.chatId,
              senderId: normalizedSender,
              senderName: event.senderName,
              ...(event.isGroup ? { isGroup: true } : {}),
              ...(signals.length > 0 ? { injectionSignals: signals } : {}),
            },
          },
          guard: async (tx) => {
            // Fence receipt commit under FOR SHARE on bridge + ACL tables so concurrent pause/delete/revocation
            // or destination/version change aborts the transaction cleanly before inserting any message or receipt.
            const [lockedBridge] = await tx
              .select()
              .from(externalChannelBridges)
              .where(
                and(
                  eq(externalChannelBridges.id, bridge.id),
                  eq(externalChannelBridges.workspaceId, bridge.workspaceId),
                ),
              )
              .for("share");
            if (!lockedBridge) {
              throw new ReceiptAuthorizationRevokedError("bridge_deleted");
            }
            if (!lockedBridge.enabled) {
              throw new ReceiptAuthorizationRevokedError("bridge_paused", true);
            }
            if (
              lockedBridge.version !== bridge.version ||
              lockedBridge.destinationEpoch !== bridge.destinationEpoch ||
              lockedBridge.channelId !== channel.id ||
              lockedBridge.agentId !== bridge.agentId
            ) {
              throw new ReceiptAuthorizationRevokedError("bridge_config_changed");
            }
            const lockedAcl = await verifyBridgeAuthorizationAtUse(tx as unknown as Db, lockedBridge, {
              lockForShare: true,
            });
            if (!lockedAcl.ok) {
              throw new ReceiptAuthorizationRevokedError(lockedAcl.reason);
            }

            const now = deps.now();
            const [inserted] = await tx
              .insert(externalChannelEvents)
              .values({
                id: newId("ece"),
                workspaceId: bridge.workspaceId,
                bridgeId: bridge.id,
                destinationEpoch: bridge.destinationEpoch,
                externalEventId: event.externalEventId,
                externalConversationKey: conversationKey,
                senderId: normalizedSender,
                outboundStatus: wantsAutoReply ? "pending" : "skipped",
                outboundError: null,
                outboundPayloadJson: outboundIntent,
                outboundClaimedAt: null,
                receivedAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing({
                target: [
                  externalChannelEvents.bridgeId,
                  externalChannelEvents.destinationEpoch,
                  externalChannelEvents.externalEventId,
                ],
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
                  eq(externalChannelEvents.destinationEpoch, bridge.destinationEpoch),
                  eq(externalChannelEvents.externalEventId, event.externalEventId),
                ),
              )
              .for("update");
            if (!existing || existing.messageId) throw new DuplicateExternalEventError();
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
                  channelId: channel.id,
                  destinationEpoch: bridge.destinationEpoch,
                  externalConversationKey: conversationKey,
                  threadRootMessageId: insertedMsg.id,
                  createdAt: now,
                  updatedAt: now,
                })
                .onConflictDoUpdate({
                  target: [
                    externalChannelConversations.bridgeId,
                    externalChannelConversations.destinationEpoch,
                    externalChannelConversations.externalConversationKey,
                  ],
                  set: { channelId: channel.id, threadRootMessageId: insertedMsg.id, updatedAt: now },
                });
            }
            if (claimedEventId) {
              await tx
                .update(externalChannelEvents)
                .set({
                  messageId: insertedMsg.id,
                  threadId: targetThreadId,
                  externalConversationKey: conversationKey,
                  outboundStatus: wantsAutoReply ? "pending" : "skipped",
                  outboundError: null,
                  outboundPayloadJson: outboundIntent,
                  outboundClaimedAt: null,
                  updatedAt: now,
                })
                .where(eq(externalChannelEvents.id, claimedEventId));
            }
          },
        });

        if (!created) {
          const [refetched] = await deps.db
            .select()
            .from(externalChannelEvents)
            .where(
              and(
                eq(externalChannelEvents.bridgeId, bridge.id),
                eq(externalChannelEvents.destinationEpoch, bridge.destinationEpoch),
                eq(externalChannelEvents.externalEventId, event.externalEventId),
              ),
            );
          return { duplicate: true as const, existingEvent: refetched ?? null };
        }
        return {
          duplicate: false as const,
          eventId: claimedEventId,
          message,
          threadId: parentThreadId ?? message.id,
        };
      } catch (err) {
        if (err instanceof ReceiptAuthorizationRevokedError) {
          return { revoked: true as const, reason: err.reason, paused: err.paused };
        }
        if (err instanceof DuplicateExternalEventError) {
          const [refetched] = await deps.db
            .select()
            .from(externalChannelEvents)
            .where(
              and(
                eq(externalChannelEvents.bridgeId, bridge.id),
                eq(externalChannelEvents.destinationEpoch, bridge.destinationEpoch),
                eq(externalChannelEvents.externalEventId, event.externalEventId),
              ),
            );
          return { duplicate: true as const, existingEvent: refetched ?? null };
        }
        throw err;
      }
    });

    if ("revoked" in committed) {
      if (committed.paused) {
        return {
          status: 409,
          code: "external_channel.paused",
          message: "This external channel bridge is paused",
        };
      }
      return {
        status: 403,
        code: "external_channel.authorization_revoked",
        message: `Bridge authorization is no longer valid (${committed.reason})`,
      };
    }

    if (committed.duplicate) {
      // Resume ONLY committed `'pending'` receipts whose claim is missing/expired (never `'sending'` or `'ambiguous'`).
      const prev = committed.existingEvent;
      if (prev && prev.outboundStatus === "pending" && prev.outboundPayloadJson && prev.messageId) {
        const reclaimed = await tryClaimPendingEvent(deps, prev.id);
        if (reclaimed) {
          schedulePendingExternalDispatch(deps, reclaimed, opts);
          return {
            status: 202,
            body: {
              ok: true,
              recovered: true,
              messageId: reclaimed.messageId ?? prev.messageId,
              threadId: reclaimed.threadId ?? undefined,
              autoReplied: true,
            },
          };
        }
      }
      return { status: 200, body: { ok: true, duplicate: true } };
    }

    const { eventId, message, threadId } = committed;

    if (!wantsAutoReply) {
      return {
        status: 200,
        body: {
          ok: true,
          messageId: message.id,
          threadId,
          autoReplied: false,
          reason: initialSkipReason ?? "auto_reply_disabled",
        },
      };
    }

    if (opts?.afterReceiptCommit) {
      await opts.afterReceiptCommit();
    }

    const claimed = await tryClaimPendingEvent(deps, eventId);
    if (!claimed) {
      // Another concurrent worker or recovery sweep already claimed this pending event.
      return {
        status: 202,
        body: { ok: true, messageId: message.id, threadId, autoReplied: true },
      };
    }

    schedulePendingExternalDispatch(deps, claimed, opts);

    return {
      status: 202,
      body: { ok: true, messageId: message.id, threadId, autoReplied: true },
    };
  } finally {
    const remaining = (inboundInFlight.get(bridge.id) ?? 1) - 1;
    if (remaining <= 0) inboundInFlight.delete(bridge.id);
    else inboundInFlight.set(bridge.id, remaining);
  }
}
