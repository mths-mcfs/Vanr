// Tests for Excalidraw (.excalidraw) safe parser/sanitizer, lazy-loaded WhiteboardView,
// self-hosted asset path, Vanr light/dark theme sync, Drive sync, and isolation from .canvas.
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, screen, waitFor } from "@testing-library/react";
import type { SocketLike } from "@vanr/client";
import { useEffect, useRef, useState } from "react";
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

mock.module("@excalidraw/excalidraw/index.css", () => ({}));
mock.module("@excalidraw/excalidraw", () => ({
  Excalidraw(props: MockExcalidrawProps) {
    captured.props = props;
    const [elements, setElements] = useState<unknown[]>(() =>
      Array.isArray(props.initialData?.elements) ? [...props.initialData.elements] : [],
    );
    const elementsRef = useRef<unknown[]>(elements);
    elementsRef.current = elements;
    useEffect(() => {
      props.excalidrawAPI?.({
        getSceneElements: () =>
          elementsRef.current.filter((el) => !(el as { isDeleted?: boolean }).isDeleted),
        getSceneElementsIncludingDeleted: () => elementsRef.current,
        getAppState: () => ({ gridSize: 20, theme: props.theme ?? "light" }),
        getFiles: () => ({}),
        updateScene: (scene: { elements?: unknown[] }) => {
          if (Array.isArray(scene.elements)) {
            elementsRef.current = [...scene.elements];
            setElements(elementsRef.current);
          }
        },
        addFiles: () => {},
      });
    }, [props]);

    const visibleElements = elements.filter((el) => !(el as { isDeleted?: boolean }).isDeleted);
    return (
      <div
        data-testid="mock-excalidraw"
        data-theme={props.theme}
        data-lang={props.langCode}
        data-readonly={String(Boolean(props.viewModeEnabled))}
        data-element-count={String(visibleElements.length)}
        data-element-ids={visibleElements.map((el) => String((el as { id?: string }).id ?? "")).join(",")}
      >
        <button
          type="button"
          onClick={() => {
            const next = [
              ...elementsRef.current,
              {
                id: `rect_${elementsRef.current.length + 1}`,
                type: "rectangle",
                x: 10,
                y: 20,
                width: 120,
                height: 60,
                version: 1,
                versionNonce: 42 + elementsRef.current.length,
              },
            ];
            elementsRef.current = next;
            setElements(next);
            props.onChange?.(next, { theme: props.theme }, {});
          }}
        >
          Draw rectangle
        </button>
        <button
          type="button"
          onClick={() => {
            const next = [...elementsRef.current];
            for (let i = next.length - 1; i >= 0; i--) {
              const cur = next[i] as {
                id?: string;
                version?: number;
                versionNonce?: number;
                isDeleted?: boolean;
              };
              if (!cur.isDeleted) {
                next[i] = {
                  ...cur,
                  version: (cur.version ?? 1) + 1,
                  versionNonce: (cur.versionNonce ?? 1) + 1,
                  isDeleted: true,
                };
                break;
              }
            }
            elementsRef.current = next;
            setElements(next);
            props.onChange?.(next, { theme: props.theme }, {});
          }}
        >
          Delete last element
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
    expect(screen.queryByTestId("mock-excalidraw") === null).toBe(true);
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
    expect(screen.queryByTestId("mock-excalidraw") === null).toBe(true);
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

  test("Finding 9a: preserves Excalidraw 0.18.1 cropped images, elbow arrow segments, and safe customData on round-trip", () => {
    const raw = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "https://excalidraw.com",
      elements: [
        {
          id: "img_cropped",
          type: "image",
          x: 40,
          y: 50,
          width: 240,
          height: 160,
          angle: 0,
          strokeColor: "transparent",
          backgroundColor: "transparent",
          fillStyle: "solid",
          strokeWidth: 2,
          strokeStyle: "solid",
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: "a0",
          roundness: null,
          seed: 123,
          version: 4,
          versionNonce: 999,
          isDeleted: false,
          boundElements: null,
          updated: 1700000000000,
          link: null,
          locked: false,
          fileId: "file_png_1",
          status: "saved",
          scale: [1, 1],
          crop: {
            x: 10,
            y: 20,
            width: 300,
            height: 200,
            naturalWidth: 640,
            naturalHeight: 480,
          },
          customData: { layer: "architecture", tags: ["v2"] },
        },
        {
          id: "elbow_arrow",
          type: "arrow",
          x: 100,
          y: 120,
          width: 180,
          height: 90,
          points: [
            [0, 0],
            [90, 0],
            [90, 90],
            [180, 90],
          ],
          elbowed: true,
          fixedSegments: [{ start: [90, 0], end: [90, 90], index: 1 }],
          startIsSpecial: true,
          endIsSpecial: false,
          startBinding: { elementId: "img_cropped", focus: 0, gap: 4, fixedPoint: [1, 0.5] },
          endBinding: null,
          startArrowhead: null,
          endArrowhead: "arrow",
        },
      ],
      appState: { viewBackgroundColor: "#ffffff", gridSize: 20 },
      files: {
        file_png_1: {
          id: "file_png_1",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,iVBORw0KGgo=",
        },
      },
    });

    const parsed = parseExcalidraw(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const img = parsed.document.elements[0];
    expect(img?.crop).toEqual({
      x: 10,
      y: 20,
      width: 300,
      height: 200,
      naturalWidth: 640,
      naturalHeight: 480,
    });
    expect(img?.customData).toEqual({ layer: "architecture", tags: ["v2"] });

    const elbow = parsed.document.elements[1];
    expect(elbow?.elbowed).toBe(true);
    expect(elbow?.fixedSegments).toEqual([{ start: [90, 0], end: [90, 90], index: 1 }]);
    expect(elbow?.startIsSpecial).toBe(true);
    expect(elbow?.endIsSpecial).toBe(false);

    // Serialize and re-parse -> fields survive complete round-trip!
    const serialized = serializeExcalidraw(parsed.document);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    const roundTrip = parseExcalidraw(serialized.json);
    expect(roundTrip.ok).toBe(true);
    if (!roundTrip.ok) return;
    expect(roundTrip.document.elements[0]?.crop).toEqual(img?.crop);
    expect(roundTrip.document.elements[1]?.fixedSegments).toEqual(elbow?.fixedSegments);
    expect(roundTrip.document.elements[1]?.startIsSpecial).toBe(true);
    expect(roundTrip.document.elements[1]?.endIsSpecial).toBe(false);
  });

  test("Finding 8: preserves pending whiteboard edits on 409 version conflict and retries over latest version", async () => {
    const server = newServer();
    const boardJson = createEmptyExcalidraw("light");
    server.files.files.push({
      id: "fil_conflict_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "conflict.excalidraw",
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
            name: "conflict.excalidraw",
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
      path: "/workspace/workspace_birchwood/files?file=fil_conflict_board",
      signedInAs: "usr_ana",
      server,
    });

    await screen.findByTestId("mock-excalidraw");
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeDefined());

    // Another collaborator saves version 2 on the server while Ana has pending edits!
    const boardFile = server.files.files.find((f) => f.id === "fil_conflict_board");
    boardFile?.versions.push({
      version: 2,
      createdAt: "2026-11-10T10:05:00Z",
      author: { id: "usr_iris", type: "person" },
      note: "remote edit",
      content: {
        kind: "file",
        name: "conflict.excalidraw",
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
    });

    // Saving conditionally on parentVersion=1 hits 409 -> conflict banner appears and pending edits STAY!
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));
    expect(await screen.findByText("A newer whiteboard version was saved")).toBeDefined();
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect(screen.getByTestId("mock-excalidraw").getAttribute("data-element-count")).toBe("1");

    // Clicking "Save over version 2" sends parentVersion=2 and succeeds (version 3)!
    await app.user.click(screen.getByRole("button", { name: "Save over version 2" }));
    await waitFor(() => expect(boardFile?.versions.length).toBe(3));
    expect(screen.queryByText("A newer whiteboard version was saved") === null).toBe(true);
  });

  test("Finding 8: synchronizes live whiteboard edits between two co-editors over shared socket room", async () => {
    const server = newServer();
    const boardJson = createEmptyExcalidraw("light");
    server.files.files.push({
      id: "fil_live_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "collab.excalidraw",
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
            name: "collab.excalidraw",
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

    // In-memory co-editing room hub connecting two SocketLike peers.
    const peers: Array<{ user: { userId: string; name: string }; sock: SocketLike }> = [];
    const makeWhiteboardSocket = (user: { userId: string; name: string }) => (): SocketLike => {
      let state = 1;
      const sock: SocketLike = {
        get readyState() {
          return state;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
          const msg = JSON.parse(data) as { type: string; scene?: string };
          if (msg.type === "scene" && typeof msg.scene === "string") {
            for (const p of peers) {
              if (p.sock === sock) continue;
              p.sock.onmessage?.({
                data: JSON.stringify({
                  type: "scene",
                  scene: msg.scene,
                  baseVersion: 1,
                  senderId: user.userId,
                  senderName: user.name,
                }),
              });
            }
          }
        },
        close() {
          state = 3;
          const idx = peers.findIndex((p) => p.sock === sock);
          if (idx >= 0) peers.splice(idx, 1);
        },
      };
      peers.push({ user, sock });
      queueMicrotask(() => {
        sock.onopen?.({});
        const peerList = peers.map((p) => p.user);
        sock.onmessage?.({
          data: JSON.stringify({ type: "welcome", baseVersion: 1, scene: null, peers: peerList }),
        });
        for (const p of peers) {
          p.sock.onmessage?.({ data: JSON.stringify({ type: "peers", peers: peerList }) });
        }
      });
      return sock;
    };

    const appA = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_live_board",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: makeWhiteboardSocket({ userId: "usr_ana", name: "Ana" }),
    });
    const appB = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_live_board",
      signedInAs: "usr_iris",
      server,
      whiteboardSocket: makeWhiteboardSocket({ userId: "usr_iris", name: "Iris" }),
    });

    const boards = await screen.findAllByTestId("mock-excalidraw");
    expect(boards).toHaveLength(2);
    await waitFor(() => expect(screen.getAllByText("2 people here").length).toBeGreaterThanOrEqual(1));

    // Ana draws a rectangle -> Iris's whiteboard receives the live scene update!
    const drawButtons = screen.getAllByRole("button", { name: "Draw rectangle" });
    await appA.user.click(drawButtons[0] as HTMLElement);
    await waitFor(() => expect(boards[1]?.getAttribute("data-element-count")).toBe("1"));

    appA.unmount();
    appB.unmount();
  });

  test("Finding 8: clicking a .excalidraw attachment link inside a wiki page opens WhiteboardDialog directly", async () => {
    captured.props = null;
    const server = newServer();
    const boardJson = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [],
      appState: {},
      files: {},
    });
    server.wiki.pages.push({
      workspaceId: "workspace_birchwood",
      slug: "system-map",
      title: "System map",
      folder: "",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      deletedAt: null,
      deletedBy: null,
      versions: [
        {
          version: 1,
          title: "System map",
          body: "See [[arch.excalidraw]] for the diagram.\n",
          author: { type: "person", id: "usr_ana" },
          at: "2026-11-10T10:00:00Z",
          note: null,
        },
      ],
    });
    server.wiki.attachments.push({
      fileId: "fil_wiki_board",
      path: "wiki/arch.excalidraw",
      contentType: "application/vnd.excalidraw+json",
    });
    server.files.files.push({
      id: "fil_wiki_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "arch.excalidraw",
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
            name: "arch.excalidraw",
            size: boardJson.length,
            contentType: "application/vnd.excalidraw+json",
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
      path: "/workspace/workspace_birchwood/wiki/system-map",
      signedInAs: "usr_ana",
      server,
    });
    const link = await screen.findByRole("link", { name: "arch.excalidraw" });
    await app.user.click(link);
    // Opens WhiteboardDialog in-place without navigating to /files!
    const board = await screen.findByTestId("mock-excalidraw");
    expect(board.closest(".wiki-whiteboard__canvas")).not.toBeNull();
    expect(app.address()).toBe("/workspace/workspace_birchwood/wiki/system-map");
    app.unmount();
  });

  test("P1 #1: renders .wiki-whiteboard__canvas matched by explicit non-zero height CSS in wiki.css", async () => {
    const css = readFileSync(join(import.meta.dir, "../../../styles/wiki.css"), "utf8");
    expect(css).toContain(".wiki-whiteboard__canvas");
    expect(css).not.toContain(".wiki-whiteboard__stage");
    expect(css).toMatch(/\.wiki-whiteboard__canvas\s*\{[^}]*height:\s*62vh;[^}]*min-height:\s*24rem;/s);

    const server = newServer();
    const boardJson = createEmptyExcalidraw("light");
    server.files.files.push({
      id: "fil_canvas_height",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "sized.excalidraw",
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
            name: "sized.excalidraw",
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
      path: "/workspace/workspace_birchwood/files?file=fil_canvas_height",
      signedInAs: "usr_ana",
      server,
    });
    const board = await screen.findByTestId("mock-excalidraw");
    expect(board.closest(".wiki-whiteboard__canvas")).not.toBeNull();
    app.unmount();
  });

  test("P1 #3: Reload latest applies freshly fetched v2 elements (not stale raw closure) and client merges disjoint remote drawings", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const v2Json = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "server_v2_shape",
          type: "ellipse",
          x: 90,
          y: 90,
          width: 80,
          height: 80,
          version: 1,
          versionNonce: 777,
        },
      ],
      appState: { gridSize: 20 },
      files: {},
    });
    const fileRecord = {
      id: "fil_reload_board",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "reload.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "reload.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    // Custom socket lets us inject a disjoint remote drawing without overwriting local shapes!
    let clientSock: SocketLike | null = null;
    const makeSocket = (): SocketLike => {
      let state = 1;
      const sock: SocketLike = {
        get readyState() {
          return state;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send() {},
        close() {
          state = 3;
        },
      };
      clientSock = sock;
      queueMicrotask(() => {
        sock.onopen?.({});
        sock.onmessage?.({
          data: JSON.stringify({ type: "welcome", baseVersion: 1, scene: null, peers: [] }),
        });
      });
      return sock;
    };

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_reload_board",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: makeSocket,
    });
    const board = await screen.findByTestId("mock-excalidraw");

    // 1. User draws locally (`rect_1`), then receives a disjoint remote element (`remote_diamond`) -> BOTH MUST remain!
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toContain("rect_1"));

    const remoteDisjoint = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "remote_diamond",
          type: "diamond",
          x: 220,
          y: 40,
          width: 60,
          height: 60,
          version: 1,
          versionNonce: 333,
        },
      ],
      appState: { gridSize: 20 },
      files: {},
    });
    await act(async () => {
      clientSock?.onmessage?.({
        data: JSON.stringify({ type: "scene", scene: remoteDisjoint, baseVersion: 1 }),
      });
    });
    await waitFor(() => {
      const ids = (board.getAttribute("data-element-ids") ?? "").split(",").filter(Boolean).sort();
      expect(ids).toEqual(["rect_1", "remote_diamond"]);
    });

    // 2. Another editor commits v2 on the server -> Ana hits 409 conflict -> clicks "Reload latest" ->
    // MUST apply freshly fetched `server_v2_shape` (NOT stale v1 empty scene!).
    fileRecord.versions.push({
      version: 2,
      createdAt: "2026-11-10T10:05:00Z",
      author: { id: "usr_iris", type: "person" as const },
      note: "iris v2",
      content: {
        kind: "file" as const,
        name: "reload.excalidraw",
        size: v2Json.length,
        contentType: "application/json",
        detectedType: "application/json",
        text: v2Json,
        hasPreview: false,
        hasThumb: false,
        extract: "none" as const,
        extractError: null,
        totalPages: 0,
      },
    });
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));
    const reloadBtn = await screen.findByRole("button", { name: "Reload latest" });
    await app.user.click(reloadBtn);

    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe("server_v2_shape"));
    app.unmount();
  });

  test("Round 4 P1 #1: keeps both drawings and Unsaved changes + enabled Save when merged saved WS event arrives before HTTP save resolves and Drive refetches", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const fileRecord = {
      id: "fil_round4_save_race",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "save-race.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "save-race.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    let clientSock: SocketLike | null = null;
    const makeSocket = (): SocketLike => {
      let state = 1;
      const sock: SocketLike = {
        get readyState() {
          return state;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send() {},
        close() {
          state = 3;
        },
      };
      clientSock = sock;
      queueMicrotask(() => {
        sock.onopen?.({});
        sock.onmessage?.({
          data: JSON.stringify({ type: "welcome", baseVersion: 1, scene: null, peers: [] }),
        });
      });
      return sock;
    };

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_round4_save_race",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: makeSocket,
    });
    const board = await screen.findByTestId("mock-excalidraw");

    // 1. Peer A draws `rect_1`.
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe("rect_1"));
    expect(screen.getByText("Unsaved changes")).toBeDefined();

    // 2. Hold HTTP `uploadFileVersion` open so the room's merged WS `saved` event arrives BEFORE
    //    HTTP save resolves and Drive refetches `raw` (v2 containing ONLY `rect_1`)!
    const heldSave = server.hold("uploadFileVersion");
    const saveBtn = screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await app.user.click(saveBtn);

    const persistedOnlyA = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "rect_1",
          type: "rectangle",
          x: 10,
          y: 20,
          width: 120,
          height: 60,
          version: 1,
          versionNonce: 42,
        },
      ],
      appState: { gridSize: 20, theme: "light" },
      files: {},
    });
    const mergedLiveAB = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "rect_1",
          type: "rectangle",
          x: 10,
          y: 20,
          width: 120,
          height: 60,
          version: 1,
          versionNonce: 42,
        },
        {
          id: "peer_b_ellipse",
          type: "ellipse",
          x: 200,
          y: 50,
          width: 80,
          height: 80,
          version: 1,
          versionNonce: 99,
        },
      ],
      appState: { gridSize: 20, theme: "light" },
      files: {},
    });

    await act(async () => {
      clientSock?.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 2,
          scene: mergedLiveAB,
          persistedScene: persistedOnlyA,
        }),
      });
    });

    await waitFor(() => {
      const ids = (board.getAttribute("data-element-ids") ?? "").split(",").filter(Boolean).sort();
      expect(ids).toEqual(["peer_b_ellipse", "rect_1"]);
    });

    // 3. Now release HTTP save AND wait for Drive's `getFile` refetch (`version: 2`, ONLY `rect_1`) to finish!
    heldSave.release();
    await waitFor(() => expect(fileRecord.versions).toHaveLength(2));
    // Give React Query refetch + effects a full flush.
    await act(async () => {
      await Promise.resolve();
    });

    // BOTH drawings MUST stay on canvas, "Unsaved changes" MUST remain visible, and Save MUST stay enabled!
    const idsAfterRefetch = (board.getAttribute("data-element-ids") ?? "").split(",").filter(Boolean).sort();
    expect(idsAfterRefetch).toEqual(["peer_b_ellipse", "rect_1"]);
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect((screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // 4. Saving again persists BOTH `rect_1` AND `peer_b_ellipse` as v3 -> now cleanly clears "Unsaved changes".
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));
    await waitFor(() => expect(fileRecord.versions).toHaveLength(3));
    const v2 = fileRecord.versions.find((v) => v.version === 2);
    const v3 = fileRecord.versions.find((v) => v.version === 3);
    expect(v2?.content.text).toContain("rect_1");
    expect(v2?.content.text).not.toContain("peer_b_ellipse");
    expect(v3?.content.text).toContain("rect_1");
    expect(v3?.content.text).toContain("peer_b_ellipse");
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    expect((screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    app.unmount();
  });

  test("Round 5 P1 #1: preserves deletion tombstones across held save and Drive v2 refetch", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const fileRecord = {
      id: "fil_round5_tombstone",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "tombstone.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "tombstone.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_round5_tombstone",
      signedInAs: "usr_ana",
      server,
    });
    const board = await screen.findByTestId("mock-excalidraw");

    // 1. Draw rect_1 and start a held Drive save (v2 will persist rect_1).
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe("rect_1"));

    const heldSave = server.hold("uploadFileVersion");
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));

    // 2. Delete rect_1 locally WHILE v2 save is still in flight!
    await app.user.click(screen.getByRole("button", { name: "Delete last element" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe(""));

    // 3. Release v2 save and let Drive refetch v2 (which contains rect_1!).
    heldSave.release();
    await waitFor(() => expect(fileRecord.versions).toHaveLength(2));
    expect(fileRecord.versions.find((v) => v.version === 2)?.content.text).toContain("rect_1");
    await act(async () => {
      await Promise.resolve();
    });

    // Deleted rect_1 MUST NOT reappear, and "Unsaved changes" + Save MUST remain active!
    expect(board.getAttribute("data-element-ids")).toBe("");
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect((screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // 4. Saving v3 persists the deletion (no rect_1) and clears "Unsaved changes" cleanly!
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));
    await waitFor(() => expect(fileRecord.versions).toHaveLength(3));
    expect(fileRecord.versions.find((v) => v.version === 3)?.content.text).not.toContain("rect_1");
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    expect((screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    app.unmount();
  });

  test("Round 5 P2 #2: advances synced version on byte-identical Drive revision refetch so next save sends parentVersion=2", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const fileRecord = {
      id: "fil_round5_identical_v2",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "identical.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "identical.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    // Collab socket stays closed (disconnected) to verify Drive refetch alone advances syncedVersionRef!
    const closedSocket = (): SocketLike => ({
      readyState: 3,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() {},
    });

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_round5_identical_v2",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: closedSocket,
    });
    const board = await screen.findByTestId("mock-excalidraw");

    // Push a byte-identical v2 on the server and emit `file.updated` so Drive refetches v2 with identical `raw`.
    fileRecord.versions.push({
      version: 2,
      createdAt: "2026-11-10T10:02:00Z",
      author: { id: "usr_iris", type: "person" as const },
      note: "byte-identical v2",
      content: {
        kind: "file" as const,
        name: "identical.excalidraw",
        size: v1Json.length,
        contentType: "application/json",
        detectedType: "application/json",
        text: v1Json,
        hasPreview: false,
        hasThumb: false,
        extract: "none" as const,
        extractError: null,
        totalPages: 0,
      },
    });
    await act(async () => {
      server.emit("workspace_birchwood", {
        type: "file.updated",
        fileId: "fil_round5_identical_v2",
        channelId: null,
      });
    });
    await waitFor(() => expect(screen.getByText(/v2/i)).toBeDefined());

    // Now draw rect_1 and click Save -> MUST send parentVersion=2 and succeed with v3 (NO 409 conflict!).
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe("rect_1"));
    await app.user.click(screen.getByRole("button", { name: "Save whiteboard" }));

    await waitFor(() => expect(fileRecord.versions).toHaveLength(3));
    expect(screen.queryByRole("button", { name: "Reload latest" }) === null).toBe(true);
    expect(fileRecord.versions.find((v) => v.version === 3)?.content.text).toContain("rect_1");
    app.unmount();
  });

  test("Round 5 P2 #3: WS saved event with persistedScene: null does NOT clear dirty state for unpersisted live drawings", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const fileRecord = {
      id: "fil_round5_null_persisted",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "null-persisted.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "null-persisted.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    let clientSock: SocketLike | null = null;
    const makeSocket = (): SocketLike => {
      let state = 1;
      const sock: SocketLike = {
        get readyState() {
          return state;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send() {},
        close() {
          state = 3;
        },
      };
      clientSock = sock;
      queueMicrotask(() => {
        sock.onopen?.({});
        sock.onmessage?.({
          data: JSON.stringify({ type: "welcome", baseVersion: 1, scene: null, peers: [] }),
        });
      });
      return sock;
    };

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_round5_null_persisted",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: makeSocket,
    });
    const board = await screen.findByTestId("mock-excalidraw");

    // Draw locally, then receive WS `saved` where `persistedScene` is `null`!
    await app.user.click(screen.getByRole("button", { name: "Draw rectangle" }));
    await waitFor(() => expect(board.getAttribute("data-element-ids")).toBe("rect_1"));

    const liveOnlyScene = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: [
        {
          id: "rect_1",
          type: "rectangle",
          x: 10,
          y: 20,
          width: 120,
          height: 60,
          version: 1,
          versionNonce: 42,
        },
        {
          id: "live_peer_shape",
          type: "ellipse",
          x: 180,
          y: 60,
          width: 60,
          height: 60,
          version: 1,
          versionNonce: 77,
        },
      ],
      appState: { gridSize: 20, theme: "light" },
      files: {},
    });

    await act(async () => {
      clientSock?.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 2,
          scene: liveOnlyScene,
          persistedScene: null,
        }),
      });
    });

    await waitFor(() => {
      const ids = (board.getAttribute("data-element-ids") ?? "").split(",").filter(Boolean).sort();
      expect(ids).toEqual(["live_peer_shape", "rect_1"]);
    });
    // Baseline MUST NOT have been overwritten with liveOnlyScene -> Unsaved changes & Save stay active!
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect((screen.getByRole("button", { name: "Save whiteboard" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    app.unmount();
  });

  test("Round 5 P3 #4: concurrent uploadFileVersion calls with parentVersion=1 produce one 200 and one 409", async () => {
    const server = newServer();
    const v1Json = createEmptyExcalidraw("light");
    const fileRecord = {
      id: "fil_round5_concurrent",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "concurrent.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null as string | null,
          content: {
            kind: "file" as const,
            name: "concurrent.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    };
    server.files.files.push(fileRecord);

    const jar = { session: server.sessionFor("usr_ana") };
    const fetchFn = server.fetch(jar);
    const makeForm = (tag: string) => {
      const form = new FormData();
      form.set("file", new File([`{"tag":"${tag}"}`], "concurrent.excalidraw", { type: "application/json" }));
      form.set("parentVersion", "1");
      return form;
    };

    const url = "http://vanr.test/api/v1/workspaces/workspace_birchwood/files/fil_round5_concurrent/files";
    const [resA, resB] = await Promise.all([
      fetchFn(url, { method: "POST", body: makeForm("A") }),
      fetchFn(url, { method: "POST", body: makeForm("B") }),
    ]);

    expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(fileRecord.versions.map((v) => v.version)).toEqual([1, 2]);
  });

  test("offline pan/zoom does not suppress sending the pending offline edit or tombstone on collab reconnect", async () => {
    const server = newServer();
    const initialElements = [
      {
        id: "base_rect",
        type: "rectangle",
        x: 10,
        y: 10,
        width: 80,
        height: 40,
        version: 1,
        versionNonce: 11,
        isDeleted: false,
      },
    ];
    const v1Json = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements: initialElements,
      appState: { gridSize: 20, theme: "light" },
      files: {},
    });
    server.files.files.push({
      id: "fil_offline_pan_reconnect",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "offline-pan.excalidraw",
      kind: "file" as const,
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" as const },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" as const },
          note: null,
          content: {
            kind: "file" as const,
            name: "offline-pan.excalidraw",
            size: v1Json.length,
            contentType: "application/json",
            detectedType: "application/json",
            text: v1Json,
            hasPreview: false,
            hasThumb: false,
            extract: "none" as const,
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    let sockState = 0;
    const sentMessages: string[] = [];
    let sockRef: SocketLike | null = null;
    const makeOfflineThenOnlineSocket = (): SocketLike => {
      const sock: SocketLike = {
        get readyState() {
          return sockState;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
          sentMessages.push(data);
        },
        close() {
          sockState = 3;
        },
      };
      sockRef = sock;
      return sock;
    };

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_offline_pan_reconnect",
      signedInAs: "usr_ana",
      server,
      whiteboardSocket: makeOfflineThenOnlineSocket,
    });
    const board = await screen.findByTestId("mock-excalidraw");
    expect(board.getAttribute("data-element-ids")).toBe("base_rect");

    // 1. Edit offline: add rect_2 and delete base_rect (leaving a tombstone).
    let xReads = 0;
    const offlineElements = [
      {
        ...initialElements[0],
        version: 2,
        versionNonce: 12,
        isDeleted: true,
      },
      {
        id: "offline_rect",
        type: "rectangle",
        get x() {
          xReads += 1;
          return 40;
        },
        y: 50,
        width: 100,
        height: 60,
        version: 1,
        versionNonce: 99,
        isDeleted: false,
      },
    ];
    await act(async () => {
      latestProps()?.onChange?.(offlineElements, { scrollX: 0, scrollY: 0, zoom: { value: 1 } }, {});
    });
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect(sentMessages).toHaveLength(0);
    const readsAfterEdit = xReads;
    expect(readsAfterEdit).toBeGreaterThan(0);

    // 2. 60 offline pan/zoom events with unchanged elements/files must skip re-serialization.
    await act(async () => {
      for (let i = 1; i <= 60; i += 1) {
        latestProps()?.onChange?.(
          offlineElements,
          { scrollX: i * 10, scrollY: i * 5, zoom: { value: 1 + i * 0.01 } },
          {},
        );
      }
    });
    expect(xReads).toBe(readsAfterEdit);
    expect(sentMessages).toHaveLength(0);

    // 3. Collab reconnects -> pending offline edit + tombstone MUST be transmitted once.
    await act(async () => {
      sockState = 1;
      sockRef?.onopen?.({});
      sockRef?.onmessage?.({
        data: JSON.stringify({ type: "welcome", baseVersion: 1, scene: null, peers: [] }),
      });
    });
    await waitFor(() => expect(sentMessages).toHaveLength(1));
    const parsedSent = JSON.parse(sentMessages[0] as string) as { type: string; scene: string };
    expect(parsedSent.type).toBe("scene");
    const sentDoc = parseExcalidraw(parsedSent.scene);
    expect(sentDoc.ok).toBe(true);
    if (sentDoc.ok) {
      const byId = new Map(sentDoc.document.elements.map((el) => [el.id, el]));
      expect(byId.get("offline_rect")?.isDeleted).toBe(false);
      expect(byId.get("base_rect")?.isDeleted).toBe(true);
    }

    // 4. Subsequent online pan/zoom does not re-send or re-serialize.
    await act(async () => {
      latestProps()?.onChange?.(offlineElements, { scrollX: 999, scrollY: 888, zoom: { value: 1.5 } }, {});
    });
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(sentMessages).toHaveLength(1);
    expect(xReads).toBe(readsAfterEdit);
    app.unmount();
  });
});
