// One row: an identity (its title, which edits in place, and the base it belongs to), its properties as
// key-value rows that edit in place, its page of text, and who made and changed it. The side panel over
// the base and the full page share this editor; on the full page the base's name leads back to it.
// The title saves on leaving it or on Enter; the text saves when asked, and only once it changed.
// Unsaved title or text is flushed before opening as a page, and guarded on every other exit.
import { useQueryClient } from "@tanstack/react-query";
import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router";
import { isApiError } from "@vanr/client";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Base, BaseTable } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Drawer,
  DrawerContent,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  MenuItem,
  Row,
  Screen,
  Tile,
} from "@vanr/ui";
import { Maximize2, Table2, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useActorName, useRelativeTime } from "../shared.tsx";
import { MoreMenu, ScreenBar } from "./bar.tsx";
import { CellEditor, TEXT_MAX } from "./cells.tsx";
import { type SaveRowResult, useSaveRow } from "./data.ts";
import type { CellContext } from "./model.ts";

const BODY_MAX = 500_000;
const isLost = (error: unknown) => isApiError(error) && (error.status === 403 || error.status === 404);

function UnsavedChangesDialog({
  open,
  saving,
  onKeepEditing,
  onDiscard,
  onSaveAndContinue,
}: {
  open: boolean;
  saving: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
  onSaveAndContinue: () => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onKeepEditing();
      }}
    >
      <DialogContent
        size="sm"
        title={t("row.unsavedTitle")}
        description={t("row.unsavedBody")}
        closeLabel={common("action.close")}
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (saving) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (saving) event.preventDefault();
        }}
        footer={
          <>
            <Button variant="quiet" disabled={saving} onClick={onKeepEditing}>
              {t("row.unsavedKeep")}
            </Button>
            <Button variant="danger" disabled={saving} onClick={onDiscard}>
              {t("row.unsavedDiscard")}
            </Button>
            <Button variant="primary" loading={saving} onClick={onSaveAndContinue}>
              {t("row.unsavedSave")}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}

function RowEditor({
  workspaceId,
  base,
  table,
  rowId,
  onDeleted,
  full,
  lead,
  aside,
  confirming,
  setConfirming,
  onGuardChange,
  renderHeader,
}: {
  workspaceId: string;
  base: Base;
  table: BaseTable;
  rowId: string;
  onDeleted: () => void;
  full: boolean;
  /** The identity's sentence: the base the row belongs to. */
  lead: ReactNode;
  /** The identity's trailing: the way to the full page, in the panel. */
  aside?: ReactNode;
  /** Whether the person is confirming the row's deletion, asked from outside on the full page. */
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  /** Tells RowPanel when a nested confirmation or flush is active so the Drawer stays open underneath. */
  onGuardChange?: (active: boolean) => void;
  /** Renders the drawer header with flush-before-navigation wired to the editor's draft state. */
  renderHeader?: (controls: { openingFullPage: boolean; onOpenFullPage: () => void }) => ReactNode;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const { locale } = useLocale();
  const names = useActorName(workspaceId);
  const when = useRelativeTime();
  const describe = useErrorMessage("files");
  const client = useVanrClient();
  const queries = useQueryClient();
  const go = useGo();
  const rowArgs = { workspaceId, baseId: base.id, rowId };
  const rowQueryKey = queryKey(client, "getBaseRow", rowArgs);
  const row = useApiQuery("getBaseRow", rowArgs);
  const save = useSaveRow(workspaceId, base.id);
  const saved = row.data;
  const savedTitle =
    typeof saved?.props[table.titlePropId] === "string" ? String(saved.props[table.titlePropId]) : "";
  const savedBody = saved?.body ?? "";

  const [title, setTitle] = useState(() => savedTitle);
  const [body, setBody] = useState(() => savedBody);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [savingBody, setSavingBody] = useState(false);
  const [openingFullPage, setOpeningFullPage] = useState(false);
  const [resolvingLeave, setResolvingLeave] = useState(false);

  const titleRef = useRef(title);
  titleRef.current = title;
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const savedTitleRef = useRef(savedTitle);
  savedTitleRef.current = savedTitle;
  const savedBodyRef = useRef(savedBody);
  savedBodyRef.current = savedBody;

  // A change made elsewhere shows here, unless the person typed in the field since the server last
  // confirmed it: then what they typed stays, even if a refetch arrives or a save fails.
  const titleTyped = useRef(false);
  const bodyTyped = useRef(false);
  const titleEditSeq = useRef(0);
  const bodyEditSeq = useRef(0);
  const draftVersionRef = useRef<number | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Set<Promise<SaveRowResult>>>(new Set());
  const savingBodyRef = useRef(false);
  const resolvingLeaveRef = useRef(false);
  const flushEpochRef = useRef(0);
  const openingEpochRef = useRef<number | null>(null);
  const bypassNextNavRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!titleTyped.current) {
      titleRef.current = savedTitle;
      setTitle(savedTitle);
    }
  }, [savedTitle]);
  useEffect(() => {
    if (!bodyTyped.current) {
      bodyRef.current = savedBody;
      setBody(savedBody);
    }
  }, [savedBody]);

  const hasPendingEdits = useCallback(() => {
    if (savedRef.current === undefined) return false;
    return (
      titleRef.current !== savedTitleRef.current ||
      bodyRef.current !== savedBodyRef.current ||
      inFlightRef.current.size > 0
    );
  }, []);

  const shouldBlockFn = useCallback<ShouldBlockFn>(
    ({ current, next }) => {
      if (bypassNextNavRef.current) {
        bypassNextNavRef.current = false;
        return false;
      }
      if (!hasPendingEdits()) return false;
      const leaves = full
        ? next.pathname !== current.pathname
        : next.pathname !== current.pathname || (next.search as Record<string, unknown>).row !== rowId;
      if (leaves) {
        flushEpochRef.current += 1;
        if (openingEpochRef.current !== null) {
          openingEpochRef.current = null;
          setOpeningFullPage(false);
        }
      }
      return leaves;
    },
    [full, hasPendingEdits, rowId],
  );

  const blocker = useBlocker({
    shouldBlockFn,
    enableBeforeUnload: false,
    withResolver: true,
  });
  const blockerStatusRef = useRef(blocker.status);
  blockerStatusRef.current = blocker.status;

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasPendingEdits()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasPendingEdits]);

  useEffect(() => {
    onGuardChange?.(blocker.status === "blocked" || openingFullPage);
    return () => onGuardChange?.(false);
  }, [blocker.status, openingFullPage, onGuardChange]);

  const files = useApiQuery("listFiles", { workspaceId });
  const remove = useApiMutation("deleteBaseRow", {
    invalidates: () => [{ method: "createBaseTableQuery", args: { workspaceId, tableId: table.id } }],
    onSuccess: () => {
      bypassNextNavRef.current = true;
      titleTyped.current = false;
      bodyTyped.current = false;
      draftVersionRef.current = null;
      onDeleted();
    },
  });

  const commit = (
    patch: Parameters<typeof save>[1],
    tracked: { titleSeq?: number; bodySeq?: number; epoch?: number; allowWhileBlocked?: boolean } = {},
  ): Promise<SaveRowResult> => {
    const isDraftWrite = tracked.titleSeq !== undefined || tracked.bodySeq !== undefined;
    const currentSaved = savedRef.current;
    if (currentSaved === undefined) {
      return Promise.resolve({ ok: false, error: new Error(t("row.failed")) });
    }
    const pinOrigin = isDraftWrite ? (draftVersionRef.current ?? currentSaved.version) : undefined;
    const writeEpoch = isDraftWrite ? (tracked.epoch ?? flushEpochRef.current) : undefined;
    const shouldSend =
      isDraftWrite && writeEpoch !== undefined
        ? () =>
            flushEpochRef.current === writeEpoch &&
            mountedRef.current &&
            (tracked.allowWhileBlocked === true || blockerStatusRef.current !== "blocked")
        : undefined;
    const run = (async (): Promise<SaveRowResult> => {
      const result = await save(currentSaved, patch, undefined, {
        ...(pinOrigin !== undefined && { pinOrigin }),
        ...(shouldSend !== undefined && { shouldSend }),
      });

      if (!result.ok) {
        if (isDraftWrite && !result.cancelled) setSaveError(result.error);
        return result;
      }

      // Clear dirty markers only after the server confirms the exact revision typed in each field.
      if (tracked.titleSeq !== undefined && titleEditSeq.current === tracked.titleSeq) {
        titleTyped.current = false;
      }
      if (tracked.bodySeq !== undefined && bodyEditSeq.current === tracked.bodySeq) {
        bodyTyped.current = false;
      }

      const nextTitle =
        typeof result.row.props[table.titlePropId] === "string"
          ? String(result.row.props[table.titlePropId])
          : savedTitleRef.current;
      const nextBody = patch.body !== undefined ? patch.body : savedBodyRef.current;
      savedTitleRef.current = nextTitle;
      savedBodyRef.current = nextBody;
      const latestSaved = savedRef.current ?? currentSaved;
      const updatedDetail = {
        ...latestSaved,
        ...result.row,
        body: nextBody,
      };
      savedRef.current = updatedDetail;
      queries.setQueryData<typeof currentSaved>(rowQueryKey, (prev) =>
        prev === undefined
          ? prev
          : { ...prev, ...result.row, ...(patch.body !== undefined && { body: patch.body }) },
      );

      if (!titleTyped.current && !bodyTyped.current) {
        draftVersionRef.current = null;
      } else if (isDraftWrite) {
        draftVersionRef.current = result.row.version;
      }
      if (isDraftWrite) setSaveError(null);
      await row.refetch();
      return result;
    })();

    if (isDraftWrite) {
      inFlightRef.current.add(run);
      void run.finally(() => {
        inFlightRef.current.delete(run);
      });
    }
    return run;
  };

  const flush = async (epoch: number, allowWhileBlocked = false): Promise<boolean> => {
    while (inFlightRef.current.size > 0) {
      const settled = await Promise.all(Array.from(inFlightRef.current));
      if (flushEpochRef.current !== epoch || !mountedRef.current) return false;
      if (settled.some((result) => !result.ok && !result.cancelled)) return false;
    }
    while (flushEpochRef.current === epoch && mountedRef.current && savedRef.current !== undefined) {
      const titleDirty = titleRef.current !== savedTitleRef.current;
      const bodyDirty = bodyRef.current !== savedBodyRef.current;
      if (!titleDirty && !bodyDirty) return true;
      const capturedTitleSeq = titleDirty ? titleEditSeq.current : undefined;
      const capturedBodySeq = bodyDirty ? bodyEditSeq.current : undefined;
      const patch: Parameters<typeof save>[1] = {
        ...(titleDirty && { props: { [table.titlePropId]: titleRef.current } }),
        ...(bodyDirty && { body: bodyRef.current }),
      };
      const result = await commit(patch, {
        ...(capturedTitleSeq !== undefined && { titleSeq: capturedTitleSeq }),
        ...(capturedBodySeq !== undefined && { bodySeq: capturedBodySeq }),
        epoch,
        allowWhileBlocked,
      });
      if (flushEpochRef.current !== epoch || !mountedRef.current) return false;
      if (!result.ok) return false;
    }
    return flushEpochRef.current === epoch && mountedRef.current;
  };

  const commitTitle = () => {
    const currentTitle = titleRef.current;
    if (currentTitle !== savedTitleRef.current) {
      void commit({ props: { [table.titlePropId]: currentTitle } }, { titleSeq: titleEditSeq.current });
    } else if (inFlightRef.current.size === 0) {
      titleTyped.current = false;
      if (!bodyTyped.current) draftVersionRef.current = null;
    }
  };

  const saveBody = async () => {
    if (savingBodyRef.current || savedRef.current === undefined) return;
    if (bodyRef.current === savedBodyRef.current) return;
    savingBodyRef.current = true;
    setSavingBody(true);
    try {
      await commit({ body: bodyRef.current }, { bodySeq: bodyEditSeq.current });
    } finally {
      savingBodyRef.current = false;
      setSavingBody(false);
    }
  };

  const openFullPage = async () => {
    if (openingEpochRef.current !== null && openingEpochRef.current === flushEpochRef.current) return;
    const epoch = ++flushEpochRef.current;
    if (!hasPendingEdits()) {
      void go("baseRow", { workspaceId, baseId: base.id, rowId });
      return;
    }
    openingEpochRef.current = epoch;
    setOpeningFullPage(true);
    try {
      const ok = await flush(epoch);
      if (!ok || !mountedRef.current || flushEpochRef.current !== epoch) return;
      bypassNextNavRef.current = true;
      try {
        await go("baseRow", { workspaceId, baseId: base.id, rowId });
      } finally {
        bypassNextNavRef.current = false;
      }
    } finally {
      if (openingEpochRef.current === epoch) {
        openingEpochRef.current = null;
        setOpeningFullPage(false);
      }
    }
  };

  const keepEditing = () => {
    if (resolvingLeaveRef.current) return;
    flushEpochRef.current += 1;
    openingEpochRef.current = null;
    setOpeningFullPage(false);
    if (blocker.status === "blocked") blocker.reset();
  };

  const discardAndLeave = () => {
    if (resolvingLeaveRef.current) return;
    flushEpochRef.current += 1;
    openingEpochRef.current = null;
    setOpeningFullPage(false);
    titleTyped.current = false;
    bodyTyped.current = false;
    draftVersionRef.current = null;
    titleRef.current = savedTitleRef.current;
    bodyRef.current = savedBodyRef.current;
    setTitle(savedTitleRef.current);
    setBody(savedBodyRef.current);
    setSaveError(null);
    if (blocker.status === "blocked") blocker.proceed();
  };

  const saveAndContinue = async () => {
    if (resolvingLeaveRef.current || blocker.status !== "blocked") return;
    const epoch = ++flushEpochRef.current;
    openingEpochRef.current = null;
    setOpeningFullPage(false);
    resolvingLeaveRef.current = true;
    setResolvingLeave(true);
    try {
      const ok = await flush(epoch, true);
      if (flushEpochRef.current !== epoch) return;
      if (ok) blocker.proceed();
      else blocker.reset();
    } finally {
      resolvingLeaveRef.current = false;
      setResolvingLeave(false);
    }
  };

  const header = renderHeader?.({
    openingFullPage,
    onOpenFullPage: () => void openFullPage(),
  });
  const guardDialog = (
    <UnsavedChangesDialog
      open={blocker.status === "blocked"}
      saving={resolvingLeave}
      onKeepEditing={keepEditing}
      onDiscard={discardAndLeave}
      onSaveAndContinue={() => void saveAndContinue()}
    />
  );

  if (row.isPending && saved === undefined) {
    return (
      <>
        {header}
        <ScreenLoading />
        {guardDialog}
      </>
    );
  }
  if (saved === undefined || (row.isError && isLost(row.error))) {
    return (
      <>
        {header}
        <ScreenError
          title={t("row.failed")}
          error={row.error}
          onRetry={() => void row.refetch()}
          namespace="files"
        />
        {guardDialog}
      </>
    );
  }
  const visibleError = saveError ?? (row.isError ? row.error : null);
  const fileTitles = new Map((files.data ?? []).map((file) => [file.id, file.title]));
  const context: CellContext = {
    names,
    locale,
    linked: saved.linked ?? {},
    files: (id) => fileTitles.get(id) ?? id,
  };
  const saveBodyButton = (
    <Button
      variant="primary"
      loading={savingBody || openingFullPage}
      disabled={body === saved.body}
      onClick={() => void saveBody()}
    >
      {t("row.saveBody")}
    </Button>
  );

  return (
    <>
      {header}
      <div ref={editorRef} className="bases__row">
        <Group>
          <IdentityRow
            tile={<Tile tone="ink" icon={Table2} />}
            nameAs="p"
            name={
              <input
                className="bases__row-title"
                aria-label={t("row.title")}
                placeholder={t("row.untitled")}
                value={title}
                maxLength={TEXT_MAX}
                onChange={(event) => {
                  const next = event.target.value;
                  titleEditSeq.current += 1;
                  titleTyped.current = true;
                  if (draftVersionRef.current === null) {
                    draftVersionRef.current = savedRef.current?.version ?? saved.version;
                  }
                  titleRef.current = next;
                  setTitle(next);
                }}
                onBlur={(event) => {
                  const nextTarget = event.relatedTarget;
                  const staysInEditorField =
                    nextTarget instanceof HTMLElement &&
                    editorRef.current?.contains(nextTarget) === true &&
                    nextTarget.closest(".bases__field, .bases__body") !== null;
                  if (staysInEditorField) commitTitle();
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    commitTitle();
                    event.currentTarget.blur();
                  }
                }}
              />
            }
            description={lead}
            trailing={aside}
          />
          {table.defs
            .filter((def) => def.id !== table.titlePropId)
            .map((def) => (
              <Row
                key={def.id}
                kind="property"
                className="bases__field"
                title={def.name}
                value={
                  <CellEditor
                    workspaceId={workspaceId}
                    def={def}
                    row={saved}
                    context={context}
                    rowTitle={savedTitle}
                    relationTargets={base.relationTargets}
                    onSave={(value) => void commit({ props: { [def.id]: value } })}
                  />
                }
              />
            ))}
        </Group>
        {visibleError !== null && (
          <Callout tone="danger" role="alert" title={t("base.saveFailed")} className="bases__row-alert">
            {describe(visibleError)}
          </Callout>
        )}
        <Group label={t("row.body")}>
          <textarea
            className="bases__body"
            aria-label={t("row.body")}
            placeholder={t("row.bodyPlaceholder")}
            rows={full ? 14 : 8}
            value={body}
            maxLength={BODY_MAX}
            onChange={(event) => {
              const next = event.target.value;
              bodyEditSeq.current += 1;
              bodyTyped.current = true;
              if (draftVersionRef.current === null) {
                draftVersionRef.current = savedRef.current?.version ?? saved.version;
              }
              bodyRef.current = next;
              setBody(next);
            }}
          />
          {full && <GroupActions>{saveBodyButton}</GroupActions>}
        </Group>
        <p className="bases__note bases__row-foot">
          <span>
            {t("row.made", { name: names(saved.createdBy), when: when(saved.createdAt) })}{" "}
            {t("row.changed", { name: names(saved.editedBy), when: when(saved.editedAt) })}
          </span>
          {!full && (
            <Button size="sm" variant="quiet" className="bases__danger" onClick={() => setConfirming(true)}>
              {t("row.delete")}
            </Button>
          )}
        </p>
        {!full && <div className="bases__row-actions">{saveBodyButton}</div>}
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t("row.deleteTitle")}
          description={t("row.deleteBody")}
          confirmLabel={t("row.delete")}
          cancelLabel={common("action.cancel")}
          tone="danger"
          confirming={remove.isPending}
          onConfirm={() => remove.mutate({ workspaceId, baseId: base.id, rowId })}
        />
        {guardDialog}
      </div>
    </>
  );
}

/** The row in a side panel over the base. */
export function RowPanel({
  workspaceId,
  base,
  table,
  rowId,
  onClose,
}: {
  workspaceId: string;
  base: Base;
  table: BaseTable;
  rowId: string;
  onClose: () => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const [confirming, setConfirming] = useState(false);
  const [guardActive, setGuardActive] = useState(false);
  const holdOpen = confirming || guardActive;
  return (
    <Drawer
      open
      onOpenChange={(open) => {
        if (!open && !holdOpen) onClose();
      }}
    >
      <DrawerContent
        side="right"
        variant="floating"
        title={t("row.panel")}
        className="bases__drawer bases__panel"
        onEscapeKeyDown={(event) => {
          if (holdOpen) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (holdOpen) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (holdOpen) event.preventDefault();
        }}
      >
        <RowEditor
          // Another row is another draft: nothing typed for one goes to the next.
          key={rowId}
          workspaceId={workspaceId}
          base={base}
          table={table}
          rowId={rowId}
          onDeleted={onClose}
          full={false}
          lead={base.title}
          confirming={confirming}
          setConfirming={setConfirming}
          onGuardChange={setGuardActive}
          renderHeader={({ openingFullPage, onOpenFullPage }) => (
            <div className="bases__drawer-head">
              <AppLink
                className="bases__drawer-link"
                route="baseRow"
                params={{ workspaceId, baseId: base.id, rowId }}
                aria-busy={openingFullPage || undefined}
                aria-disabled={openingFullPage || undefined}
                onClick={(event) => {
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    event.button !== 0
                  ) {
                    return;
                  }
                  event.preventDefault();
                  onOpenFullPage();
                }}
              >
                <Icon icon={Maximize2} size="sm" /> {t("row.fullPage")}
              </AppLink>
              <Button size="sm" variant="quiet" disabled={openingFullPage} onClick={onClose}>
                {common("action.close")}
              </Button>
            </div>
          )}
        />
      </DrawerContent>
    </Drawer>
  );
}

/** The row on a page of its own; the base's name leads back to it. */
export function RowScreen() {
  const t = useMessages("files");
  const { workspaceId, baseId, rowId } = useRouteParams("baseRow");
  const go = useGo();
  const base = useApiQuery("getBase", { workspaceId, baseId });
  const row = useApiQuery("getBaseRow", { workspaceId, baseId, rowId });
  const [confirming, setConfirming] = useState(false);
  useDocumentTitle(base.data?.title ?? t("bases.title"));
  if (base.isPending && base.data === undefined) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (base.data === undefined || (base.isError && isLost(base.error))) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
        <ScreenError
          title={t("base.failed")}
          error={base.error}
          onRetry={() => void base.refetch()}
          namespace="files"
        />
      </>
    );
  }
  const table = base.data.tables.find((each) => each.id === row.data?.tableId) ?? base.data.tables[0];
  return (
    <Screen width="narrow" className="bases">
      <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
      <ScreenBar>
        <MoreMenu>
          <MenuItem tone="danger" icon={<Icon icon={Trash2} />} onSelect={() => setConfirming(true)}>
            {t("row.delete")}
          </MenuItem>
        </MoreMenu>
      </ScreenBar>
      {table === undefined ? (
        <p className="bases__note">{t("base.noTable")}</p>
      ) : (
        <RowEditor
          key={rowId}
          workspaceId={workspaceId}
          base={base.data}
          table={table}
          rowId={rowId}
          full
          lead={
            <AppLink
              className="bases__back"
              route="base"
              params={{ workspaceId, baseId }}
              aria-label={t("row.back", { base: base.data.title })}
            >
              {base.data.title}
            </AppLink>
          }
          confirming={confirming}
          setConfirming={setConfirming}
          onDeleted={() => void go("base", { workspaceId, baseId })}
        />
      )}
    </Screen>
  );
}
