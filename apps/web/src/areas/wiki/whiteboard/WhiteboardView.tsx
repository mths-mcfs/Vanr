// Lazy-loaded interactive Excalidraw whiteboard surface for `.excalidraw` workspace files & wiki
// attachments. Self-hosts Excalidraw assets under `/assets/excalidraw/` (zero third-party CDN calls),
// follows Vanr's sage/obsidian light & dark themes, supports live shared co-editing over authenticated
// WebSocket rooms, validates scenes strictly on load and save, and preserves pending edits on 409 conflicts.
import "@excalidraw/excalidraw/index.css";
import "../../../styles/wiki.css";
import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import { Button, Callout, Chip, Icon } from "@vanr/ui";
import { RefreshCw, Save, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppearance } from "../../../app/theme.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { parseExcalidraw, sanitizeWhiteboardUrl, serializeExcalidraw } from "./excalidraw-parse.ts";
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

function sceneSignature(
  elements: readonly { id: string; version?: number; versionNonce?: number; isDeleted?: boolean }[],
  files: Record<string, unknown>,
): string {
  return JSON.stringify({
    elements: elements.map((el) => [el.id, el.version ?? 0, el.versionNonce ?? 0, el.isDeleted ?? false]),
    files: Object.keys(files).sort(),
  });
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
  onReloadLatest?: () => Promise<void> | void;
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
  const [prevRaw, setPrevRaw] = useState(raw);
  const baselineSig = useRef<string>("");
  const lastSentSig = useRef<string>("");
  const applyingRemoteRef = useRef(false);

  // Reset dirty flag when a new persisted snapshot arrives, UNLESS there is an active 409 conflict
  // (in which case the user's pending edits MUST stay preserved on screen until explicitly resolved).
  if (prevRaw !== raw) {
    setPrevRaw(raw);
    if (conflictVersion === null) {
      setDirty(false);
      setLocalError(null);
    }
  }

  const initialData = useMemo<ExcalidrawInitialDataState | null>(() => {
    if (!parsed.ok) return null;
    const { elements, appState, files } = parsed.document;
    const sig = sceneSignature(elements, files);
    baselineSig.current = sig;
    lastSentSig.current = sig;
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

  const applyRemoteScene = useCallback((sceneJson: string, markSaved: boolean) => {
    const incoming = parseExcalidraw(sceneJson);
    if (!incoming.ok) return;
    const sig = sceneSignature(incoming.document.elements, incoming.document.files);
    if (sig === lastSentSig.current) {
      if (markSaved) {
        baselineSig.current = sig;
        setDirty(false);
      }
      return;
    }
    const api = apiRef.current;
    if (!api) return;
    applyingRemoteRef.current = true;
    try {
      if (typeof api.addFiles === "function") {
        const fileList = Object.values(incoming.document.files);
        if (fileList.length > 0) {
          api.addFiles(fileList as unknown as Parameters<ExcalidrawImperativeAPI["addFiles"]>[0]);
        }
      }
      if (typeof api.updateScene === "function") {
        api.updateScene({
          elements: incoming.document.elements as unknown as Parameters<
            ExcalidrawImperativeAPI["updateScene"]
          >[0]["elements"],
        });
      }
      lastSentSig.current = sig;
      if (markSaved) {
        baselineSig.current = sig;
        setDirty(false);
      } else {
        setDirty(sig !== baselineSig.current);
      }
    } finally {
      applyingRemoteRef.current = false;
    }
  }, []);

  const collab = useWhiteboardCollab({
    workspaceId,
    fileId,
    enabled: editable && parsed.ok && Boolean(workspaceId) && Boolean(fileId),
    onRemoteScene: (sceneJson) => {
      if (conflictVersion !== null) return;
      applyRemoteScene(sceneJson, false);
    },
    onRemoteSaved: (_version, sceneJson) => {
      if (conflictVersion !== null) return;
      if (sceneJson) applyRemoteScene(sceneJson, true);
    },
  });

  const handleChange = useCallback(
    (
      elements: readonly { id: string; version?: number; versionNonce?: number; isDeleted?: boolean }[],
      appState: unknown,
      files: Record<string, unknown>,
    ) => {
      if (!editable || applyingRemoteRef.current) return;
      const sig = sceneSignature(elements, files);
      const changed = sig !== baselineSig.current;
      setDirty((prev) => (prev === changed ? prev : changed));
      if (collab.connected && sig !== lastSentSig.current) {
        const serialized = serializeExcalidraw({
          elements,
          appState: (appState ?? {}) as Record<string, unknown>,
          files,
        });
        if (serialized.ok) {
          lastSentSig.current = sig;
          collab.sendScene(serialized.json);
        }
      }
    },
    [collab, editable],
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
      const parentVersion = explicitParentVersion ?? conflictVersion ?? collab.liveVersion ?? fileVersion;
      try {
        await onSave(serialized.json, parentVersion);
      } catch {
        // Conflict or save error is surfaced by the caller; keep pending edits intact on screen.
        return;
      }
      const sig = sceneSignature(
        elements as readonly { id: string; version?: number; versionNonce?: number; isDeleted?: boolean }[],
        files,
      );
      baselineSig.current = sig;
      lastSentSig.current = sig;
      setDirty(false);
    },
    [collab.liveVersion, conflictVersion, fileVersion, onSave, t],
  );

  const handleReload = useCallback(async () => {
    setLocalError(null);
    await onReloadLatest?.();
    const fresh = parseExcalidraw(raw);
    if (fresh.ok && apiRef.current && typeof apiRef.current.updateScene === "function") {
      applyingRemoteRef.current = true;
      try {
        apiRef.current.updateScene({
          elements: fresh.document.elements as unknown as Parameters<
            ExcalidrawImperativeAPI["updateScene"]
          >[0]["elements"],
        });
      } finally {
        applyingRemoteRef.current = false;
      }
    }
    setDirty(false);
  }, [onReloadLatest, raw]);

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
        <Chip>
          {editable ? (dirty ? t("whiteboard.unsaved") : t("whiteboard.saved")) : t("whiteboard.readOnly")}
        </Chip>
        {collab.connected && (
          <Chip icon={<Icon icon={Users} size="sm" />}>
            {collab.peers.length > 0
              ? t("whiteboard.peers", { count: collab.peers.length })
              : t("whiteboard.live")}
          </Chip>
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
                  variant="ghost"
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
