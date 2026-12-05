// Lazy-loaded interactive Excalidraw whiteboard surface for `.excalidraw` workspace files & wiki
// attachments. Self-hosts Excalidraw assets under `/assets/excalidraw/` (zero third-party CDN calls),
// follows Vanr's sage/obsidian light & dark themes, and validates scenes strictly on load and save.
import "@excalidraw/excalidraw/index.css";
import "../../../styles/wiki.css";
import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import { Button, Callout, Chip, Icon } from "@vanr/ui";
import { Save } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppearance } from "../../../app/theme.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { parseExcalidraw, sanitizeWhiteboardUrl, serializeExcalidraw } from "./excalidraw-parse.ts";

/** Self-hosted asset base path populated by Vite (`vite.config.ts`) and served by `@vanr/server`. */
export const EXCALIDRAW_ASSET_PATH = `${import.meta.env.BASE_URL ?? "/"}assets/excalidraw/`;

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

/** Configures Excalidraw to resolve its fonts and runtime assets strictly from self-hosted files. */
export function ensureSelfHostedExcalidrawAssets(): string {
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

export interface WhiteboardViewProps {
  raw: string;
  title: string;
  editable?: boolean;
  saving?: boolean;
  saveError?: string | null;
  onSave?: (serializedJson: string) => Promise<void> | void;
}

export default function WhiteboardView({
  raw,
  title,
  editable = false,
  saving = false,
  saveError = null,
  onSave,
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

  if (prevRaw !== raw) {
    setPrevRaw(raw);
    setDirty(false);
    setLocalError(null);
  }

  const initialData = useMemo<ExcalidrawInitialDataState | null>(() => {
    if (!parsed.ok) return null;
    const { elements, appState, files } = parsed.document;
    baselineSig.current = JSON.stringify({
      elements: elements.map((el) => [el.id, el.version ?? 0, el.versionNonce ?? 0, el.isDeleted ?? false]),
      files: Object.keys(files).sort(),
    });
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

  const handleChange = useCallback(
    (
      elements: readonly { id: string; version?: number; versionNonce?: number; isDeleted?: boolean }[],
      _appState: unknown,
      files: Record<string, unknown>,
    ) => {
      if (!editable) return;
      const sig = JSON.stringify({
        elements: elements.map((el) => [el.id, el.version ?? 0, el.versionNonce ?? 0, el.isDeleted ?? false]),
        files: Object.keys(files).sort(),
      });
      if (sig !== baselineSig.current) setDirty(true);
    },
    [editable],
  );

  const handleSave = useCallback(async () => {
    if (!editable || !onSave) return;
    setLocalError(null);
    const api = apiRef.current;
    const elements = api ? api.getSceneElements() : parsed.ok ? parsed.document.elements : [];
    const appState = api ? (api.getAppState() as unknown as Record<string, unknown>) : {};
    const files = api ? (api.getFiles() as unknown as Record<string, unknown>) : {};
    const serialized = serializeExcalidraw({
      elements,
      appState: {
        viewBackgroundColor: appState.viewBackgroundColor,
        gridSize: appState.gridSize,
        gridStep: appState.gridStep,
        gridModeEnabled: appState.gridModeEnabled,
        theme,
      },
      files,
    });
    if (!serialized.ok) {
      setLocalError(
        serialized.error === "too_large" ? t("whiteboard.tooLarge") : t("whiteboard.invalid.body"),
      );
      return;
    }
    await onSave(serialized.json);
    setDirty(false);
  }, [editable, onSave, parsed, t, theme]);

  if (!parsed.ok || initialData === null) {
    return (
      <div className="wiki-whiteboard__invalid">
        <Callout tone="warning" title={t("whiteboard.invalid.title")}>
          {parsed.ok === false && parsed.error === "too_large"
            ? t("whiteboard.tooLarge")
            : t("whiteboard.invalid.body")}
        </Callout>
        <details className="wiki-whiteboard__raw">
          <summary>{t("whiteboard.rawToggle")}</summary>
          <pre className="files__text">{raw.slice(0, 8192)}</pre>
        </details>
      </div>
    );
  }

  const label = title !== "" ? `${t("whiteboard.label")}: ${title}` : t("whiteboard.label");
  const errorMessage = localError ?? saveError;

  return (
    <section className="wiki-whiteboard" data-theme={theme} aria-label={label}>
      <div className="wiki-whiteboard__bar">
        <Chip>
          {editable ? (dirty ? t("whiteboard.unsaved") : t("whiteboard.saved")) : t("whiteboard.readOnly")}
        </Chip>
        {editable && onSave !== undefined && (
          <Button
            size="sm"
            variant="primary"
            icon={<Icon icon={Save} />}
            loading={saving}
            disabled={!dirty && !saving}
            onClick={() => void handleSave()}
          >
            {t("whiteboard.save")}
          </Button>
        )}
      </div>
      {errorMessage !== null && (
        <Callout tone="danger" role="alert">
          {errorMessage}
        </Callout>
      )}
      <div className="wiki-whiteboard__stage">
        <Excalidraw
          excalidrawAPI={(api) => {
            apiRef.current = api;
          }}
          initialData={initialData}
          theme={theme}
          langCode={locale === "pt-BR" ? "pt-BR" : "en"}
          viewModeEnabled={!editable}
          aiEnabled={false}
          validateEmbeddable={false}
          handleKeyboardGlobally={false}
          UIOptions={{
            canvasActions: {
              saveToActiveFile: false,
              loadScene: false,
              toggleTheme: false,
              export: { saveFileToDisk: true },
            },
          }}
          onChange={handleChange}
          onLinkOpen={(element, event) => {
            event.preventDefault();
            const safe = typeof element.link === "string" ? sanitizeWhiteboardUrl(element.link) : null;
            if (safe !== null) window.open(safe, "_blank", "noopener,noreferrer");
          }}
        />
      </div>
    </section>
  );
}
