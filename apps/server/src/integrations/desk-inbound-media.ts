import type * as T from "@vanr/contract";
import { isTextual, isZipDocument, SNIFF_BYTES, sniffType } from "@vanr/core/file-type";
import { injectionNotice, injectionSignals } from "@vanr/core/injection";
import { type DeskInbound, type DeskInboundAttachment, MAX_DESK_TURN_IMAGES } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { IMAGE_MEDIA_TYPES, type ImageMediaType } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { AppDeps } from "../context";
import { extractInWorker, MAX_AUDIO_BYTES, WHISPER_TIMEOUT_MS } from "../drive/extract";
import { badRequest, HttpError, notFound } from "../http";
import { attachmentSummary } from "./desk-media";
import { type NetPolicy, netPolicy, preparePinnedRequest, type Resolver, raceSignal } from "./net";

const { externalBridges: bridges, externalMessages: msgs } = schema;

export const MAX_DESK_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_DESK_IMAGE_DIM = 1280;
export const MAX_DESK_EXTRACTED_CHARS = 12_000;
export const MAX_DESK_ATTACHMENTS_PROCESSED = 5;
export const DESK_MEDIA_TIMEOUT_MS = 15_000;

const MAX_IMAGE_INPUT_PIXELS = 40_000_000;
const MAX_META_JSON_BYTES = 16 * 1024;
const MAX_TRANSCRIPTION_RESP_BYTES = 1024 * 1024;
const MAX_MERGED_SIGNALS = 5;
const SAFE_KEY_ID = /^[A-Za-z0-9_-]{1,80}$/;
const IMAGE_TYPE_RE = /^image\/(png|jpeg|gif|webp|avif|bmp|heic)$/;
const AUDIO_TYPE_RE = /^audio\/(mpeg|wav|ogg|mp4|webm|flac)$/;
const ANY_AUDIO_MIME_RE = /^audio\/[a-z0-9.+-]+$/;
const META_PROVIDERS = new Set<T.DeskProvider>(["whatsapp_cloud", "instagram_meta", "messenger_meta"]);
const META_TOKEN_HOSTS = new Set(["graph.facebook.com", "graph.instagram.com", "lookaside.fbsbx.com"]);
const MODEL_IMAGE_TYPES = new Set<string>(IMAGE_MEDIA_TYPES);
const TEXT_ONLY_MODELS = new Set([
  "deepseek-flash",
  "deepseek-v4-pro",
  "codestral-2508",
  "mercury-2",
  "mercury-2.5",
  "mercury-3",
]);

export type DeskTranscribeFn = (input: {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  signal: AbortSignal;
}) => Promise<string>;

export type DeskTranscribeResult =
  | { ok: true; text: string }
  | { ok: false; code: "transcription_unavailable" | "audio_too_large" | "transcription_failed" };

export type DeskMediaDownloadResult =
  | { ok: true; bytes: Uint8Array; mimeType?: string }
  | {
      ok: false;
      code:
        | "missing_media_url"
        | "blocked_host"
        | "invalid_url"
        | "redirect_blocked"
        | "media_too_large"
        | "download_failed";
    };

export interface DownloadProviderAttachmentInput {
  provider: T.DeskProvider;
  baseUrl: string | null;
  apiToken: string;
  clientToken?: string | null;
  attachment: T.DeskAttachment;
  policy?: NetPolicy;
  signal: AbortSignal;
  fetch?: typeof fetch;
  resolve?: Resolver;
}

export interface DeskModelImage {
  mediaType: ImageMediaType;
  data: string;
}

export interface IngestDeskMediaInput {
  workspaceId: string;
  messageId: string;
  expectedEpoch: number;
  provider: T.DeskProvider;
  baseUrl: string | null;
  apiToken: string;
  clientToken?: string | null;
  inlineBlobs?: readonly (Uint8Array | null | undefined)[];
  signal?: AbortSignal;
  fetch?: typeof fetch;
  resolve?: Resolver;
}

const boundTranscribers = new WeakMap<object, DeskTranscribeFn>();
const inFlightMedia = new Map<string, { workspaceId: string; promise: Promise<T.DeskAttachment[]> }>();

export function deskMediaBlobKey(workspaceId: string, messageId: string, index: number): string {
  if (!SAFE_KEY_ID.test(workspaceId)) throw new Error("Invalid workspaceId for desk media blob key");
  if (!SAFE_KEY_ID.test(messageId)) throw new Error("Invalid messageId for desk media blob key");
  if (!Number.isInteger(index) || index < 0 || index > 9) {
    throw new Error("Invalid attachment index for desk media blob key");
  }
  return `desk-media/${workspaceId}/${messageId}/${index}`;
}

export function bindDeskMediaTranscriber(config: object, fn: DeskTranscribeFn | null): void {
  if (fn) boundTranscribers.set(config, fn);
  else boundTranscribers.delete(config);
}

function cleanExtractedText(raw: string): string {
  let out = "";
  let started = false;
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    const keep = code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    if (!keep) continue;
    if (!started) {
      if (code === 9 || code === 10 || code === 13 || code === 32) continue;
      started = true;
    }
    out += ch;
    if (out.length >= MAX_DESK_EXTRACTED_CHARS) break;
  }
  return out.trimEnd();
}

const stripMediaError = ({ mediaError: _, ...rest }: T.DeskAttachment): T.DeskAttachment => rest;
const isPending = (a: T.DeskAttachment): boolean =>
  a.mediaStatus === undefined || a.mediaStatus === "pending";
const mimeBase = (raw: string | null | undefined): string => raw?.split(";")[0]?.trim().toLowerCase() ?? "";

function canSendCredentials(provider: T.DeskProvider, url: URL, baseUrl: string | null): boolean {
  if (baseUrl) {
    try {
      if (url.origin === new URL(baseUrl).origin) return true;
    } catch {}
  }
  return META_PROVIDERS.has(provider) && url.protocol === "https:" && META_TOKEN_HOSTS.has(url.hostname);
}

function authHeadersFor(
  provider: T.DeskProvider,
  apiToken: string,
  clientToken?: string | null,
): Record<string, string> {
  if (provider === "uazapi") return apiToken ? { token: apiToken } : {};
  if (provider === "zapi") {
    const token = clientToken || apiToken;
    return token ? { "client-token": token } : {};
  }
  return provider !== "email_imap" && apiToken ? { authorization: `Bearer ${apiToken}` } : {};
}

async function readCappedBody(res: Response, limit: number): Promise<Uint8Array | null> {
  const rawLength = res.headers.get("content-length");
  if (rawLength !== null && /^\d+$/.test(rawLength.trim()) && Number(rawLength) > limit) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > limit) return null;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

async function pinnedGetBytes(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  policy: NetPolicy,
  signal: AbortSignal,
  limit: number,
  overflowCode: "media_too_large" | "download_failed",
): Promise<DeskMediaDownloadResult> {
  try {
    const prepared = await preparePinnedRequest(fetchFn, url, { method: "GET", headers, signal }, policy);
    const res = await prepared.send();
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: "redirect_blocked" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: "download_failed" };
    }
    const bytes = await readCappedBody(res, limit);
    if (!bytes) return { ok: false, code: overflowCode };
    const contentType = mimeBase(res.headers.get("content-type"));
    return contentType ? { ok: true, bytes, mimeType: contentType } : { ok: true, bytes };
  } catch (err) {
    if (err instanceof HttpError && (err.code === "blocked_host" || err.code === "invalid_url")) {
      return { ok: false, code: err.code };
    }
    return { ok: false, code: "download_failed" };
  }
}

export async function transcribeDeskAudio(
  deps: Pick<AppDeps, "config" | "fetchExternal">,
  input: {
    bytes: Uint8Array;
    mimeType: string;
    fileName: string;
    signal: AbortSignal;
    fetch?: typeof fetch;
    resolve?: Resolver;
  },
): Promise<DeskTranscribeResult> {
  if (input.bytes.byteLength > MAX_AUDIO_BYTES) return { ok: false, code: "audio_too_large" };
  const bound = boundTranscribers.get(deps.config);
  if (bound) {
    try {
      const { bytes, mimeType, fileName, signal } = input;
      const text = await raceSignal(bound({ bytes, mimeType, fileName, signal }), signal);
      return { ok: true, text: text.trim() };
    } catch {
      return { ok: false, code: "transcription_failed" };
    }
  }

  const whisperUrl = deps.config.drive.whisperUrl;
  const deskTranscription = deps.config.desk.transcription;
  if (!whisperUrl && !deskTranscription) return { ok: false, code: "transcription_unavailable" };

  const fetchFn = input.fetch ?? deps.fetchExternal;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(WHISPER_TIMEOUT_MS)]);
  const form = new FormData();
  form.set(
    "file",
    new Blob([new Uint8Array(input.bytes)], { type: input.mimeType || "application/octet-stream" }),
    input.fileName || "audio",
  );
  form.set("response_format", "json");

  try {
    let res: Response;
    if (whisperUrl) {
      form.set("language", "auto");
      res = await fetchFn(`${whisperUrl.replace(/\/+$/, "")}/inference`, {
        method: "POST",
        body: form,
        signal,
      });
    } else {
      const cfg = deskTranscription as NonNullable<typeof deskTranscription>;
      form.set("model", cfg.model);
      const trimmed = cfg.url.replace(/\/+$/, "");
      const endpoint = /\/(?:openai\/)?v1$/i.test(trimmed) ? `${trimmed}/audio/transcriptions` : trimmed;
      const policy: NetPolicy = {
        ...netPolicy(deps.config.integrations),
        ...(input.resolve ? { resolve: input.resolve } : {}),
      };
      const headers: Record<string, string> = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {};
      const prepared = await preparePinnedRequest(
        fetchFn,
        endpoint,
        { method: "POST", headers, body: form, signal },
        policy,
      );
      res = await prepared.send();
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: "transcription_failed" };
    }
    const raw = await readCappedBody(res, MAX_TRANSCRIPTION_RESP_BYTES);
    if (!raw) return { ok: false, code: "transcription_failed" };
    const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as { text?: unknown };
    return typeof parsed.text === "string"
      ? { ok: true, text: parsed.text.trim() }
      : { ok: false, code: "transcription_failed" };
  } catch {
    return { ok: false, code: "transcription_failed" };
  }
}

export async function downloadProviderAttachment(
  input: DownloadProviderAttachmentInput,
): Promise<DeskMediaDownloadResult> {
  if (input.provider === "email_imap") return { ok: false, code: "missing_media_url" };
  const basePolicy = input.policy ?? { allowPrivate: false, allowPlaintext: false };
  const policy: NetPolicy = input.resolve ? { ...basePolicy, resolve: input.resolve } : basePolicy;
  const fetchFn = input.fetch ?? fetch;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(DESK_MEDIA_TIMEOUT_MS)]);

  let targetUrl = input.attachment.url?.trim() || "";
  if (input.provider === "whatsapp_cloud" && !targetUrl) {
    const mediaId = input.attachment.id?.trim();
    const base = input.baseUrl?.replace(/\/+$/, "");
    if (!mediaId || !base) return { ok: false, code: "missing_media_url" };
    const meta = await pinnedGetBytes(
      fetchFn,
      `${base}/${encodeURIComponent(mediaId)}`,
      { accept: "application/json", ...authHeadersFor(input.provider, input.apiToken, input.clientToken) },
      policy,
      signal,
      MAX_META_JSON_BYTES,
      "download_failed",
    );
    if (!meta.ok) return meta;
    try {
      const parsed = JSON.parse(Buffer.from(meta.bytes).toString("utf8")) as { url?: unknown };
      targetUrl = typeof parsed.url === "string" ? parsed.url.trim() : "";
    } catch {
      return { ok: false, code: "download_failed" };
    }
  }

  if (!targetUrl) return { ok: false, code: "missing_media_url" };
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    return { ok: false, code: "invalid_url" };
  }
  const headers = canSendCredentials(input.provider, parsedUrl, input.baseUrl)
    ? authHeadersFor(input.provider, input.apiToken, input.clientToken)
    : {};
  return pinnedGetBytes(fetchFn, targetUrl, headers, policy, signal, MAX_DESK_MEDIA_BYTES, "media_too_large");
}

export async function processAttachmentBytes(
  deps: Pick<AppDeps, "config" | "blobs" | "fetchExternal">,
  input: {
    workspaceId: string;
    messageId: string;
    index: number;
    attachment: T.DeskAttachment;
    bytes: Uint8Array;
    signal: AbortSignal;
    fetch?: typeof fetch;
    resolve?: Resolver;
  },
): Promise<T.DeskAttachment> {
  const base = stripMediaError(input.attachment);
  if (input.bytes.byteLength > MAX_DESK_MEDIA_BYTES) {
    return { ...base, mediaStatus: "failed", mediaError: "media_too_large" };
  }
  if (input.bytes.byteLength === 0) {
    return { ...base, mediaStatus: "unsupported", mediaError: "unsupported_type" };
  }
  const fileName = input.attachment.name ?? "file";
  const sniffed = sniffType(input.bytes.subarray(0, SNIFF_BYTES), fileName);
  const declaredMime = mimeBase(input.attachment.mimeType);
  const resolvedType = sniffed ?? (ANY_AUDIO_MIME_RE.test(declaredMime) ? declaredMime : "");
  const kind = input.attachment.kind.trim().toLowerCase();

  if (IMAGE_TYPE_RE.test(resolvedType)) {
    try {
      const processed = await sharp(input.bytes, {
        limitInputPixels: MAX_IMAGE_INPUT_PIXELS,
        animated: false,
      })
        .rotate()
        .resize(MAX_DESK_IMAGE_DIM, MAX_DESK_IMAGE_DIM, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
      const out = new Uint8Array(processed);
      await deps.blobs.put(
        deskMediaBlobKey(input.workspaceId, input.messageId, input.index),
        out,
        "image/jpeg",
      );
      return { ...base, mediaStatus: "ready", storedMimeType: "image/jpeg", size: out.byteLength };
    } catch {
      return { ...base, mediaStatus: "failed", mediaError: "image_processing_failed" };
    }
  }

  const isAudioKind = kind === "audio" || kind === "voice";
  if (
    AUDIO_TYPE_RE.test(resolvedType) ||
    (isAudioKind && (!resolvedType || resolvedType.startsWith("audio/")))
  ) {
    const result = await transcribeDeskAudio(deps, {
      bytes: input.bytes,
      mimeType: resolvedType || declaredMime || "application/octet-stream",
      fileName,
      signal: input.signal,
      fetch: input.fetch,
      resolve: input.resolve,
    });
    if (!result.ok) {
      return {
        ...base,
        mediaStatus: result.code === "transcription_unavailable" ? "unsupported" : "failed",
        mediaError: result.code,
      };
    }
    return { ...base, mediaStatus: "ready", extractedText: cleanExtractedText(result.text) };
  }

  if (
    resolvedType === "application/pdf" ||
    isZipDocument(resolvedType) ||
    resolvedType === "text/html" ||
    isTextual(resolvedType)
  ) {
    if (input.signal.aborted) {
      return { ...base, mediaStatus: "failed", mediaError: "extraction_failed" };
    }
    try {
      const pages = await raceSignal(
        extractInWorker(input.bytes.slice(), resolvedType, DESK_MEDIA_TIMEOUT_MS),
        input.signal,
      );
      const joined = pages
        .map((page) => page.markdown.trim())
        .filter(Boolean)
        .join("\n\n");
      return { ...base, mediaStatus: "ready", extractedText: cleanExtractedText(joined) };
    } catch {
      return { ...base, mediaStatus: "failed", mediaError: "extraction_failed" };
    }
  }

  return { ...base, mediaStatus: "unsupported", mediaError: "unsupported_type" };
}

function mergeUntrustedMeta(
  prevMeta: T.DeskUntrustedMeta | null,
  fallbackSource: string,
  noticeSource: "email" | "external channel",
  extractedTexts: readonly string[],
): T.DeskUntrustedMeta | null {
  if (!extractedTexts.length) return prevMeta;
  const newSigs = injectionSignals(...extractedTexts);
  if (!newSigs.length) return prevMeta;
  const prevSigs = prevMeta?.injectionSignals ?? [];
  const seenKinds = new Set(prevSigs.map((sig) => sig.kind));
  const addedSigs = newSigs.filter((sig) => !seenKinds.has(sig.kind));
  if (!addedSigs.length) return prevMeta;
  const mergedSigs = [...prevSigs, ...addedSigs].slice(0, MAX_MERGED_SIGNALS);
  const newNotice = injectionNotice(noticeSource, ...extractedTexts);
  const notice = prevMeta?.notice ? `${prevMeta.notice} ${newNotice}` : newNotice;
  return {
    ...(prevMeta ?? { source: fallbackSource }),
    injectionSignals: mergedSigs,
    ...(notice ? { notice } : {}),
  };
}

async function runIngestDeskMedia(deps: AppDeps, input: IngestDeskMediaInput): Promise<T.DeskAttachment[]> {
  const [initial] = await deps.db
    .select()
    .from(msgs)
    .where(and(eq(msgs.workspaceId, input.workspaceId), eq(msgs.id, input.messageId)));
  if (!initial || initial.destinationEpoch !== input.expectedEpoch) {
    return initial?.attachmentsJson ?? [];
  }
  const current = initial.attachmentsJson ?? [];
  if (!current.some(isPending)) return current;

  const signal = input.signal ?? new AbortController().signal;
  const policy = netPolicy(deps.config.integrations);
  const next = current.map((item) => ({ ...item }));
  const writtenKeys: string[] = [];

  for (let i = 0; i < current.length; i++) {
    const attachment = current[i];
    if (!attachment || !isPending(attachment)) continue;
    if (i >= MAX_DESK_ATTACHMENTS_PROCESSED) {
      next[i] = {
        ...stripMediaError(attachment),
        mediaStatus: "unsupported",
        mediaError: "too_many_attachments",
      };
      continue;
    }
    const inline = input.inlineBlobs?.[i];
    let bytes: Uint8Array;
    if (inline !== undefined && inline !== null) {
      bytes = inline;
    } else {
      const downloaded = await downloadProviderAttachment({
        provider: input.provider,
        baseUrl: input.baseUrl,
        apiToken: input.apiToken,
        clientToken: input.clientToken,
        attachment,
        policy,
        signal,
        fetch: input.fetch ?? deps.fetchExternal,
        resolve: input.resolve,
      });
      if (!downloaded.ok) {
        next[i] = { ...stripMediaError(attachment), mediaStatus: "failed", mediaError: downloaded.code };
        continue;
      }
      bytes = downloaded.bytes;
    }
    const processed = await processAttachmentBytes(deps, {
      workspaceId: input.workspaceId,
      messageId: input.messageId,
      index: i,
      attachment,
      bytes,
      signal,
      fetch: input.fetch,
      resolve: input.resolve,
    });
    if (processed.mediaStatus === "ready" && processed.storedMimeType) {
      writtenKeys.push(deskMediaBlobKey(input.workspaceId, input.messageId, i));
    }
    next[i] = processed;
  }

  const saved = await deps.db.transaction(async (tx) => {
    const [bridge] = await tx
      .select({ id: bridges.id, provider: bridges.provider, destinationEpoch: bridges.destinationEpoch })
      .from(bridges)
      .where(and(eq(bridges.workspaceId, input.workspaceId), eq(bridges.id, initial.bridgeId)))
      .for("share");
    if (!bridge || bridge.destinationEpoch !== input.expectedEpoch) return { status: "stale" as const };

    const [locked] = await tx
      .select()
      .from(msgs)
      .where(and(eq(msgs.workspaceId, input.workspaceId), eq(msgs.id, input.messageId)))
      .for("update");
    if (!locked || locked.destinationEpoch !== input.expectedEpoch) return { status: "stale" as const };

    let updatedAny = false;
    const merged = locked.attachmentsJson.map((existing, i) => {
      const candidate = next[i];
      if (isPending(existing) && candidate && !isPending(candidate)) {
        updatedAny = true;
        return candidate;
      }
      return existing;
    });
    if (!updatedAny) return { status: "noop" as const, attachments: locked.attachmentsJson };

    const extractedTexts = merged
      .map((item) => item.extractedText)
      .filter((text): text is string => Boolean(text));
    const noticeSource = bridge.provider === "email_imap" ? "email" : "external channel";
    const fallbackSource = `external:${bridge.provider}:${bridge.id}:${locked.senderId ?? "unknown"}`;
    const nextMeta = mergeUntrustedMeta(
      locked.untrustedMetaJson,
      fallbackSource,
      noticeSource,
      extractedTexts,
    );

    await tx
      .update(msgs)
      .set({ attachmentsJson: merged, untrustedMetaJson: nextMeta, updatedAt: deps.now() })
      .where(eq(msgs.id, locked.id));

    return {
      status: "updated" as const,
      conversationId: locked.conversationId,
      bridgeId: locked.bridgeId,
      attachments: merged,
    };
  });

  if (saved.status === "stale") {
    for (const key of writtenKeys) await deps.blobs.delete(key).catch(() => {});
    return current;
  }
  if (saved.status === "noop") return saved.attachments;

  deps.hub.toWorkspace(input.workspaceId, {
    type: "desk.conversation_updated",
    conversationId: saved.conversationId,
    bridgeId: saved.bridgeId,
  });
  return saved.attachments;
}

export function ingestDeskMessageMedia(
  deps: AppDeps,
  input: IngestDeskMediaInput,
): Promise<T.DeskAttachment[]> {
  const existing = inFlightMedia.get(input.messageId);
  if (existing && existing.workspaceId === input.workspaceId) return existing.promise;
  if (existing) return runIngestDeskMedia(deps, input);
  const promise = runIngestDeskMedia(deps, input).finally(() => {
    if (inFlightMedia.get(input.messageId)?.promise === promise) inFlightMedia.delete(input.messageId);
  });
  inFlightMedia.set(input.messageId, { workspaceId: input.workspaceId, promise });
  return promise;
}

export async function awaitPendingDeskMedia(
  messageIds: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const pending = messageIds
    .map((id) => inFlightMedia.get(id)?.promise)
    .filter((promise): promise is Promise<T.DeskAttachment[]> => promise !== undefined);
  if (!pending.length) return;
  await raceSignal(
    Promise.allSettled(pending).then(() => undefined),
    signal,
  );
}

export function hasPendingDeskMedia(attachments: readonly T.DeskAttachment[]): boolean {
  return attachments.some((item) => isPending(item));
}

export function scheduleDeskMediaIngest(deps: AppDeps, input: IngestDeskMediaInput): void {
  deps.runtime.track(
    ingestDeskMessageMedia(deps, input).catch(() => {}),
    "desk.media_ingest",
  );
}

export async function prepareTurnInboundMedia<M extends { id: string; attachmentsJson: T.DeskAttachment[] }>(
  load: () => Promise<M[]>,
  ingest: ((messageId: string, signal: AbortSignal) => Promise<void>) | undefined,
  signal: AbortSignal,
): Promise<M[]> {
  let inbound = await load();
  if (!inbound.some((m) => m.attachmentsJson.length > 0)) return inbound;
  await awaitPendingDeskMedia(
    inbound.map((m) => m.id),
    signal,
  );
  inbound = await load();
  let ran = false;
  for (const m of inbound) {
    if (hasPendingDeskMedia(m.attachmentsJson) && ingest) {
      await ingest(m.id, signal);
      ran = true;
    }
  }
  return ran ? load() : inbound;
}

export function toDeskRuntimeAttachments(attachments: readonly T.DeskAttachment[]): DeskInboundAttachment[] {
  return attachments.map((item) => ({
    kind: item.kind,
    ...(item.name ? { name: item.name } : {}),
    status: item.mediaStatus ?? "pending",
    ...(item.extractedText ? { extractedText: item.extractedText } : {}),
    ...(item.mediaError ? { error: item.mediaError } : {}),
  }));
}

export function formatDeskExtractedText(
  attachments: readonly T.DeskAttachment[],
  maxPerAttachment = 4_000,
): string {
  const parts: string[] = [];
  for (const item of attachments) {
    if (item.mediaStatus !== "ready" || !item.extractedText?.trim()) continue;
    const label =
      item.kind === "audio" || item.kind === "voice" ? "audio transcript" : item.name || item.kind;
    parts.push(`[${label}: ${item.extractedText.trim().slice(0, maxPerAttachment)}]`);
  }
  return parts.join("\n");
}

export function formatDeskHistoryText(body: string, attachments: readonly T.DeskAttachment[]): string {
  return [body || attachmentSummary(attachments), formatDeskExtractedText(attachments)]
    .filter(Boolean)
    .join("\n");
}

export async function buildDeskTurnBatch(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  inbound: readonly { id: string; body: string; createdAt: Date; attachmentsJson: T.DeskAttachment[] }[],
): Promise<DeskInbound[]> {
  const imagesByMsg = await loadDeskMessageImagesByMessage(
    deps,
    workspaceId,
    inbound.map((m) => ({ id: m.id, attachments: m.attachmentsJson })),
    MAX_DESK_TURN_IMAGES,
  );
  return inbound.map((m) => ({
    id: m.id,
    text: m.body || attachmentSummary(m.attachmentsJson),
    at: m.createdAt,
    images: imagesByMsg.get(m.id),
    attachments: toDeskRuntimeAttachments(m.attachmentsJson),
  }));
}

export async function readDeskAttachmentBlob(
  deps: Pick<AppDeps, "db" | "blobs">,
  workspaceId: string,
  conversationId: string,
  messageId: string,
  rawIndex: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  if (!/^[0-9]$/.test(rawIndex)) throw badRequest("Invalid attachment index", { field: "index" });
  const index = Number(rawIndex);
  const [msg] = await deps.db
    .select({ id: msgs.id, attachmentsJson: msgs.attachmentsJson })
    .from(msgs)
    .where(
      and(eq(msgs.id, messageId), eq(msgs.conversationId, conversationId), eq(msgs.workspaceId, workspaceId)),
    );
  const att = msg?.attachmentsJson[index];
  if (!msg || !att || att.mediaStatus !== "ready" || !att.storedMimeType?.startsWith("image/"))
    throw notFound("Attachment not found");
  const blob = await deps.blobs.get(deskMediaBlobKey(workspaceId, msg.id, index));
  if (!blob) throw notFound("Attachment not found");
  return blob;
}

export async function loadDeskMessageImagesByMessage(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  messages: readonly { id: string; attachments: readonly T.DeskAttachment[] }[],
  maxImages = 4,
): Promise<Map<string, DeskModelImage[]>> {
  const out = new Map<string, DeskModelImage[]>();
  if (maxImages <= 0) return out;
  let total = 0;
  for (const msg of messages) {
    for (const [index, attachment] of msg.attachments.entries()) {
      if (total >= maxImages) return out;
      if (attachment.mediaStatus !== "ready" || !attachment.storedMimeType) continue;
      if (!MODEL_IMAGE_TYPES.has(attachment.storedMimeType)) continue;
      let key: string;
      try {
        key = deskMediaBlobKey(workspaceId, msg.id, index);
      } catch {
        continue;
      }
      const blob = await deps.blobs.get(key);
      if (!blob) continue;
      const list = out.get(msg.id) ?? [];
      list.push({
        mediaType: attachment.storedMimeType as ImageMediaType,
        data: Buffer.from(blob.bytes).toString("base64"),
      });
      out.set(msg.id, list);
      total++;
    }
  }
  return out;
}

export async function loadDeskMessageImages(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  messages: readonly { id: string; attachments: readonly T.DeskAttachment[] }[],
  maxImages = 4,
): Promise<DeskModelImage[]> {
  return [...(await loadDeskMessageImagesByMessage(deps, workspaceId, messages, maxImages)).values()].flat();
}

export function modelSupportsVision(modelId: string, _providerKind: string): boolean {
  return !TEXT_ONLY_MODELS.has(modelId.trim().toLowerCase());
}
