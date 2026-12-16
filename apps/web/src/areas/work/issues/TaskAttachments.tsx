// Task and comment attachments: displays visible Drive files attached to a task (omitting any
// unreadable or missing file ID), uploads new files with the task's projectId/channelId so private
// project attachments inherit project ACL in Drive, links existing Drive files, and unlinks task or
// comment attachments without deleting the underlying Drive file.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { File as DriveFile, FileDetail, FileKind, Issue } from "@vanr/contract";
import {
  Button,
  Callout,
  Group,
  GroupActions,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Row,
} from "@vanr/ui";
import { FileSpreadsheet, FileText, FolderOpen, Paperclip, RotateCw, Upload, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { type UploadItem, useUploadQueue } from "../../files/drive/upload-queue.ts";
import { PartError, PartLoading } from "../parts.tsx";
import { Part, useOutcome } from "./shared.tsx";

export const TASK_FILES_MAX = 50;

export type HydratedAttachment = {
  id: string;
  title: string;
  kind: FileKind;
};

function AttachmentIcon({ kind }: { kind: FileKind }) {
  if (kind === "table")
    return <FileSpreadsheet size={15} className="work-attachments__icon" aria-hidden="true" />;
  if (kind === "document")
    return <FileText size={15} className="work-attachments__icon" aria-hidden="true" />;
  return <Paperclip size={15} className="work-attachments__icon" aria-hidden="true" />;
}

/**
 * Hydrates a list of Drive file IDs against live reader visibility. Files found in `listFiles` or
 * `known` resolve immediately; unknown IDs are verified individually with `getFile` and omitted
 * silently on 404 or access error so hidden files never leak.
 */
export function useVisibleFiles(
  workspaceId: string,
  fileIds: readonly string[],
  options: { loadAll?: boolean; known?: ReadonlyMap<string, HydratedAttachment> } = {},
) {
  const client = useVanrClient();
  const loadAll = options.loadAll ?? false;
  const known = options.known;
  const filesQuery = useApiQuery("listFiles", { workspaceId }, { enabled: loadAll || fileIds.length > 0 });

  const [probed, setProbed] = useState<ReadonlyMap<string, HydratedAttachment | null>>(() => new Map());
  const [trackedWorkspace, setTrackedWorkspace] = useState(workspaceId);
  const requestedRef = useRef(new Set<string>());
  if (trackedWorkspace !== workspaceId) {
    setTrackedWorkspace(workspaceId);
    requestedRef.current.clear();
    setProbed(new Map());
  }

  const listedById = useMemo(() => {
    const map = new Map<string, DriveFile>();
    for (const file of filesQuery.data ?? []) map.set(file.id, file);
    return map;
  }, [filesQuery.data]);

  const missingIds = useMemo(() => {
    if (fileIds.length === 0 || filesQuery.isPending) return [];
    const out: string[] = [];
    for (const id of fileIds) {
      if (listedById.has(id) || known?.has(id)) continue;
      const cacheKey = `${workspaceId}:${id}`;
      if (probed.has(cacheKey) || requestedRef.current.has(cacheKey)) continue;
      out.push(id);
    }
    return out;
  }, [fileIds, filesQuery.isPending, listedById, known, probed, workspaceId]);

  useEffect(() => {
    if (missingIds.length === 0) return;
    let active = true;
    for (const id of missingIds) {
      const cacheKey = `${workspaceId}:${id}`;
      requestedRef.current.add(cacheKey);
      void client.api
        .getFile({ workspaceId, fileId: id })
        .then((detail) => {
          if (!active) return;
          setProbed((current) =>
            new Map(current).set(cacheKey, { id: detail.id, title: detail.title, kind: detail.kind }),
          );
        })
        .catch(() => {
          if (!active) return;
          setProbed((current) => new Map(current).set(cacheKey, null));
        });
    }
    return () => {
      active = false;
    };
  }, [client, missingIds, workspaceId]);

  const visible = useMemo(() => {
    const out: HydratedAttachment[] = [];
    const seen = new Set<string>();
    for (const id of fileIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const fromKnown = known?.get(id);
      if (fromKnown !== undefined) {
        out.push(fromKnown);
        continue;
      }
      const fromList = listedById.get(id);
      if (fromList !== undefined) {
        out.push({ id: fromList.id, title: fromList.title, kind: fromList.kind });
        continue;
      }
      const fromProbe = probed.get(`${workspaceId}:${id}`);
      if (fromProbe !== undefined && fromProbe !== null) {
        out.push(fromProbe);
      }
    }
    return out;
  }, [fileIds, known, listedById, probed, workspaceId]);

  return { visible, allFiles: filesQuery.data ?? [], filesQuery };
}

export function TaskAttachments({
  workspaceId,
  issue,
  canEdit,
  busy,
  onPatchFiles,
}: {
  workspaceId: string;
  issue: Issue;
  canEdit: boolean;
  busy: boolean;
  onPatchFiles: (fileIds: string[]) => Promise<Issue>;
}) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [driveSearch, setDriveSearch] = useState("");
  const [actionError, setActionError] = useState<unknown>(null);
  const [uploadedMap, setUploadedMap] = useState<ReadonlyMap<string, HydratedAttachment>>(() => new Map());

  const patchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const latestScopeRef = useRef({ issueId: issue.id, projectId: issue.projectId ?? null });
  latestScopeRef.current = { issueId: issue.id, projectId: issue.projectId ?? null };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canEdit) setPickerOpen(false);
  }, [canEdit]);

  const { visible, allFiles, filesQuery } = useVisibleFiles(workspaceId, issue.files, {
    loadAll: pickerOpen,
    known: uploadedMap,
  });

  const enqueueFileIdsUpdate = useCallback(
    (
      origin: { issueId: string; issueNumber: number; projectId: string | null },
      transform: (currentIds: readonly string[]) => string[] | null,
      toastMessage?: string,
    ) => {
      patchQueueRef.current = patchQueueRef.current.then(async () => {
        if (
          !mountedRef.current ||
          latestScopeRef.current.issueId !== origin.issueId ||
          latestScopeRef.current.projectId !== origin.projectId
        ) {
          return;
        }
        let fresh: Issue;
        try {
          fresh = await client.api.getIssueBySeq({ workspaceId, issueSeq: String(origin.issueNumber) });
        } catch (error) {
          if (mountedRef.current) {
            setActionError(error);
            outcome.failed(error);
          }
          return;
        }
        if (
          !mountedRef.current ||
          fresh.id !== origin.issueId ||
          (fresh.projectId ?? null) !== origin.projectId ||
          latestScopeRef.current.issueId !== origin.issueId ||
          latestScopeRef.current.projectId !== origin.projectId
        ) {
          return;
        }
        queryClient.setQueryData(
          queryKey(client, "getIssueBySeq", { workspaceId, issueSeq: String(origin.issueNumber) }),
          fresh,
        );
        const next = transform(fresh.files);
        if (next === null) return;
        try {
          await onPatchFiles(next);
          if (mountedRef.current && toastMessage !== undefined) outcome.done(toastMessage);
        } catch (error) {
          if (mountedRef.current) setActionError(error);
        }
      });
    },
    [client, onPatchFiles, outcome, queryClient, workspaceId],
  );

  const onUploadDone = useCallback(
    (detail: FileDetail, _item: UploadItem) => {
      setUploadedMap((current) =>
        new Map(current).set(detail.id, { id: detail.id, title: detail.title, kind: detail.kind }),
      );
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listFiles", args: { workspaceId } }),
      });
      const origin = {
        issueId: latestScopeRef.current.issueId,
        issueNumber: issue.number,
        projectId: latestScopeRef.current.projectId,
      };
      enqueueFileIdsUpdate(
        origin,
        (currentIds) => {
          if (currentIds.includes(detail.id) || currentIds.length >= TASK_FILES_MAX) return null;
          return [...currentIds, detail.id];
        },
        t("attachments.attached", { name: detail.title }),
      );
    },
    [client, enqueueFileIdsUpdate, issue.number, queryClient, t, workspaceId],
  );

  const uploads = useUploadQueue(workspaceId, onUploadDone);
  const activeUploads = uploads.items.filter((item) => item.state !== "done");
  const atLimit = issue.files.length >= TASK_FILES_MAX;

  const startUpload = (files: readonly File[]) => {
    if (!canEdit || atLimit || files.length === 0) return;
    setActionError(null);
    const room = Math.max(0, TASK_FILES_MAX - issue.files.length);
    const taken = files.slice(0, room);
    if (taken.length === 0) return;
    uploads.add(taken, {
      ...(issue.projectId != null && { projectId: issue.projectId }),
      ...(issue.channelId !== null && { channelId: issue.channelId }),
    });
  };

  const attachExisting = (file: DriveFile) => {
    if (!canEdit || busy || atLimit) return;
    setActionError(null);
    enqueueFileIdsUpdate(
      { issueId: issue.id, issueNumber: issue.number, projectId: issue.projectId ?? null },
      (currentIds) => {
        if (currentIds.includes(file.id) || currentIds.length >= TASK_FILES_MAX) return null;
        return [...currentIds, file.id];
      },
      t("attachments.attached", { name: file.title }),
    );
    setPickerOpen(false);
    setDriveSearch("");
  };

  const unlinkFile = (fileId: string) => {
    if (!canEdit || busy) return;
    setActionError(null);
    enqueueFileIdsUpdate(
      { issueId: issue.id, issueNumber: issue.number, projectId: issue.projectId ?? null },
      (currentIds) => {
        const next = currentIds.filter((id) => id !== fileId);
        return next.length === currentIds.length ? null : next;
      },
      t("attachments.unlinked"),
    );
  };

  const attachedSet = useMemo(() => new Set(issue.files), [issue.files]);
  const pickableFiles = useMemo(() => {
    const needle = driveSearch.trim().toLowerCase();
    return allFiles.filter(
      (file) => !attachedSet.has(file.id) && (needle === "" || file.title.toLowerCase().includes(needle)),
    );
  }, [allFiles, attachedSet, driveSearch]);

  return (
    <Part label={t("attachments.title")}>
      <div className="work-attachments">
        {actionError !== null && (
          <Callout tone="danger" role="alert">
            {describe(actionError)}
          </Callout>
        )}
        {atLimit && canEdit && (
          <Callout tone="warning" role="status">
            {t("attachments.limitReached", { max: TASK_FILES_MAX })}
          </Callout>
        )}
        <Group>
          {visible.length === 0 ? (
            <Row kind="property" className="work-issue__quiet" title={t("attachments.empty")} />
          ) : (
            visible.map((file) => (
              <Row
                key={file.id}
                leading={<AttachmentIcon kind={file.kind} />}
                title={
                  <AppLink
                    className="work-issue__link"
                    route="files"
                    params={{ workspaceId }}
                    search={{ file: file.id }}
                    aria-label={t("attachments.openInDrive", { name: file.title })}
                  >
                    {file.title}
                  </AppLink>
                }
                trailing={
                  canEdit ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<X size={14} />}
                      aria-label={t("attachments.unlink", { name: file.title })}
                      disabled={busy}
                      onClick={() => unlinkFile(file.id)}
                    />
                  ) : undefined
                }
              />
            ))
          )}

          {canEdit && (
            <GroupActions>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                aria-label={t("attachments.upload")}
                data-testid="task-attachments-upload"
                disabled={atLimit}
                onChange={(event) => {
                  const picked = event.target.files ? [...event.target.files] : [];
                  event.target.value = "";
                  startUpload(picked);
                }}
              />
              <Button
                size="sm"
                variant="quiet"
                icon={<Upload size={14} />}
                disabled={busy || atLimit}
                onClick={() => fileInputRef.current?.click()}
              >
                {t("attachments.upload")}
              </Button>
              <Popover
                open={pickerOpen}
                onOpenChange={(next) => {
                  setPickerOpen(next);
                  if (next) setActionError(null);
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<FolderOpen size={14} />}
                    disabled={busy || atLimit}
                  >
                    {t("attachments.pickDrive")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  aria-label={t("attachments.drivePanel")}
                  align="start"
                  className="work-attachments__picker-popover"
                >
                  <div className="work-attachments__picker">
                    <Input
                      size="sm"
                      aria-label={t("attachments.driveSearch")}
                      placeholder={t("attachments.driveSearchPlaceholder")}
                      value={driveSearch}
                      onChange={(event) => setDriveSearch(event.target.value)}
                    />
                    {filesQuery.isPending ? (
                      <PartLoading />
                    ) : filesQuery.isError && filesQuery.data === undefined ? (
                      <PartError
                        title={t("attachments.driveFailed")}
                        error={filesQuery.error}
                        onRetry={() => void filesQuery.refetch()}
                      />
                    ) : pickableFiles.length === 0 ? (
                      <p className="work-tags__quiet">{t("attachments.driveEmpty")}</p>
                    ) : (
                      <ul className="work-attachments__picker-list" aria-label={t("attachments.drivePanel")}>
                        {pickableFiles.map((file) => (
                          <li key={file.id}>
                            <button
                              type="button"
                              className="work-attachments__picker-btn"
                              onClick={() => attachExisting(file)}
                            >
                              <AttachmentIcon kind={file.kind} />
                              <span>{file.title}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
            </GroupActions>
          )}
        </Group>

        {activeUploads.length > 0 && (
          <ul className="work-attachments__uploads" aria-label={t("attachments.upload")}>
            {activeUploads.map((item) => {
              const failed = item.state === "failed" || item.state === "tooBig";
              const statusText =
                item.state === "tooBig"
                  ? t("attachments.tooBig")
                  : item.state === "failed"
                    ? item.error !== undefined
                      ? describe(item.error)
                      : t("attachments.uploadFailed")
                    : t("attachments.uploading");
              return (
                <li key={item.id} className="work-attachments__upload-item">
                  <span className="work-attachments__upload-name">{item.file.name}</span>
                  <span
                    className={
                      failed ? "work-attachments__upload-status is-error" : "work-attachments__upload-status"
                    }
                    role={failed ? "alert" : "status"}
                  >
                    {statusText}
                  </span>
                  {item.state === "failed" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<RotateCw size={14} />}
                      aria-label={t("attachments.retry", { name: item.file.name })}
                      onClick={() => uploads.resume(item.id)}
                    />
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<X size={14} />}
                    aria-label={t("attachments.cancel", { name: item.file.name })}
                    onClick={() => uploads.cancel(item.id)}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Part>
  );
}

/**
 * Visible Drive attachments rendered under a published comment, with safe Drive links and
 * permission-gated unlinking (`DELETE /issues/:issueId/activity/:activityId/attachments/:fileId`)
 * that leaves the underlying Drive file intact.
 */
export function CommentAttachments({
  workspaceId,
  issueId,
  activityId,
  fileIds,
  canUnlink,
}: {
  workspaceId: string;
  issueId: string;
  activityId: string;
  fileIds: readonly string[];
  canUnlink: boolean;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const { visible } = useVisibleFiles(workspaceId, fileIds);
  const unlink = useApiMutation("removeCommentAttachment", {
    invalidates: () => [{ method: "getIssueActivity", args: { workspaceId, issueId } }],
    onSuccess: () => outcome.done(t("attachments.commentUnlinked")),
    onError: (error) => outcome.failed(error),
  });

  if (visible.length === 0) return null;

  return (
    <ul className="work-comment-attachments" aria-label={t("attachments.commentList")}>
      {visible.map((file) => (
        <li key={file.id} className="work-comment-attachment">
          <AppLink
            className="work-comment-attachment__link"
            route="files"
            params={{ workspaceId }}
            search={{ file: file.id }}
          >
            <AttachmentIcon kind={file.kind} />
            <span>{file.title}</span>
          </AppLink>
          {canUnlink && (
            <Button
              size="sm"
              variant="ghost"
              icon={<X size={12} />}
              aria-label={t("attachments.unlinkComment", { name: file.title })}
              loading={unlink.isPending && unlink.variables?.fileId === file.id}
              onClick={() => unlink.mutate({ workspaceId, issueId, activityId, fileId: file.id })}
            />
          )}
        </li>
      ))}
    </ul>
  );
}
