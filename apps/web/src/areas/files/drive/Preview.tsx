// One file, open in a drawer over the Drive: its identity, the content of the chosen version on the
// sheet, its facts as key-value rows, the history, and what the person may do with it. A new version of
// an uploaded file goes up the same resumable way as the list's uploads. A document's edit keeps the
// version it started from; if someone saved first, the server refuses it and the person picks between
// dropping their text and saving it over the newer one.
import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { File as DriveFile, FileDetail } from "@vanr/contract";
import {
  Button,
  Callout,
  Drawer,
  DrawerClose,
  DrawerContent,
  Group,
  Icon,
  IdentityRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Textarea,
} from "@vanr/ui";
import { Download, MoreHorizontal, Pencil, Trash2, Upload, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import {
  DOCUMENT_MAX,
  formatBytes,
  KindTile,
  useActorName,
  useRefetch,
  useRelativeTime,
} from "../shared.tsx";
import { FileBody } from "./preview-parts.tsx";
import { UploadTray } from "./UploadTray.tsx";
import { useUploadQueue } from "./upload-queue.ts";

type Edit = { text: string; parentVersion: number };

export function Preview({
  workspaceId,
  fileId,
  version,
  page,
  onClose,
  onVersion,
}: {
  workspaceId: string;
  fileId: string;
  version?: number;
  page?: number;
  onClose: () => void;
  onVersion: (version: number | undefined) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const detail = useApiQuery(
    "getFile",
    { workspaceId, fileId, ...(version !== undefined && { query: { version } }) },
    { refetchOnMount: "always", retry: (count, error) => error.status !== 404 && count < 2 },
  );
  // Gone to the trash (or removed) while open: the next answer is a 404 and the old data goes.
  const gone = detail.error?.status === 404;
  const shown = gone ? undefined : detail.data;
  const close = (
    <DrawerClose asChild>
      <Button variant="quiet" icon={<Icon icon={X} />} aria-label={common("action.close")} />
    </DrawerClose>
  );
  return (
    <Drawer open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DrawerContent
        side="right"
        variant="floating"
        className="drive-preview"
        title={shown?.title ?? (detail.isError ? t("preview.title") : common("state.loading"))}
      >
        {shown === undefined ? (
          <>
            <div className="drive-preview__bar">{close}</div>
            <div className="drive-preview__body">
              {gone ? (
                <p className="drive__note">{t("preview.gone")}</p>
              ) : detail.isError ? (
                <ScreenError
                  title={t("preview.failed")}
                  error={detail.error}
                  onRetry={() => void detail.refetch()}
                  namespace="files"
                />
              ) : (
                <ScreenLoading />
              )}
            </div>
          </>
        ) : (
          <Opened
            // Another file is another draft: what was typed for one never goes to the next.
            key={shown.id}
            workspaceId={workspaceId}
            detail={shown}
            close={close}
            {...(page !== undefined && { page })}
            onClose={onClose}
            onVersion={onVersion}
          />
        )}
      </DrawerContent>
    </Drawer>
  );
}

function Opened({
  workspaceId,
  detail,
  close,
  page,
  onClose,
  onVersion,
}: {
  workspaceId: string;
  detail: FileDetail;
  close: ReactNode;
  page?: number;
  onClose: () => void;
  onVersion: (version: number | undefined) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const client = useVanrClient();
  const describe = useErrorMessage("files");
  const name = useActorName(workspaceId);
  const when = useRelativeTime();
  const refetch = useRefetch();
  const versions = useApiQuery("listFileVersions", { workspaceId, fileId: detail.id });
  const [edit, setEdit] = useState<Edit | null>(null);
  const [conflict, setConflict] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const picker = useRef<HTMLInputElement>(null);
  const latest = detail.viewVersion === detail.version;
  const fresh = () =>
    refetch([
      { method: "getFile", args: { workspaceId, fileId: detail.id } },
      { method: "listFileVersions", args: { workspaceId, fileId: detail.id } },
      { method: "listFiles", args: { workspaceId } },
    ]);

  const save = useApiMutation("createFileVersion");
  const remove = useApiMutation("deleteFile", {
    invalidates: () => [
      { method: "listFiles", args: { workspaceId } },
      { method: "getFileTrash", args: { workspaceId } },
    ],
    onSuccess: onClose,
  });
  const download = useApiMutation("getFileDownload", {
    onSuccess: (link) => {
      const anchor = document.createElement("a");
      anchor.href = link.url;
      anchor.download = detail.title;
      anchor.click();
    },
  });

  const canEdit = latest && detail.editable && detail.content.kind === "document";
  const canUpload = latest && detail.editable && detail.content.kind === "file";

  const submit = (current: Edit) => {
    if (!canEdit) return;
    setFailure(null);
    save.mutate(
      {
        workspaceId,
        fileId: detail.id,
        body: { content: { kind: "document", markdown: current.text }, parentVersion: current.parentVersion },
      },
      {
        onSuccess: async () => {
          setEdit(null);
          setConflict(false);
          await fresh();
        },
        onError: async (error) => {
          if (error.rawCode !== "file.version_conflict") return setFailure(error);
          // Someone saved first: the text stays, and saving now goes over the version they saved.
          const newest = await client.api.getFile({ workspaceId, fileId: detail.id }).catch(() => null);
          setConflict(true);
          // Whatever was typed while the newest version was asked for stays: only the parent moves.
          setEdit((now) =>
            now === null ? now : { ...now, parentVersion: newest?.version ?? now.parentVersion },
          );
          await fresh();
        },
      },
    );
  };

  // A new version goes up through the same queue as the list's uploads: the same limit, and a session
  // that survives closing the preview, so picking the same file again goes on from where it stopped.
  const uploads = useUploadQueue(workspaceId, () => void fresh());
  const sendVersion = (file: File) =>
    uploads.add([file], { fileId: detail.id, parentVersion: detail.version });
  const sending = uploads.items.some((item) => item.state === "sending" || item.state === "queued");

  const startEdit = () => {
    setConflict(false);
    setEdit({
      text: detail.content.kind === "document" ? detail.content.markdown : "",
      parentVersion: detail.version,
    });
  };
  const fetchDownload = () =>
    download.mutate({ workspaceId, fileId: detail.id, query: { version: detail.viewVersion } });

  // The drawer's one primary action: edit a document, or download an uploaded file.
  const primary =
    canEdit && edit === null ? (
      <Button variant="primary" icon={<Icon icon={Pencil} />} onClick={startEdit}>
        {t("preview.edit")}
      </Button>
    ) : detail.content.kind === "file" ? (
      <Button
        variant="primary"
        icon={<Icon icon={Download} />}
        loading={download.isPending}
        onClick={fetchDownload}
      >
        {t("preview.download")}
      </Button>
    ) : null;
  const more = canUpload || detail.deletable;

  return (
    <>
      <div className="drive-preview__bar">
        {primary}
        {more && (
          <Menu>
            <MenuTrigger asChild>
              <Button variant="quiet" icon={<Icon icon={MoreHorizontal} />} aria-label={t("preview.more")} />
            </MenuTrigger>
            <MenuContent align="end">
              {canUpload && (
                <MenuItem
                  icon={<Icon icon={Upload} />}
                  disabled={sending}
                  onSelect={() => picker.current?.click()}
                >
                  {t("preview.newVersion")}
                </MenuItem>
              )}
              {detail.deletable && (
                <MenuItem
                  icon={<Icon icon={Trash2} />}
                  tone="danger"
                  disabled={remove.isPending}
                  onSelect={() => remove.mutate({ workspaceId, fileId: detail.id })}
                >
                  {t("preview.delete")}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
        )}
        {close}
        {canUpload && (
          <input
            ref={picker}
            type="file"
            hidden
            aria-label={t("preview.newVersion")}
            data-testid="files-new-version"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file !== undefined) sendVersion(file);
            }}
          />
        )}
      </div>
      <div className="drive-preview__body">
        <Group>
          <IdentityRow
            tile={<KindTile kind={detail.kind} size="md" />}
            name={detail.title}
            description={
              <span data-testid="files-version">
                {t("preview.versionOf", { shown: detail.viewVersion, latest: detail.version })}
              </span>
            }
            {...(!latest && {
              trailing: (
                <Button size="sm" variant="quiet" onClick={() => onVersion(undefined)}>
                  {t("preview.latest")}
                </Button>
              ),
            })}
          />
        </Group>
        {(failure !== null || remove.isError || download.isError) && (
          <Callout className="drive__callout" tone="danger" role="alert">
            {describe(failure ?? remove.error ?? download.error)}
          </Callout>
        )}
        <div className="drive-preview__sheet">
          {edit !== null ? (
            <div className="files__stack">
              {conflict && (
                <Callout tone="warning" role="alert">
                  {t("preview.conflict", { version: edit.parentVersion, name: name(detail.updatedBy) })}
                </Callout>
              )}
              <Textarea
                aria-label={t("preview.content")}
                rows={14}
                // While the save is on its way or after edit access is revoked, keep the draft visible to copy without mutating it.
                readOnly={save.isPending || !canEdit}
                value={edit.text}
                maxLength={DOCUMENT_MAX}
                onChange={(event) => {
                  if (canEdit) setEdit({ ...edit, text: event.target.value });
                }}
              />
              <div className="drive-preview__edit-actions">
                <Button
                  variant="quiet"
                  onClick={() => {
                    setEdit(null);
                    setConflict(false);
                  }}
                >
                  {conflict ? t("preview.discardMine") : common("action.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!canEdit}
                  loading={save.isPending}
                  onClick={() => submit(edit)}
                >
                  {conflict ? t("preview.saveOver", { version: edit.parentVersion }) : t("preview.save")}
                </Button>
              </div>
            </div>
          ) : (
            <FileBody
              workspaceId={workspaceId}
              detail={detail}
              {...(page !== undefined && { page })}
              onUpdated={fresh}
            />
          )}
        </div>
        <Facts workspaceId={workspaceId} detail={detail} />
        {versions.isError ? (
          <Callout
            className="drive__callout"
            tone="danger"
            role="alert"
            actions={
              <Button size="sm" onClick={() => void versions.refetch()}>
                {common("action.retry")}
              </Button>
            }
          >
            {describe(versions.error)}
          </Callout>
        ) : (
          <Group label={t("preview.history")}>
            {[...(versions.data ?? [])]
              .sort((a, b) => b.version - a.version)
              .map((each) => (
                <Row
                  key={each.version}
                  className="drive-version"
                  title={t("preview.versionShort", { version: each.version })}
                  detail={t("preview.versionLine", { name: name(each.author), when: when(each.createdAt) })}
                  // Every row keeps its note and mark slots, so the authors line up down the group.
                  value={each.note ?? ""}
                  trailing={
                    <span className="drive-version__shown">
                      {each.version === detail.viewVersion ? t("preview.shown") : ""}
                    </span>
                  }
                  onClick={() => onVersion(each.version === detail.version ? undefined : each.version)}
                />
              ))}
          </Group>
        )}
        <UploadTray queue={uploads} />
      </div>
    </>
  );
}

/** What the file is, as key-value rows: its kind, who made and changed it, where it lives, its bytes. */
function Facts({ workspaceId, detail }: { workspaceId: string; detail: FileDetail }) {
  const t = useMessages("files");
  const { locale } = useLocale();
  const name = useActorName(workspaceId);
  const when = useRelativeTime();
  const origin = useOrigin(workspaceId);
  const content = detail.content;
  const read =
    content.kind !== "file" ||
    content.extract === "none" ||
    (content.extract === "ready" && content.totalPages === 0)
      ? null
      : content.extract === "ready"
        ? t("extract.ready", { count: content.totalPages })
        : content.extract === "failed"
          ? t("extract.failed")
          : t("extract.working");
  return (
    <Group label={t("preview.about")}>
      <Row kind="property" title={t("preview.kind")} value={t(`kind.${detail.kind}`)} />
      {content.kind === "file" && (
        <Row
          kind="property"
          title={t("preview.size")}
          value={t("preview.sizeLine", {
            size: formatBytes(content.size, locale),
            type: content.detectedType ?? content.contentType,
          })}
        />
      )}
      <Row
        kind="property"
        title={t("preview.madeBy")}
        value={t("preview.madeByLine", { name: name(detail.createdBy), when: when(detail.createdAt) })}
      />
      {detail.version > 1 && (
        <Row
          kind="property"
          title={t("preview.changedBy")}
          value={t("preview.madeByLine", { name: name(detail.updatedBy), when: when(detail.updatedAt) })}
        />
      )}
      <Row kind="property" title={t("preview.where")} value={origin(detail)} />
      {read !== null && <Row kind="property" title={t("preview.text")} value={read} />}
    </Group>
  );
}

/** Where a file came from: its channel when the person sees it, a conversation, or only the Drive. */
function useOrigin(workspaceId: string): (file: DriveFile) => string {
  const t = useMessages("files");
  const channels = useApiQuery("listChannels", { workspaceId });
  return (file) => {
    if (file.channelId === null) return file.threadId === null ? t("origin.drive") : t("origin.conversation");
    const channel = channels.data?.find((candidate) => candidate.id === file.channelId);
    return channel === undefined ? t("origin.conversation") : t("origin.channel", { channel: channel.name });
  };
}
