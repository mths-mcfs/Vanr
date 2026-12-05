// Tests for Excalidraw (.excalidraw) safe parser/sanitizer, lazy-loaded WhiteboardView,
// self-hosted asset path, Vanr light/dark theme sync, Drive sync, and isolation from .canvas.
import { describe, expect, mock, test } from "bun:test";
import { act, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { memoryStore, STORAGE_KEYS } from "../../../platform/storage.ts";
import {
  createEmptyExcalidraw,
  EXCALIDRAW_MAX_BYTES,
  parseExcalidraw,
  sanitizeWhiteboardUrl,
  serializeExcalidraw,
} from "./excalidraw-parse.ts";

type MockExcalidrawProps = {
  theme?: "light" | "dark";
  langCode?: string;
  viewModeEnabled?: boolean;
  aiEnabled?: boolean;
  validateEmbeddable?: boolean;
  initialData?: { elements?: unknown[] };
  excalidrawAPI?: (api: unknown) => void;
  onChange?: (elements: readonly unknown[], appState: unknown, files: Record<string, unknown>) => void;
};

const captured: { props: MockExcalidrawProps | null } = { props: null };
const latestProps = (): MockExcalidrawProps | null => captured.props;
let mockElements: unknown[] = [];

mock.module("@excalidraw/excalidraw/index.css", () => ({}));
mock.module("@excalidraw/excalidraw", () => ({
  Excalidraw(props: MockExcalidrawProps) {
    captured.props = props;
    useEffect(() => {
      mockElements = Array.isArray(props.initialData?.elements) ? [...props.initialData.elements] : [];
      props.excalidrawAPI?.({
        getSceneElements: () => mockElements,
        getAppState: () => ({ gridSize: 20, theme: props.theme ?? "light" }),
        getFiles: () => ({}),
      });
    }, [props]);

    return (
      <div
        data-testid="mock-excalidraw"
        data-theme={props.theme}
        data-lang={props.langCode}
        data-readonly={String(Boolean(props.viewModeEnabled))}
      >
        <button
          type="button"
          onClick={() => {
            mockElements = [
              ...mockElements,
              {
                id: "rect_new",
                type: "rectangle",
                x: 10,
                y: 20,
                width: 120,
                height: 60,
                version: 1,
                versionNonce: 42,
              },
            ];
            props.onChange?.(mockElements, { theme: props.theme }, {});
          }}
        >
          Draw rectangle
        </button>
      </div>
    );
  },
}));

describe("Excalidraw JSON parser & security sanitizer", () => {
  test("parses valid .excalidraw documents and strips prototype pollution keys safely", () => {
    const raw = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "el_1",
          type: "rectangle",
          x: 10,
          y: 20,
          width: 100,
          height: 50,
          link: "https://example.com/docs",
        },
      ],
      appState: { gridSize: 20, theme: "dark" },
      files: {
        img1: {
          id: "img1",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,iVBORw0KGgo=",
        },
      },
    });
    const polluted = `{"__proto__":{"polluted":true},"constructor":{"bad":1},${raw.slice(1)}`;
    const parsed = parseExcalidraw(polluted);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.elements).toHaveLength(1);
    expect(parsed.document.elements[0]?.link).toBe("https://example.com/docs");
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.hasOwn(parsed.document, "__proto__")).toBe(false);
  });

  test("blocks XSS vectors: iframe/embeddable elements, javascript: links, and SVG/HTML data URLs", () => {
    expect(sanitizeWhiteboardUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeWhiteboardUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeWhiteboardUrl("https://vanr.dev/path")).toBe("https://vanr.dev/path");

    // Unsafe links on valid elements are stripped to null.
    const withJsLink = parseExcalidraw(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [
          { id: "r1", type: "rectangle", x: 0, y: 0, width: 50, height: 50, link: "javascript:alert(1)" },
        ],
      }),
    );
    expect(withJsLink.ok).toBe(true);
    if (withJsLink.ok) expect(withJsLink.document.elements[0]?.link).toBeNull();

    // iframe / embeddable element types are rejected outright.
    const withIframe = parseExcalidraw(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [{ id: "f1", type: "iframe", x: 0, y: 0, width: 100, height: 100 }],
      }),
    );
    expect(withIframe).toEqual({ ok: false, error: "invalid_schema" });

    // SVG embedded files are rejected (XSS risk).
    const withSvg = parseExcalidraw(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [],
        files: {
          svg1: {
            id: "svg1",
            mimeType: "image/svg+xml",
            dataURL: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          },
        },
      }),
    );
    expect(withSvg).toEqual({ ok: false, error: "invalid_schema" });
  });

  test("enforces 2 MiB size cap and rejects .canvas JSON documents cleanly", () => {
    const huge = `{"type":"excalidraw","version":2,"elements":[{"id":"t","type":"text","x":0,"y":0,"width":10,"height":10,"text":"${"x".repeat(EXCALIDRAW_MAX_BYTES)}"}]}`;
    expect(parseExcalidraw(huge)).toEqual({ ok: false, error: "too_large" });

    // JSON Canvas 1.0 (.canvas) is cleanly rejected by the Excalidraw parser.
    const canvasDoc = JSON.stringify({
      nodes: [{ id: "n1", type: "text", text: "Hello", x: 0, y: 0, width: 100, height: 100 }],
      edges: [],
    });
    expect(parseExcalidraw(canvasDoc)).toEqual({ ok: false, error: "invalid_schema" });

    const serialized = serializeExcalidraw({
      elements: [{ id: "r1", type: "rectangle", x: 1, y: 2, width: 50, height: 40 }],
      appState: { gridSize: 20, theme: "light" },
    });
    expect(serialized.ok).toBe(true);
  });
});

describe("Lazy-loaded Excalidraw whiteboard in Drive preview (isolated from .canvas)", () => {
  test("renders .excalidraw with self-hosted assets, theme sync, and saves new versions via uploadFileVersion", async () => {
    captured.props = null;
    const server = newServer();
    const boardJson = createEmptyExcalidraw("dark");
    server.files.files.push({
      id: "fil_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "system.excalidraw",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: "whiteboard",
          content: {
            kind: "file",
            name: "system.excalidraw",
            size: boardJson.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: boardJson,
            hasPreview: false,
            hasThumb: false,
            extract: "none",
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_board",
      signedInAs: "usr_ana",
      server,
    });

    await screen.findByRole("dialog", { name: "system.excalidraw" });
    expect(await screen.findByRole("region", { name: "Whiteboard: system.excalidraw" })).toBeDefined();
    expect(await screen.findByTestId("mock-excalidraw")).toBeDefined();

    // Self-hosted asset path configured; external AI & iframes disabled.
    expect(window.EXCALIDRAW_ASSET_PATH).toBe("/assets/excalidraw/");
    expect(latestProps()?.aiEnabled).toBe(false);
    expect(latestProps()?.validateEmbeddable).toBe(false);
    expect(latestProps()?.viewModeEnabled).toBe(false);

    // Edit the scene and save -> calls uploadFileVersion with updated valid .excalidraw payload.
    const saveBtn = screen.getByRole("button", { name: "Save whiteboard" });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeDefined());
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    await app.user.click(saveBtn);
    await waitFor(() =>
      expect(app.server.calls.some((call) => call.method === "uploadFileVersion")).toBe(true),
    );
  });

  test("shows safe warning callout for invalid .excalidraw JSON without mounting Excalidraw", async () => {
    captured.props = null;
    const server = newServer();
    const broken = "{not valid json";
    server.files.files.push({
      id: "fil_broken_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "broken.excalidraw",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: null,
          content: {
            kind: "file",
            name: "broken.excalidraw",
            size: broken.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: broken,
            hasPreview: false,
            hasThumb: false,
            extract: "none",
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_broken_board",
      signedInAs: "usr_ana",
      server,
    });

    expect(await screen.findByText("This whiteboard file could not be read")).toBeDefined();
    expect(screen.queryByTestId("mock-excalidraw")).toBeNull();
  });

  test("keeps .canvas files isolated on CanvasView (XYFlow) and never mounts WhiteboardView", async () => {
    captured.props = null;
    const server = newServer();
    const canvasJson = JSON.stringify({
      nodes: [{ id: "n1", type: "text", text: "Isolated Canvas", x: 0, y: 0, width: 200, height: 100 }],
      edges: [],
    });
    server.files.files.push({
      id: "fil_only_canvas",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "isolated.canvas",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: null,
          content: {
            kind: "file",
            name: "isolated.canvas",
            size: canvasJson.length,
            contentType: "application/json",
            detectedType: "text/plain",
            text: canvasJson,
            hasPreview: false,
            hasThumb: false,
            extract: "none",
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_only_canvas",
      signedInAs: "usr_ana",
      server,
    });

    expect(await screen.findByRole("region", { name: "Canvas preview: isolated.canvas" })).toBeDefined();
    expect(screen.queryByTestId("mock-excalidraw")).toBeNull();
  });

  test("follows Vanr dark theme setting cleanly", async () => {
    captured.props = null;
    const server = newServer();
    const boardJson = createEmptyExcalidraw("light");
    server.files.files.push({
      id: "fil_theme_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "theme.excalidraw",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: null,
          content: {
            kind: "file",
            name: "theme.excalidraw",
            size: boardJson.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: boardJson,
            hasPreview: false,
            hasThumb: false,
            extract: "none",
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    const store = memoryStore();
    store.setItem(STORAGE_KEYS.theme, JSON.stringify("dark"));
    await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_theme_board",
      signedInAs: "usr_ana",
      server,
      store,
    });

    const board = await screen.findByTestId("mock-excalidraw");
    await act(async () => {});
    expect(board.getAttribute("data-theme")).toBe("dark");
    expect(latestProps()?.theme).toBe("dark");
  });
});
