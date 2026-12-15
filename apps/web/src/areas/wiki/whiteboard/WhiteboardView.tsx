// Lazy-loaded interactive Excalidraw whiteboard surface for `.excalidraw` workspace files & wiki
// attachments. Self-hosts Excalidraw assets under `/assets/excalidraw/` (zero third-party CDN calls),
// follows Vanr's sage/obsidian light & dark themes, supports live shared co-editing over authenticated
// WebSocket rooms, validates scenes strictly on load and save, and preserves pending edits on 409 conflicts.
import "@excalidraw/excalidraw/index.css";
import "../../../styles/wiki.css";
import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import { Button, Callout, Icon } from "@vanr/ui";
import { RefreshCw, Save, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppearance } from "../../../app/theme.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import {
  parseExcalidraw,
  reconcileExcalidrawDocuments,
  type SafeExcalidrawDocument,
  sanitizeWhiteboardUrl,
  serializeExcalidraw,
} from "./excalidraw-parse.ts";
import { EXCALIDRAW_ASSET_URL_PREFIX, installFirstPartyFontFaceGuard } from "./first-party-assets.ts";
import { useWhiteboardCollab } from "./useWhiteboardCollab.ts";

/** Self-hosted asset base path populated by Vite (`vite.config.ts`) and served by `@vanr/server`. */
export const EXCALIDRAW_ASSET_PATH = `${(import.meta.env.BASE_URL ?? "/").replace(/\/+$/, "")}${EXCALIDRAW_ASSET_URL_PREFIX}`;

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

/** Configures Excalidraw to resolve its fonts and runtime assets strictly from self-hosted first-party files. */
export function ensureSelfHostedExcalidrawAssets(): string {
  installFirstPartyFontFaceGuard();
  if (typeof window !== "undefined") {
    window.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
  }
  return EXCALIDRAW_ASSET_PATH;
}

ensureSelfHostedExcalidrawAssets();

function useResolvedTheme(): "light" | "dark" {
  const { appearance } = useAppearance();
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(media.matches);
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  if (appearance.theme === "dark") return "dark";
  if (appearance.theme === "light") return "light";
  return systemDark ? "dark" : "light";
}

type SignatureElement = {
  id: string;
  version?: number;
  versionNonce?: number;
  isDeleted?: boolean;
};

/** Canonical signature of visible (non-deleted) elements + files for committed vs live dirty comparison. */
function visibleSceneSignature(
  elements: readonly SignatureElement[],
  files: Record<string, unknown>,
): string {
  const fileKeys = Object.keys(files).sort();
  let out = `${fileKeys.length}:`;
  for (let i = 0; i < fileKeys.length; i++) {
    const key = fileKeys[i] as string;
    out += `${key.length}:${key},`;
  }
  out += "|";
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!el || el.isDeleted) continue;
    out += `${el.id.length}:${el.id}:${el.version ?? 0}:${el.versionNonce ?? 0};`;
  }
  return out;
}

/** Full signature including `isDeleted: true` tombstones for collab broadcasts and canvas reconciliation. */
function fullSceneSignature(elements: readonly SignatureElement[], files: Record<string, unknown>): string {
  const fileKeys = Object.keys(files).sort();
  let out = `${fileKeys.length}:`;
  for (let i = 0; i < fileKeys.length; i++) {
    const key = fileKeys[i] as string;
    out += `${key.length}:${key},`;
  }
  out += "|";
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!el) continue;
    out += `${el.id.length}:${el.id}:${el.version ?? 0}:${el.versionNonce ?? 0}:${el.isDeleted ? 1 : 0};`;
  }
  return out;
}

export interface WhiteboardReloadResult {
  raw: string;
  version?: number;
}

export interface WhiteboardViewProps {
  raw: string;
  title: string;
  workspaceId?: string;
  fileId?: string;
  fileVersion?: number;
  editable?: boolean;
  saving?: boolean;
  saveError?: string | null;
  conflictVersion?: number | null;
  onSave?: (serializedJson: string, parentVersion?: number) => Promise<void> | void;
  onReloadLatest?: () => Promise<WhiteboardReloadResult | string | null | void> | void;
}

export default function WhiteboardView({
  raw,
  title,
  workspaceId,
  fileId,
  fileVersion,
  editable = false,
  saving = false,
  saveError = null,
  conflictVersion = null,
  onSave,
  onReloadLatest,
}: WhiteboardViewProps) {
  ensureSelfHostedExcalidrawAssets();
  const t = useMessages("wiki");
  const { locale } = useLocale();
  const theme = useResolvedTheme();
  const parsed = useMemo(() => parseExcalidraw(raw), [raw]);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const [dirty, setDirty] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const initialVisibleSig = parsed.ok
    ? visibleSceneSignature(parsed.document.elements, parsed.document.files)
    : "";
  const initialFullSig = parsed.ok ? fullSceneSignature(parsed.document.elements, parsed.document.files) : "";
  const baselineSig = useRef<string>(initialVisibleSig);
  const baselineVersionRef = useRef<number | undefined>(fileVersion);
  const lastProcessedSceneSig = useRef<string>(initialFullSig);
  const lastProcessedVisibleSig = useRef<string>(initialVisibleSig);
  const lastProcessedJsonRef = useRef<string | null>(parsed.ok ? raw : null);
  const lastSentSig = useRef<string>(initialFullSig);
  const applyingRemoteRef = useRef(false);
  // Tracks the exact Drive file version whose scene has actually been loaded or reconciled locally.
  // Normal Save uses this version so a client never stamps a newer version onto an older unmerged scene.
  const syncedVersionRef = useRef<number | undefined>(fileVersion);
  const currentDocRef = useRef<SafeExcalidrawDocument | null>(parsed.ok ? parsed.document : null);
  const prevRawRef = useRef<string>(raw);
  const prevVersionRef = useRef<number | undefined>(fileVersion);
  const prevFileIdRef = useRef<string | undefined>(fileId);
  const prevEditableRef = useRef<boolean>(editable);
  const pendingRemoteRef = useRef<{
    sceneJson: string;
    mode: "merge" | "saved";
    version?: number;
    persistedSceneJson?: string | null;
  } | null>(null);
  const reloadPendingRef = useRef(false);

  const applyDocumentToCanvas = useCallback((doc: SafeExcalidrawDocument) => {
    const api = apiRef.current;
    if (!api) return false;
    applyingRemoteRef.current = true;
    try {
      if (typeof api.addFiles === "function") {
        const fileList = Object.values(doc.files);
        if (fileList.length > 0) {
          api.addFiles(fileList as unknown as Parameters<ExcalidrawImperativeAPI["addFiles"]>[0]);
        }
      }
      if (typeof api.updateScene === "function") {
        api.updateScene({
          elements: doc.elements as unknown as Parameters<
            ExcalidrawImperativeAPI["updateScene"]
          >[0]["elements"],
        });
      }
      currentDocRef.current = doc;
      return true;
    } finally {
      applyingRemoteRef.current = false;
    }
  }, []);

  const initialData = useMemo<ExcalidrawInitialDataState | null>(() => {
    if (!parsed.ok) return null;
    const { elements, appState, files } = parsed.document;
    return {
      elements: elements as unknown as ExcalidrawInitialDataState["elements"],
      appState: {
        ...(appState.viewBackgroundColor !== undefined
          ? { viewBackgroundColor: appState.viewBackgroundColor }
          : {}),
        ...(typeof appState.gridSize === "number" ? { gridSize: appState.gridSize } : {}),
        ...(appState.gridStep !== undefined ? { gridStep: appState.gridStep } : {}),
        ...(appState.gridModeEnabled !== undefined ? { gridModeEnabled: appState.gridModeEnabled } : {}),
        theme,
      },
      files: files as unknown as ExcalidrawInitialDataState["files"],
    };
  }, [parsed, theme]);

  const readLocalDocument = useCallback((): SafeExcalidrawDocument | null => {
    const api = apiRef.current;
    if (api) {
      // Include `isDeleted: true` tombstones so reconciling a Drive refetch or peer scene
      // never resurrects shapes the user deleted locally while a save was in flight.
      const elements =
        typeof api.getSceneElementsIncludingDeleted === "function"
          ? api.getSceneElementsIncludingDeleted()
          : typeof api.getSceneElements === "function"
            ? api.getSceneElements()
            : null;
      if (elements !== null) {
        const serialized = serializeExcalidraw({
          elements,
          appState: (typeof api.getAppState === "function" ? api.getAppState() : {}) as Record<
            string,
            unknown
          >,
          files: (typeof api.getFiles === "function" ? api.getFiles() : {}) as Record<string, unknown>,
        });
        if (serialized.ok) {
          const reparsed = parseExcalidraw(serialized.json);
          if (reparsed.ok) return reparsed.document;
        }
      }
    }
    return currentDocRef.current;
  }, []);

  // Reconcile fresh persisted Drive snapshots when `raw`, `fileVersion`, `fileId`, or `editable` changes.
  // Never clear `dirty` or overwrite unpersisted live canvas edits (or deletion tombstones) during a
  // refetch: always compare visible live canvas elements against the latest committed persisted baseline.
  useEffect(() => {
    const switchedFile = prevFileIdRef.current !== fileId;
    const switchedEditable = prevEditableRef.current !== editable;
    const rawChanged = prevRawRef.current !== raw;
    const versionChanged = prevVersionRef.current !== fileVersion;
    prevFileIdRef.current = fileId;
    prevEditableRef.current = editable;
    prevRawRef.current = raw;
    prevVersionRef.current = fileVersion;

    if (!parsed.ok) return;
    const persistedVisibleSig = visibleSceneSignature(parsed.document.elements, parsed.document.files);
    const persistedFullSig = fullSceneSignature(parsed.document.elements, parsed.document.files);

    if (switchedFile || switchedEditable || !editable || reloadPendingRef.current) {
      reloadPendingRef.current = false;
      baselineSig.current = persistedVisibleSig;
      baselineVersionRef.current = fileVersion;
      lastProcessedSceneSig.current = persistedFullSig;
      lastProcessedVisibleSig.current = persistedVisibleSig;
      lastProcessedJsonRef.current = raw;
      lastSentSig.current = persistedFullSig;
      if (fileVersion !== undefined) syncedVersionRef.current = fileVersion;
      currentDocRef.current = parsed.document;
      applyDocumentToCanvas(parsed.document);
      setLocalError(null);
      setDirty(false);
      return;
    }

    if ((!rawChanged && !versionChanged) || conflictVersion !== null) return;

    setLocalError(null);
    if (
      fileVersion === undefined ||
      baselineVersionRef.current === undefined ||
      fileVersion >= baselineVersionRef.current
    ) {
      baselineSig.current = persistedVisibleSig;
      if (fileVersion !== undefined) {
        baselineVersionRef.current = fileVersion;
        syncedVersionRef.current = Math.max(syncedVersionRef.current ?? 0, fileVersion);
      }
    }

    const localDoc = readLocalDocument();
    const mergedResult = localDoc
      ? reconcileExcalidrawDocuments(localDoc, parsed.document)
      : { ok: true as const, document: parsed.document, json: raw };
    if (!mergedResult.ok) return;

    const mergedDoc = mergedResult.document;
    const mergedFullSig = fullSceneSignature(mergedDoc.elements, mergedDoc.files);
    const localFullSig = localDoc ? fullSceneSignature(localDoc.elements, localDoc.files) : "";
    if (mergedFullSig !== localFullSig) {
      applyDocumentToCanvas(mergedDoc);
    } else {
      currentDocRef.current = mergedDoc;
    }
    const mergedVisibleSig = visibleSceneSignature(mergedDoc.elements, mergedDoc.files);
    lastProcessedSceneSig.current = mergedFullSig;
    lastProcessedVisibleSig.current = mergedVisibleSig;
    lastProcessedJsonRef.current = mergedResult.json;
    setDirty(mergedVisibleSig !== baselineSig.current);
  }, [applyDocumentToCanvas, conflictVersion, editable, fileId, fileVersion, parsed, raw, readLocalDocument]);

  const applyRemoteScene = useCallback(
    (
      sceneJson: string,
      mode: "merge" | "saved",
      remoteVersion?: number,
      persistedSceneJson?: string | null,
    ) => {
      const incoming = parseExcalidraw(sceneJson);
      if (!incoming.ok) return;
      const persistedParsed =
        typeof persistedSceneJson === "string" ? parseExcalidraw(persistedSceneJson) : null;
      const persistedSig = persistedParsed?.ok
        ? visibleSceneSignature(persistedParsed.document.elements, persistedParsed.document.files)
        : null;
      if (!apiRef.current) {
        pendingRemoteRef.current = { sceneJson, mode, version: remoteVersion, persistedSceneJson };
        return;
      }

      const localDoc = readLocalDocument();
      const mergedResult = localDoc
        ? reconcileExcalidrawDocuments(localDoc, incoming.document)
        : { ok: true as const, document: incoming.document, json: sceneJson };
      if (!mergedResult.ok) return;

      const mergedDoc = mergedResult.document;
      const mergedFullSig = fullSceneSignature(mergedDoc.elements, mergedDoc.files);
      const localFullSig = localDoc ? fullSceneSignature(localDoc.elements, localDoc.files) : "";

      if (mergedFullSig !== localFullSig) {
        applyDocumentToCanvas(mergedDoc);
      } else {
        currentDocRef.current = mergedDoc;
      }

      const mergedVisibleSig = visibleSceneSignature(mergedDoc.elements, mergedDoc.files);
      const hadUnsentLocalEdits = lastProcessedSceneSig.current !== lastSentSig.current;
      lastProcessedSceneSig.current = mergedFullSig;
      lastProcessedVisibleSig.current = mergedVisibleSig;
      lastProcessedJsonRef.current = mergedResult.json;
      if (!hadUnsentLocalEdits) {
        lastSentSig.current = mergedFullSig;
      }
      if (remoteVersion !== undefined) {
        const prevVer = syncedVersionRef.current ?? 0;
        if (remoteVersion > prevVer) syncedVersionRef.current = remoteVersion;
      }

      // Only advance the committed persisted baseline when the server supplied a valid `persistedScene`.
      // Falling back to the live room `scene` would mark unpersisted live-only drawings clean.
      if (mode === "saved" && persistedSig !== null) {
        if (
          remoteVersion === undefined ||
          baselineVersionRef.current === undefined ||
          remoteVersion >= baselineVersionRef.current
        ) {
          baselineSig.current = persistedSig;
          if (remoteVersion !== undefined) {
            baselineVersionRef.current = remoteVersion;
          }
        }
      }
      setDirty(mergedVisibleSig !== baselineSig.current);
    },
    [applyDocumentToCanvas, readLocalDocument],
  );

  const collab = useWhiteboardCollab({
    workspaceId,
    fileId,
    enabled: editable && parsed.ok && Boolean(workspaceId) && Boolean(fileId),
    onRemoteScene: (sceneJson, baseVersion) => {
      if (conflictVersion !== null) return;
      applyRemoteScene(sceneJson, "merge", baseVersion);
    },
    onRemoteSaved: (version, sceneJson, persistedSceneJson) => {
      if (conflictVersion !== null) return;
      if (sceneJson) applyRemoteScene(sceneJson, "saved", version, persistedSceneJson);
    },
  });

  const { connected: collabConnected, sendScene: sendCollabScene } = collab;

  useEffect(() => {
    if (!editable || !collabConnected) return;
    if (lastProcessedSceneSig.current === lastSentSig.current) return;
    const json = lastProcessedJsonRef.current;
    if (json === null) return;
    lastSentSig.current = lastProcessedSceneSig.current;
    sendCollabScene(json);
  }, [collabConnected, editable, sendCollabScene]);

  const handleChange = useCallback(
    (elements: readonly SignatureElement[], appState: unknown, files: Record<string, unknown>) => {
      if (!editable || applyingRemoteRef.current) return;
      const fullSig = fullSceneSignature(elements, files);
      const visibleSig =
        fullSig === lastProcessedSceneSig.current
          ? lastProcessedVisibleSig.current
          : visibleSceneSignature(elements, files);
      const changed = visibleSig !== baselineSig.current;
      setDirty((prev) => (prev === changed ? prev : changed));
      let sceneJson: string | null = null;
      if (fullSig !== lastProcessedSceneSig.current) {
        const serialized = serializeExcalidraw({
          elements,
          appState: (appState ?? {}) as Record<string, unknown>,
          files,
        });
        if (!serialized.ok) return;
        const reparsed = parseExcalidraw(serialized.json);
        if (reparsed.ok) {
          currentDocRef.current = reparsed.document;
          lastProcessedSceneSig.current = fullSig;
          lastProcessedVisibleSig.current = visibleSig;
          lastProcessedJsonRef.current = serialized.json;
        }
        sceneJson = serialized.json;
      } else if (collabConnected && fullSig !== lastSentSig.current) {
        if (lastProcessedJsonRef.current !== null) {
          sceneJson = lastProcessedJsonRef.current;
        } else {
          const serialized = serializeExcalidraw({
            elements,
            appState: (appState ?? {}) as Record<string, unknown>,
            files,
          });
          if (!serialized.ok) return;
          lastProcessedJsonRef.current = serialized.json;
          sceneJson = serialized.json;
        }
      }
      if (collabConnected && fullSig !== lastSentSig.current && sceneJson !== null) {
        lastSentSig.current = fullSig;
        sendCollabScene(sceneJson);
      }
    },
    [collabConnected, editable, sendCollabScene],
  );

  const handleSave = useCallback(
    async (explicitParentVersion?: number) => {
      if (!onSave || !apiRef.current) return;
      setLocalError(null);
      const elements = apiRef.current.getSceneElements();
      const appState = apiRef.current.getAppState() as Record<string, unknown>;
      const files = apiRef.current.getFiles() as Record<string, unknown>;
      const serialized = serializeExcalidraw({ elements, appState, files });
      if (!serialized.ok) {
        setLocalError(
          serialized.error === "too_large" ? t("whiteboard.tooLarge") : t("whiteboard.invalid.body"),
        );
        return;
      }
      const savedVisibleSig = visibleSceneSignature(elements as readonly SignatureElement[], files);
      const savedFullSig = fullSceneSignature(elements as readonly SignatureElement[], files);
      // Only explicit conflict-overwrite passes `explicitParentVersion`; normal Save uses the exact
      // version whose scene this client actually loaded/reconciled, preventing silent clobbering!
      const parentVersion = explicitParentVersion ?? syncedVersionRef.current ?? fileVersion;
      try {
        await onSave(serialized.json, parentVersion);
      } catch {
        // Conflict or save error is surfaced by the caller; keep pending edits intact on screen.
        return;
      }
      const committedVersion = parentVersion !== undefined ? parentVersion + 1 : undefined;
      if (
        committedVersion === undefined ||
        baselineVersionRef.current === undefined ||
        committedVersion >= baselineVersionRef.current
      ) {
        baselineSig.current = savedVisibleSig;
        if (committedVersion !== undefined) {
          baselineVersionRef.current = committedVersion;
        }
      }
      if (committedVersion !== undefined) {
        syncedVersionRef.current = Math.max(syncedVersionRef.current ?? 0, committedVersion);
      }
      const liveDoc = readLocalDocument();
      const currentVisibleSig = liveDoc
        ? visibleSceneSignature(liveDoc.elements, liveDoc.files)
        : savedVisibleSig;
      const currentFullSig = liveDoc ? fullSceneSignature(liveDoc.elements, liveDoc.files) : savedFullSig;
      if (currentFullSig === savedFullSig) {
        lastProcessedSceneSig.current = savedFullSig;
        lastProcessedVisibleSig.current = savedVisibleSig;
        lastProcessedJsonRef.current = serialized.json;
        lastSentSig.current = savedFullSig;
      }
      setDirty(currentVisibleSig !== baselineSig.current);
    },
    [fileVersion, onSave, readLocalDocument, t],
  );

  const handleReload = useCallback(async () => {
    setLocalError(null);
    const reloaded = await onReloadLatest?.();
    const freshRaw =
      typeof reloaded === "string"
        ? reloaded
        : reloaded && typeof reloaded === "object" && typeof reloaded.raw === "string"
          ? reloaded.raw
          : null;
    const freshVersion =
      reloaded && typeof reloaded === "object" && typeof reloaded.version === "number"
        ? reloaded.version
        : undefined;
    if (freshRaw !== null) {
      const fresh = parseExcalidraw(freshRaw);
      if (fresh.ok) {
        const visibleSig = visibleSceneSignature(fresh.document.elements, fresh.document.files);
        const fullSig = fullSceneSignature(fresh.document.elements, fresh.document.files);
        applyDocumentToCanvas(fresh.document);
        baselineSig.current = visibleSig;
        if (freshVersion !== undefined) {
          baselineVersionRef.current = freshVersion;
          syncedVersionRef.current = freshVersion;
        }
        lastProcessedSceneSig.current = fullSig;
        lastProcessedVisibleSig.current = visibleSig;
        lastProcessedJsonRef.current = freshRaw;
        lastSentSig.current = fullSig;
        setDirty(false);
        return;
      }
    }
    // Fallback when caller refreshes `raw` asynchronously via props rather than returning it directly.
    reloadPendingRef.current = true;
    setDirty(false);
  }, [applyDocumentToCanvas, onReloadLatest]);

  if (!parsed.ok || initialData === null) {
    return (
      <div className="wiki-whiteboard__invalid">
        <Callout tone="warning" title={t("whiteboard.invalid.title")}>
          {!parsed.ok && parsed.error === "too_large"
            ? t("whiteboard.tooLarge")
            : t("whiteboard.invalid.body")}
        </Callout>
        <details className="wiki-whiteboard__raw">
          <summary>{t("whiteboard.rawToggle")}</summary>
          <pre className="files__text">{raw.slice(0, 64_000)}</pre>
        </details>
      </div>
    );
  }

  const label = `${t("whiteboard.label")}: ${title}`;
  const error = localError ?? saveError;
  const langCode = locale === "pt-BR" ? "pt-BR" : "en";

  return (
    <section className="wiki-whiteboard" data-theme={theme} aria-label={label}>
      <div className="wiki-whiteboard__bar">
        <span className="wiki-whiteboard__state">
          {editable ? (dirty ? t("whiteboard.unsaved") : t("whiteboard.saved")) : t("whiteboard.readOnly")}
        </span>
        {collab.connected && (
          <span className="wiki-whiteboard__state">
            <Icon icon={Users} size="sm" />
            {collab.peers.length > 0
              ? t("whiteboard.peers", { count: collab.peers.length })
              : t("whiteboard.live")}
          </span>
        )}
        {editable && onSave !== undefined && (
          <Button
            size="sm"
            variant="primary"
            icon={<Icon icon={Save} />}
            loading={saving}
            disabled={!dirty && conflictVersion === null}
            onClick={() => void handleSave()}
          >
            {t("whiteboard.save")}
          </Button>
        )}
      </div>
      {conflictVersion !== null && editable && onSave !== undefined && (
        <Callout
          tone="warning"
          role="alert"
          title={t("whiteboard.conflict.title")}
          actions={
            <>
              <Button
                size="sm"
                variant="primary"
                loading={saving}
                onClick={() => void handleSave(conflictVersion)}
              >
                {t("whiteboard.saveOver", { version: conflictVersion })}
              </Button>
              {onReloadLatest !== undefined && (
                <Button
                  size="sm"
                  variant="quiet"
                  icon={<Icon icon={RefreshCw} />}
                  onClick={() => void handleReload()}
                >
                  {t("whiteboard.reloadLatest")}
                </Button>
              )}
            </>
          }
        >
          {t("whiteboard.conflict.body", { version: conflictVersion })}
        </Callout>
      )}
      {error !== null && conflictVersion === null && (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      )}
      <div className="wiki-whiteboard__canvas">
        <Excalidraw
          excalidrawAPI={(api) => {
            apiRef.current = api;
            const pending = pendingRemoteRef.current;
            if (pending !== null) {
              pendingRemoteRef.current = null;
              applyRemoteScene(pending.sceneJson, pending.mode, pending.version, pending.persistedSceneJson);
            }
          }}
          initialData={initialData}
          theme={theme}
          langCode={langCode}
          viewModeEnabled={!editable}
          aiEnabled={false}
          validateEmbeddable={false}
          onLinkOpen={(element, event) => {
            const safe = typeof element.link === "string" ? sanitizeWhiteboardUrl(element.link) : null;
            if (!safe) {
              event.preventDefault();
            }
          }}
          onChange={handleChange}
          UIOptions={{
            canvasActions: {
              loadScene: false,
              saveToActiveFile: false,
              toggleTheme: false,
            },
          }}
        />
      </div>
    </section>
  );
}
