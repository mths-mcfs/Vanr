// Cover picker popover for a wiki page: built-in theme presets and Drive image upload (passing channelId
// for channel-scoped pages and warning explicitly before uploading on private pages).
import { endpoints, isApiError } from "@vanr/client";
import { useVanrClient } from "@vanr/client/react";
import type { WikiAccess, WikiCover } from "@vanr/contract";
import { Button, Callout, Icon, Popover, PopoverContent, PopoverTrigger } from "@vanr/ui";
import { Trash2, Upload } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";

export const COVER_PRESETS = ["sage", "ocean", "amber", "rose", "violet", "ink", "sunset", "forest"] as const;
export type CoverPreset = (typeof COVER_PRESETS)[number];

const ALLOWED_COVER_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const MAX_COVER_BYTES = 50 * 1024 * 1024;

export function coverFileUrl(workspaceId: string, fileId: string): string {
  const path = endpoints.getFileBlob.path
    .replace(":workspaceId", encodeURIComponent(workspaceId))
    .replace(":fileId", encodeURIComponent(fileId));
  return `${path}?format=inline`;
}

export function CoverPicker({
  workspaceId,
  access,
  cover,
  busy,
  onSelect,
  trigger,
}: {
  workspaceId: string;
  access: WikiAccess | null;
  cover: WikiCover | null | undefined;
  busy: boolean;
  onSelect: (cover: WikiCover | null) => Promise<unknown>;
  trigger: ReactNode;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const { api } = useVanrClient();
  const [open, setOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<unknown>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const pick = async (next: WikiCover | null) => {
    setUploadError(null);
    await onSelect(next);
    setOpen(false);
  };

  const sendUpload = async (file: File) => {
    setUploading(true);
    setUploadError(null);
    setPendingFile(null);
    try {
      const channelId = access?.kind === "channel" ? access.channelId : undefined;
      const uploaded = await api.uploadFile({
        workspaceId,
        body: {
          file: { blob: file, fileName: file.name },
          ...(channelId !== undefined && { channelId }),
        },
      });
      const detectedMime =
        uploaded.content.kind === "file" ? (uploaded.content.detectedType ?? "").toLowerCase() : "";
      if (!detectedMime.startsWith("image/") || detectedMime === "image/svg+xml") {
        setUploadError(new Error(t("cover.invalidType")));
        return;
      }
      await onSelect({ kind: "file", fileId: uploaded.id });
      setOpen(false);
    } catch (error) {
      setUploadError(error);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setPendingFile(null);
          setUploadError(null);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent aria-label={t("cover.picker")} className="wiki-cover-picker">
        <p className="wiki-cover-picker__label">{t("cover.presets")}</p>
        <div className="wiki-cover-picker__grid">
          {COVER_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="wiki-cover-picker__swatch"
              data-cover-preset={preset}
              aria-label={t(`cover.preset.${preset}`)}
              aria-pressed={cover?.kind === "preset" && cover.value === preset}
              disabled={busy || uploading}
              onClick={() => void pick({ kind: "preset", value: preset })}
            />
          ))}
        </div>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
          aria-label={t("cover.upload")}
          data-testid="wiki-cover-upload"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file === undefined) return;
            if (!ALLOWED_COVER_TYPES.has(file.type.toLowerCase())) {
              setPendingFile(null);
              setUploadError(new Error(t("cover.invalidType")));
              return;
            }
            if (file.size > MAX_COVER_BYTES) {
              setPendingFile(null);
              setUploadError(new Error(t("cover.tooLarge")));
              return;
            }
            setUploadError(null);
            if (access?.kind === "private") setPendingFile(file);
            else void sendUpload(file);
          }}
        />
        {access?.kind === "private" && pendingFile === null && (
          <p className="wiki-cover-picker__note">{t("cover.privateWarning")}</p>
        )}
        {pendingFile !== null && (
          <Callout
            tone="warning"
            role="alert"
            title={t("cover.privateWarningTitle")}
            actions={
              <>
                <Button size="sm" variant="quiet" onClick={() => setPendingFile(null)}>
                  {common("action.cancel")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={uploading}
                  onClick={() => void sendUpload(pendingFile)}
                >
                  {t("cover.uploadAnyway")}
                </Button>
              </>
            }
          >
            {t("cover.privateWarning")}
          </Callout>
        )}
        {uploadError !== null && (
          <Callout tone="danger" role="alert">
            {uploadError instanceof Error && !isApiError(uploadError)
              ? uploadError.message
              : describe(uploadError)}
          </Callout>
        )}
        <div className="wiki-cover-picker__actions">
          <Button
            size="sm"
            variant="quiet"
            icon={<Icon icon={Upload} />}
            loading={uploading}
            disabled={busy || uploading}
            onClick={() => fileRef.current?.click()}
          >
            {t("cover.upload")}
          </Button>
          {cover != null && (
            <Button
              size="sm"
              variant="quiet"
              icon={<Icon icon={Trash2} />}
              disabled={busy || uploading}
              onClick={() => void pick(null)}
            >
              {t("cover.remove")}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
