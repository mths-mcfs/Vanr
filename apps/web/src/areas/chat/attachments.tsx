// The composer's attachments: picked with the button, dropped on the composer, or pasted (a screenshot).
// Each file goes up at once to this conversation's files through the Drive's resumable queue, with its
// progress and a retry; the message carries the ones that finished. An image gets a local preview that
// is let go when it leaves the strip or the composer.
import type { FileRef } from "@vanr/contract";
import { Icon } from "@vanr/ui";
import { FileText, RotateCw, X } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMessages } from "../../i18n/react.tsx";
import { type UploadItem, useUploadQueue } from "../files/drive/upload-queue.ts";

/** The server takes at most this many attachments on a message. */
export const MAX_ATTACHMENTS = 10;

export type AttachTarget = { workspaceId: string; channelId: string; threadId?: string };

type Notice = "wait" | "tooMany" | null;

const percent = (item: UploadItem) =>
  item.file.size === 0 ? 100 : Math.min(100, Math.round((item.sent / item.file.size) * 100));

export function useAttachments(target: AttachTarget | undefined) {
  const [done, setDone] = useState<ReadonlyMap<string, FileRef>>(new Map());
  const [notice, setNotice] = useState<Notice>(null);
  const [dragging, setDragging] = useState(false);
  const [previews, setPreviews] = useState<ReadonlyMap<string, string>>(new Map());
  const input = useRef<HTMLInputElement>(null);
  const shown = useRef(previews);
  shown.current = previews;
  const onDone = useCallback((file: { id: string; version: number; title: string }, item: UploadItem) => {
    setDone((current) =>
      new Map(current).set(item.id, {
        id: file.id,
        version: file.version,
        title: file.title,
        deleted: false,
      }),
    );
  }, []);
  const queue = useUploadQueue(target?.workspaceId ?? "", onDone);
  const { items } = queue;

  useEffect(
    () => () => {
      for (const url of shown.current.values()) URL.revokeObjectURL(url);
    },
    [],
  );
  // The queue names the items; an image's preview is made once its item shows.
  useEffect(() => {
    const missing = items.filter((item) => item.file.type.startsWith("image/") && !previews.has(item.id));
    if (missing.length === 0) return;
    setPreviews((current) => {
      const next = new Map(current);
      for (const item of missing) next.set(item.id, URL.createObjectURL(item.file));
      return next;
    });
  }, [items, previews]);

  const add = (files: readonly File[]) => {
    if (target === undefined || files.length === 0) return;
    const room = MAX_ATTACHMENTS - items.length;
    setNotice(files.length > room ? "tooMany" : null);
    const taken = files.slice(0, Math.max(room, 0));
    if (taken.length > 0)
      queue.add(taken, {
        channelId: target.channelId,
        ...(target.threadId !== undefined && { threadId: target.threadId }),
      });
  };

  const dropPreview = (id: string) => {
    const url = previews.get(id);
    if (url !== undefined) URL.revokeObjectURL(url);
    setPreviews((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  };

  const hasFiles = (event: DragEvent) =>
    target !== undefined && [...event.dataTransfer.types].includes("Files");

  const ready = useMemo(
    () =>
      items.flatMap((item) => {
        const ref = done.get(item.id);
        return ref === undefined ? [] : [ref];
      }),
    [items, done],
  );

  return {
    enabled: target !== undefined,
    items,
    previews,
    notice,
    setNotice,
    dragging,
    input,
    ready,
    busy: items.some(
      (item) => item.state === "queued" || item.state === "sending" || item.state === "paused",
    ),
    add,
    remove(id: string) {
      dropPreview(id);
      setDone((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      setNotice(null);
      queue.cancel(id);
    },
    retry: (id: string) => queue.resume(id),
    pick: () => input.current?.click(),
    /** After the message went out: the strip empties (the files stay in the conversation). */
    clear() {
      for (const url of previews.values()) URL.revokeObjectURL(url);
      setPreviews(new Map());
      setDone(new Map());
      setNotice(null);
      for (const item of items) queue.cancel(item.id);
    },
    onPaste(event: ClipboardEvent) {
      const pasted = [...event.clipboardData.files];
      if (target === undefined || pasted.length === 0) return;
      event.preventDefault();
      add(pasted);
    },
    onDrag(event: DragEvent) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave(event: DragEvent) {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setDragging(false);
    },
    onDrop(event: DragEvent) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      add([...event.dataTransfer.files]);
    },
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

export function AttachmentStrip({ files }: { files: Attachments }) {
  const t = useMessages("chat");
  if (files.items.length === 0) return null;
  return (
    <ul className="chat-attachments" aria-label={t("attach.list")}>
      {files.items.map((item) => {
        const preview = files.previews.get(item.id);
        const sent = percent(item);
        return (
          <li key={item.id} className="chat-attachment" data-state={item.state}>
            {preview !== undefined ? (
              <img className="chat-attachment__thumb" src={preview} alt="" />
            ) : (
              <span className="chat-attachment__thumb" aria-hidden="true">
                <Icon icon={FileText} size="sm" />
              </span>
            )}
            <span className="chat-attachment__text">
              <span className="chat-attachment__name" title={item.file.name}>
                {item.file.name}
              </span>
              <span className="chat-attachment__state">
                {item.state === "tooBig"
                  ? t("attach.tooBig")
                  : item.state === "failed"
                    ? t("attach.failed")
                    : item.state === "done"
                      ? t("attach.ready")
                      : t("attach.sending", { percent: sent })}
              </span>
              {(item.state === "sending" || item.state === "queued") && (
                <span
                  className="chat-attachment__progress"
                  role="progressbar"
                  aria-label={t("attach.progress", { name: item.file.name })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={sent}
                >
                  <span style={{ width: `${sent}%` }} />
                </span>
              )}
            </span>
            {item.state === "failed" && (
              <button
                type="button"
                className="chat-icon-button"
                aria-label={t("attach.retry", { name: item.file.name })}
                onClick={() => files.retry(item.id)}
              >
                <Icon icon={RotateCw} size="sm" />
              </button>
            )}
            <button
              type="button"
              className="chat-icon-button"
              aria-label={t("attach.remove", { name: item.file.name })}
              onClick={() => files.remove(item.id)}
            >
              <Icon icon={X} size="sm" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
