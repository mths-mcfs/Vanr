// Wiki whiteboard launcher & editor dialog: lists workspace `.excalidraw` files / wiki attachments,
// lets members create new `.excalidraw` boards synced to workspace files, and lazy-loads
// Excalidraw strictly on demand inside Suspense.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { type KeyPrefix, prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, EmptyState, Field, Icon, Input } from "@vanr/ui";
import { ArrowLeft, PenTool, Plus } from "lucide-react";
import { lazy, Suspense, useMemo, useState } from "react";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useAppearance } from "../../../app/theme.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { createEmptyExcalidraw } from "./excalidraw-parse.ts";

const WhiteboardView = lazy(() => import("./WhiteboardView.tsx"));

const EXCALIDRAW_EXT = /\.excalidraw$/i;

function normalizeBoardName(raw: string): string {
  const clean = raw.trim().replace(/[\\/]/g, "-").slice(0, 180);
  if (clean === "") return "";
  return EXCALIDRAW_EXT.test(clean) ? clean : `${clean}.excalidraw`;
}

export function WhiteboardDialog({
  workspaceId,
  initialFileId = null,
  onClose,
}: {
  workspaceId: string;
  initialFileId?: string | null;
  onClose: () => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const { appearance } = useAppearance();
  const client = useVanrClient();
  const queries = useQueryClient();

  const files = useApiQuery("listFiles", { workspaceId });
  const attachments = useApiQuery("listWikiAttachments", { workspaceId });
  const [selectedId, setSelectedId] = useState<string | null>(initialFileId);
  const [name, setName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);

  const boards = useMemo(() => {
    const attachmentIds = new Set(
      (attachments.data ?? []).filter((att) => EXCALIDRAW_EXT.test(att.path)).map((att) => att.fileId),
    );
    return (files.data ?? []).filter(
      (file) => file.kind === "file" && (EXCALIDRAW_EXT.test(file.title) || attachmentIds.has(file.id)),
    );
  }, [files.data, attachments.data]);

  const active = useApiQuery(
    "getFile",
    { workspaceId, fileId: selectedId ?? "" },
    { enabled: selectedId !== null, refetchOnMount: "always" },
  );

  const refreshFiles = async (fileId?: string) => {
    const prefixes: KeyPrefix[] = [{ method: "listFiles", args: { workspaceId } }];
    if (fileId !== undefined) {
      prefixes.push(
        { method: "getFile", args: { workspaceId, fileId } },
        { method: "listFileVersions", args: { workspaceId, fileId } },
      );
    }
    await Promise.all(
      prefixes.map((prefix) => queries.invalidateQueries({ queryKey: prefixKey(client, prefix) })),
    );
  };

  const createBoard = useApiMutation("uploadFile", {
    onSuccess: async (created) => {
      setName("");
      await refreshFiles(created.id);
      setSelectedId(created.id);
    },
  });

  const saveBoard = useApiMutation("uploadFileVersion", {
    onSuccess: async (saved) => {
      setSaveError(null);
      setConflictVersion(null);
      await refreshFiles(saved.id);
    },
    onError: async (error) => {
      if (isApiError(error) && error.rawCode === "file.version_conflict") {
        const fromParams =
          typeof error.params?.currentVersion === "number" ? error.params.currentVersion : null;
        if (fromParams !== null) {
          setConflictVersion(fromParams);
        } else if (selectedId !== null) {
          const newest = await client.api.getFile({ workspaceId, fileId: selectedId }).catch(() => null);
          setConflictVersion(newest?.version ?? (active.data?.version ?? 1) + 1);
        }
        setSaveError(null);
        return;
      }
      setSaveError(describe(error));
    },
  });

  const handleCreate = (event: React.FormEvent) => {
    event.preventDefault();
    const fileName = normalizeBoardName(name);
    if (fileName === "") return;
    const theme = appearance.theme === "dark" ? "dark" : "light";
    const blob = new Blob([createEmptyExcalidraw(theme)], { type: "application/json" });
    createBoard.mutate({
      workspaceId,
      body: {
        file: { blob, fileName },
        title: fileName,
      },
    });
  };

  const detail = active.data;
  const activeText = detail?.content.kind === "file" ? detail.content.text : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        className="wiki-whiteboard__dialog"
        title={selectedId !== null && detail !== undefined ? detail.title : t("whiteboard.title")}
        closeLabel={common("action.close")}
      >
        {selectedId !== null ? (
          <div className="wiki-whiteboard__body">
            <div className="wiki-whiteboard__nav">
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon icon={ArrowLeft} />}
                onClick={() => {
                  setSelectedId(null);
                  setSaveError(null);
                  setConflictVersion(null);
                }}
              >
                {t("whiteboard.backToList")}
              </Button>
            </div>
            {active.isPending ? (
              <ScreenLoading />
            ) : active.isError || detail === undefined ? (
              <ScreenError
                title={t("whiteboard.loadFailed")}
                error={active.error}
                onRetry={() => void active.refetch()}
                namespace="wiki"
              />
            ) : activeText === null ? (
              <Callout tone="warning" title={t("whiteboard.invalid.title")}>
                {t("whiteboard.tooLarge")}
              </Callout>
            ) : (
              <Suspense fallback={<ScreenLoading />}>
                <WhiteboardView
                  raw={activeText}
                  title={detail.title}
                  workspaceId={workspaceId}
                  fileId={detail.id}
                  fileVersion={detail.version}
                  editable={detail.viewVersion === detail.version}
                  saving={saveBoard.isPending}
                  saveError={saveError}
                  conflictVersion={conflictVersion}
                  onReloadLatest={async () => {
                    setConflictVersion(null);
                    setSaveError(null);
                    await refreshFiles(detail.id);
                    const fresh = await client.api.getFile({ workspaceId, fileId: detail.id });
                    await active.refetch();
                    if (fresh.content.kind === "file" && fresh.content.text !== null) {
                      return { raw: fresh.content.text, version: fresh.version };
                    }
                    return null;
                  }}
                  onSave={async (json, parentVersion) => {
                    const fileName =
                      detail.content.kind === "file" ? detail.content.name : normalizeBoardName(detail.title);
                    await saveBoard.mutateAsync({
                      workspaceId,
                      fileId: detail.id,
                      body: {
                        file: {
                          blob: new Blob([json], { type: "application/json" }),
                          fileName: fileName || "whiteboard.excalidraw",
                        },
                        note: "whiteboard",
                        ...(parentVersion !== undefined ? { parentVersion } : {}),
                      },
                    });
                  }}
                />
              </Suspense>
            )}
          </div>
        ) : (
          <div className="wiki-whiteboard__list">
            <form className="wiki-whiteboard__create" onSubmit={handleCreate}>
              <Field label={t("whiteboard.newName")}>
                <Input
                  id="wiki-whiteboard-name"
                  value={name}
                  maxLength={180}
                  placeholder={t("whiteboard.newPlaceholder")}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Button
                type="submit"
                variant="primary"
                icon={<Icon icon={Plus} />}
                loading={createBoard.isPending}
                disabled={name.trim() === ""}
              >
                {t("whiteboard.create")}
              </Button>
            </form>
            {createBoard.isError && (
              <Callout tone="danger" role="alert">
                {describe(createBoard.error)}
              </Callout>
            )}
            {files.isPending ? (
              <ScreenLoading />
            ) : files.isError ? (
              <ScreenError
                title={t("whiteboard.loadFailed")}
                error={files.error}
                onRetry={() => void files.refetch()}
                namespace="wiki"
              />
            ) : boards.length === 0 ? (
              <EmptyState title={t("whiteboard.empty.title")} description={t("whiteboard.empty.body")} />
            ) : (
              <ul className="wiki-whiteboard__items" aria-label={t("whiteboard.title")}>
                {boards.map((board) => (
                  <li key={board.id}>
                    <button
                      type="button"
                      className="wiki-whiteboard__item"
                      onClick={() => setSelectedId(board.id)}
                    >
                      <Icon icon={PenTool} />
                      <span>{board.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
