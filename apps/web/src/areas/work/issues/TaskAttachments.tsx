// Task and comment attachments: displays visible Drive files attached to a task (omitting any
// unreadable or missing file ID), uploads new files with the task's projectId/channelId so private
// project attachments inherit project ACL in Drive, links existing Drive files, and unlinks task or
// comment attachments without deleting the underlying Drive file.
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { File as DriveFile, FileDetail, FileKind, Issue, IssuePatch } from "@vanr/contract";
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
import { type UploadItem, type UploadTarget, useUploadQueue } from "../../files/drive/upload-queue.ts";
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
 * `known` resolve immediately; older or unlisted IDs are probed independently with `useQueries` per
 * `(workspaceId, fileId)` so staggered 404/200 responses never cancel each other and hidden files
 * are omitted silently.
 */
export function useVisibleFiles(
  workspaceId: string,
  fileIds: readonly string[],
  options: { known?: ReadonlyMap<string, HydratedAttachment> } = {},
) {
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const known = options.known;
  const uniqueIds = useMemo(() => [...new Set(fileIds)], [fileIds]);
  const filesQuery = useApiQuery("listFiles", { workspaceId }, { enabled: uniqueIds.length > 0 });

  const listedById = useMemo(() => {
    const map = new Map<string, DriveFile>();
    for (const file of filesQuery.data ?? []) map.set(file.id, file);
    return map;
  }, [filesQuery.data]);

  const missingIds = useMemo(() => {
    if (uniqueIds.length === 0 || (filesQuery.isPending && !filesQuery.isError)) return [];
    return uniqueIds.filter((id) => !known?.has(id) && !listedById.has(id));
  }, [filesQuery.isError, filesQuery.isPending, known, listedById, uniqueIds]);

  // S5: probe older/unlisted IDs on a dedicated summary key so truncated `{ id, title, kind }` or
  // 403/404 `null` never overwrites the SDK's `getFile` cache entry expected by Drive's Preview; on
  // 200 we seed the full `FileDetail` onto `getFile` so opening Preview works even during refetch.
  const probeQueries = useQueries({
    queries: missingIds.map((fileId) => ({
      queryKey: ["vanr-attachment-summary", ...queryKey(client, "getFile", { workspaceId, fileId })],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        try {
          const detail = await client.api.getFile({ workspaceId, fileId }, { signal });
          queryClient.setQueryData(queryKey(client, "getFile", { workspaceId, fileId }), detail);
          return { id: detail.id, title: detail.title, kind: detail.kind } satisfies HydratedAttachment;
        } catch (error) {
          if (isApiError(error) && (error.status === 403 || error.status === 404)) {
            return null;
          }
          throw error;
        }
      },
      retry: false,
    })),
  });

  const probedById = useMemo(() => {
    const map = new Map<string, HydratedAttachment>();
    missingIds.forEach((id, index) => {
      const hit = probeQueries[index]?.data;
      if (hit !== undefined && hit !== null) map.set(id, hit);
    });
    return map;
  }, [missingIds, probeQueries]);

  const visible = useMemo(() => {
    const out: HydratedAttachment[] = [];
    for (const id of uniqueIds) {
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
      const fromProbe = probedById.get(id);
      if (fromProbe !== undefined) {
        out.push(fromProbe);
      }
    }
    return out;
  }, [known, listedById, probedById, uniqueIds]);

  return { visible };
}

function targetMatchesScope(
  target: UploadTarget | undefined,
  scope: { issueId: string; projectId: string | null; channelId: string | null },
): boolean {
  if (target === undefined) return false;
  return (
    target.issueId === scope.issueId &&
    (target.projectId ?? null) === scope.projectId &&
    (target.channelId ?? null) === scope.channelId
  );
}

type PendingLink = {
  file: HydratedAttachment;
  origin: { issueId: string; projectId: string | null; channelId: string | null };
  failedError: unknown | null;
};

export function TaskAttachments({
  workspaceId,
  issue,
  canEdit,
  busy,
  scopeBusy,
  onPatchFiles,
}: {
  workspaceId: string;
  issue: Issue;
  canEdit: boolean;
  busy: boolean;
  scopeBusy: boolean;
  onPatchFiles: (body: Pick<IssuePatch, "addFileIds" | "removeFileIds">) => Promise<Issue>;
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
  const [scopeNotice, setScopeNotice] = useState<string | null>(null);
  const [uploadedMap, setUploadedMap] = useState<ReadonlyMap<string, HydratedAttachment>>(() => new Map());
  const [pendingLinks, setPendingLinks] = useState<PendingLink[]>([]);
  const [inFlightLinkIds, setInFlightLinkIds] = useState<ReadonlySet<string>>(() => new Set());

  const patchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const flushingLinkIdsRef = useRef(new Set<string>());
  const activePendingIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const taskProjectId = issue.projectId ?? null;
  const taskChannelId = issue.channelId;
  const liveRef = useRef({
    canEdit,
    scopeBusy,
    issueId: issue.id,
    projectId: taskProjectId,
    channelId: taskChannelId,
  });
  liveRef.current = {
    canEdit,
    scopeBusy,
    issueId: issue.id,
    projectId: taskProjectId,
    channelId: taskChannelId,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canEdit) setPickerOpen(false);
  }, [canEdit]);

  const { visible } = useVisibleFiles(workspaceId, issue.files, { known: uploadedMap });

  // S13: separate Drive picker query forwarding `q` to the server so files outside the latest 500 can be found.
  const trimmedSearch = driveSearch.trim();
  const pickerFilesQuery = useApiQuery(
    "listFiles",
    { workspaceId, ...(trimmedSearch !== "" && { query: { q: trimmedSearch } }) },
    { enabled: pickerOpen && canEdit },
  );

  const enqueueFileDelta = useCallback(
    (
      origin: { issueId: string; projectId: string | null; channelId: string | null },
      body: Pick<IssuePatch, "addFileIds" | "removeFileIds">,
      toastMessage?: string,
    ) => {
      patchQueueRef.current = patchQueueRef.current.then(async () => {
        const live = liveRef.current;
        if (
          !mountedRef.current ||
          !live.canEdit ||
          live.scopeBusy ||
          live.issueId !== origin.issueId ||
          live.projectId !== origin.projectId ||
          live.channelId !== origin.channelId
        ) {
          return;
        }
        try {
          await onPatchFiles(body);
          if (mountedRef.current && toastMessage !== undefined) outcome.done(toastMessage);
        } catch (error) {
          if (mountedRef.current) setActionError(error);
        }
      });
    },
    [onPatchFiles, outcome],
  );

  // S2/S3: keep completed uploads in `pendingLinks` so a background `getIssueBySeq` refetch
  // (`scopeBusy`) or brief permission revalidation never silently drops a finished Drive file; the
  // effect below applies `addFileIds` once scope and permissions settle, or reports drift/failure.
  const onUploadDone = useCallback(
    (detail: FileDetail, item: UploadItem) => {
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listFiles", args: { workspaceId } }),
      });
      const live = liveRef.current;
      if (!targetMatchesScope(item.target, live)) {
        if (mountedRef.current) setScopeNotice(t("attachments.scopeChanged"));
        return;
      }
      const origin = {
        issueId: item.target?.issueId ?? live.issueId,
        projectId: item.target?.projectId ?? null,
        channelId: item.target?.channelId ?? null,
      };
      const summary: HydratedAttachment = { id: detail.id, title: detail.title, kind: detail.kind };
      activePendingIdsRef.current.add(detail.id);
      setUploadedMap((current) => new Map(current).set(detail.id, summary));
      setPendingLinks((current) =>
        current.some((entry) => entry.file.id === detail.id)
          ? current
          : [...current, { file: summary, origin, failedError: null }],
      );
    },
    [client, queryClient, t, workspaceId],
  );

  // S2/S3: flush pending post-upload attachments once `scopeBusy` clears and write permission is
  // confirmed, pruning entries whose scope drifted (with warning) or that are already linked.
  useEffect(() => {
    if (pendingLinks.length === 0) return;
    const attached = new Set(issue.files);
    let scopeDrifted = false;
    const kept: PendingLink[] = [];
    for (const entry of pendingLinks) {
      if (attached.has(entry.file.id)) continue;
      const matchesScope =
        entry.origin.issueId === issue.id &&
        entry.origin.projectId === taskProjectId &&
        entry.origin.channelId === taskChannelId;
      if (!matchesScope) {
        if (entry.origin.issueId === issue.id) scopeDrifted = true;
        continue;
      }
      kept.push(entry);
    }
    if (scopeDrifted) setScopeNotice(t("attachments.scopeChanged"));
    if (kept.length !== pendingLinks.length) {
      setPendingLinks(kept);
      return;
    }
    if (scopeBusy || !canEdit) return;

    for (const entry of kept) {
      if (entry.failedError !== null || flushingLinkIdsRef.current.has(entry.file.id)) continue;
      flushingLinkIdsRef.current.add(entry.file.id);
      patchQueueRef.current = patchQueueRef.current.then(async () => {
        const live = liveRef.current;
        if (!mountedRef.current || !activePendingIdsRef.current.has(entry.file.id)) {
          flushingLinkIdsRef.current.delete(entry.file.id);
          return;
        }
        if (
          live.issueId !== entry.origin.issueId ||
          live.projectId !== entry.origin.projectId ||
          live.channelId !== entry.origin.channelId
        ) {
          flushingLinkIdsRef.current.delete(entry.file.id);
          activePendingIdsRef.current.delete(entry.file.id);
          setPendingLinks((current) => current.filter((item) => item.file.id !== entry.file.id));
          if (live.issueId === entry.origin.issueId) {
            setScopeNotice(t("attachments.scopeChanged"));
          }
          return;
        }
        if (!live.canEdit || live.scopeBusy) {
          flushingLinkIdsRef.current.delete(entry.file.id);
          return;
        }
        setInFlightLinkIds((current) => new Set(current).add(entry.file.id));
        try {
          await onPatchFiles({ addFileIds: [entry.file.id] });
          activePendingIdsRef.current.delete(entry.file.id);
          if (mountedRef.current) {
            setPendingLinks((current) => current.filter((item) => item.file.id !== entry.file.id));
            outcome.done(t("attachments.attached", { name: entry.file.title }));
          }
        } catch (error) {
          if (mountedRef.current) {
            setActionError(error);
            setPendingLinks((current) =>
              current.map((item) =>
                item.file.id === entry.file.id ? { ...item, failedError: error } : item,
              ),
            );
          }
        } finally {
          flushingLinkIdsRef.current.delete(entry.file.id);
          if (mountedRef.current) {
            setInFlightLinkIds((current) => {
              if (!current.has(entry.file.id)) return current;
              const next = new Set(current);
              next.delete(entry.file.id);
              return next;
            });
          }
        }
      });
    }
  }, [
    canEdit,
    issue.files,
    issue.id,
    onPatchFiles,
    outcome,
    pendingLinks,
    scopeBusy,
    t,
    taskChannelId,
    taskProjectId,
  ]);

  const uploads = useUploadQueue(workspaceId, onUploadDone);

  // S3: pause active/queued uploads whenever write permission drops or is revalidating.
  useEffect(() => {
    if (canEdit) return;
    for (const item of uploads.items) {
      if (item.state === "queued" || item.state === "sending") {
        uploads.pause(item.id);
      }
    }
  }, [canEdit, uploads.items, uploads.pause]);

  // S2: discard/cancel uploads bound to a stale task scope when projectId/channelId or task changes.
  useEffect(() => {
    const scope = { issueId: issue.id, projectId: taskProjectId, channelId: taskChannelId };
    let droppedForCurrentIssue = false;
    for (const item of uploads.items) {
      if (!targetMatchesScope(item.target, scope)) {
        if (item.target?.issueId === issue.id && item.state !== "done") {
          droppedForCurrentIssue = true;
        }
        uploads.cancel(item.id);
      }
    }
    if (droppedForCurrentIssue) {
      setScopeNotice(t("attachments.scopeChanged"));
    }
  }, [issue.id, t, taskChannelId, taskProjectId, uploads.cancel, uploads.items]);

  const activeUploads = uploads.items.filter((item) => item.state !== "done");
  const atLimit = issue.files.length + pendingLinks.length >= TASK_FILES_MAX;

  const startUpload = (files: readonly File[]) => {
    if (!canEdit || scopeBusy || atLimit || files.length === 0) return;
    setActionError(null);
    setScopeNotice(null);
    const room = Math.max(0, TASK_FILES_MAX - issue.files.length - pendingLinks.length);
    const taken = files.slice(0, room);
    if (taken.length === 0) return;
    uploads.add(taken, {
      issueId: issue.id,
      ...(taskProjectId !== null && { projectId: taskProjectId }),
      ...(taskChannelId !== null && { channelId: taskChannelId }),
    });
  };

  const retryUpload = (item: UploadItem) => {
    const live = liveRef.current;
    if (!live.canEdit || live.scopeBusy) return;
    if (!targetMatchesScope(item.target, live)) {
      uploads.cancel(item.id);
      setScopeNotice(t("attachments.scopeChanged"));
      return;
    }
    setActionError(null);
    setScopeNotice(null);
    uploads.resume(item.id);
  };

  const attachExisting = (file: DriveFile) => {
    if (!canEdit || busy || scopeBusy || atLimit) return;
    setActionError(null);
    setScopeNotice(null);
    enqueueFileDelta(
      { issueId: issue.id, projectId: taskProjectId, channelId: taskChannelId },
      { addFileIds: [file.id] },
      t("attachments.attached", { name: file.title }),
    );
    setPickerOpen(false);
    setDriveSearch("");
  };

  const unlinkFile = (fileId: string) => {
    if (!canEdit || busy || scopeBusy) return;
    setActionError(null);
    setScopeNotice(null);
    enqueueFileDelta(
      { issueId: issue.id, projectId: taskProjectId, channelId: taskChannelId },
      { removeFileIds: [fileId] },
      t("attachments.unlinked"),
    );
  };

  const attachedSet = useMemo(() => new Set(issue.files), [issue.files]);
  // S4: hide Drive files whose projectId or channelId conflicts with the current task scope.
  const pickableFiles = useMemo(() => {
    const needle = trimmedSearch.toLowerCase();
    return (pickerFilesQuery.data ?? []).filter((file) => {
      if (attachedSet.has(file.id)) return false;
      const fileProjectId = file.projectId ?? null;
      if (fileProjectId !== null && fileProjectId !== taskProjectId) return false;
      if (file.channelId !== null && file.channelId !== taskChannelId) return false;
      return needle === "" || file.title.toLowerCase().includes(needle);
    });
  }, [attachedSet, pickerFilesQuery.data, taskChannelId, taskProjectId, trimmedSearch]);

  return (
    <Part label={t("attachments.title")}>
      <div className="work-attachments">
        {actionError !== null && (
          <Callout tone="danger" role="alert">
            {describe(actionError)}
          </Callout>
        )}
        {scopeNotice !== null && (
          <Callout tone="warning" role="status">
            {scopeNotice}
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
                      disabled={busy || scopeBusy}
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
                disabled={busy || scopeBusy || atLimit}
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
                disabled={busy || scopeBusy || atLimit}
                onClick={() => fileInputRef.current?.click()}
              >
                {t("attachments.upload")}
              </Button>
              <Popover
                open={pickerOpen}
                onOpenChange={(next) => {
                  setPickerOpen(next);
                  if (next) {
                    setActionError(null);
                    setScopeNotice(null);
                  }
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<FolderOpen size={14} />}
                    disabled={busy || scopeBusy || atLimit}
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
                    {pickerFilesQuery.isPending ? (
                      <PartLoading />
                    ) : pickerFilesQuery.isError ? (
                      <PartError
                        title={t("attachments.driveFailed")}
                        error={pickerFilesQuery.error}
                        onRetry={() => void pickerFilesQuery.refetch()}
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

        {(activeUploads.length > 0 || pendingLinks.length > 0) && (
          <ul className="work-attachments__uploads" aria-label={t("attachments.upload")}>
            {activeUploads.map((item) => {
              const failed = item.state === "failed" || item.state === "tooBig";
              const canRetry =
                (item.state === "failed" || item.state === "paused") &&
                targetMatchesScope(item.target, {
                  issueId: issue.id,
                  projectId: taskProjectId,
                  channelId: taskChannelId,
                });
              const statusText =
                item.state === "tooBig"
                  ? t("attachments.tooBig")
                  : item.state === "paused"
                    ? t("attachments.paused")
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
                  {canRetry && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<RotateCw size={14} />}
                      aria-label={t("attachments.retry", { name: item.file.name })}
                      disabled={!canEdit || scopeBusy}
                      onClick={() => retryUpload(item)}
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
            {pendingLinks.map((entry) => {
              const failed = entry.failedError !== null;
              const paused = !failed && !canEdit;
              const statusText = failed
                ? describe(entry.failedError)
                : paused
                  ? t("attachments.paused")
                  : t("attachments.uploading");
              return (
                <li key={`pending:${entry.file.id}`} className="work-attachments__upload-item">
                  <span className="work-attachments__upload-name">{entry.file.title}</span>
                  <span
                    className={
                      failed ? "work-attachments__upload-status is-error" : "work-attachments__upload-status"
                    }
                    role={failed ? "alert" : "status"}
                  >
                    {statusText}
                  </span>
                  {failed && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<RotateCw size={14} />}
                      aria-label={t("attachments.retry", { name: entry.file.title })}
                      disabled={!canEdit || scopeBusy}
                      onClick={() => {
                        if (!canEdit || scopeBusy) return;
                        setActionError(null);
                        setPendingLinks((current) =>
                          current.map((item) =>
                            item.file.id === entry.file.id ? { ...item, failedError: null } : item,
                          ),
                        );
                      }}
                    />
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<X size={14} />}
                    aria-label={t("attachments.cancel", { name: entry.file.title })}
                    disabled={inFlightLinkIds.has(entry.file.id)}
                    onClick={() => {
                      if (inFlightLinkIds.has(entry.file.id)) return;
                      activePendingIdsRef.current.delete(entry.file.id);
                      setPendingLinks((current) => current.filter((item) => item.file.id !== entry.file.id));
                    }}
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
