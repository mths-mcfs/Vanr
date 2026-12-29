import { deskAttachmentUrl } from "@vanr/client";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { FileText, Image as ImageIcon, Mic, Paperclip } from "lucide-react";
import { useMessages } from "../../i18n/react.tsx";

const AUDIO_KINDS = new Set(["audio", "voice", "ptt"]);
const IMAGE_KINDS = new Set(["image", "photo", "picture", "sticker"]);
const INLINE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function safeAttachmentUrl(
  workspaceId: string,
  conversationId: string,
  messageId: string,
  index: number,
): string | null {
  try {
    return deskAttachmentUrl(workspaceId, conversationId, messageId, index);
  } catch {
    return null;
  }
}

function attachmentIcon(kind: string) {
  const k = kind.toLowerCase();
  if (AUDIO_KINDS.has(k)) return Mic;
  if (IMAGE_KINDS.has(k)) return ImageIcon;
  if (k === "document" || k === "file") return FileText;
  return Paperclip;
}

function errorTextKey(code: string | undefined) {
  if (code === "transcription_unavailable") return "stream.attachment.transcriptionUnavailable" as const;
  if (code === "media_too_large" || code === "audio_too_large") return "stream.attachment.tooLarge" as const;
  if (code === "unsupported_type") return "stream.attachment.unsupported" as const;
  return "stream.attachment.failed" as const;
}

export function AttachmentList({
  workspaceId,
  conversationId,
  messageId,
  attachments,
}: {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  attachments: readonly T.DeskAttachment[];
}) {
  const t = useMessages("desk");
  if (attachments.length === 0) return null;
  return (
    <ul className="desk-att-list">
      {attachments.map((a, index) => {
        const key = `${index}:${a.id ?? ""}:${a.url ?? ""}:${a.name ?? ""}:${a.kind}:${a.size ?? 0}`;
        const kind = a.kind.toLowerCase();
        const isAudio = AUDIO_KINDS.has(kind);
        const mime = a.storedMimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
        const isStoredImage = a.mediaStatus === "ready" && INLINE_IMAGE_MIMES.has(mime);
        const kindKey = isAudio
          ? "audio"
          : IMAGE_KINDS.has(kind)
            ? "image"
            : kind === "document" || kind === "file"
              ? "document"
              : "other";
        const label = a.name?.trim() || t(`stream.attachment.kind.${kindKey}`);
        const src = isStoredImage ? safeAttachmentUrl(workspaceId, conversationId, messageId, index) : null;
        return (
          <li key={key} className="desk-att">
            {src !== null ? (
              <a className="desk-att__img-link" href={src} target="_blank" rel="noopener noreferrer">
                <img className="desk-att__img" src={src} alt={label} loading="lazy" />
              </a>
            ) : (
              <span className="desk-att__head">
                <UI.Icon icon={attachmentIcon(a.kind)} size="sm" />
                <span className="desk-att__name">{label}</span>
                {a.mediaStatus === "pending" && (
                  <span className="desk-att__status">{t("stream.attachment.processing")}</span>
                )}
                {(a.mediaStatus === "failed" || a.mediaStatus === "unsupported") && (
                  <span className="desk-att__status">{t(errorTextKey(a.mediaError))}</span>
                )}
              </span>
            )}
            {a.extractedText &&
              (isAudio ? (
                <p className="desk-att__transcript">
                  <span className="desk-att__transcript-label">{t("stream.attachment.transcript")}</span>
                  <span>{a.extractedText}</span>
                </p>
              ) : (
                <details className="desk-att__doc">
                  <summary>{t("stream.attachment.viewDocumentText")}</summary>
                  <p className="desk-att__doc-body">{a.extractedText}</p>
                </details>
              ))}
          </li>
        );
      })}
    </ul>
  );
}
