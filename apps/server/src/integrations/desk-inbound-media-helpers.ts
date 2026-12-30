import type * as T from "@vanr/contract";
import {
  type DeskInbound,
  type DeskInboundAttachment,
  type DeskReplyToContext,
  MAX_DESK_TURN_IMAGES,
} from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { IMAGE_MEDIA_TYPES, type ImageMediaType } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { extractUntrustedPromptMeta } from "../desk/context";
import { badRequest, notFound } from "../http";
import { attachmentSummary } from "./desk-media";

const { externalMessages: msgs } = schema;

const SAFE_KEY_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MODEL_IMAGE_TYPES = new Set<string>(IMAGE_MEDIA_TYPES);
const TEXT_ONLY_MODELS = new Set([
  "deepseek-flash",
  "deepseek-v4-pro",
  "codestral-2508",
  "mercury-2",
  "mercury-2.5",
  "mercury-3",
]);

export interface DeskModelImage {
  mediaType: ImageMediaType;
  data: string;
}

export function deskMediaBlobKey(
  workspaceId: string,
  messageId: string,
  index: number,
  token?: string,
): string {
  if (!SAFE_KEY_ID.test(workspaceId)) throw new Error("Invalid workspaceId for desk media blob key");
  if (!SAFE_KEY_ID.test(messageId)) throw new Error("Invalid messageId for desk media blob key");
  if (!Number.isInteger(index) || index < 0 || index > 9) {
    throw new Error("Invalid attachment index for desk media blob key");
  }
  if (token !== undefined) {
    if (!SAFE_KEY_ID.test(token)) throw new Error("Invalid blob token for desk media blob key");
    return `desk-media/${workspaceId}/${messageId}/${index}/${token}`;
  }
  return `desk-media/${workspaceId}/${messageId}/${index}`;
}

export function deskAttachmentBlobKey(
  workspaceId: string,
  messageId: string,
  index: number,
  attachment: Pick<T.DeskAttachment, "kind"> & { storedBlobToken?: string },
): string {
  return deskMediaBlobKey(workspaceId, messageId, index, attachment.storedBlobToken);
}

export function hasPendingDeskMedia(attachments: readonly T.DeskAttachment[]): boolean {
  return attachments.some((item) => item.mediaStatus === undefined || item.mediaStatus === "pending");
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

async function loadDeskMessageImagesWithCap(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  messages: readonly {
    id: string;
    attachments: readonly (T.DeskAttachment & { storedBlobToken?: string })[];
  }[],
  maxImages: number,
): Promise<{
  byMessage: Map<string, DeskModelImage[]>;
  omittedCount: number;
  lastOmittedIndex: number;
}> {
  const byMessage = new Map<string, DeskModelImage[]>();
  let total = 0;
  let omittedCount = 0;
  let lastOmittedIndex = -1;
  for (const [msgIndex, msg] of messages.entries()) {
    for (const [index, attachment] of msg.attachments.entries()) {
      if (attachment.mediaStatus !== "ready" || !attachment.storedMimeType) continue;
      if (!MODEL_IMAGE_TYPES.has(attachment.storedMimeType)) continue;
      let key: string;
      try {
        key = deskAttachmentBlobKey(workspaceId, msg.id, index, attachment);
      } catch {
        continue;
      }
      if (total >= maxImages) {
        omittedCount++;
        lastOmittedIndex = msgIndex;
        continue;
      }
      const blob = await deps.blobs.get(key);
      if (!blob) continue;
      const list = byMessage.get(msg.id) ?? [];
      list.push({
        mediaType: attachment.storedMimeType as ImageMediaType,
        data: Buffer.from(blob.bytes).toString("base64"),
      });
      byMessage.set(msg.id, list);
      total++;
    }
  }
  return { byMessage, omittedCount, lastOmittedIndex };
}

export async function loadDeskMessageImagesByMessage(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  messages: readonly { id: string; attachments: readonly T.DeskAttachment[] }[],
  maxImages = 4,
): Promise<Map<string, DeskModelImage[]>> {
  if (maxImages <= 0) return new Map();
  return (await loadDeskMessageImagesWithCap(deps, workspaceId, messages, maxImages)).byMessage;
}

export async function loadDeskMessageImages(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  messages: readonly { id: string; attachments: readonly T.DeskAttachment[] }[],
  maxImages = 4,
): Promise<DeskModelImage[]> {
  return [...(await loadDeskMessageImagesByMessage(deps, workspaceId, messages, maxImages)).values()].flat();
}

export async function buildDeskTurnBatch(
  deps: Pick<AppDeps, "blobs">,
  workspaceId: string,
  inbound: readonly {
    id: string;
    body: string;
    createdAt: Date;
    attachmentsJson: T.DeskAttachment[];
    untrustedMetaJson?: T.DeskUntrustedMeta | null;
  }[],
  replyToByMessage?: ReadonlyMap<string, DeskReplyToContext>,
): Promise<DeskInbound[]> {
  const { byMessage, omittedCount, lastOmittedIndex } = await loadDeskMessageImagesWithCap(
    deps,
    workspaceId,
    inbound.map((m) => ({ id: m.id, attachments: m.attachmentsJson })),
    MAX_DESK_TURN_IMAGES,
  );
  const omissionNote =
    omittedCount > 0
      ? `[${omittedCount} more image(s) from the customer were omitted: only the first ${MAX_DESK_TURN_IMAGES} are attached]`
      : "";
  return inbound.map((m, idx) => {
    const baseText = m.body || attachmentSummary(m.attachmentsJson);
    const text =
      omittedCount > 0 && idx === lastOmittedIndex
        ? [baseText, omissionNote].filter(Boolean).join("\n")
        : baseText;
    const replyTo = replyToByMessage?.get(m.id);
    return {
      id: m.id,
      text,
      at: m.createdAt,
      images: byMessage.get(m.id),
      attachments: toDeskRuntimeAttachments(m.attachmentsJson),
      ...(replyTo ? { replyTo } : {}),
      ...extractUntrustedPromptMeta(m.untrustedMetaJson),
    };
  });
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
  const blob = await deps.blobs.get(deskAttachmentBlobKey(workspaceId, msg.id, index, att));
  if (!blob) throw notFound("Attachment not found");
  return blob;
}

export function modelSupportsVision(modelId: string, _providerKind: string): boolean {
  return !TEXT_ONLY_MODELS.has(modelId.trim().toLowerCase());
}
