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
});
