import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { injectionNotice, injectionSignals } from "@vanr/core/injection";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import {
  canAccessDeskConversation,
  emitDeskBridgeEvent,
  emitDeskConversationEvent,
  lockWorkspaceKeyShare,
  requireDeskConversationAccess,
  visibleDeskConversationsSql,
} from "../desk/access";
import { admitWebhookInboundEvent } from "../desk/admission";
import { attachDeskBridgeFilterDrift } from "../desk/catalog-projection";
import {
  applyChannelStatusEvents,
  extractProviderMessageId,
  hasChannelStatusAccountMismatch,
  parseMetaMessagingPayload,
} from "../desk/channel-events";
import {
  authorizeManualRetry,
  claimPendingDelivery,
  cleanupAbandonedDelivery,
  type DeliveryOwnership,
  type FencedDeliveryResult,
  fencedDeliveryLaunch,
  isAuthorizedClosingReply,
  recoverStaleSendingDeliveries,
  releaseDeferredDeliveryClaim,
  requeueRetryableDelivery,
  selectDuePendingDeliveryIds,
  settleOutboundDelivery,
} from "../desk/delivery";
import { updateDeskConversationWithProvenance } from "../desk/escalation";
import {
  dispatchChannelFromMeOrApiEvent,
  hasPendingFromMeReconciliationInTx,
  reconcilePendingFromMeForConversation,
  setFromMeSendingLeaseMs,
} from "../desk/from-me";
import { notifyDeskDeliveryFailed, notifyDeskEffectBlocked } from "../desk/notify";
import { nudgeDeskBridgeTurns, nudgeDeskTurnWorker } from "../desk/turn-worker";
import { reconcileDeskTurnsOnBridgeUpdateInTx, registerDefaultDeskTurnHooks } from "../desk/turns";
import { badRequest, conflict, HttpError, notFound } from "../http";
import { log } from "../logger";
import {
  type PluginInboundEvent,
  requireActiveDeskPlugin,
  runPluginDeskInbound,
  runPluginDeskOutbound,
} from "../plugins/desk-adapter";
import { openPluginSecretValues } from "../plugins/secrets";
import { sectorStopped } from "../sectors";
import {
  checkOpenDailyContactCap,
  evaluateAudienceGate,
  MAX_ALLOWLIST_ENTRIES,
  MAX_BLOCKLIST_ENTRIES,
  normAudienceList,
  normAudienceSender,
  resetDeskAudienceLimitersForTest,
  shouldPauseOnHumanReply,
} from "./desk-audience";
import {
  autoReplyOn,
  cancelDeskBridgeTurns,
  cancelDeskConversationTurns,
  type DeskTurnHooks,
  deskDebounceMs,
  resolveDeskBinding,
} from "./desk-compiler";
import { runDeskDraft } from "./desk-draft";
import {
  activeImapConn,
  normalizeEmailAuthServId,
  pollDeskEmailBridgesInternal,
  requireActiveImapConn,
  resetDeskEmailPollState,
  sendDeskEmailMessage,
  testDeskEmailBridge,
} from "./desk-email";
import {
  checkWritableDeskBridge,
  saveAuthorizedDeskNote,
  saveHumanOutboundDeskMessage,
} from "./desk-inbound-admit";
import {
  ingestDeskMessageMedia,
  readDeskAttachmentBlob,
  scheduleDeskMediaIngest,
} from "./desk-inbound-media";
import {
  attachmentSummary,
  buildProviderSendRequests,
  type InboundParse,
  type OutboundRequest,
  parseWhatsAppPayload,
  rec,
  safeHttpUrl,
  validateAttachmentUrl,
} from "./desk-media";
import type { MailAccountRow } from "./mail";
import { checkServerUrl, netPolicy, preparePinnedRequest, type Resolver } from "./net";
import { outsideText } from "./outside-text";

const {
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  members,
  pluginInstallations,
  sectors,
  users,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type DeliveryPayload = NonNullable<MsgRow["deliveryPayloadJson"]>;
type BridgePatch = Partial<typeof bridges.$inferInsert>;
type Secrets = { apiToken: string; webhookSecret: string; verifyToken?: string; clientToken?: string };
type RuntimeOpts = {
  fetch?: typeof fetch;
  resolve?: Resolver;
  expectedFilterHashes?: Readonly<Record<string, string>>;
};
export interface DeskWebhookHeaders {
  hubSignature256?: string | null;
  uazapiSecret?: string | null;
  zapiSecret?: string | null;
  webhookSecret?: string | null;
  authorization?: string | null;
  pathToken?: string | null;
  clientKey?: string | null;
  unauthAdmitted?: boolean;
}

export { MAX_ALLOWLIST_ENTRIES, MAX_BLOCKLIST_ENTRIES };
export const MAX_DESK_WEBHOOK_BODY = 256 * 1024;
const MAX_RESP_BYTES = 16 * 1024;
const OUT_TIMEOUT = 15_000;
const WIN_MS = 60_000;
const MAX_BUCKETS = 2048;
const META_FB_URL = "https://graph.facebook.com/v21.0";
const META_IG_URL = "https://graph.instagram.com/v21.0";
const defaultMetaUrl = (p: T.DeskProvider) =>
  p === "instagram_meta" ? META_IG_URL : META.has(p) ? META_FB_URL : "";
const PLAT_PROVS: Record<T.DeskPlatform, readonly T.DeskProvider[]> = {
  whatsapp: ["uazapi", "zapi", "whatsapp_cloud"],
  instagram: ["instagram_meta"],
  facebook: ["messenger_meta"],
  email: ["email_imap"],
  plugin: ["plugin_adapter"],
};
const META = new Set<T.DeskProvider>(["whatsapp_cloud", "instagram_meta", "messenger_meta"]);
const DEF_LIM = {
  unauthMax: 120,
  inMax: 60,
  inConc: 8,
  outMax: 30,
  maxAttempts: 3,
  outboundRetryDelayMs: 250,
  outboundClaimLeaseMs: 60_000,
  mailPollMs: 60_000,
  mailMaxPerPoll: 10,
};

let lim = { ...DEF_LIM };
let rTick = 0;
const rates = {
  u: new Map<string, number[]>(),
  i: new Map<string, number[]>(),
  o: new Map<string, number[]>(),
};
const inFlight = new Map<string, number>();
const queues = new Map<string, Promise<void>>();
const claims = new Set<string>();
const aborts = new Map<string, Set<AbortController>>();
const sealers = new Map<string, Sealer>();

export function configureDeskLimitsForTest(patch?: Partial<typeof DEF_LIM>): void {
  lim = patch ? { ...DEF_LIM, ...patch } : { ...DEF_LIM };
  setFromMeSendingLeaseMs(lim.outboundClaimLeaseMs);
  for (const m of [rates.u, rates.i, rates.o, inFlight]) m.clear();
  resetDeskEmailPollState();
  resetDeskAudienceLimitersForTest();
  rTick = 0;
}

const normIp = (v?: string | null) =>
  (v?.trim() ?? "")
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/i, "")
    .toLowerCase();

export function resolveVerifiedClientAddress(
  peer: string | null | undefined,
  h: { xForwardedFor?: string | null; xRealIp?: string | null },
  proxies: readonly string[],
): string {
  const ip = normIp(peer);
  if (ip && proxies.length) {
    const trusted = new Set(proxies.map(normIp).filter(Boolean));
    if (trusted.has(ip)) {
      const hops = h.xForwardedFor?.split(",").map(normIp).filter(Boolean) ?? [];
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = hops[i];
        if (hop && !trusted.has(hop)) return hop;
      }
      return hops[0] || normIp(h.xRealIp) || ip;
    }
  }
  return ip || "unknown";
}

function hitRate(map: Map<string, number[]>, key: string, nowMs: number, max: number): boolean {
  const cut = nowMs - WIN_MS;
  rTick = (rTick + 1) & 0x3f;
  if (rTick === 0 || map.size >= MAX_BUCKETS) {
    for (const [k, ts] of map) if ((ts.at(-1) ?? 0) <= cut) map.delete(k);
  }
  const cur = map.get(key);
  if (!cur && map.size >= MAX_BUCKETS) {
    const old = map.keys().next().value;
    if (old !== undefined) map.delete(old);
  }
  const list = (cur ?? []).filter((t) => t > cut);
  const ok = list.length < max;
  if (ok) list.push(nowMs);
  map.delete(key);
  map.set(key, list);
  return ok;
}

export const admitUnauthenticatedWebhook = (deps: AppDeps, clientKey: string) =>
  hitRate(rates.u, normIp(clientKey) || "unknown", deps.now().getTime(), lim.unauthMax)
    ? ({ ok: true } as const)
    : ({ ok: false, status: 429, code: "rate_limited", message: "Too many webhook requests" } as const);

function enqueue<R>(key: string, fn: () => Promise<R>): Promise<R> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const drop = () => {
    if (queues.get(key) === tail) queues.delete(key);
  };
  const tail = next.then(drop, drop);
  queues.set(key, tail);
  return next;
}

const abortReason = (err: unknown, sig?: AbortSignal) =>
  typeof sig?.reason === "string" ? sig.reason : typeof err === "string" ? err : "bridge_revoked";

function trackAbort(bridgeId: string) {
  const controller = new AbortController();
  const set = aborts.get(bridgeId) ?? new Set<AbortController>();
  set.add(controller);
  aborts.set(bridgeId, set);
  return {
    controller,
    release: () => {
      set.delete(controller);
      if (!set.size) aborts.delete(bridgeId);
    },
  };
}

function abortBridge(bridgeId: string, reason: string) {
  for (const c of [...(aborts.get(bridgeId) ?? [])]) if (!c.signal.aborted) c.abort(reason);
}

function sleepAbortable(ms: number, sig: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (sig.aborted) return Promise.reject(sig.reason ?? "bridge_revoked");
  return new Promise((res, rej) => {
    const onAbort = () => {
      clearTimeout(t);
      rej(sig.reason ?? "bridge_revoked");
    };
    const t = setTimeout(() => {
      sig.removeEventListener("abort", onAbort);
      res();
    }, ms);
    sig.addEventListener("abort", onAbort, { once: true });
  });
}

function sealerOf(deps: AppDeps): Sealer {
  let s = sealers.get(deps.config.authSecret);
  if (!s) {
    s = createSealer(deps.config.authSecret, "desk-bridges");
    sealers.set(deps.config.authSecret, s);
  }
  return s;
}

const sha256Hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
const genSec = (p: string) => `${p}_${randomBytes(24).toString("base64url")}`;
const sealSec = (d: AppDeps, s: Secrets) => sealerOf(d).seal(JSON.stringify(s));
const openSec = (d: AppDeps, sealed: string): Secrets => JSON.parse(sealerOf(d).open(sealed)) as Secrets;
const secVals = (s: Secrets) =>
  [s.apiToken, s.webhookSecret, s.verifyToken ?? "", s.clientToken ?? ""].filter(Boolean);
const hashEq = (v: string, hex: string) =>
  Boolean(v) &&
  /^[0-9a-f]{64}$/i.test(hex) &&
  timingSafeEqual(createHash("sha256").update(v, "utf8").digest(), Buffer.from(hex, "hex"));
const hexEq = (a: string, b: string) => {
  const c = a
    .trim()
    .toLowerCase()
    .replace(/^sha256=/, "");
  return (
    /^[0-9a-f]{64}$/.test(c) &&
    /^[0-9a-f]{64}$/.test(b) &&
    timingSafeEqual(Buffer.from(c, "hex"), Buffer.from(b, "hex"))
  );
};

const MIN_PLUGIN_BRIDGE_TOKEN_LEN = 6;
const hookUrl = (d: AppDeps, id: string) =>
  `${d.config.publicUrl.replace(/\/+$/, "")}/api/v1/webhooks/bridges/${id}`;
const tokenHookUrl = (d: AppDeps, p: T.DeskProvider, id: string, sec: string) =>
  META.has(p) || p === "email_imap" ? null : `${hookUrl(d, id)}/${encodeURIComponent(sec)}`;
export const redactDeskWebhookPath = (path: string) =>
  path.replace(/^(\/api\/v1\/webhooks\/bridges\/[^/]+)\/[^/]+/, "$1/[redacted]");
const byBridge = (wsId: string, id: string) => and(eq(bridges.id, id), eq(bridges.workspaceId, wsId));
const byConv = (wsId: string, id: string) => and(eq(convs.id, id), eq(convs.workspaceId, wsId));
const rej = <S extends number>(status: S, code: string, message: string) => ({ status, code, message });

function assertProvider(platform: T.DeskPlatform, provider: T.DeskProvider) {
  if (!PLAT_PROVS[platform]?.includes(provider))
    throw badRequest(`Invalid provider for ${platform}`, { field: "provider" });
}

async function validateUrl(deps: AppDeps, provider: T.DeskProvider, rawUrl: string, opts?: RuntimeOpts) {
  const p = netPolicy(deps.config.integrations);
  const url = await checkServerUrl(rawUrl, p.allowPrivate, opts?.resolve ?? p.resolve, p.allowPlaintext);
  if (url.search) throw badRequest("Remove query parameters from baseUrl", { field: "baseUrl" });
  if (
    /\/token\/[^/]+/i.test(url.pathname) ||
    (provider === "zapi" && /\/instances\/[^/]+/i.test(url.pathname))
  )
    throw badRequest("Do not embed instance or token segments in baseUrl", { field: "baseUrl" });
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function readStreamBytes(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  throwOnOverflow: boolean,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const rem = limit - size;
      if (value.byteLength > rem) {
        if (throwOnOverflow)
          throw new HttpError(413, "payload_too_large", "The request body is too large", {
            limitBytes: limit,
          });
        if (rem > 0) chunks.push(value.subarray(0, rem));
        size = limit;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

const readCapped = async (res: Response) =>
  Buffer.from(await readStreamBytes(res.body, MAX_RESP_BYTES, false)).toString("utf8");

type FencedResult<R = Response> = FencedDeliveryResult<R>;

async function sendReq(
  deps: AppDeps,
  url: string,
  init: RequestInit,
  opts?: RuntimeOpts,
  runFenced?: (launch: () => Promise<Response>) => Promise<FencedResult<Response>>,
  onLaunch?: () => void,
): Promise<FencedResult<Response>> {
  const p = { ...netPolicy(deps.config.integrations), ...(opts?.resolve ? { resolve: opts.resolve } : {}) };
  const prep = await preparePinnedRequest(opts?.fetch ?? deps.fetchExternal, url, init, p);
  const launch = async () => {
    if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
    onLaunch?.();
    return prep.send();
  };
  const out = runFenced ? await runFenced(launch) : ({ kind: "response", res: await launch() } as const);
  if (out.kind !== "response") return out;
  if (out.res.status >= 300 && out.res.status < 400) {
    const loc = out.res.headers.get("location");
    out.res.body?.cancel().catch(() => {});
    if (loc) await checkServerUrl(new URL(loc, url).toString(), p.allowPrivate, p.resolve, p.allowPlaintext);
    throw new HttpError(400, "redirect_blocked", "Redirects are not allowed on bridge API requests");
  }
  return out;
}

export function toDeskBridge(deps: AppDeps, row: BridgeRow, sec?: Secrets): T.DeskBridge {
  const s = sec ?? openSec(deps, row.sealedSecrets);
  const {
    workspaceId: _w,
    sealedSecrets: _s,
    webhookSecretHash: wh,
    verifyTokenHash: vh,
    allowlistJson: allowlist,
    blocklistJson: blocklist,
    mailCursorJson: _m,
    createdBy: _c,
    createdAt,
    updatedAt,
    ...rest
  } = row;
  return {
    ...rest,
    allowlist,
    blocklist,
    webhookUrl: row.provider === "email_imap" ? "" : hookUrl(deps, row.id),
    webhookSecretConfigured: Boolean(wh),
    verifyTokenConfigured: Boolean(vh),
    apiTokenConfigured: Boolean(s.apiToken),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

export function toDeskConversation(row: ConvRow): T.DeskConversation {
  const {
    workspaceId: _w,
    inboundSeq: _is,
    bindingRevision: _br,
    automationGeneration: _ag,
    pauseSlaNotifiedAt: _psn,
    pausedAt,
    pauseExpiresAt,
    pauseSlaAt,
    lastMessageAt,
    createdAt,
    updatedAt,
    ...rest
  } = row;
  return {
    ...rest,
    pausedAt: pausedAt?.toISOString() ?? null,
    pauseExpiresAt: pauseExpiresAt?.toISOString() ?? null,
    pauseSlaAt: pauseSlaAt?.toISOString() ?? null,
    lastMessageAt: lastMessageAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

export function toDeskMessage(row: MsgRow): T.DeskMessage {
  const {
    workspaceId: _w,
    inboundSeq: _is,
    admissionStatus: _as,
    attachmentsJson: attachments,
    untrustedMetaJson: untrustedMeta,
    deliveryAttempt: _da,
    deliveryClaimToken: _ct,
    deliveryAttemptsJson: _aj,
    deliveryPayloadJson: _p,
    deliveryClaimedAt: _c,
    authorizedByUserId: _au,
    createdAt,
    updatedAt,
    ...rest
  } = row;
  return {
    ...rest,
    attachments: attachments.map(({ storedBlobToken: _t, ...a }) => a),
    untrustedMeta,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

async function creatorRevoked(db: Db, b: BridgeRow, lock: boolean) {
  if (!b.createdBy) return "creator_missing";
  const q = db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, b.workspaceId), eq(members.userId, b.createdBy)))
    .limit(1);
  const creator = (lock ? await q.for("share") : await q)[0];
  return creator && can(creator.role, "configure") ? null : "creator_unauthorized";
}

function nextSecret(
  sup: string | undefined,
  curHash: string | null,
  diff: boolean,
  field: string,
  pfx: string | null,
) {
  const trimmed = sup?.trim() ?? "";
  if (!trimmed && !pfx)
    throw badRequest(
      diff
        ? `Changing destination requires a new provider-issued ${field}`
        : `Provider-issued ${field} is required`,
      { field },
    );
  const val = trimmed || genSec(pfx as string);
  if (val.length < 16) throw badRequest(`${field} must be at least 16 characters`, { field });
  if (diff && curHash && hashEq(val, curHash))
    throw badRequest(`Changing destination requires a different ${field}`, { field });
  return val;
}

export async function deskBridgeById(db: Db, wsId: string, id: string): Promise<BridgeRow> {
  const [row] = await db.select().from(bridges).where(byBridge(wsId, id));
  if (!row) throw notFound("Bridge not found");
  return row;
}

export async function listDeskBridges(deps: AppDeps, wsId: string): Promise<T.DeskBridge[]> {
  const rows = await deps.db
    .select()
    .from(bridges)
    .where(eq(bridges.workspaceId, wsId))
    .orderBy(desc(bridges.createdAt));
  return attachDeskBridgeFilterDrift(
    deps.db,
    wsId,
    rows.map((r) => toDeskBridge(deps, r)),
  );
}

function providerTestSpec(b: Pick<BridgeRow, "provider" | "baseUrl" | "accountRef">, s: Secrets) {
  const base = (b.baseUrl ?? "").replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json" };
  if (b.provider === "whatsapp_cloud") {
    headers.authorization = `Bearer ${s.apiToken}`;
    return {
      url: `${base}/${encodeURIComponent(b.accountRef ?? "")}?fields=id,display_phone_number`,
      headers,
    };
  }
  if (b.provider === "messenger_meta" || b.provider === "instagram_meta") {
    headers.authorization = `Bearer ${s.apiToken}`;
    const ref = encodeURIComponent(b.accountRef ?? "");
    const fields = b.provider === "messenger_meta" ? "id,name" : "id,username";
    return { url: `${base}/${ref}?fields=${fields}`, headers };
  }
  if (b.provider === "uazapi") {
    headers.token = s.apiToken;
    return { url: `${base}/instance/status`, headers };
  }
  if (!b.accountRef || !s.apiToken) throw badRequest("Z-API bridge is missing accountRef or apiToken");
  const z = `${base}/instances/${encodeURIComponent(b.accountRef)}/token/${encodeURIComponent(s.apiToken)}`;
  headers["client-token"] = s.clientToken || s.apiToken;
  return { url: `${z}/status`, headers };
}

export async function createDeskBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  input: T.CreateDeskBridgeInput,
  opts?: RuntimeOpts,
): Promise<T.DeskBridgeCreated> {
  assertProvider(input.platform, input.provider);
  const isEmail = input.provider === "email_imap";
  const isPlugin = input.provider === "plugin_adapter";
  let baseUrl: string | null = null;
  let accountRef = input.accountRef?.trim() || null;
  let webhookSecret = "";
  let verifyToken: string | null = null;
  let secrets: Secrets;
  if (isEmail) {
    accountRef = normalizeEmailAuthServId(input.accountRef);
    secrets = { apiToken: "", webhookSecret: "" };
  } else if (isPlugin) {
    if (input.mailConnectionId)
      throw badRequest("mailConnectionId is only supported for email_imap", { field: "mailConnectionId" });
    if (input.clientToken?.trim())
      throw badRequest("clientToken is not supported for plugin_adapter", { field: "clientToken" });
    const apiToken = input.apiToken?.trim() ?? "";
    if (apiToken && apiToken.length < MIN_PLUGIN_BRIDGE_TOKEN_LEN) {
      throw badRequest(`API token must be at least ${MIN_PLUGIN_BRIDGE_TOKEN_LEN} characters`, {
        field: "apiToken",
      });
    }
    const rawUrl = input.baseUrl?.trim();
    if (rawUrl) baseUrl = await validateUrl(deps, input.provider, rawUrl, opts);
    webhookSecret = nextSecret(input.webhookSecret, null, false, "webhookSecret", "whsec");
    secrets = {
      apiToken,
      webhookSecret,
    };
  } else {
    if (input.mailConnectionId)
      throw badRequest("mailConnectionId is only supported for email_imap", { field: "mailConnectionId" });
    if (input.pluginInstallationId)
      throw badRequest("pluginInstallationId is only supported for plugin_adapter", {
        field: "pluginInstallationId",
      });
    const rawUrl = input.baseUrl?.trim() || defaultMetaUrl(input.provider);
    if (!rawUrl) throw badRequest("Base URL is required", { field: "baseUrl" });
    baseUrl = await validateUrl(deps, input.provider, rawUrl, opts);
    if ((input.provider === "zapi" || META.has(input.provider)) && !accountRef)
      throw badRequest("accountRef is required", { field: "accountRef" });
    const apiToken = input.apiToken?.trim() ?? "";
    if (!apiToken) throw badRequest("API token is required", { field: "apiToken" });
    webhookSecret = nextSecret(
      input.webhookSecret,
      null,
      false,
      "webhookSecret",
      META.has(input.provider) ? null : "whsec",
    );
    verifyToken = META.has(input.provider)
      ? nextSecret(input.verifyToken, null, false, "verifyToken", "whver")
      : null;
    secrets = {
      apiToken,
      webhookSecret,
      ...(verifyToken ? { verifyToken } : {}),
      ...(input.clientToken?.trim() ? { clientToken: input.clientToken.trim() } : {}),
    };
  }
  const now = deps.now();
  const row = await deps.db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await lockWorkspaceKeyShare(txDb, me.workspaceId);
    let mailConnectionId: string | null = null;
    let pluginInstallationId: string | null = null;
    if (isEmail) {
      mailConnectionId = (await requireActiveImapConn(txDb, me.workspaceId, input.mailConnectionId)).id;
    } else if (isPlugin) {
      const pluginRow = await requireActiveDeskPlugin(txDb, me.workspaceId, input.pluginInstallationId, {
        lock: "share",
      });
      pluginInstallationId = pluginRow.id;
      if (baseUrl && !secrets.apiToken && pluginRow.sealedSecrets !== null) {
        throw badRequest(
          "A bridge apiToken is required when setting a custom baseUrl on a plugin with configured secrets",
          { field: "apiToken" },
        );
      }
    }
    const binding = await resolveDeskBinding(txDb, me.workspaceId, null, input, now);
    const [created] = await tx
      .insert(bridges)
      .values({
        id: newId("ebr"),
        workspaceId: me.workspaceId,
        platform: input.platform,
        provider: input.provider,
        label: input.label.trim(),
        mailConnectionId,
        pluginInstallationId,
        baseUrl,
        accountRef,
        sealedSecrets: sealSec(deps, secrets),
        webhookSecretHash: webhookSecret ? sha256Hex(webhookSecret) : "",
        verifyTokenHash: verifyToken ? sha256Hex(verifyToken) : null,
        autoReplyEnabled: input.autoReplyEnabled ?? false,
        audienceMode: input.audienceMode ?? "allowlist",
        allowlistJson: normAudienceList(input.allowlist, isPlugin),
        blocklistJson: normAudienceList(input.blocklist, isPlugin),
        enabled: input.enabled ?? true,
        ...binding,
        createdBy: me.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new Error("Failed to create bridge");
    return created;
  });
  await emitDeskBridgeEvent(deps, me.workspaceId, row.id);
  const rawBridge = toDeskBridge(deps, row, secrets);
  const [bridge] = await attachDeskBridgeFilterDrift(deps.db, me.workspaceId, [rawBridge]);
  return {
    bridge: bridge ?? rawBridge,
    webhookSecret,
    verifyToken,
    tokenizedWebhookUrl: tokenHookUrl(deps, row.provider, row.id, webhookSecret),
  };
}

export async function updateDeskBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  input: T.UpdateDeskBridgeInput,
  opts?: RuntimeOpts,
): Promise<T.DeskBridgeUpdated> {
  const pre = await deskBridgeById(deps.db, me.workspaceId, bridgeId);
  const urlCand =
    pre.provider !== "email_imap" && input.baseUrl
      ? await validateUrl(deps, pre.provider, input.baseUrl, opts)
      : input.baseUrl;
  const res = await deps.db.transaction(async (tx) => {
    const [curRow] = await tx.select().from(bridges).where(byBridge(me.workspaceId, bridgeId)).for("update");
    if (!curRow) throw notFound("Bridge not found");
    if (input.expectedVersion !== undefined && curRow.version !== input.expectedVersion)
      throw conflict("version.stale", "Someone else changed this bridge since you read it");
    const isEmail = curRow.provider === "email_imap";
    const isPlugin = curRow.provider === "plugin_adapter";
    const traffic =
      input.enabled === true ||
      input.autoReplyEnabled === true ||
      [
        "baseUrl",
        "accountRef",
        "mailConnectionId",
        "pluginInstallationId",
        "apiToken",
        "clientToken",
        "webhookSecret",
        "verifyToken",
        "audienceMode",
        "allowlist",
        "blocklist",
        "sectorId",
        "intakeProcessId",
        "outboundPersona",
        "deskConfig",
      ].some((k) => input[k as keyof T.UpdateDeskBridgeInput] !== undefined);
    const cur = openSec(deps, curRow.sealedSecrets);
    const nextUrl = isEmail ? null : urlCand !== undefined ? urlCand : curRow.baseUrl;
    const nextRef =
      input.accountRef !== undefined
        ? isEmail
          ? normalizeEmailAuthServId(input.accountRef)
          : input.accountRef?.trim() || null
        : curRow.accountRef;
    const nextMail =
      input.mailConnectionId !== undefined ? input.mailConnectionId?.trim() || null : curRow.mailConnectionId;
    const nextPlugin =
      input.pluginInstallationId !== undefined
        ? input.pluginInstallationId?.trim() || null
        : curRow.pluginInstallationId;
    const nextTok = input.apiToken !== undefined ? input.apiToken.trim() : cur.apiToken;
    if (isEmail) {
      if (input.mailConnectionId !== undefined || input.enabled === true || input.autoReplyEnabled === true)
        await requireActiveImapConn(tx as unknown as Db, me.workspaceId, nextMail);
      if (input.pluginInstallationId)
        throw badRequest("pluginInstallationId is only supported for plugin_adapter", {
          field: "pluginInstallationId",
        });
    } else if (isPlugin) {
      if (input.mailConnectionId)
        throw badRequest("mailConnectionId is only supported for email_imap", { field: "mailConnectionId" });
      if (input.clientToken?.trim())
        throw badRequest("clientToken is not supported for plugin_adapter", { field: "clientToken" });
      if (input.apiToken !== undefined && nextTok && nextTok.length < MIN_PLUGIN_BRIDGE_TOKEN_LEN) {
        throw badRequest(`API token must be at least ${MIN_PLUGIN_BRIDGE_TOKEN_LEN} characters`, {
          field: "apiToken",
        });
      }
      if (
        input.pluginInstallationId !== undefined ||
        input.enabled === true ||
        input.autoReplyEnabled === true
      ) {
        await requireActiveDeskPlugin(tx as unknown as Db, me.workspaceId, nextPlugin, { lock: "share" });
      }
    } else {
      if (input.mailConnectionId)
        throw badRequest("mailConnectionId is only supported for email_imap", { field: "mailConnectionId" });
      if (input.pluginInstallationId)
        throw badRequest("pluginInstallationId is only supported for plugin_adapter", {
          field: "pluginInstallationId",
        });
      if (input.apiToken !== undefined && !nextTok)
        throw badRequest("API token cannot be empty", { field: "apiToken" });
      if ((curRow.provider === "zapi" || META.has(curRow.provider)) && !nextRef)
        throw badRequest("accountRef cannot be cleared", { field: "accountRef" });
      if (!nextUrl) throw badRequest("baseUrl cannot be cleared", { field: "baseUrl" });
    }

    const curTokHash = sha256Hex(cur.apiToken);
    const destChanged = isEmail
      ? nextMail !== curRow.mailConnectionId
      : isPlugin
        ? nextPlugin !== curRow.pluginInstallationId ||
          nextUrl !== curRow.baseUrl ||
          nextRef !== curRow.accountRef
        : nextUrl !== curRow.baseUrl ||
          nextRef !== curRow.accountRef ||
          (curRow.provider === "uazapi" && input.apiToken !== undefined && !hashEq(nextTok, curTokHash));
    if (destChanged && !isEmail) {
      if (isPlugin) {
        if (cur.clientToken && input.clientToken === undefined) {
          throw badRequest("Update or clear clientToken on destination switch", { field: "clientToken" });
        }
        const pluginIds = [
          ...new Set([curRow.pluginInstallationId, nextPlugin].filter((id): id is string => Boolean(id))),
        ].sort();
        let hasPluginFallback = false;
        const pluginSecretValues: string[] = [];
        if (pluginIds.length > 0) {
          const pluginRows = await tx
            .select({ id: pluginInstallations.id, sealedSecrets: pluginInstallations.sealedSecrets })
            .from(pluginInstallations)
            .where(
              and(
                eq(pluginInstallations.workspaceId, me.workspaceId),
                inArray(pluginInstallations.id, pluginIds),
              ),
            )
            .for("share");
          hasPluginFallback = pluginRows.some((r) => r.sealedSecrets !== null);
          for (const row of pluginRows) {
            if (!row.sealedSecrets) continue;
            try {
              pluginSecretValues.push(...openPluginSecretValues(deps, row.sealedSecrets));
            } catch {
              throw new HttpError(
                409,
                "desk.plugin_secrets_unreadable",
                "Stored plugin secrets cannot be verified",
              );
            }
          }
        }
        const mustReplaceApiToken = Boolean(cur.apiToken) || hasPluginFallback;
        if (mustReplaceApiToken && (input.apiToken === undefined || !nextTok)) {
          throw badRequest("Changing destination requires a new, different API token", { field: "apiToken" });
        }
        if (input.apiToken !== undefined && nextTok && cur.apiToken && hashEq(nextTok, curTokHash)) {
          throw badRequest("Changing destination requires a new, different API token", { field: "apiToken" });
        }
        if (
          input.apiToken !== undefined &&
          nextTok &&
          pluginSecretValues.some((s) => hashEq(nextTok, sha256Hex(s)))
        ) {
          throw badRequest("Changing destination requires a new, different API token", { field: "apiToken" });
        }
      } else {
        if (input.apiToken === undefined || !nextTok || hashEq(nextTok, curTokHash))
          throw badRequest("Changing destination requires a new, different API token", { field: "apiToken" });
        if (cur.clientToken && input.clientToken === undefined)
          throw badRequest("Update or clear clientToken on destination switch", { field: "clientToken" });
      }
    }

    const nextSec: Secrets = { ...cur };
    const patch: BridgePatch = { version: curRow.version + 1, updatedAt: deps.now() };
    const set = <K extends keyof BridgePatch>(k: K, v: BridgePatch[K] | undefined) => {
      if (v !== undefined) patch[k] = v;
    };
    set("label", input.label?.trim());
    set("baseUrl", !isEmail && input.baseUrl !== undefined ? nextUrl : undefined);
    set("accountRef", input.accountRef !== undefined ? nextRef : undefined);
    set("mailConnectionId", isEmail && input.mailConnectionId !== undefined ? nextMail : undefined);
    set(
      "pluginInstallationId",
      isPlugin && input.pluginInstallationId !== undefined ? nextPlugin : undefined,
    );
    set("audienceMode", input.audienceMode);
    set(
      "allowlistJson",
      input.allowlist !== undefined ? normAudienceList(input.allowlist, isPlugin) : undefined,
    );
    set(
      "blocklistJson",
      input.blocklist !== undefined ? normAudienceList(input.blocklist, isPlugin) : undefined,
    );
    set("autoReplyEnabled", input.autoReplyEnabled);
    set("enabled", input.enabled);
    Object.assign(
      patch,
      await resolveDeskBinding(
        tx as unknown as Db,
        me.workspaceId,
        curRow,
        input,
        deps.now(),
        opts?.expectedFilterHashes,
      ),
    );
    if (destChanged) {
      patch.destinationEpoch = curRow.destinationEpoch + 1;
      if (isEmail) patch.mailCursorJson = null;
    }
    if (traffic) patch.createdBy = me.userId;

    let dirty = false;
    let rotWh: string | undefined;
    let rotVer: string | null | undefined;
    if (!isEmail && (input.apiToken !== undefined || (isPlugin && destChanged))) {
      nextSec.apiToken = isPlugin && destChanged && input.apiToken === undefined ? "" : nextTok;
      dirty = true;
    }
    if (!isEmail && (input.clientToken !== undefined || (isPlugin && destChanged && cur.clientToken))) {
      if (input.clientToken?.trim()) nextSec.clientToken = input.clientToken.trim();
      else delete nextSec.clientToken;
      dirty = true;
    }
    if (!isEmail && (input.webhookSecret !== undefined || destChanged)) {
      const val = nextSecret(
        input.webhookSecret,
        curRow.webhookSecretHash,
        destChanged,
        "webhookSecret",
        META.has(curRow.provider) ? null : "whsec",
      );
      nextSec.webhookSecret = val;
      patch.webhookSecretHash = sha256Hex(val);
      if (destChanged) rotWh = val;
      dirty = true;
    }
    if (META.has(curRow.provider) && (input.verifyToken !== undefined || destChanged)) {
      const val = nextSecret(input.verifyToken, curRow.verifyTokenHash, destChanged, "verifyToken", "whver");
      nextSec.verifyToken = val;
      patch.verifyTokenHash = sha256Hex(val);
      if (destChanged) rotVer = val;
      dirty = true;
    }
    if (dirty) patch.sealedSecrets = sealSec(deps, nextSec);
    const [updated] = await tx
      .update(bridges)
      .set(patch)
      .where(byBridge(me.workspaceId, curRow.id))
      .returning();
    if (!updated) throw notFound("Bridge not found");
    const extra = rotWh
      ? {
          webhookSecret: rotWh,
          verifyToken: rotVer ?? null,
          tokenizedWebhookUrl: tokenHookUrl(deps, updated.provider, updated.id, rotWh),
        }
      : {};
    const reason =
      input.enabled === false
        ? "bridge_paused"
        : input.autoReplyEnabled === false
          ? "auto_reply_disabled"
          : "bridge_config_changed";
    const reconciled = await reconcileDeskTurnsOnBridgeUpdateInTx(
      tx as unknown as Db,
      curRow,
      updated,
      reason,
    );
    return {
      response: { bridge: toDeskBridge(deps, updated, nextSec), ...extra },
      reason,
      destChanged,
      nextSectorId: updated.sectorId,
      replanned: reconciled.replanned,
    };
  });
  if (pre.provider === "email_imap" && res.destChanged) resetDeskEmailPollState(bridgeId);
  abortBridge(bridgeId, res.reason);
  cancelDeskBridgeTurns(deps, bridgeId, res.reason);
  if (res.replanned > 0) nudgeDeskBridgeTurns(deps);
  await emitDeskBridgeEvent(deps, me.workspaceId, bridgeId);
  const [hydrated] = await attachDeskBridgeFilterDrift(deps.db, me.workspaceId, [res.response.bridge]);
  return { ...res.response, bridge: hydrated ?? res.response.bridge };
}

export async function rotateDeskBridgeSecret(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  input?: { webhookSecret?: string; verifyToken?: string },
): Promise<T.DeskBridgeSecretRotated> {
  const pre = await deskBridgeById(deps.db, me.workspaceId, bridgeId);
  if (pre.provider === "email_imap") throw badRequest("Email bridges do not use webhook secrets");
  if (META.has(pre.provider)) {
    const webhookSecret =
      input?.webhookSecret !== undefined
        ? nextSecret(input.webhookSecret, null, false, "webhookSecret", null)
        : "";
    const verifyToken = nextSecret(input?.verifyToken, null, false, "verifyToken", "whver");
    const { bridge } = await updateDeskBridge(deps, me, bridgeId, {
      ...(webhookSecret ? { webhookSecret } : {}),
      verifyToken,
    });
    return { bridge, webhookSecret, verifyToken, tokenizedWebhookUrl: null };
  }
  const webhookSecret = nextSecret(input?.webhookSecret, null, false, "webhookSecret", "whsec");
  const { bridge } = await updateDeskBridge(deps, me, bridgeId, { webhookSecret });
  return {
    bridge,
    webhookSecret,
    verifyToken: null,
    tokenizedWebhookUrl: tokenHookUrl(deps, bridge.provider, bridge.id, webhookSecret),
  };
}

export async function deleteDeskBridge(deps: AppDeps, me: WorkspaceMember, bridgeId: string): Promise<void> {
  const [row] = await deps.db.delete(bridges).where(byBridge(me.workspaceId, bridgeId)).returning();
  if (!row) throw notFound("Bridge not found");
  abortBridge(row.id, "bridge_deleted");
  cancelDeskBridgeTurns(deps, row.id, "bridge_deleted");
  resetDeskEmailPollState(row.id);
  rates.i.delete(row.id);
  rates.o.delete(row.id);
  await emitDeskBridgeEvent(deps, me.workspaceId, row.id, { deletedSectorId: row.sectorId });
}

export async function testDeskBridge(
  deps: AppDeps,
  me: WorkspaceMember,
  bridgeId: string,
  opts?: RuntimeOpts,
): Promise<T.DeskBridgeTestResult> {
  const row = await deskBridgeById(deps.db, me.workspaceId, bridgeId);
  assertProvider(row.platform, row.provider);
  if (row.provider === "email_imap") return testDeskEmailBridge(deps, me.workspaceId, row);
  if (row.provider === "plugin_adapter") {
    try {
      await requireActiveDeskPlugin(deps.db, me.workspaceId, row.pluginInstallationId);
      return { ok: true, status: 200, message: "Plugin adapter verified" };
    } catch (err) {
      return { ok: false, status: null, message: err instanceof Error ? err.message : "Plugin unavailable" };
    }
  }
  const sec = openSec(deps, row.sealedSecrets);
  const red = secVals(sec);
  const { url, headers } = providerTestSpec(row, sec);
  try {
    const out = await sendReq(
      deps,
      url,
      { method: "GET", headers, signal: AbortSignal.timeout(OUT_TIMEOUT) },
      opts,
    );
    if (out.kind !== "response")
      return {
        ok: false,
        status: null,
        message: out.kind === "ownership_lost" ? "delivery_ownership_lost" : out.reason,
      };
    if (out.res.ok) {
      out.res.body?.cancel().catch(() => {});
      return { ok: true, status: out.res.status, message: "Connection verified" };
    }
    const txt = await readCapped(out.res);
    return {
      ok: false,
      status: out.res.status,
      message: outsideText(txt || `HTTP ${out.res.status}`, red) || `HTTP ${out.res.status}`,
    };
  } catch (err) {
    if (err instanceof HttpError && (err.code === "blocked_host" || err.code === "redirect_blocked"))
      throw err;
    return { ok: false, status: null, message: outsideText(err, red) || "Connection failed" };
  }
}

export async function verifyMetaWebhookChallenge(
  deps: AppDeps,
  bridgeId: string,
  q: { mode?: string | null; verifyToken?: string | null; challenge?: string | null },
  clientKey?: string | null,
) {
  const adm = admitUnauthenticatedWebhook(deps, clientKey ?? "unknown");
  if (!adm.ok) return adm;
  const [b] = await deps.db.select().from(bridges).where(eq(bridges.id, bridgeId));
  if (!b) return rej(404 as const, "not_found", "Unknown bridge");
  if (b.provider === "email_imap")
    return rej(404 as const, "webhook.not_supported", "Webhooks are not supported for email bridges");
  if (!b.enabled || !META.has(b.provider) || !b.verifyTokenHash)
    return rej(403 as const, "webhook.verification_rejected", "Verification rejected");
  if (q.mode?.trim() !== "subscribe") return rej(400 as const, "invalid_request", "Invalid hub.mode");
  if (!hashEq(q.verifyToken?.trim() ?? "", b.verifyTokenHash))
    return rej(403 as const, "webhook.invalid_verify_token", "Invalid verify token");
  const challenge = q.challenge?.trim() ?? "";
  return /^[A-Za-z0-9._-]{1,256}$/.test(challenge)
    ? { status: 200 as const, challenge }
    : rej(400 as const, "invalid_request", "Invalid hub.challenge");
}

function verifyWebhookAuth(
  provider: T.DeskProvider,
  secret: string,
  secretHash: string,
  h: DeskWebhookHeaders,
  raw: Uint8Array,
) {
  if (!secret || !hashEq(secret, secretHash)) return rej(401, "webhook.unconfigured", "Secret unconfigured");
  if (META.has(provider)) {
    const sig = h.hubSignature256?.trim() ?? "";
    if (h.pathToken || !sig.toLowerCase().startsWith("sha256="))
      return rej(401, "webhook.invalid_signature", "Missing X-Hub-Signature-256");
    return hexEq(sig, createHmac("sha256", secret).update(raw).digest("hex"))
      ? null
      : rej(401, "webhook.invalid_signature", "Invalid X-Hub-Signature-256");
  }
  const bearer = h.authorization ? /^Bearer\s+(.+)$/i.exec(h.authorization.trim())?.[1]?.trim() : "";
  const presented =
    h.pathToken?.trim() ||
    (provider === "uazapi" ? h.uazapiSecret?.trim() : h.zapiSecret?.trim()) ||
    h.webhookSecret?.trim() ||
    bearer ||
    "";
  return hashEq(presented, secretHash)
    ? null
    : rej(401, "webhook.invalid_signature", "Invalid webhook secret");
}

function parsePayload(provider: T.DeskProvider, rawBytes: Uint8Array): InboundParse {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
  } catch {
    return { kind: "invalid", message: "Webhook body is not valid JSON" };
  }
  const p = rec(raw);
  if (!p) return { kind: "invalid", message: "Webhook body must be a JSON object" };
  if (provider === "instagram_meta" || provider === "messenger_meta") {
    return parseMetaMessagingPayload(provider, p);
  }
  return parseWhatsAppPayload(provider, p);
}

const convKeyOf = (provider: T.DeskProvider, ev: PluginInboundEvent) =>
  provider === "plugin_adapter"
    ? ev.externalKey || `plugin:${(ev.chatId || ev.senderId).trim()}`
    : provider === "instagram_meta"
      ? `ig:${ev.senderId}`
      : provider === "messenger_meta"
        ? `fb:${ev.senderId}`
        : ev.isGroup
          ? `group:${(ev.chatId || ev.senderId).trim().toLowerCase()}`
          : `chat:${normAudienceSender(ev.chatId || ev.senderId) || (ev.chatId || ev.senderId).trim().toLowerCase()}`;
async function pluginConvIsGroup(db: Db, workspaceId: string, convId: string): Promise<boolean> {
  const [last] = await db
    .select({ meta: msgs.untrustedMetaJson })
    .from(msgs)
    .where(
      and(eq(msgs.workspaceId, workspaceId), eq(msgs.conversationId, convId), eq(msgs.direction, "inbound")),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(1);
  return last?.meta?.isGroup === true;
}

const targetOf = (c: Pick<ConvRow, "platform" | "externalKey" | "contactHandle">) =>
  c.platform === "plugin"
    ? { target: c.externalKey, isGroup: false }
    : c.platform === "email"
      ? { target: c.contactHandle.trim().toLowerCase(), isGroup: false }
      : c.externalKey.startsWith("group:")
        ? { target: c.externalKey.slice(6), isGroup: true }
        : c.externalKey.startsWith("chat:")
          ? { target: c.externalKey.slice(5), isGroup: false }
          : c.externalKey.startsWith("ig:") || c.externalKey.startsWith("fb:")
            ? { target: c.externalKey.slice(3), isGroup: false }
            : { target: normAudienceSender(c.contactHandle) || c.contactHandle, isGroup: false };

async function resolveTargetOf(
  db: Db,
  c: Pick<ConvRow, "id" | "workspaceId" | "platform" | "externalKey" | "contactHandle">,
) {
  const base = targetOf(c);
  if (c.platform !== "plugin") return base;
  return { ...base, isGroup: await pluginConvIsGroup(db, c.workspaceId, c.id) };
}

type SendRes = {
  ok: boolean;
  status: number | null;
  retryable?: boolean;
  ambiguous?: boolean;
  revoked?: boolean;
  deferred?: boolean;
  ownershipLost?: boolean;
  launched?: boolean;
  deleted?: boolean;
  aborted?: boolean;
  error?: string;
  providerMessageId?: string | null;
  providerMessageIds?: string[];
  expectedPartCount?: number;
};
const failSend = (error: string, extra?: Partial<SendRes>): SendRes => ({
  ok: false,
  status: null,
  error,
  ...extra,
});

async function sendProviderMessage(
  deps: AppDeps,
  bridge: BridgeRow,
  sec: Secrets,
  target: string,
  bodyText: string,
  attachments: readonly T.DeskAttachment[],
  opts?: RuntimeOpts,
  h?: {
    messageId: string;
    isGroup?: boolean;
    signal?: AbortSignal;
    runFenced?: (launch: () => Promise<Response>, expectedManifestHash?: string) => Promise<FencedResult>;
  },
): Promise<SendRes> {
  const text = bodyText.trim();
  if (!text && attachments.length === 0) return failSend("Empty message");
  const red = secVals(sec);
  const provider = bridge.provider;
  if (provider === "email_imap") return failSend("Unsupported provider");
  let specs: (OutboundRequest & { method?: string; manifestHash?: string })[];
  const preTimeout = AbortSignal.timeout(OUT_TIMEOUT);
  const preSignal = h?.signal ? AbortSignal.any([h.signal, preTimeout]) : preTimeout;
  try {
    if (provider === "plugin_adapter") {
      const outSpec = await runPluginDeskOutbound(
        deps,
        bridge,
        { apiToken: sec.apiToken, webhookSecret: sec.webhookSecret },
        {
          target,
          text,
          attachments,
          isGroup: h?.isGroup === true,
        },
        opts,
      );
      red.push(...outSpec.secretValues);
      specs = [outSpec];
    } else {
      specs = await buildProviderSendRequests({
        provider,
        baseUrl: bridge.baseUrl,
        accountRef: bridge.accountRef,
        apiToken: sec.apiToken,
        clientToken: sec.clientToken,
        target,
        text,
        attachments,
        policy: {
          ...netPolicy(deps.config.integrations),
          ...(opts?.resolve ? { resolve: opts.resolve } : {}),
        },
        signal: preSignal,
      });
    }
  } catch (err) {
    if (typeof err === "string" || h?.signal?.aborted) {
      const r = abortReason(err, h?.signal);
      return failSend(r, { revoked: true, deleted: r === "bridge_deleted", aborted: true });
    }
    return failSend(outsideText(err, red));
  }
  const baseKey = `vanr-desk-${h?.messageId ?? ""}`;
  let anySent = false;
  let lastStatus = 200;
  const providerMessageIds: string[] = [];
  const providerMeta = () => ({
    ...(providerMessageIds[0] ? { providerMessageId: providerMessageIds[0] } : {}),
    ...(providerMessageIds.length ? { providerMessageIds } : {}),
    expectedPartCount: specs.length,
  });
  for (const [i, spec] of specs.entries()) {
    const timeout = AbortSignal.timeout(OUT_TIMEOUT);
    const signal = h?.signal ? AbortSignal.any([h.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      ...spec.headers,
      "content-type": "application/json",
      "idempotency-key": i === 0 ? baseKey : `${baseKey}-${i}`,
    };
    let launched = false;
    try {
      const method = spec.method ?? "POST";
      const runFenced = h?.runFenced;
      const out = await sendReq(
        deps,
        spec.url,
        {
          method,
          headers,
          ...(method === "GET" ? {} : { body: JSON.stringify(spec.body) }),
          signal,
        },
        opts,
        runFenced ? (launch) => runFenced(launch, spec.manifestHash) : undefined,
        () => {
          launched = true;
        },
      );
      if (out.kind === "ownership_lost")
        return anySent
          ? failSend("delivery_ownership_lost", {
              ambiguous: true,
              ownershipLost: true,
              launched: true,
              ...providerMeta(),
            })
          : failSend("delivery_ownership_lost", { ownershipLost: true, launched: false });
      if (out.kind === "revoked")
        return anySent
          ? failSend(out.reason, { ambiguous: true, deleted: out.deleted, launched: true, ...providerMeta() })
          : failSend(out.reason, { revoked: true, deleted: out.deleted, launched: false });
      if (out.kind === "deferred")
        return anySent
          ? failSend(out.reason, { ambiguous: true, launched: true, ...providerMeta() })
          : failSend(out.reason, { deferred: true, launched: false });
      if (out.res.ok) {
        const okBody = await readCapped(out.res).catch(() => "");
        const extractedId = extractProviderMessageId(provider, okBody);
        if (extractedId) providerMessageIds.push(extractedId);
        anySent = true;
        lastStatus = out.res.status;
        continue;
      }
      const errText = outsideText(
        (await readCapped(out.res).catch(() => "")) || `HTTP ${out.res.status}`,
        red,
      );
      const retryable = !anySent && (out.res.status === 429 || out.res.status === 408);
      const ambiguous = out.res.status >= 500 || anySent;
      return failSend(errText, {
        status: out.res.status,
        launched: true,
        ...(retryable ? { retryable: true } : {}),
        ...(ambiguous ? { ambiguous: true } : {}),
        ...providerMeta(),
      });
    } catch (err) {
      if (typeof err === "string" || h?.signal?.aborted) {
        const r = abortReason(err, h?.signal);
        const deleted = r === "bridge_deleted";
        return launched || anySent
          ? failSend(r, { ambiguous: true, deleted, launched: true, ...providerMeta() })
          : failSend(r, { revoked: true, deleted, aborted: true, launched: false });
      }
      const pre =
        err instanceof HttpError &&
        ["blocked_host", "redirect_blocked", "invalid_url", "unreachable"].includes(err.code);
      return failSend(outsideText(err, red), {
        ambiguous: !(pre || !launched) || anySent,
        launched: launched || anySent,
        ...providerMeta(),
      });
    }
  }
  return { ok: true, status: lastStatus, launched: true, ...providerMeta() };
}

async function evalLiveGate(
  db: Db,
  msg: MsgRow,
  p: DeliveryPayload,
  opts?: { url?: string | null; lock?: boolean; expectedManifestHash?: string },
) {
  const authorizerId = p.authorizedByUserId ?? msg.authorizedByUserId;
  if (opts?.lock) await lockWorkspaceKeyShare(db, msg.workspaceId);
  let sector: Pick<typeof sectors.$inferSelect, "id" | "status" | "archivedAt"> | undefined;
  let preSectorId: string | null = null;
  if (p.isAutoReply || authorizerId) {
    const [pre] = await db
      .select({ sectorId: bridges.sectorId })
      .from(bridges)
      .where(byBridge(msg.workspaceId, msg.bridgeId));
    preSectorId = pre?.sectorId ?? null;
    if (preSectorId) {
      const sq = db
        .select({ id: sectors.id, status: sectors.status, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, msg.workspaceId), eq(sectors.id, preSectorId)));
      [sector] = opts?.lock ? await sq.for("share") : await sq;
    }
  }
  const bq = db.select().from(bridges).where(byBridge(msg.workspaceId, msg.bridgeId));
  const [b] = opts?.lock ? await bq.for("share") : await bq;
  if (!b) return { ok: false as const, reason: "bridge_deleted", deleted: true };
  if (!b.enabled) return { ok: false as const, reason: "bridge_paused", deleted: false };
  if (
    b.version !== p.expectedVersion ||
    b.destinationEpoch !== msg.destinationEpoch ||
    (opts?.url !== undefined && b.baseUrl !== opts.url)
  )
    return { ok: false as const, reason: "bridge_config_changed", deleted: false };
  let mailAccount: MailAccountRow | undefined;
  if (b.provider === "email_imap") {
    const mc = await activeImapConn(db, b.workspaceId, b.mailConnectionId, opts?.lock === true);
    if (!mc) return { ok: false as const, reason: "mail_connection_unavailable", deleted: false };
    mailAccount = mc;
  }
  if (b.provider === "plugin_adapter") {
    try {
      await requireActiveDeskPlugin(db, b.workspaceId, b.pluginInstallationId, {
        lock: opts?.lock === true ? "share" : undefined,
        expectedManifestHash: opts?.expectedManifestHash,
      });
    } catch {
      return { ok: false as const, reason: "plugin_unavailable", deleted: false };
    }
  }
  let conv: ConvRow | undefined;
  const loadConv = async () => {
    if (conv) return conv;
    const cq = db.select().from(convs).where(byConv(msg.workspaceId, msg.conversationId));
    [conv] = opts?.lock ? await cq.for("share") : await cq;
    return conv;
  };
  if (p.isAutoReply) {
    if (b.sectorId === null) return { ok: false as const, reason: "bridge_unbound", deleted: false };
    if (sector && sector.id !== b.sectorId)
      return { ok: false as const, reason: "bridge_config_changed", deleted: false };
    if (!sector || sectorStopped(sector))
      return { ok: false as const, reason: "sector_paused", deleted: false };
    const c = await loadConv();
    if (!c) return { ok: false as const, reason: "conversation_deleted", deleted: true };
    if (
      typeof p.expectedAutomationGeneration !== "number" ||
      c.automationGeneration !== p.expectedAutomationGeneration
    )
      return { ok: false as const, reason: "automation_generation_stale", deleted: false };
    if (!autoReplyOn(b, c) && !(await isAuthorizedClosingReply(db, msg, b, c)))
      return { ok: false as const, reason: "auto_reply_disabled", deleted: false };
    if (await hasPendingFromMeReconciliationInTx(db, c.id))
      return { ok: false as const, reason: "from_me_reconciliation_pending", deleted: false, defer: true };
    const gate = evaluateAudienceGate(b, p.target, p.isGroup === true);
    if (!gate.ok) return { ok: false as const, reason: gate.reason, deleted: false };
    const revoked = await creatorRevoked(db, b, opts?.lock === true);
    if (revoked) return { ok: false as const, reason: revoked, deleted: false };
  }
  if (authorizerId) {
    const c = await loadConv();
    if (!c) return { ok: false as const, reason: "conversation_deleted", deleted: true };
    const allowed = await canAccessDeskConversation(
      db,
      { workspaceId: b.workspaceId, userId: authorizerId },
      c,
      b,
      opts?.lock ? { lock: "share", lockedSectorId: preSectorId } : undefined,
    );
    if (!allowed) return { ok: false as const, reason: "authorizer_revoked", deleted: false };
  }
  return { ok: true as const, bridge: b, mailAccount };
}

function scheduleOutbound(
  deps: AppDeps,
  claimed: MsgRow,
  ownership: DeliveryOwnership,
  opts?: RuntimeOpts,
): Promise<void> {
  const work = enqueue(
    `desk-out:${claimed.bridgeId}:e${claimed.destinationEpoch}:${claimed.conversationId}`,
    async () => {
      let settled = false;
      let sending = false;
      const finish = async (
        status: "sent" | "failed" | "ambiguous" | "revoked",
        attempts: number,
        error: string | null,
        extra?: {
          deleted?: boolean;
          launched?: boolean;
          httpStatus?: number | null;
          providerMessageId?: string | null;
          providerMessageIds?: string[];
          expectedPartCount?: number;
        },
      ) => {
        settled = true;
        if (extra?.deleted) return;
        const outcome = await settleOutboundDelivery(deps.db, ownership, {
          status,
          attempts,
          error,
          httpStatus: extra?.httpStatus ?? null,
          launched: extra?.launched === true,
          leaseMs: lim.outboundClaimLeaseMs,
          recordedAt: deps.now().toISOString(),
          providerMessageId: extra?.providerMessageId ?? null,
          providerMessageIds: extra?.providerMessageIds,
          expectedPartCount: extra?.expectedPartCount,
        });
        const recOut = await reconcilePendingFromMeForConversation(deps, {
          workspaceId: claimed.workspaceId,
          bridgeId: claimed.bridgeId,
          conversationId: claimed.conversationId,
          destinationEpoch: claimed.destinationEpoch,
        }).catch(() => ({ matchedEcho: 0, promotedHuman: 0 }));
        if (recOut.matchedEcho > 0 && recOut.promotedHuman === 0) {
          nudgeDeskTurnWorker(deps, {
            conversationId: claimed.conversationId,
            delayMs: 0,
            hooks: turnHooks(deps, opts),
          });
          recoverPendingDeskDeliveries(deps, {
            ...opts,
            conversationId: claimed.conversationId,
          }).catch(() => {});
        }
        if (!outcome.applied) return;
        await emitDeskConversationEvent(deps, claimed.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: claimed.conversationId,
          bridgeId: claimed.bridgeId,
        });
        if (outcome.status === "failed" || outcome.status === "ambiguous") {
          await notifyDeskDeliveryFailed(deps, {
            workspaceId: claimed.workspaceId,
            conversationId: claimed.conversationId,
            bridgeId: claimed.bridgeId,
            messageId: claimed.id,
            attempt: ownership.attempt,
            status: outcome.status,
            error: outcome.error ?? error,
          }).catch((err) =>
            log.warn("desk.notify_failed", {
              kind: "desk_delivery_failed",
              messageId: claimed.id,
              err,
            }),
          );
        }
        if (
          outcome.status === "revoked" &&
          claimed.senderType === "system" &&
          claimed.deliveryPayloadJson?.isAutoReply === false
        ) {
          const reason = outcome.error ?? error ?? "delivery_revoked";
          let originSectorId: string | null = null;
          if (claimed.runId) {
            const [runRow] = await deps.db
              .select({ sectorId: schema.processRuns.sectorId })
              .from(schema.processRuns)
              .where(
                and(
                  eq(schema.processRuns.workspaceId, claimed.workspaceId),
                  eq(schema.processRuns.id, claimed.runId),
                ),
              )
              .limit(1);
            originSectorId = runRow?.sectorId ?? null;
          }
          await notifyDeskEffectBlocked(deps, {
            workspaceId: claimed.workspaceId,
            conversationId: claimed.conversationId,
            bridgeId: claimed.bridgeId,
            sectorId: originSectorId,
            effectKey: claimed.id,
            reason,
            summary: `${reason}: ${claimed.body}`,
          }).catch((err) =>
            log.warn("desk.notify_failed", {
              kind: "desk_effect_blocked",
              messageId: claimed.id,
              err,
            }),
          );
        }
      };
      try {
        const p = claimed.deliveryPayloadJson;
        if (!p || claimed.direction !== "outbound")
          return await finish("failed", claimed.deliveryAttempts, "missing_delivery_payload");
        let attempts = claimed.deliveryAttempts;
        let lastErr: string | null = null;
        let lastStatus: number | null = null;
        let lastLaunched = false;
        const maxAtt = Math.max(1, lim.maxAttempts);
        if (attempts >= maxAtt) return await finish("failed", attempts, "retry_budget_exhausted");
        let retryStep = 0;
        while (attempts < maxAtt) {
          const abort = trackAbort(claimed.bridgeId);
          try {
            const pre = await evalLiveGate(deps.db, claimed, p);
            if (!pre.ok) {
              if ("defer" in pre && pre.defer) {
                await releaseDeferredDeliveryClaim(deps.db, ownership, attempts);
                settled = true;
                return;
              }
              return await finish("revoked", attempts, pre.reason, { deleted: pre.deleted });
            }
            if (!hitRate(rates.o, pre.bridge.id, deps.now().getTime(), lim.outMax))
              return await finish("failed", attempts, "outbound_rate_limited");
            const prev = attempts;
            const sig = abort.controller.signal;
            let attemptSending = false;
            const runFencedFor = <R>(
              url: string | null,
              launch: () => Promise<R>,
              extra?: Partial<typeof msgs.$inferInsert>,
              expectedManifestHash?: string,
            ) =>
              fencedDeliveryLaunch({
                db: deps.db,
                ownership,
                leaseMs: lim.outboundClaimLeaseMs,
                prevAttempts: prev,
                alreadySending: attemptSending,
                signal: sig,
                abortReason,
                checkGate: (tx) => evalLiveGate(tx, claimed, p, { url, lock: true, expectedManifestHash }),
                launch,
                onSending: () => {
                  sending = true;
                  attemptSending = true;
                },
                extraSendingPatch: extra,
              });
            let sent: SendRes;
            if (pre.bridge.provider === "email_imap") {
              if (!pre.mailAccount) return await finish("revoked", attempts, "mail_connection_unavailable");
              sent = await sendDeskEmailMessage(
                deps,
                pre.mailAccount,
                claimed,
                p.target,
                claimed.body,
                (launch, extra) => runFencedFor(null, launch, extra),
                { signal: sig, isAutoReply: p.isAutoReply === true },
              );
            } else {
              let sec: Secrets;
              try {
                sec = openSec(deps, pre.bridge.sealedSecrets);
              } catch {
                return await finish("revoked", attempts, "credentials_unreadable");
              }
              sent = await sendProviderMessage(
                deps,
                pre.bridge,
                sec,
                p.target,
                claimed.body,
                claimed.attachmentsJson ?? [],
                opts,
                {
                  messageId: claimed.id,
                  isGroup: p.isGroup === true,
                  signal: sig,
                  runFenced: (launch, expectedManifestHash) =>
                    runFencedFor(pre.bridge.baseUrl, launch, undefined, expectedManifestHash),
                },
              );
            }
            if (sent.ownershipLost && !sent.launched) {
              settled = true;
              log.info("desk.outbound_ownership_lost", {
                bridgeId: claimed.bridgeId,
                messageId: claimed.id,
                attempt: ownership.attempt,
              });
              return;
            }
            if (sent.deferred && !sent.launched) {
              await releaseDeferredDeliveryClaim(deps.db, ownership, prev);
              settled = true;
              return;
            }
            if (sent.revoked) {
              const post = sent.aborted ? await evalLiveGate(deps.db, claimed, p) : null;
              return await finish(
                "revoked",
                prev,
                post && !post.ok ? post.reason : (sent.error ?? "bridge_revoked"),
                {
                  deleted: post && !post.ok ? post.deleted : sent.deleted === true,
                  launched: sent.launched === true,
                  httpStatus: sent.status,
                },
              );
            }
            attempts = prev + 1;
            lastStatus = sent.status;
            lastLaunched = sent.launched === true;
            if (sent.ok)
              return await finish("sent", attempts, null, {
                launched: true,
                httpStatus: sent.status,
                providerMessageId: sent.providerMessageId ?? null,
                providerMessageIds: sent.providerMessageIds,
                expectedPartCount: sent.expectedPartCount,
              });
            lastErr = sent.error ?? `HTTP ${sent.status ?? "error"}`;
            if (sent.ambiguous) {
              await finish("ambiguous", attempts, lastErr, {
                deleted: sent.deleted === true,
                launched: sent.launched === true,
                httpStatus: sent.status,
                providerMessageId: sent.providerMessageId ?? null,
                providerMessageIds: sent.providerMessageIds,
                expectedPartCount: sent.expectedPartCount,
              });
              log.warn("desk.outbound_ambiguous", {
                bridgeId: claimed.bridgeId,
                messageId: claimed.id,
                error: lastErr,
              });
              return;
            }
            if (!sent.retryable || attempts >= maxAtt) break;
            sending = false;
            const requeued = await requeueRetryableDelivery(deps.db, ownership, {
              leaseMs: lim.outboundClaimLeaseMs,
              error: lastErr,
              httpStatus: sent.status,
              recordedAt: deps.now().toISOString(),
            });
            if (!requeued) {
              settled = true;
              return;
            }
            try {
              retryStep += 1;
              await sleepAbortable(lim.outboundRetryDelayMs * retryStep, sig);
            } catch (err) {
              const r = abortReason(err, sig);
              return await finish("revoked", attempts, r, { deleted: r === "bridge_deleted" });
            }
          } finally {
            abort.release();
          }
        }
        await finish("failed", attempts, lastErr ?? "outbound_failed", {
          launched: lastLaunched,
          httpStatus: lastStatus,
        });
        log.warn("desk.outbound_failed", {
          bridgeId: claimed.bridgeId,
          messageId: claimed.id,
          error: lastErr,
        });
      } finally {
        claims.delete(claimed.id);
        if (!settled) {
          const becameAmbiguous = await cleanupAbandonedDelivery(
            deps.db,
            ownership,
            sending,
            lim.outboundClaimLeaseMs,
          );
          if (becameAmbiguous) {
            await emitDeskConversationEvent(deps, claimed.workspaceId, {
              type: "desk.conversation_updated",
              conversationId: claimed.conversationId,
              bridgeId: claimed.bridgeId,
            });
            await notifyDeskDeliveryFailed(deps, {
              workspaceId: claimed.workspaceId,
              conversationId: claimed.conversationId,
              bridgeId: claimed.bridgeId,
              messageId: claimed.id,
              attempt: ownership.attempt,
              status: "ambiguous",
              error: "ambiguous_send_after_crash",
            }).catch((err) =>
              log.warn("desk.notify_failed", {
                kind: "desk_delivery_failed",
                messageId: claimed.id,
                err,
              }),
            );
          }
        }
      }
    },
  );
  deps.runtime.track(work, "desk.outbound");
  return work;
}

async function dispatchOutbound(
  deps: AppDeps,
  id: string,
  opts?: RuntimeOpts,
  force?: boolean,
): Promise<boolean> {
  const claimed = await claimPendingDelivery(deps.db, id, {
    leaseMs: lim.outboundClaimLeaseMs,
    force,
    localClaims: claims,
  });
  if (!claimed) return false;
  scheduleOutbound(deps, claimed.row, claimed.ownership, opts);
  return true;
}

export async function recoverPendingDeskDeliveries(
  deps: AppDeps,
  opts?: RuntimeOpts & { limit?: number; forceExpired?: boolean; conversationId?: string },
): Promise<number> {
  const limit = opts?.limit ?? 50;
  const transitioned = opts?.conversationId
    ? []
    : await recoverStaleSendingDeliveries(deps.db, {
        leaseMs: lim.outboundClaimLeaseMs,
        limit,
        forceExpired: opts?.forceExpired,
        localClaims: claims,
      });
  for (const r of transitioned) {
    await emitDeskConversationEvent(deps, r.wsId, {
      type: "desk.conversation_updated",
      conversationId: r.cid,
      bridgeId: r.bid,
    });
    await notifyDeskDeliveryFailed(deps, {
      workspaceId: r.wsId,
      conversationId: r.cid,
      bridgeId: r.bid,
      messageId: r.id,
      attempt: r.attempt,
      status: "ambiguous",
      error: "ambiguous_send_after_crash",
    }).catch((err) => log.warn("desk.notify_failed", { kind: "desk_delivery_failed", messageId: r.id, err }));
  }
  const due = await selectDuePendingDeliveryIds(deps.db, {
    leaseMs: lim.outboundClaimLeaseMs,
    limit,
    forceExpired: opts?.forceExpired,
    conversationId: opts?.conversationId,
  });
  let count = 0;
  for (const id of due) if (await dispatchOutbound(deps, id, opts, opts?.forceExpired)) count++;
  return count;
}

function turnHooks(deps: AppDeps, opts?: RuntimeOpts): DeskTurnHooks {
  return {
    async admit(b, c) {
      const { target, isGroup } = await resolveTargetOf(deps.db, c);
      if (!evaluateAudienceGate(b, target, isGroup).ok) return null;
      if (b.audienceMode === "open" && !(await checkOpenDailyContactCap(deps.db, b, c, deps.now())).ok)
        return null;
      if (b.provider === "email_imap" && !(await activeImapConn(deps.db, b.workspaceId, b.mailConnectionId)))
        return null;
      if (b.provider === "plugin_adapter") {
        const ok = await deps.db.transaction(async (tx) => {
          const [locked] = await tx
            .select({ enabled: bridges.enabled, pluginInstallationId: bridges.pluginInstallationId })
            .from(bridges)
            .where(byBridge(b.workspaceId, b.id))
            .for("share");
          if (!locked?.enabled) return false;
          try {
            await requireActiveDeskPlugin(tx as unknown as Db, b.workspaceId, locked.pluginInstallationId, {
              lock: "share",
            });
            return true;
          } catch {
            return false;
          }
        });
        if (!ok) return null;
      }
      if (await creatorRevoked(deps.db, b, false)) return null;
      return { target, isGroup };
    },
    async ingestMedia(b, _c, messageId, signal) {
      let apiToken = "";
      let clientToken: string | undefined;
      if (b.provider !== "email_imap") {
        try {
          const s = openSec(deps, b.sealedSecrets);
          apiToken = s.apiToken;
          clientToken = s.clientToken;
        } catch {
          return;
        }
      }
      await ingestDeskMessageMedia(deps, {
        workspaceId: b.workspaceId,
        messageId,
        expectedEpoch: b.destinationEpoch,
        provider: b.provider,
        baseUrl: b.baseUrl,
        apiToken,
        clientToken,
        signal,
        fetch: opts?.fetch,
        resolve: opts?.resolve,
      });
    },
    async dispatch(messageId) {
      const claimed = await claimPendingDelivery(deps.db, messageId, {
        leaseMs: lim.outboundClaimLeaseMs,
        localClaims: claims,
      });
      if (claimed) await scheduleOutbound(deps, claimed.row, claimed.ownership, opts);
    },
  };
}

registerDefaultDeskTurnHooks((deps) => turnHooks(deps));

export async function receiveDeskWebhook(
  deps: AppDeps,
  bridgeId: string,
  headers: DeskWebhookHeaders,
  rawBytes: Uint8Array,
  opts?: RuntimeOpts,
) {
  if (!headers.unauthAdmitted) {
    const a = admitUnauthenticatedWebhook(deps, headers.clientKey ?? "unknown");
    if (!a.ok) return a;
  }
  const [bridge] = await deps.db.select().from(bridges).where(eq(bridges.id, bridgeId));
  if (!bridge) return rej(404 as const, "not_found", "Unknown bridge");
  if (bridge.provider === "email_imap")
    return rej(404 as const, "webhook.not_supported", "Webhooks are not supported for email bridges");
  let sec: Secrets;
  try {
    sec = openSec(deps, bridge.sealedSecrets);
  } catch {
    return rej(401 as const, "webhook.unconfigured", "Bridge credentials cannot be opened");
  }
  const authErr = verifyWebhookAuth(
    bridge.provider,
    sec.webhookSecret,
    bridge.webhookSecretHash,
    headers,
    rawBytes,
  );
  if (authErr) return authErr;

  const curIn = inFlight.get(bridge.id) ?? 0;
  if (curIn >= lim.inConc || !hitRate(rates.i, bridge.id, deps.now().getTime(), lim.inMax))
    return rej(429 as const, "rate_limited", "Webhook rate limit exceeded");
  inFlight.set(bridge.id, curIn + 1);
  try {
    if (!bridge.enabled) return rej(409 as const, "desk.bridge_paused", "This bridge is paused");
    const parsed =
      bridge.provider === "plugin_adapter"
        ? await runPluginDeskInbound(deps, bridge, rawBytes, {
            apiToken: sec.apiToken,
            webhookSecret: sec.webhookSecret,
          })
        : parsePayload(bridge.provider, rawBytes);
    if (parsed.kind === "unavailable") return rej(409 as const, "desk.plugin_unavailable", parsed.message);
    if (parsed.kind === "invalid") return rej(400 as const, "invalid_request", parsed.message);
    if (parsed.kind === "ignore")
      return { status: 200 as const, body: { ok: true as const, ignored: true, reason: parsed.reason } };
    const statusList =
      parsed.kind === "statuses" ? parsed.statuses : "statuses" in parsed ? (parsed.statuses ?? []) : [];
    if (hasChannelStatusAccountMismatch(bridge, statusList))
      return rej(
        403 as const,
        bridge.provider === "zapi" ? "desk.instance_mismatch" : "desk.account_mismatch",
        "Webhook account/instance mismatch",
      );
    if (parsed.kind === "statuses") {
      const stRes = await applyChannelStatusEvents(deps, bridge, parsed.statuses);
      return stRes.updated > 0
        ? { status: 200 as const, body: { ok: true as const, statusesUpdated: stRes.updated } }
        : { status: 200 as const, body: { ok: true as const, ignored: true, reason: "status_callback" } };
    }
    const acctMismatch = META.has(bridge.provider)
      ? !bridge.accountRef ||
        parsed.events.some(
          (ev) =>
            !ev.accountRef ||
            ev.accountRef !== bridge.accountRef ||
            (ev.recipientId !== null && ev.recipientId !== undefined && ev.recipientId !== bridge.accountRef),
        )
      : parsed.events.some((ev) => ev.accountRef && bridge.accountRef && ev.accountRef !== bridge.accountRef);
    if (acctMismatch)
      return rej(
        403 as const,
        bridge.provider === "zapi" ? "desk.instance_mismatch" : "desk.account_mismatch",
        "Webhook account/instance mismatch",
      );
    const statusOutcome = statusList.length ? await applyChannelStatusEvents(deps, bridge, statusList) : null;

    let lastConvId: string | undefined;
    let lastMsgId: string | undefined;
    let processed = 0;
    let dups = 0;
    let ignoredReason: string | null = null;
    let autoReplyQueued = false;
    for (const ev of parsed.events) {
      const externalKey = convKeyOf(bridge.provider, ev);
      const rawSender = ev.fromMe === true ? ev.chatId || ev.senderId : ev.senderId;
      const norm =
        bridge.provider === "plugin_adapter"
          ? ev.senderId.trim()
          : bridge.provider === "instagram_meta" || bridge.provider === "messenger_meta"
            ? ev.senderId
            : normAudienceSender(rawSender) || rawSender;
      if (ev.fromMe === true || ev.wasSentByApi === true) {
        const fm = await enqueue(`desk-in:${bridge.id}:e${bridge.destinationEpoch}:${externalKey}`, () =>
          dispatchChannelFromMeOrApiEvent(deps, bridge, { ...ev, externalKey, contactHandle: norm }),
        );
        if (fm.kind === "paused") return rej(409 as const, "desk.bridge_paused", "This bridge is paused");
        if (fm.kind === "revoked")
          return rej(403 as const, "desk.bridge_changed", "Bridge configuration changed during receipt");
        if (fm.kind === "ignored") {
          ignoredReason ??= fm.reason;
          continue;
        }
        if (fm.kind === "duplicate") {
          dups++;
          lastConvId = fm.cid;
          lastMsgId = fm.mid;
          continue;
        }
        processed++;
        lastConvId = fm.conversationId;
        if ("messageId" in fm) lastMsgId = fm.messageId;
        continue;
      }
      const attachmentNames = (ev.attachments ?? []).map((a) => a.name);
      const sigs = injectionSignals(ev.senderName, ev.senderId, ev.text, ...attachmentNames);
      const notice = injectionNotice(
        "external channel",
        ev.senderName,
        ev.senderId,
        ev.text,
        ...attachmentNames,
      );
      const meta: T.DeskUntrustedMeta = {
        source: `external:${bridge.provider}:${bridge.id}:${norm}`,
        ...(sigs.length ? { injectionSignals: sigs } : {}),
        ...(notice ? { notice } : {}),
        ...(ev.isGroup ? { isGroup: true } : {}),
      };
      const expectedManifestHash =
        "manifestHash" in parsed && typeof parsed.manifestHash === "string" ? parsed.manifestHash : undefined;
      const out = await enqueue(`desk-in:${bridge.id}:e${bridge.destinationEpoch}:${externalKey}`, () =>
        admitWebhookInboundEvent(deps, {
          bridge,
          externalMessageId: ev.externalMessageId,
          externalKey,
          contactHandle: norm,
          contactName: ev.senderName,
          body: ev.text,
          preview: (ev.text || attachmentSummary(ev.attachments)).slice(0, 160),
          attachments: ev.attachments ?? [],
          meta,
          replyToExternalMessageId: ev.replyToExternalMessageId,
          targetOf,
          isGroup: ev.isGroup,
          expectedManifestHash,
        }),
      );
      if (out.kind === "paused") return rej(409 as const, "desk.bridge_paused", "This bridge is paused");
      if (out.kind === "plugin_unavailable")
        return rej(409 as const, "desk.plugin_unavailable", "The linked plugin is unavailable");
      if (out.kind === "revoked")
        return rej(403 as const, "desk.bridge_changed", "Bridge configuration changed during receipt");
      if (out.kind === "duplicate") {
        dups++;
        lastConvId = out.cid;
        lastMsgId = out.mid;
        continue;
      }
      processed++;
      lastConvId = out.conv.id;
      lastMsgId = out.msg.id;
      await emitDeskConversationEvent(deps, out.bridge.workspaceId, {
        type: "desk.message_created",
        conversationId: out.conv.id,
        messageId: out.msg.id,
        bridgeId: out.bridge.id,
      });
      await emitDeskConversationEvent(deps, out.bridge.workspaceId, {
        type: "desk.conversation_updated",
        conversationId: out.conv.id,
        bridgeId: out.bridge.id,
      });
      const hasMedia = out.msg.attachmentsJson.length > 0;
      if (hasMedia && out.mediaAllowed)
        scheduleDeskMediaIngest(deps, {
          workspaceId: out.bridge.workspaceId,
          messageId: out.msg.id,
          expectedEpoch: out.bridge.destinationEpoch,
          provider: out.bridge.provider,
          baseUrl: out.bridge.baseUrl,
          apiToken: sec.apiToken,
          clientToken: sec.clientToken,
          fetch: opts?.fetch,
          resolve: opts?.resolve,
        });
      if (out.turn) {
        nudgeDeskTurnWorker(deps, {
          conversationId: out.conv.id,
          delayMs: deskDebounceMs(out.bridge),
          abortInFlight: out.shouldAbortInFlight,
          hooks: turnHooks(deps, opts),
        });
        autoReplyQueued = true;
      } else if (out.nudgeExistingTurn) {
        nudgeDeskTurnWorker(deps, {
          conversationId: out.conv.id,
          delayMs: 0,
          hooks: turnHooks(deps, opts),
        });
      }
    }
    if (processed === 0 && dups === 0 && ignoredReason && !(statusOutcome?.updated ?? 0)) {
      return { status: 200 as const, body: { ok: true as const, ignored: true, reason: ignoredReason } };
    }
    return processed === 0 && dups > 0
      ? {
          status: 200 as const,
          body: { ok: true as const, duplicate: true, conversationId: lastConvId, messageId: lastMsgId },
        }
      : {
          status: (autoReplyQueued ? 202 : 200) as 200 | 202,
          body: {
            ok: true as const,
            processed,
            ...(statusOutcome?.updated ? { statusesUpdated: statusOutcome.updated } : {}),
            conversationId: lastConvId,
            messageId: lastMsgId,
            autoReplyQueued,
          },
        };
  } finally {
    const rem = (inFlight.get(bridge.id) ?? 1) - 1;
    if (rem <= 0) inFlight.delete(bridge.id);
    else inFlight.set(bridge.id, rem);
  }
}

export async function listDeskConversations(
  deps: AppDeps,
  me: WorkspaceMember,
  f: {
    platform?: T.DeskPlatform;
    bridgeId?: string;
    status?: T.DeskConversationStatus;
    assignedUserId?: string;
    q?: string;
    limit?: number;
  },
): Promise<T.DeskConversation[]> {
  const conds = [visibleDeskConversationsSql(me)];
  if (f.platform) conds.push(eq(convs.platform, f.platform));
  if (f.bridgeId) conds.push(eq(convs.bridgeId, f.bridgeId));
  if (f.status) conds.push(eq(convs.status, f.status));
  if (f.assignedUserId) conds.push(eq(convs.assignedUserId, f.assignedUserId));
  if (f.q?.trim()) {
    const pat = `%${f.q.trim().replace(/[%_\\]/g, "\\$&")}%`;
    const search = or(
      ilike(convs.contactName, pat),
      ilike(convs.contactHandle, pat),
      ilike(convs.subject, pat),
      ilike(convs.lastMessagePreview, pat),
    );
    if (search) conds.push(search);
  }
  const rows = await deps.db
    .select()
    .from(convs)
    .where(and(...conds))
    .orderBy(desc(convs.lastMessageAt), desc(convs.createdAt))
    .limit(Math.min(Math.max(f.limit ?? 50, 1), 200));
  return rows.map(toDeskConversation);
}

export async function updateDeskConversation(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  input: T.UpdateDeskConversationInput,
): Promise<T.DeskConversation> {
  const { row: updated, canceledTurns } = await updateDeskConversationWithProvenance(deps, me, id, input);
  if (canceledTurns)
    cancelDeskConversationTurns(
      deps,
      updated.bridgeId,
      updated.destinationEpoch,
      updated.id,
      updated.pauseReason === "takeover" ? "takeover" : "auto_reply_disabled",
    );
  await emitDeskConversationEvent(deps, me.workspaceId, {
    type: "desk.conversation_updated",
    conversationId: updated.id,
    bridgeId: updated.bridgeId,
  });
  return toDeskConversation(updated);
}

export async function listDeskMessages(
  deps: AppDeps,
  me: WorkspaceMember,
  cid: string,
  q: T.DeskMessagesQuery = {},
): Promise<T.DeskMessagePage> {
  await requireDeskConversationAccess(deps.db, me, cid);
  const wsId = me.workspaceId;
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 100), 1), 200);
  const where = [eq(msgs.workspaceId, wsId), eq(msgs.conversationId, cid)];
  if (q.before) {
    const [cursor] = await deps.db
      .select({ id: msgs.id })
      .from(msgs)
      .where(and(eq(msgs.id, q.before), eq(msgs.workspaceId, wsId), eq(msgs.conversationId, cid)));
    if (!cursor) throw badRequest("Unknown cursor", { field: "before" });
    where.push(
      sql`(${msgs.createdAt}, ${msgs.id}) < (select created_at, id from external_messages where id = ${cursor.id})`,
    );
  }
  const rows = await deps.db
    .select()
    .from(msgs)
    .where(and(...where))
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
  return {
    messages: page.map(toDeskMessage),
    nextBefore: hasMore ? (page[0]?.id ?? null) : null,
  };
}

export function pollDeskEmailBridges(
  deps: AppDeps,
  opts?: RuntimeOpts & { force?: boolean },
): Promise<number> {
  return pollDeskEmailBridgesInternal(
    deps,
    {
      pollMs: lim.mailPollMs,
      maxPerPoll: lim.mailMaxPerPoll,
      enqueue,
      onCreated: async (bridge, conv, msg, _senderId, _senderAuthenticated, inlineBlobs, admission) => {
        await emitDeskConversationEvent(deps, bridge.workspaceId, {
          type: "desk.message_created",
          conversationId: conv.id,
          messageId: msg.id,
          bridgeId: bridge.id,
        });
        await emitDeskConversationEvent(deps, bridge.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: conv.id,
          bridgeId: bridge.id,
        });
        const hasMedia = msg.attachmentsJson.length > 0;
        if (hasMedia && admission?.mediaAllowed)
          scheduleDeskMediaIngest(deps, {
            workspaceId: bridge.workspaceId,
            messageId: msg.id,
            expectedEpoch: bridge.destinationEpoch,
            provider: bridge.provider,
            baseUrl: null,
            apiToken: "",
            inlineBlobs,
            fetch: opts?.fetch,
            resolve: opts?.resolve,
          });
        if (admission?.turn) {
          nudgeDeskTurnWorker(deps, {
            conversationId: conv.id,
            delayMs: deskDebounceMs(bridge),
            abortInFlight: admission.shouldAbortInFlight,
            hooks: turnHooks(deps, opts),
          });
        } else if (admission?.nudgeExistingTurn) {
          nudgeDeskTurnWorker(deps, {
            conversationId: conv.id,
            delayMs: 0,
            hooks: turnHooks(deps, opts),
          });
        }
      },
    },
    opts,
  );
}

export async function createDeskMessage(
  deps: AppDeps,
  me: WorkspaceMember,
  cid: string,
  input: T.CreateDeskMessageInput,
  opts?: RuntimeOpts,
): Promise<T.DeskMessage> {
  const { conversation: conv } = await requireDeskConversationAccess(deps.db, me, cid);
  const senderName =
    (await deps.db.select({ name: users.name }).from(users).where(eq(users.id, me.userId)))[0]?.name ??
    me.handle;
  const body = input.body.trim();
  const attachments = input.attachments ?? [];
  if (!body && attachments.length === 0) throw badRequest("Empty message");
  const attachmentsJson: T.DeskAttachment[] = [];
  if (input.direction === "outbound") {
    const policy = {
      ...netPolicy(deps.config.integrations),
      ...(opts?.resolve ? { resolve: opts.resolve } : {}),
    };
    for (const a of attachments) {
      const url = await validateAttachmentUrl(a.url, policy);
      attachmentsJson.push({ ...a, url });
    }
  } else {
    for (const a of attachments) {
      if (a.url === undefined) {
        attachmentsJson.push(a);
        continue;
      }
      const url = safeHttpUrl(a.url);
      if (!url)
        throw new HttpError(400, "invalid_url", "That is not a valid address", { field: "attachments" });
      attachmentsJson.push({ ...a, url });
    }
  }
  const base = {
    senderType: "person" as const,
    senderId: me.userId,
    senderName,
    body,
    attachmentsJson,
  };
  if (input.direction === "internal_note")
    return toDeskMessage(await saveAuthorizedDeskNote(deps, me, conv.id, base));
  const target = await resolveTargetOf(deps.db, conv);
  const { msg, bridge, pausedAutoReply } = await saveHumanOutboundDeskMessage(
    deps,
    me,
    conv,
    base,
    target,
    assertProvider,
    shouldPauseOnHumanReply,
  );
  if (pausedAutoReply)
    cancelDeskConversationTurns(deps, bridge.id, bridge.destinationEpoch, conv.id, "human_replied");
  await emitDeskConversationEvent(deps, me.workspaceId, {
    type: "desk.message_created",
    conversationId: conv.id,
    messageId: msg.id,
    bridgeId: bridge.id,
  });
  await emitDeskConversationEvent(deps, me.workspaceId, {
    type: "desk.conversation_updated",
    conversationId: conv.id,
    bridgeId: bridge.id,
  });
  await dispatchOutbound(deps, msg.id, opts);
  return toDeskMessage(msg);
}

export async function getDeskAttachmentBlob(
  deps: AppDeps,
  me: WorkspaceMember,
  cid: string,
  mid: string,
  rawIndex: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const { conversation: conv } = await requireDeskConversationAccess(deps.db, me, cid);
  return readDeskAttachmentBlob(deps, me.workspaceId, conv.id, mid, rawIndex);
}

export async function retryDeskMessage(
  deps: AppDeps,
  me: WorkspaceMember,
  cid: string,
  mid: string,
  opts?: RuntimeOpts,
): Promise<T.DeskMessage> {
  const { conversation: convRef } = await requireDeskConversationAccess(deps.db, me, cid);
  const { reset, bridge, conv } = await authorizeManualRetry(
    deps,
    me,
    convRef,
    mid,
    (tx) => checkWritableDeskBridge(tx, me.workspaceId, convRef, assertProvider, true),
    resolveTargetOf,
  );
  await emitDeskConversationEvent(deps, me.workspaceId, {
    type: "desk.conversation_updated",
    conversationId: conv.id,
    bridgeId: bridge.id,
  });
  await dispatchOutbound(deps, reset.id, opts);
  return toDeskMessage(reset);
}

export async function createDeskDraft(
  deps: AppDeps,
  me: WorkspaceMember,
  cid: string,
  input: T.CreateDeskDraftInput,
): Promise<T.DeskDraftResult> {
  const done = await runDeskDraft(deps, me, cid, { instruction: input.instruction });
  if (!done.ok)
    throw done.code === "budget" || done.code === "routine_budget"
      ? new HttpError(409, "desk.draft_budget", done.error)
      : new HttpError(502, "desk.draft_failed", done.error);
  const text = done.text.trim();
  const note = input.saveAsNote
    ? toDeskMessage(
        await saveAuthorizedDeskNote(
          deps,
          me,
          cid,
          {
            senderType: "agent",
            senderId: null,
            senderName: done.sectorName,
            body: text,
            runId: done.runId,
          },
          { expectedSectorId: done.sectorId },
        ),
      )
    : undefined;
  return { text, agentId: null, runId: done.runId, ...(note ? { note } : {}) };
}

export function dispatchDeskOutboundMessage(
  deps: AppDeps,
  messageId: string,
  opts?: RuntimeOpts,
): Promise<boolean> {
  return dispatchOutbound(deps, messageId, opts);
}

export const resolveDeskConversationTarget = resolveTargetOf;
export const assertDeskProvider = assertProvider;
