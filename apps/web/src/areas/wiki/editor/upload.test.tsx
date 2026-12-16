// Inline image and attachment uploads in the wiki editor: ACL scoping, private-page confirmation,
// read-only/4409 blocking, drag-drop/paste/slash entrypoints, race safety, and Markdown round-trip.
import { beforeAll, describe, expect, test } from "bun:test";
import {
  defaultValueCtx,
  editorViewCtx,
  Editor as Milkdown,
  parserCtx,
  rootCtx,
  serializerCtx,
} from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { TextSelection } from "@milkdown/kit/prose/state";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "@vanr/client";
import type { FileDetail } from "@vanr/contract";
import {
  configureWikiMarkdown,
  WIKI_EDITOR_SCHEMA_VERSION,
  wikiMarkdownPlugins,
} from "@vanr/engine/wiki/milkdown";
import { createRef } from "react";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { LocaleProvider } from "../../../i18n/react.tsx";
import { memoryStore } from "../../../platform/storage.ts";
import type { Live } from "../page/collab.ts";
import { Editor, type EditorHandle } from "./Editor.tsx";
import {
  extractClipboardFiles,
  extractTransferFiles,
  inlineFileBlobUrl,
  insertUploadedAssets,
  isFileDragEvent,
  isInlineFileBlobUrl,
  MAX_INLINE_UPLOAD_BYTES,
  normalizeUploadFileName,
  resolveUploadedAsset,
  resolveUploadScope,
  sanitizeInlineLabel,
  validateUploadFile,
  type WikiFileUploader,
  type WikiUploadAccess,
  type WikiUploadRequest,
} from "./upload.ts";

let parse: (markdown: string) => Node;
let serialize: (doc: Node) => string;
beforeAll(async () => {
  const editor = await Milkdown.make().config(configureWikiMarkdown).use(wikiMarkdownPlugins).create();
  parse = editor.action((ctx) => ctx.get(parserCtx));
  serialize = editor.action((ctx) => ctx.get(serializerCtx));
});

const textOf = (doc: Y.Doc) => doc.getXmlFragment("prosemirror");
const markdownOf = (doc: Y.Doc) =>
  serialize(yXmlFragmentToProseMirrorRootNode(textOf(doc), parse("").type.schema));

function makeYDoc(body: string): Y.Doc {
  const doc = new Y.Doc();
  prosemirrorToYXmlFragment(parse(body), textOf(doc));
  return doc;
}

function makeSyncedYDocs(body: string): { mine: Y.Doc; theirs: Y.Doc } {
  const mine = makeYDoc(body);
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  for (const [from, to] of [
    [mine, theirs],
    [theirs, mine],
  ] as const) {
    from.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "wire") Y.applyUpdate(to, update, "wire");
    });
  }
  return { mine, theirs };
}

function fakeFileDetail(
  id: string,
  name: string,
  detectedType: string | null,
  channelId: string | null = null,
): FileDetail {
  return {
    id,
    title: name,
    kind: "file",
    channelId,
    threadId: null,
    version: 1,
    viewVersion: 1,
    createdBy: { type: "person", id: "usr_ana" },
    updatedBy: { type: "person", id: "usr_ana" },
    createdAt: "2026-11-14T12:00:00.000Z",
    updatedAt: "2026-11-14T12:00:00.000Z",
    deletable: true,
    editable: true,
    content: {
      kind: "file",
      name,
      size: 42,
      contentType: detectedType ?? "application/octet-stream",
      detectedType,
      extract: "ready",
      extractError: null,
      text: null,
      totalPages: 0,
      hasThumb: false,
      hasPreview: false,
    },
  };
}

const hooks = {
  resolve: () => ({ kind: "missing" as const }),
  open: () => {},
  create: () => {},
  openFile: () => {},
  imageUrl: async () => "",
  href: () => "#",
};

type MountOptions = {
  body?: string;
  editable?: boolean;
  workspaceId?: string;
  pageId?: string;
  access?: WikiUploadAccess;
  onUploadFile?: WikiFileUploader;
  onResolveAccess?: (signal?: AbortSignal) => Promise<WikiUploadAccess>;
  doc?: Y.Doc;
};

async function mountEditor(opts: MountOptions = {}) {
  const doc = opts.doc ?? makeYDoc(opts.body ?? "Start.\n");
  const source = { kind: "live" as const, live: { doc, provider: { awareness: null } } as unknown as Live };
  const ref = createRef<EditorHandle>();
  const makeTree = (overrides: Partial<MountOptions> = {}) => {
    const merged = { ...opts, ...overrides };
    return (
      <LocaleProvider initial="en" store={memoryStore()}>
        <Editor
          ref={ref}
          source={source}
          editable={merged.editable ?? true}
          label="Doc"
          pages={[]}
          hooks={hooks}
          proposed={{ body: merged.body ?? "Start.\n", changes: [] }}
          renderChange={() => null}
          workspaceId={merged.workspaceId ?? "ws_1"}
          pageId={merged.pageId ?? "page-a"}
          access={merged.access}
          onUploadFile={merged.onUploadFile}
          onResolveAccess={merged.onResolveAccess}
        />
      </LocaleProvider>
    );
  };
  const view = await act(async () => render(makeTree()));
  const textbox = await within(view.container).findByRole("textbox", { name: "Doc" });
  await waitFor(() => expect(textbox.textContent).toContain((opts.body ?? "Start.").trim().slice(0, 5)));
  return {
    ...view,
    doc,
    ref,
    textbox,
    markdown: () => markdownOf(doc),
    rerenderWith: (overrides: Partial<MountOptions>) =>
      act(async () => {
        view.rerender(makeTree(overrides));
      }),
  };
}

describe("wiki editor upload helpers", () => {
  test("resolves ACL scope for workspace, channel, and private pages", () => {
    expect(resolveUploadScope(null)).toEqual({ kind: "workspace", requiresPrivateConfirm: false });
    expect(resolveUploadScope(undefined)).toEqual({ kind: "workspace", requiresPrivateConfirm: false });
    expect(resolveUploadScope({ kind: "workspace" })).toEqual({
      kind: "workspace",
      requiresPrivateConfirm: false,
    });
    expect(resolveUploadScope({ kind: "channel", channelId: "chn_print", channelName: "Print" })).toEqual({
      kind: "channel",
      channelId: "chn_print",
      requiresPrivateConfirm: false,
    });
    expect(
      resolveUploadScope({
        kind: "private",
        people: [{ id: "usr_ana", name: "Ana" }],
        agents: [],
      }),
    ).toEqual({
      kind: "private",
      requiresPrivateConfirm: true,
    });
  });

  test("builds canonical stable inline blob URLs by fileId", () => {
    const url = inlineFileBlobUrl("ws_birch wood", "fil/123");
    expect(url).toBe("/api/v1/workspaces/ws_birch%20wood/files/fil%2F123/blob?format=inline");
    expect(isInlineFileBlobUrl(url)).toBe(true);
    expect(isInlineFileBlobUrl("https://example.com/file.pdf")).toBe(false);
  });

  test("validates file size and image MIME types before upload", () => {
    const okPng = new File(["png"], "photo.png", { type: "image/png" });
    const okExtOnly = new File(["jpg"], "photo.jpg", { type: "" });
    const pdf = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
    const svg = new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" });
    const huge = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(huge, "size", { value: MAX_INLINE_UPLOAD_BYTES + 1 });

    expect(validateUploadFile(okPng, "image")).toBeNull();
    expect(validateUploadFile(okExtOnly, "image")).toBeNull();
    expect(validateUploadFile(pdf, "image")).toBe("invalidImage");
    expect(validateUploadFile(svg, "image")).toBe("invalidImage");
    expect(validateUploadFile(pdf, "attachment")).toBeNull();
    expect(validateUploadFile(svg, "auto")).toBeNull();
    expect(validateUploadFile(huge, "image")).toBe("tooLarge");
    expect(validateUploadFile(huge, "attachment")).toBe("tooLarge");
  });

  test("classifies uploaded files using server-sniffed detectedType", () => {
    const spoofed = new File(["<html>"], "fake.png", { type: "image/png" });
    const htmlDetail = fakeFileDetail("fil_1", "fake.png", "text/html");
    expect(resolveUploadedAsset("ws_1", htmlDetail, spoofed, "image")).toBeNull();
    expect(resolveUploadedAsset("ws_1", htmlDetail, spoofed, "auto")).toEqual({
      kind: "attachment",
      fileId: "fil_1",
      url: "/api/v1/workspaces/ws_1/files/fil_1/blob?format=inline",
      label: "fake.png",
    });

    const png = new File(["png"], "chart.png", { type: "image/png" });
    const pngDetail = fakeFileDetail("fil_2", "chart.png", "image/png");
    expect(resolveUploadedAsset("ws_1", pngDetail, png, "auto")?.kind).toBe("image");
    expect(resolveUploadedAsset("ws_1", pngDetail, png, "attachment")?.kind).toBe("attachment");

    // S3/A6: server detectedType === null must NOT fall back to browser image/png.
    const brokenPng = new File([new Uint8Array([0, 1, 2, 3])], "broken.png", { type: "image/png" });
    const nullDetail = fakeFileDetail("fil_3", "broken.png", null);
    expect(resolveUploadedAsset("ws_1", nullDetail, brokenPng, "image")).toBeNull();
    expect(resolveUploadedAsset("ws_1", nullDetail, brokenPng, "auto")).toEqual({
      kind: "attachment",
      fileId: "fil_3",
      url: "/api/v1/workspaces/ws_1/files/fil_3/blob?format=inline",
      label: "broken.png",
    });
  });

  test("normalizes unnamed pasted files and sanitizes Markdown labels", () => {
    expect(normalizeUploadFileName({ name: "", type: "image/png" })).toBe("pasted-image.png");
    expect(normalizeUploadFileName({ name: "  ", type: "application/pdf" })).toBe("attachment");
    expect(sanitizeInlineLabel("report\n[Q1]\tfinal.pdf", "attachment")).toBe("report [Q1] final.pdf");
    expect(sanitizeInlineLabel(" \n\t ", "image")).toBe("image");
  });

  test("extracts files only when present in drag/clipboard data", () => {
    const file = new File(["x"], "a.png", { type: "image/png" });
    expect(extractTransferFiles(null)).toEqual([]);
    expect(extractTransferFiles({ files: [] } as unknown as DataTransfer)).toEqual([]);
    expect(extractTransferFiles({ files: [file] } as unknown as DataTransfer)).toEqual([file]);
    expect(isFileDragEvent({ files: [], types: ["text/plain"] } as unknown as DataTransfer)).toBe(false);
    expect(isFileDragEvent({ files: [], types: ["Files"] } as unknown as DataTransfer)).toBe(true);
    expect(extractClipboardFiles({ files: [], items: [] } as unknown as DataTransfer)).toEqual([]);
    expect(
      extractClipboardFiles({
        files: [],
        items: [{ kind: "file", getAsFile: () => file }],
      } as unknown as DataTransfer),
    ).toEqual([file]);
  });

  test("inserts image and attachment nodes with idempotent Markdown round-trip (md1 === md2) on schema v2", async () => {
    expect(WIKI_EDITOR_SCHEMA_VERSION).toBe(2);
    const editor = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, "Notes:\n\n```ts\nconst x = 1;\n```\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    try {
      const result = editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const p = ctx.get(parserCtx);
        const s = ctx.get(serializerCtx);
        // Insert image with brackets/parens into paragraph.
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7)));
        insertUploadedAssets(view, [
          {
            kind: "image",
            fileId: "fil_img",
            url: inlineFileBlobUrl("ws_1", "fil_img"),
            label: "photo [Q1] (final).png",
          },
        ]);
        // Now move inside the code block and insert an attachment: must append a paragraph after the code block.
        let codePos = -1;
        view.state.doc.descendants((node, pos) => {
          if (node.type.name === "code_block") codePos = pos + 2;
        });
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, codePos)));
        insertUploadedAssets(view, [
          {
            kind: "attachment",
            fileId: "fil_pdf",
            url: inlineFileBlobUrl("ws_1", "fil_pdf"),
            label: "Report [Q1].pdf",
          },
        ]);
        view.state.doc.check();
        const md1 = s(view.state.doc);
        const md2 = s(p(md1));
        return { md1, md2 };
      });

      expect(result.md1).toContain(
        "![photo \\[Q1\\] (final).png](/api/v1/workspaces/ws_1/files/fil_img/blob?format=inline)",
      );
      expect(result.md1).toContain(
        "[Report \\[Q1\\].pdf](/api/v1/workspaces/ws_1/files/fil_pdf/blob?format=inline)",
      );
      expect(result.md1).toBe(result.md2);
    } finally {
      await editor.destroy();
    }
  });
});

describe("wiki editor inline upload flows", () => {
  test("uploads image via /image and attachment via /attachment with channelId on channel pages", async () => {
    const calls: WikiUploadRequest[] = [];
    const uploader: WikiFileUploader = async (req) => {
      calls.push(req);
      const isImg = req.file.type.startsWith("image/");
      return fakeFileDetail(
        isImg ? "fil_img1" : "fil_doc1",
        req.fileName,
        isImg ? "image/png" : "application/pdf",
        req.channelId ?? null,
      );
    };

    const ed = await mountEditor({
      body: "Start.\n",
      access: { kind: "channel", channelId: "chn_print", channelName: "Print" },
      onUploadFile: uploader,
    });
    try {
      // Hidden image input has accept="image/*"; attachment input has no accept restriction.
      const imgInput = within(ed.container).getByTestId("wiki-upload-image") as HTMLInputElement;
      const attInput = within(ed.container).getByTestId("wiki-upload-attachment") as HTMLInputElement;
      expect(imgInput.getAttribute("accept")).toBe("image/*");
      expect(attInput.getAttribute("accept")).toBeNull();

      // Trigger /image from slash menu.
      let clickedImageInput = false;
      imgInput.click = () => {
        clickedImageInput = true;
      };
      await act(async () => {
        ed.ref.current?.selectRange(7, 7);
        ed.ref.current?.insertText(" /image");
      });
      const imageOpt = await within(ed.container).findByRole("option", { name: "Image" });
      await act(async () => fireEvent.mouseDown(imageOpt));
      expect(clickedImageInput).toBe(true);

      await act(async () => {
        fireEvent.change(imgInput, {
          target: { files: [new File(["png"], "press.png", { type: "image/png" })] },
        });
      });

      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]?.channelId).toBe("chn_print");
      expect(ed.markdown()).toContain(
        "![press.png](/api/v1/workspaces/ws_1/files/fil_img1/blob?format=inline)",
      );
      expect(
        ed.textbox.querySelector('img[src="/api/v1/workspaces/ws_1/files/fil_img1/blob?format=inline"]'),
      ).not.toBeNull();

      // Trigger /attachment from slash menu.
      let clickedAttInput = false;
      attInput.click = () => {
        clickedAttInput = true;
      };
      await act(async () => {
        ed.ref.current?.insertText(" /anexo");
      });
      const attOpt = await within(ed.container).findByRole("option", { name: "Attachment" });
      await act(async () => fireEvent.mouseDown(attOpt));
      expect(clickedAttInput).toBe(true);

      await act(async () => {
        fireEvent.change(attInput, {
          target: { files: [new File(["pdf"], "manual.pdf", { type: "application/pdf" })] },
        });
      });

      await waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[1]?.channelId).toBe("chn_print");
      expect(ed.markdown()).toContain(
        "[manual.pdf](/api/v1/workspaces/ws_1/files/fil_doc1/blob?format=inline)",
      );
      expect(serialize(parse(ed.markdown()))).toBe(ed.markdown());
    } finally {
      ed.unmount();
    }
  });

  test("private page shows accessible confirmation dialog before upload: cancel makes 0 API calls and 0 Yjs updates", async () => {
    const calls: WikiUploadRequest[] = [];
    const uploader: WikiFileUploader = async (req) => {
      calls.push(req);
      return fakeFileDetail("fil_priv", req.fileName, "image/png");
    };

    const doc = makeYDoc("Secret notes.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Secret notes.\n",
      doc,
      access: { kind: "private", people: [{ id: "usr_ana", name: "Ana" }], agents: [] },
      onUploadFile: uploader,
    });
    try {
      // Zero Yjs updates on open.
      expect(updates).toEqual([]);

      const file = new File(["png"], "salary.png", { type: "image/png" });
      await act(async () => {
        fireEvent.paste(ed.textbox, {
          clipboardData: { files: [file], items: [] },
        });
      });

      const dialog = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
      expect(dialog.textContent).toContain("workspace Drive");
      expect(calls).toHaveLength(0);
      expect(updates).toEqual([]);

      // Cancel: zero API calls, zero Yjs updates.
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls).toHaveLength(0);
      expect(updates).toEqual([]);

      // Trigger again and confirm: uploads in workspace scope (no channelId) and inserts image.
      await act(async () => {
        fireEvent.drop(ed.textbox, {
          dataTransfer: { files: [file], types: ["Files"] },
        });
      });
      const dialog2 = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
      expect(calls).toHaveLength(0);
      await act(async () => {
        fireEvent.click(within(dialog2).getByRole("button", { name: "Upload anyway" }));
      });

      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]?.channelId).toBeUndefined();
      expect(ed.markdown()).toContain(
        "![salary.png](/api/v1/workspaces/ws_1/files/fil_priv/blob?format=inline)",
      );
    } finally {
      ed.unmount();
    }
  });

  test("read-only mode blocks drop, paste, and file inputs with zero API calls and zero Yjs updates", async () => {
    const calls: WikiUploadRequest[] = [];
    const doc = makeYDoc("Locked text.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Locked text.\n",
      doc,
      editable: false,
      onUploadFile: async (req) => {
        calls.push(req);
        return fakeFileDetail("fil_no", req.fileName, "image/png");
      },
    });
    try {
      const file = new File(["png"], "blocked.png", { type: "image/png" });
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [file], types: ["Files"] } });
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
        fireEvent.change(within(ed.container).getByTestId("wiki-upload-image"), {
          target: { files: [file] },
        });
        fireEvent.change(within(ed.container).getByTestId("wiki-upload-attachment"), {
          target: { files: [file] },
        });
      });

      expect(calls).toHaveLength(0);
      expect(updates).toEqual([]);
      expect(ed.markdown()).toBe("Locked text.\n");
    } finally {
      ed.unmount();
    }
  });

  test("in-flight upload aborted on 4409 lock or page change never mutates the document", async () => {
    let resolveUpload: ((detail: FileDetail) => void) | null = null;
    let aborted = false;
    const uploader: WikiFileUploader = (req) =>
      new Promise<FileDetail>((resolve) => {
        req.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        resolveUpload = resolve;
      });

    const doc = makeYDoc("Initial.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Initial.\n",
      doc,
      editable: true,
      pageId: "page-a",
      onUploadFile: uploader,
    });
    try {
      const file = new File(["png"], "slow.png", { type: "image/png" });
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
      });

      // Progress status appears while upload is in flight.
      const status = await within(ed.container).findByRole("status");
      expect(status.textContent).toContain("Uploading slow.png");

      // Simulate 4409 lock arriving while upload is still in flight.
      await ed.rerenderWith({ editable: false });
      expect(aborted).toBe(true);
      expect(within(ed.container).queryByRole("status")).toBeNull();

      // Even if the underlying promise resolves late, it must NEVER mutate the locked Y.Doc.
      await act(async () => {
        resolveUpload?.(fakeFileDetail("fil_late", "slow.png", "image/png"));
        await Promise.resolve();
      });
      expect(updates).toEqual([]);
      expect(ed.markdown()).toBe("Initial.\n");
    } finally {
      ed.unmount();
    }
  });

  test("in-flight upload dropped on page navigation (pageId change) never inserts into the new page", async () => {
    let resolveUpload: ((detail: FileDetail) => void) | null = null;
    const uploader: WikiFileUploader = () =>
      new Promise<FileDetail>((resolve) => {
        resolveUpload = resolve;
      });

    const doc = makeYDoc("Page A.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Page A.\n",
      doc,
      pageId: "page-a",
      onUploadFile: uploader,
    });
    try {
      const file = new File(["pdf"], "guide.pdf", { type: "application/pdf" });
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [file], types: ["Files"] } });
      });
      await within(ed.container).findByRole("status");

      // Navigate to another page before upload settles.
      await ed.rerenderWith({ pageId: "page-b" });
      await act(async () => {
        resolveUpload?.(fakeFileDetail("fil_nav", "guide.pdf", "application/pdf"));
        await Promise.resolve();
      });
      expect(updates).toEqual([]);
      expect(ed.markdown()).toBe("Page A.\n");
    } finally {
      ed.unmount();
    }
  });

  test("surfaces validation and API errors clearly without mutating the document", async () => {
    const calls: WikiUploadRequest[] = [];
    const doc = makeYDoc("Safe.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Safe.\n",
      doc,
      onUploadFile: async (req) => {
        calls.push(req);
        throw new ApiError({ status: 413, code: "file.too_large", message: "Too large" });
      },
    });
    try {
      // Client-side oversized rejection: zero API calls.
      const huge = new File(["x"], "huge.bin", { type: "application/octet-stream" });
      Object.defineProperty(huge, "size", { value: MAX_INLINE_UPLOAD_BYTES + 1 });
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [huge], types: ["Files"] } });
      });
      expect(calls).toHaveLength(0);
      const alert1 = await within(ed.container).findByRole("alert");
      expect(alert1.textContent).toContain("50 MB");

      // Client-side unsupported image rejection via /image input: zero API calls.
      const pdf = new File(["pdf"], "doc.pdf", { type: "application/pdf" });
      await act(async () => {
        fireEvent.change(within(ed.container).getByTestId("wiki-upload-image"), {
          target: { files: [pdf] },
        });
      });
      expect(calls).toHaveLength(0);
      const alert2 = await within(ed.container).findByRole("alert");
      expect(alert2.textContent).toContain("PNG, JPEG, WebP, GIF, or AVIF");

      // Server error surfaced and dismissible.
      const smallPng = new File(["png"], "ok.png", { type: "image/png" });
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [smallPng], items: [] } });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      const alert3 = await within(ed.container).findByRole("alert");
      expect(alert3.textContent).toContain("50 MB");
      await act(async () => {
        fireEvent.click(within(alert3).getByRole("button", { name: "Dismiss" }));
      });
      expect(within(ed.container).queryByRole("alert")).toBeNull();
      expect(updates).toEqual([]);
    } finally {
      ed.unmount();
    }
  });

  test("ignores drops without files and pastes without files so native block drag and text paste stay intact", async () => {
    const calls: WikiUploadRequest[] = [];
    const ed = await mountEditor({
      body: "Hello.\n",
      onUploadFile: async (req) => {
        calls.push(req);
        return fakeFileDetail("fil_x", req.fileName, "image/png");
      },
    });
    try {
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [], types: ["text/html"] } });
        fireEvent.paste(ed.textbox, {
          clipboardData: {
            files: [],
            items: [],
            getData: (type: string) => (type === "text/plain" ? "pasted" : ""),
          },
        });
      });
      expect(calls).toHaveLength(0);
      expect(within(ed.container).queryByRole("alert")).toBeNull();
      expect(within(ed.container).queryByRole("status")).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S1: paste captures original position and never replaces a later selection across synced Y.Docs", async () => {
    const { mine, theirs } = makeSyncedYDocs("Alpha.\n\nKeep this text.\n");
    let resolveUpload: ((detail: FileDetail) => void) | null = null;
    const ed = await mountEditor({
      body: "Alpha.\n\nKeep this text.\n",
      doc: mine,
      onUploadFile: () =>
        new Promise<FileDetail>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    try {
      // Place caret at end of "Alpha." (pos 7) and paste an image.
      await act(async () => {
        ed.ref.current?.selectRange(7, 7);
      });
      await act(async () => {
        fireEvent.paste(ed.textbox, {
          clipboardData: { files: [new File(["png"], "snap.png", { type: "image/png" })], items: [] },
        });
      });
      await within(ed.container).findByRole("status");

      // While the upload is in flight, select "Keep this text." in paragraph 2.
      await act(async () => {
        ed.ref.current?.selectRange(9, 24);
      });
      expect(ed.ref.current?.readSelection()?.text).toBe("Keep this text.");

      // Resolve upload: image inserts at original pos 7; "Keep this text." survives untouched on both peers.
      await act(async () => {
        resolveUpload?.(fakeFileDetail("fil_s1", "snap.png", "image/png"));
        await Promise.resolve();
      });

      const mineMd = markdownOf(mine);
      const theirsMd = markdownOf(theirs);
      expect(mineMd).toBe(
        "Alpha.![snap.png](/api/v1/workspaces/ws_1/files/fil_s1/blob?format=inline)\n\nKeep this text.\n",
      );
      expect(theirsMd).toBe(mineMd);
      expect(serialize(parse(mineMd))).toBe(mineMd);
    } finally {
      ed.unmount();
    }
  });

  test("S2: remote Y.Doc edit before anchor remaps insertion without splitting words, and deleted anchor skips insertion", async () => {
    const { mine, theirs } = makeSyncedYDocs("Start here.\n");
    let resolveUpload: ((detail: FileDetail) => void) | null = null;
    const ed = await mountEditor({
      body: "Start here.\n",
      doc: mine,
      onUploadFile: () =>
        new Promise<FileDetail>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    try {
      // Paste at end of "Start here." (pos 12).
      await act(async () => {
        ed.ref.current?.selectRange(12, 12);
      });
      await act(async () => {
        fireEvent.paste(ed.textbox, {
          clipboardData: { files: [new File(["png"], "a.png", { type: "image/png" })], items: [] },
        });
      });
      await within(ed.container).findByRole("status");

      // Remote peer prepends "REMOTE: " before "Start here." while upload is in flight.
      await act(async () => {
        const block = textOf(theirs).get(0);
        const xmlText = block instanceof Y.XmlElement ? block.get(0) : undefined;
        if (!(xmlText instanceof Y.XmlText)) throw new Error("expected XmlText");
        xmlText.insert(0, "REMOTE: ");
      });
      expect(markdownOf(mine)).toBe("REMOTE: Start here.\n");

      // Resolve upload: must land after "Start here." (NOT splitting "Start"!) and round-trip idempotently.
      await act(async () => {
        resolveUpload?.(fakeFileDetail("fil_s2", "a.png", "image/png"));
        await Promise.resolve();
      });

      const mineMd = markdownOf(mine);
      const theirsMd = markdownOf(theirs);
      expect(mineMd).toBe(
        "REMOTE: Start here.![a.png](/api/v1/workspaces/ws_1/files/fil_s2/blob?format=inline)\n",
      );
      expect(mineMd).not.toContain("Sta![");
      expect(theirsMd).toBe(mineMd);
      expect(serialize(parse(mineMd))).toBe(mineMd);
    } finally {
      ed.unmount();
    }

    // Deleted anchor case: remote peer removes the entire paragraph containing the anchor.
    const pair2 = makeSyncedYDocs("Remove me.\n\nKeep me.\n");
    let resolveDeleted: ((detail: FileDetail) => void) | null = null;
    const ed2 = await mountEditor({
      body: "Remove me.\n\nKeep me.\n",
      doc: pair2.mine,
      onUploadFile: () =>
        new Promise<FileDetail>((resolve) => {
          resolveDeleted = resolve;
        }),
    });
    try {
      await act(async () => {
        ed2.ref.current?.selectRange(5, 5);
      });
      await act(async () => {
        fireEvent.paste(ed2.textbox, {
          clipboardData: { files: [new File(["png"], "gone.png", { type: "image/png" })], items: [] },
        });
      });
      await within(ed2.container).findByRole("status");

      // Remote peer deletes paragraph 0 ("Remove me.").
      await act(async () => {
        textOf(pair2.theirs).delete(0, 1);
      });
      expect(markdownOf(pair2.mine)).toBe("Keep me.\n");

      await act(async () => {
        resolveDeleted?.(fakeFileDetail("fil_s2_del", "gone.png", "image/png"));
        await Promise.resolve();
      });
      expect(markdownOf(pair2.mine)).toBe("Keep me.\n");
      expect(markdownOf(pair2.theirs)).toBe("Keep me.\n");
    } finally {
      ed2.unmount();
    }
  });

  test("S3/A6: detectedType null rejects /image upload and downgrades auto paste/drop to an attachment link", async () => {
    const ed = await mountEditor({
      body: "Doc.\n",
      onUploadFile: async (req) => fakeFileDetail("fil_null", req.fileName, null),
    });
    try {
      const broken = new File([new Uint8Array([0, 1, 2, 3])], "broken.png", { type: "image/png" });
      await act(async () => {
        fireEvent.change(within(ed.container).getByTestId("wiki-upload-image"), {
          target: { files: [broken] },
        });
      });
      const alert = await within(ed.container).findByRole("alert");
      expect(alert.textContent).toContain("broken.png");
      expect(ed.markdown()).toBe("Doc.\n");

      // Paste/drop (auto mode) inserts a safe attachment link instead of broken ![broken.png](...).
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [broken], items: [] } });
      });
      await waitFor(() =>
        expect(ed.markdown()).toContain(
          "[broken.png](/api/v1/workspaces/ws_1/files/fil_null/blob?format=inline)",
        ),
      );
      expect(ed.markdown()).not.toContain("![broken.png]");
      expect(serialize(parse(ed.markdown()))).toBe(ed.markdown());
    } finally {
      ed.unmount();
    }
  });

  test("S4: partial batch failure preserves succeeded uploads and names failed files in the alert", async () => {
    const ed = await mountEditor({
      body: "Batch:\n",
      onUploadFile: async (req) => {
        if (req.fileName === "b.pdf") {
          throw new ApiError({ status: 500, code: "internal", message: "Storage error" });
        }
        return fakeFileDetail(
          req.fileName === "a.png" ? "fil_a" : "fil_c",
          req.fileName,
          req.fileName === "a.png" ? "image/png" : "text/plain",
        );
      },
    });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(7, 7);
      });
      const files = [
        new File(["png"], "a.png", { type: "image/png" }),
        new File(["pdf"], "b.pdf", { type: "application/pdf" }),
        new File(["txt"], "c.txt", { type: "text/plain" }),
      ];
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files, types: ["Files"] } });
      });

      const alert = await within(ed.container).findByRole("alert");
      expect(alert.textContent).toContain("b.pdf");
      expect(ed.markdown()).toContain("![a.png](/api/v1/workspaces/ws_1/files/fil_a/blob?format=inline)");
      expect(ed.markdown()).toContain("[c.txt](/api/v1/workspaces/ws_1/files/fil_c/blob?format=inline)");
      expect(ed.markdown()).not.toContain("b.pdf");
      expect(serialize(parse(ed.markdown()))).toBe(ed.markdown());
    } finally {
      ed.unmount();
    }
  });

  test.each(["drop", "paste"] as const)(
    "S4 (%s): sustained outage after 1st file preserves a.png and names both failed b.pdf and skipped c.txt",
    async (via) => {
      let offline = false;
      const networkError = () =>
        new ApiError({
          status: 0,
          code: "network",
          message: "Vanr could not be reached. Check your connection and try again.",
        });

      const ed = await mountEditor({
        body: "Batch:\n",
        access: null,
        onResolveAccess: async () => {
          if (offline) throw networkError();
          return null;
        },
        onUploadFile: async (req) => {
          if (req.fileName === "a.png") {
            // Connection drops right after a.png succeeds, failing b.pdf POST and c.txt access re-check.
            return fakeFileDetail("fil_a_net", req.fileName, "image/png");
          }
          offline = true;
          throw networkError();
        },
      });
      try {
        await act(async () => {
          ed.ref.current?.selectRange(7, 7);
        });
        const files = [
          new File(["png"], "a.png", { type: "image/png" }),
          new File(["pdf"], "b.pdf", { type: "application/pdf" }),
          new File(["txt"], "c.txt", { type: "text/plain" }),
        ];
        await act(async () => {
          if (via === "drop") {
            fireEvent.drop(ed.textbox, { dataTransfer: { files, types: ["Files"] } });
          } else {
            fireEvent.paste(ed.textbox, { clipboardData: { files, items: [] } });
          }
        });

        const alert = await within(ed.container).findByRole("alert");
        expect(alert.textContent).toContain("b.pdf");
        expect(alert.textContent).toContain("c.txt");
        expect(ed.markdown()).toContain(
          "![a.png](/api/v1/workspaces/ws_1/files/fil_a_net/blob?format=inline)",
        );
        expect(ed.markdown()).not.toContain("b.pdf");
        expect(ed.markdown()).not.toContain("c.txt");
        expect(serialize(parse(ed.markdown()))).toBe(ed.markdown());
      } finally {
        ed.unmount();
      }
    },
  );

  test("S4: preflight access check failure and failure-then-scope-change both list every not-uploaded file", async () => {
    // 1) Preflight access check fails before 1st file: names every unattempted file.
    const ed1 = await mountEditor({
      body: "Preflight:\n",
      onResolveAccess: async () => {
        throw new ApiError({ status: 0, code: "network", message: "Offline" });
      },
      onUploadFile: async () => {
        throw new Error("should not upload");
      },
    });
    try {
      const files = [
        new File(["png"], "a.png", { type: "image/png" }),
        new File(["pdf"], "b.pdf", { type: "application/pdf" }),
      ];
      await act(async () => {
        fireEvent.paste(ed1.textbox, { clipboardData: { files, items: [] } });
      });
      const alert = await within(ed1.container).findByRole("alert");
      expect(alert.textContent).toContain("a.png");
      expect(alert.textContent).toContain("b.pdf");
    } finally {
      ed1.unmount();
    }

    // 2) b.pdf fails, then page scope changes before c.txt: alert names BOTH b.pdf and c.txt.
    let currentAccess: WikiUploadAccess = { kind: "channel", channelId: "chn_print", channelName: "Print" };
    const ed2 = await mountEditor({
      body: "Mixed:\n",
      access: currentAccess,
      onResolveAccess: async () => currentAccess,
      onUploadFile: async (req) => {
        if (req.fileName === "a.png") return fakeFileDetail("fil_m1", req.fileName, "image/png", "chn_print");
        if (req.fileName === "b.pdf") {
          currentAccess = { kind: "private", people: [{ id: "usr_ana", name: "Ana" }], agents: [] };
          throw new ApiError({ status: 500, code: "internal", message: "Storage error" });
        }
        throw new Error("c.txt should not be posted after scope change");
      },
    });
    try {
      const files = [
        new File(["png"], "a.png", { type: "image/png" }),
        new File(["pdf"], "b.pdf", { type: "application/pdf" }),
        new File(["txt"], "c.txt", { type: "text/plain" }),
      ];
      await act(async () => {
        fireEvent.drop(ed2.textbox, { dataTransfer: { files, types: ["Files"] } });
      });
      const alert = await within(ed2.container).findByRole("alert");
      expect(alert.textContent).toContain("b.pdf");
      expect(alert.textContent).toContain("c.txt");
      expect(ed2.markdown()).toContain("![a.png](/api/v1/workspaces/ws_1/files/fil_m1/blob?format=inline)");
    } finally {
      ed2.unmount();
    }
  });

  test("A1: revalidates cached access before upload; redirects to private dialog or aborts on check failure", async () => {
    const calls: WikiUploadRequest[] = [];
    let freshAccess: WikiUploadAccess = {
      kind: "private",
      people: [{ id: "usr_ana", name: "Ana" }],
      agents: [],
    };
    let failAccessCheck = false;

    const ed = await mountEditor({
      body: "Stale cache.\n",
      // Cached prop still says channel, but server switched the page to private!
      access: { kind: "channel", channelId: "chn_old", channelName: "Old" },
      onResolveAccess: async () => {
        if (failAccessCheck) throw new ApiError({ status: 403, code: "forbidden", message: "Forbidden" });
        return freshAccess;
      },
      onUploadFile: async (req) => {
        calls.push(req);
        return fakeFileDetail("fil_fresh", req.fileName, "image/png", req.channelId ?? null);
      },
    });
    try {
      const file = new File(["png"], "secret.png", { type: "image/png" });
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
      });

      // Must NOT silently upload to chn_old; must open private ConfirmDialog first!
      const dialog = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
      expect(calls).toHaveLength(0);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls).toHaveLength(0);

      // If access check fails, abort with zero uploads and show alert.
      failAccessCheck = true;
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
      });
      await within(ed.container).findByRole("alert");
      expect(calls).toHaveLength(0);

      // If server returns a new channelId, upload uses the fresh channelId.
      failAccessCheck = false;
      freshAccess = { kind: "channel", channelId: "chn_new", channelName: "New" };
      await act(async () => {
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]?.channelId).toBe("chn_new");
    } finally {
      ed.unmount();
    }
  });

  test("A2: stops remaining files in a multi-file batch when page access changes mid-batch", async () => {
    const calls: WikiUploadRequest[] = [];
    let serverAccess: WikiUploadAccess = { kind: "channel", channelId: "chn_print", channelName: "Print" };

    const ed = await mountEditor({
      body: "Multi.\n",
      access: serverAccess,
      onResolveAccess: async () => serverAccess,
      onUploadFile: async (req) => {
        calls.push(req);
        // Right after file 1 uploads, page becomes private on the server.
        serverAccess = { kind: "private", people: [{ id: "usr_ana", name: "Ana" }], agents: [] };
        return fakeFileDetail("fil_first", req.fileName, "image/png", req.channelId ?? null);
      },
    });
    try {
      const files = [
        new File(["png"], "first.png", { type: "image/png" }),
        new File(["pdf"], "second.pdf", { type: "application/pdf" }),
      ];
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files, types: ["Files"] } });
      });

      const alert = await within(ed.container).findByRole("alert");
      expect(alert.textContent).toContain("second.pdf");
      // Only file 1 was posted; file 2 was blocked before POSTing to the stale channel.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.fileName).toBe("first.png");
      expect(calls[0]?.channelId).toBe("chn_print");
      expect(ed.markdown()).toContain("![first.png]");
      expect(ed.markdown()).not.toContain("second.pdf");
    } finally {
      ed.unmount();
    }
  });

  test("A3: closes and discards private confirmation dialog if page access changes from private to channel", async () => {
    const calls: WikiUploadRequest[] = [];
    const ed = await mountEditor({
      body: "Private doc.\n",
      access: { kind: "private", people: [{ id: "usr_ana", name: "Ana" }], agents: [] },
      onUploadFile: async (req) => {
        calls.push(req);
        return fakeFileDetail("fil_no", req.fileName, "image/png", req.channelId ?? null);
      },
    });
    try {
      const file = new File(["png"], "note.png", { type: "image/png" });
      await act(async () => {
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [file], types: ["Files"] } });
      });
      await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });

      // Access changes from private -> channel while dialog is open.
      await ed.rerenderWith({
        access: { kind: "channel", channelId: "chn_print", channelName: "Print" },
      });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls).toHaveLength(0);
    } finally {
      ed.unmount();
    }
  });

  test("A4: synchronous revokeWrite blocks uploads and Yjs writes in the same turn before React re-renders", async () => {
    const calls: WikiUploadRequest[] = [];
    const doc = makeYDoc("Live text.\n");
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    const ed = await mountEditor({
      body: "Live text.\n",
      doc,
      editable: true,
      onUploadFile: async (req) => {
        calls.push(req);
        return fakeFileDetail("fil_raced", req.fileName, "image/png");
      },
    });
    try {
      const file = new File(["png"], "raced.png", { type: "image/png" });
      // Invoke revokeWrite() and fire paste/drop/change in the SAME synchronous turn (no rerender yet).
      await act(async () => {
        ed.ref.current?.revokeWrite();
        fireEvent.paste(ed.textbox, { clipboardData: { files: [file], items: [] } });
        fireEvent.drop(ed.textbox, { dataTransfer: { files: [file], types: ["Files"] } });
        fireEvent.change(within(ed.container).getByTestId("wiki-upload-image"), {
          target: { files: [file] },
        });
      });
      expect(calls).toHaveLength(0);
      expect(updates).toEqual([]);
      expect(ed.markdown()).toBe("Live text.\n");
    } finally {
      ed.unmount();
    }
  });

  test("A5: mounting progress/error on immediate paste after becoming editable never throws insertBefore", async () => {
    let resolveUpload: ((detail: FileDetail) => void) | null = null;
    const ed = await mountEditor({
      body: "Ready.\n",
      editable: false,
      onUploadFile: () =>
        new Promise<FileDetail>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    try {
      // Transition read-only -> editable and immediately paste a file so progress mounts beside BlockProvider.
      await ed.rerenderWith({ editable: true });
      await act(async () => {
        fireEvent.paste(ed.textbox, {
          clipboardData: { files: [new File(["png"], "fast.png", { type: "image/png" })], items: [] },
        });
      });

      const status = await within(ed.container).findByRole("status");
      expect(status.textContent).toContain("Uploading fast.png");
      // Upload bar is outside the Milkdown BlockProvider container (.wiki-editor).
      const milkdownContainer = ed.container.querySelector(".wiki-editor");
      expect(milkdownContainer?.contains(status)).toBe(false);

      await act(async () => {
        resolveUpload?.(fakeFileDetail("fil_a5", "fast.png", "image/png"));
        await Promise.resolve();
      });
      expect(ed.markdown()).toContain("![fast.png](/api/v1/workspaces/ws_1/files/fil_a5/blob?format=inline)");
    } finally {
      ed.unmount();
    }
  });
});
