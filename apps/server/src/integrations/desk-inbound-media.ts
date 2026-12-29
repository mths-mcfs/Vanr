import type * as T from "@vanr/contract";
import { isTextual, isZipDocument, SNIFF_BYTES, sniffType } from "@vanr/core/file-type";
import { injectionNotice, injectionSignals } from "@vanr/core/injection";
import { storableText } from "@vanr/core/props";
import { MAX_DESK_ATTACHMENT_TEXT_CHARS } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { AppDeps } from "../context";
import { emitDeskConversationEvent } from "../desk/access";
import { extractInWorker, MAX_AUDIO_BYTES, WHISPER_TIMEOUT_MS } from "../drive/extract";
import { HttpError } from "../http";
import { deskMediaBlobKey, hasPendingDeskMedia } from "./desk-inbound-media-helpers";
import {
  type NetPolicy,
  netPolicy,
  preparePinnedRequest,
  type Resolver,
  raceSignal,
  rawFetchOf,
} from "./net";

export {
  buildDeskTurnBatch,
  type DeskModelImage,
  deskAttachmentBlobKey,
  deskMediaBlobKey,
  formatDeskExtractedText,
  formatDeskHistoryText,
  hasPendingDeskMedia,
  loadDeskMessageImages,
  loadDeskMessageImagesByMessage,
  modelSupportsVision,
  readDeskAttachmentBlob,
  toDeskRuntimeAttachments,
} from "./desk-inbound-media-helpers";

const { externalBridges: bridges, externalMessages: msgs } = schema;

export const MAX_DESK_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_DESK_IMAGE_DIM = 1280;
export const MAX_DESK_EXTRACTED_CHARS = MAX_DESK_ATTACHMENT_TEXT_CHARS;
export const MAX_DESK_ATTACHMENTS_PROCESSED = 5;
export const DESK_MEDIA_TIMEOUT_MS = 15_000;

const MAX_IMAGE_INPUT_PIXELS = 40_000_000;
const MAX_META_JSON_BYTES = 16 * 1024;
const MAX_TRANSCRIPTION_RESP_BYTES = 1024 * 1024;
const MAX_MERGED_SIGNALS = 5;
const IMAGE_TYPE_RE = /^image\/(png|jpeg|gif|webp|avif|bmp|heic)$/;
const AUDIO_TYPE_RE = /^audio\/(mpeg|wav|ogg|mp4|webm|flac)$/;
const ANY_AUDIO_MIME_RE = /^audio\/[a-z0-9.+-]+$/;
const META_PROVIDERS = new Set<T.DeskProvider>(["whatsapp_cloud", "instagram_meta", "messenger_meta"]);
const META_TOKEN_HOSTS = new Set(["graph.facebook.com", "graph.instagram.com", "lookaside.fbsbx.com"]);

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

export function bindDeskMediaTranscriber(config: object, fn: DeskTranscribeFn | null): void {
  if (fn) boundTranscribers.set(config, fn);
  else boundTranscribers.delete(config);
}

function cleanExtractedText(raw: string): string {
  const clean = storableText(raw);
  let out = "";
  let started = false;
  for (const ch of clean) {
    const code = ch.charCodeAt(0);
    const keep = ch.length > 1 || code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    if (!keep) continue;
    if (!started) {
      if (code === 9 || code === 10 || code === 13 || code === 32) continue;
      started = true;
    }
    if (out.length + ch.length > MAX_DESK_EXTRACTED_CHARS) break;
    out += ch;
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
      const endpoint = new URL(whisperUrl);
      endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/inference`;
      res = await rawFetchOf(fetchFn)(endpoint.toString(), {
        method: "POST",
        body: form,
        signal,
        redirect: "manual",
      });
    } else {
      const cfg = deskTranscription as NonNullable<typeof deskTranscription>;
      form.set("model", cfg.model);
      const parsedUrl = new URL(cfg.url);
      const pathname = parsedUrl.pathname.replace(/\/+$/, "");
      parsedUrl.pathname = /\/(?:openai\/)?v1$/i.test(pathname)
        ? `${pathname}/audio/transcriptions`
        : pathname;
      const endpoint = parsedUrl.toString();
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

type PreparedAttachment = { attachment: T.DeskAttachment; imageBytes?: Uint8Array };

async function prepareAttachmentBytes(
  deps: Pick<AppDeps, "config" | "fetchExternal">,
  input: {
    attachment: T.DeskAttachment;
    bytes: Uint8Array;
    signal: AbortSignal;
    fetch?: typeof fetch;
    resolve?: Resolver;
  },
): Promise<PreparedAttachment> {
  const base = stripMediaError(input.attachment);
  if (input.bytes.byteLength > MAX_DESK_MEDIA_BYTES) {
    return { attachment: { ...base, mediaStatus: "failed", mediaError: "media_too_large" } };
  }
  if (input.bytes.byteLength === 0) {
    return { attachment: { ...base, mediaStatus: "unsupported", mediaError: "unsupported_type" } };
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
      return {
        attachment: { ...base, mediaStatus: "ready", storedMimeType: "image/jpeg", size: out.byteLength },
        imageBytes: out,
      };
    } catch {
      return { attachment: { ...base, mediaStatus: "failed", mediaError: "image_processing_failed" } };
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
        attachment: {
          ...base,
          mediaStatus: result.code === "transcription_unavailable" ? "unsupported" : "failed",
          mediaError: result.code,
        },
      };
    }
    return {
      attachment: { ...base, mediaStatus: "ready", extractedText: cleanExtractedText(result.text) },
    };
  }

  if (
    resolvedType === "application/pdf" ||
    isZipDocument(resolvedType) ||
    resolvedType === "text/html" ||
    isTextual(resolvedType)
  ) {
    if (input.signal.aborted) {
      return { attachment: { ...base, mediaStatus: "failed", mediaError: "extraction_failed" } };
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
      return {
        attachment: { ...base, mediaStatus: "ready", extractedText: cleanExtractedText(joined) },
      };
    } catch {
      return { attachment: { ...base, mediaStatus: "failed", mediaError: "extraction_failed" } };
    }
  }

  return { attachment: { ...base, mediaStatus: "unsupported", mediaError: "unsupported_type" } };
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
  const prepared = await prepareAttachmentBytes(deps, input);
  if (prepared.imageBytes) {
    try {
      await deps.blobs.put(
        deskMediaBlobKey(input.workspaceId, input.messageId, input.index),
        prepared.imageBytes,
        "image/jpeg",
      );
    } catch {
      return {
        ...stripMediaError(input.attachment),
        mediaStatus: "failed",
        mediaError: "image_processing_failed",
      };
    }
  }
  return prepared.attachment;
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

type StoredDeskAttachment = T.DeskAttachment & { storedBlobToken?: string };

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
  if (signal.aborted) return current;

  const [initialBridge] = await deps.db
    .select({ id: bridges.id, destinationEpoch: bridges.destinationEpoch })
    .from(bridges)
    .where(and(eq(bridges.workspaceId, input.workspaceId), eq(bridges.id, initial.bridgeId)));
  if (!initialBridge || initialBridge.destinationEpoch !== input.expectedEpoch) {
    return current;
  }

  const policy = netPolicy(deps.config.integrations);
  const next: StoredDeskAttachment[] = current.map((item) => ({ ...item }));
  const pendingBlobs = new Map<number, Uint8Array>();

  for (let i = 0; i < current.length; i++) {
    if (signal.aborted) return current;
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
      if (signal.aborted) return current;
      if (!downloaded.ok) {
        next[i] = { ...stripMediaError(attachment), mediaStatus: "failed", mediaError: downloaded.code };
        continue;
      }
      bytes = downloaded.bytes;
    }
    const prepared = await prepareAttachmentBytes(deps, {
      attachment,
      bytes,
      signal,
      fetch: input.fetch,
      resolve: input.resolve,
    });
    if (signal.aborted) return current;
    if (prepared.imageBytes) pendingBlobs.set(i, prepared.imageBytes);
    next[i] = prepared.attachment;
  }

  if (signal.aborted) return current;

  const stagedBlobs = new Map<number, { key: string; token: string }>();
  let wonIndices = new Set<number>();
  let txUncertain = false;
  let saved:
    | { status: "stale" }
    | { status: "noop"; attachments: StoredDeskAttachment[] }
    | {
        status: "updated";
        conversationId: string;
        bridgeId: string;
        attachments: StoredDeskAttachment[];
        wonIndices: number[];
      };

  try {
    for (const [i, imageBytes] of pendingBlobs) {
      if (signal.aborted) return current;
      const token = newId("dmb");
      const key = deskMediaBlobKey(input.workspaceId, input.messageId, i, token);
      stagedBlobs.set(i, { key, token });
      await deps.blobs.put(key, imageBytes, "image/jpeg");
      const item = next[i];
      if (item) next[i] = { ...item, storedBlobToken: token };
    }
    if (signal.aborted) return current;

    txUncertain = true;
    saved = await deps.db.transaction(async (tx) => {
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
      const won: number[] = [];
      const merged: StoredDeskAttachment[] = locked.attachmentsJson.map((existing, i) => {
        const candidate = next[i];
        if (isPending(existing) && candidate && !isPending(candidate)) {
          updatedAny = true;
          won.push(i);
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
        wonIndices: won,
      };
    });
    txUncertain = false;
    if (saved.status === "updated") wonIndices = new Set(saved.wonIndices);
  } finally {
    if (stagedBlobs.size > 0) {
      if (txUncertain) {
        let persistedTokens: Set<string> | null = null;
        try {
          persistedTokens = await deps.db.transaction(async (tx) => {
            const [row] = await tx
              .select({ attachmentsJson: msgs.attachmentsJson })
              .from(msgs)
              .where(and(eq(msgs.workspaceId, input.workspaceId), eq(msgs.id, input.messageId)))
              .for("share");
            return new Set(
              (row?.attachmentsJson ?? [])
                .map((item) => item.storedBlobToken)
                .filter((token): token is string => typeof token === "string" && token.length > 0),
            );
          });
        } catch {
          persistedTokens = null;
        }
        if (persistedTokens !== null) {
          for (const { key, token } of stagedBlobs.values()) {
            if (!persistedTokens.has(token)) await deps.blobs.delete(key).catch(() => {});
          }
        }
      } else {
        for (const [index, { key }] of stagedBlobs) {
          if (!wonIndices.has(index)) await deps.blobs.delete(key).catch(() => {});
        }
      }
    }
  }

  if (saved.status === "stale") return current;
  if (saved.status === "noop") return saved.attachments;

  await emitDeskConversationEvent(deps, input.workspaceId, {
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
  if (input.signal?.aborted) return runIngestDeskMedia(deps, input);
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
  signal.throwIfAborted();
  let inbound = await load();
  if (!inbound.some((m) => m.attachmentsJson.length > 0)) return inbound;
  await awaitPendingDeskMedia(
    inbound.map((m) => m.id),
    signal,
  );
  signal.throwIfAborted();
  inbound = await load();
  let ran = false;
  for (const m of inbound) {
    if (hasPendingDeskMedia(m.attachmentsJson) && ingest) {
      signal.throwIfAborted();
      await ingest(m.id, signal);
      ran = true;
    }
  }
  if (!ran) return inbound;
  signal.throwIfAborted();
  return load();
}
