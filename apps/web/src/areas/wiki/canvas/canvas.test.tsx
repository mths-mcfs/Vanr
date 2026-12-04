// Tests for JSON Canvas 1.0 (.canvas) parser, URL/path sanitization, color token mapping,
// viewer-scoped file resolution, coordinate preservation, and Drive attachment preview wiring.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import type { File as DriveFile, WikiAttachment, WikiPageSummary } from "@vanr/contract";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { buildCanvasGraph } from "./CanvasView.tsx";
import {
  type CanvasWorkspaceResources,
  canvasColorToTone,
  missingCanvasAttachmentFileIds,
  normalizeCanvasFilePath,
  parseCanvas,
  resolveCanvasFileNode,
  sanitizeCanvasUrl,
} from "./canvas-parse.ts";

const LABELS = {
  kindText: "Note",
  kindFile: "File",
  kindLink: "Link",
  kindGroup: "Group",
  fileUnavailable: "Unavailable file",
  fileUnavailableBody: "This file is missing or not accessible in this workspace.",
  openPage: "Open wiki page",
  openFile: "Open file",
  openLink: "Open link",
  linkBlocked: "Unsafe link blocked",
};

const sampleResources = (): CanvasWorkspaceResources => {
  const pages: WikiPageSummary[] = [
    {
      agentEdits: "direct",
      altTitles: ["Guide"],
      excerpt: "Workspace guide",
      folder: "Docs",
      locked: false,
      pinned: false,
      props: {},
      restricted: false,
      slug: "handbook",
      sourceType: null,
      tags: [],
      title: "Handbook",
      updatedAt: "2026-11-10T00:00:00Z",
      updatedBy: { id: "usr_ana", type: "person" },
      version: 1,
    },
  ];
  const attachments: WikiAttachment[] = [
    { path: "assets/diagram.png", fileId: "fil_allowed", contentType: "image/png" },
    // Present in attachments table, but NOT in viewer's accessible listFiles!
    { path: "private/secret-roadmap.pdf", fileId: "fil_restricted", contentType: "application/pdf" },
  ];
  const files: DriveFile[] = [
    {
      id: "fil_allowed",
      channelId: null,
      createdAt: "2026-11-10T00:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletable: true,
      kind: "file",
      threadId: null,
      title: "diagram.png",
      updatedAt: "2026-11-10T00:00:00Z",
      updatedBy: { id: "usr_ana", type: "person" },
      version: 1,
    },
  ];
  return { pages, attachments, files };
};

describe("canvas-parse: schema, URL sanitization, colors, and paths", () => {
  test("rejects malformed JSON and invalid schemas", () => {
    expect(parseCanvas("{not json")).toEqual({ ok: false, error: "invalid_json" });
    expect(
      parseCanvas(
        JSON.stringify({ nodes: [{ id: "1", type: "unknown", x: 0, y: 0, width: 100, height: 100 }] }),
      ),
    ).toEqual({
      ok: false,
      error: "invalid_schema",
    });
    expect(
      parseCanvas(
        JSON.stringify({
          nodes: [{ id: "1", type: "text", text: "hi", x: 0, y: 0, width: -10, height: 50 }],
        }),
      ),
    ).toEqual({
      ok: false,
      error: "invalid_schema",
    });
  });

  test("parses valid JSON Canvas 1.0, preserves node array order, and drops dangling edges", () => {
    const raw = JSON.stringify({
      nodes: [
        { id: "n1", type: "text", text: "# Note\nBody", x: 40, y: 80, width: 260, height: 140, color: "4" },
        { id: "g1", type: "group", label: "Cluster", x: 0, y: 0, width: 400, height: 300, color: "5" },
      ],
      edges: [
        { id: "e1", fromNode: "n1", fromSide: "right", toNode: "g1", toSide: "left", label: "inside" },
        { id: "e_dangling", fromNode: "n1", toNode: "missing_node" },
      ],
    });
    const parsed = parseCanvas(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.canvas.nodes.map((n) => n.id)).toEqual(["n1", "g1"]);
    expect(parsed.canvas.edges.map((e) => e.id)).toEqual(["e1"]);
  });

  test("sanitizeCanvasUrl allows only http/https and rejects javascript:, data:, and HTML", () => {
    expect(sanitizeCanvasUrl("https://jsoncanvas.org/spec/1.0/")).toBe("https://jsoncanvas.org/spec/1.0/");
    expect(sanitizeCanvasUrl("http://example.com/docs")).toBe("http://example.com/docs");
    for (const unsafe of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(document.cookie)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "https://example.com/<script>",
      "https://example.com/\nfoo",
      "/relative/path",
      "",
    ]) {
      expect(sanitizeCanvasUrl(unsafe)).toBeNull();
    }
  });

  test("canvasColorToTone maps presets and hex colors to semantic tokens without raw hex or decision", () => {
    expect(canvasColorToTone("1")).toBe("danger");
    expect(canvasColorToTone("2")).toBe("clay");
    expect(canvasColorToTone("3")).toBe("warning");
    expect(canvasColorToTone("4")).toBe("success");
    expect(canvasColorToTone("5")).toBe("teal");
    expect(canvasColorToTone("6")).toBe("violet");
    expect(canvasColorToTone("#ef4444")).toBe("danger");
    expect(canvasColorToTone("#22c55e")).toBe("success");
    expect(canvasColorToTone("#3b82f6")).toBe("info");
    expect(canvasColorToTone("#888888")).toBe("neutral");
    expect(canvasColorToTone("not-a-color")).toBe("neutral");
  });

  test("normalizeCanvasFilePath blocks traversal and absolute paths", () => {
    expect(normalizeCanvasFilePath("Docs/Handbook.md")).toBe("Docs/Handbook.md");
    expect(normalizeCanvasFilePath("../secret.md")).toBeNull();
    expect(normalizeCanvasFilePath("/etc/passwd")).toBeNull();
    expect(normalizeCanvasFilePath("C:\\secret.md")).toBeNull();
    expect(normalizeCanvasFilePath("bad\0name.md")).toBeNull();
  });

  test("resolveCanvasFileNode resolves accessible resources and hides missing/inaccessible ones", () => {
    const res = sampleResources();
    expect(resolveCanvasFileNode("Docs/Handbook.md", res)).toEqual({
      status: "wiki",
      slug: "handbook",
      title: "Handbook",
    });
    expect(resolveCanvasFileNode("assets/diagram.png", res)).toEqual({
      status: "file",
      fileId: "fil_allowed",
      title: "diagram.png",
    });
    // Attachment exists in metadata, but viewer lacks access in listFiles -> unavailable!
    expect(resolveCanvasFileNode("private/secret-roadmap.pdf", res)).toEqual({ status: "unavailable" });
    // Restricted or missing wiki note -> unavailable!
    expect(resolveCanvasFileNode("HR/Layoffs 2026.md", res)).toEqual({ status: "unavailable" });
  });

  test("folder-qualified Markdown refs require matching folder and never match unrelated root slugs", () => {
    const base = sampleResources().pages[0];
    if (base === undefined) throw new Error("expected sample page");
    const page = (folder: string, slug: string, title: string, altTitles: string[] = []) => ({
      ...base,
      folder,
      slug,
      title,
      altTitles,
    });
    const root = page("", "archive-quarterly-report", "Archive Quarterly Report");
    const nested = page("Archive", "quarterly-report", "Quarterly Report", ["Q4 Summary"]);
    const res = (...pages: WikiPageSummary[]) => ({ pages, attachments: [], files: [] });
    const rootRes = res(root);
    expect(resolveCanvasFileNode("Archive/Quarterly Report.md", rootRes)).toEqual({ status: "unavailable" });
    expect(resolveCanvasFileNode("Archive Quarterly Report.md", rootRes)).toEqual({
      status: "wiki",
      slug: root.slug,
      title: root.title,
    });
    const both = res(root, nested);
    const want = { status: "wiki", slug: nested.slug, title: nested.title } as const;
    expect(resolveCanvasFileNode("Archive/Quarterly Report.md", both)).toEqual(want);
    expect(resolveCanvasFileNode("Archive/Q4 Summary.md", both)).toEqual(want);
  });

  test("directory-qualified paths require a full-path match and unqualified basename fallback requires uniqueness", () => {
    const res = sampleResources();
    // Different directory with same basename MUST NOT fall back to assets/diagram.png!
    expect(resolveCanvasFileNode("other-folder/diagram.png", res)).toEqual({ status: "unavailable" });
    // Unqualified basename matches when unique.
    expect(resolveCanvasFileNode("diagram.png", res)).toEqual({
      status: "file",
      fileId: "fil_allowed",
      title: "diagram.png",
    });
    // Ambiguous unqualified basename across two accessible attachments -> unavailable!
    const withDup: CanvasWorkspaceResources = {
      ...res,
      attachments: [
        ...res.attachments,
        { path: "archive/diagram.png", fileId: "fil_dup", contentType: "image/png" },
      ],
      files: [
        ...res.files,
        {
          id: "fil_dup",
          channelId: null,
          createdAt: "2026-11-10T00:00:00Z",
          createdBy: { id: "usr_ana", type: "person" },
          deletable: true,
          kind: "file",
          threadId: null,
          title: "diagram.png",
          updatedAt: "2026-11-10T00:00:00Z",
          updatedBy: { id: "usr_ana", type: "person" },
          version: 1,
        },
      ],
    };
    expect(resolveCanvasFileNode("diagram.png", withDup)).toEqual({ status: "unavailable" });
    // Full path still disambiguates cleanly!
    expect(resolveCanvasFileNode("archive/diagram.png", withDup)).toEqual({
      status: "file",
      fileId: "fil_dup",
      title: "diagram.png",
    });
  });

  test("an exact inaccessible attachment blocks fallback to a same-basename public attachment or Drive file", () => {
    const res: CanvasWorkspaceResources = {
      pages: [],
      attachments: [
        { path: "report.pdf", fileId: "fil_secret_root", contentType: "application/pdf" },
        { path: "public/report.pdf", fileId: "fil_public_nested", contentType: "application/pdf" },
        { path: "public/only-nested.pdf", fileId: "fil_only_nested", contentType: "application/pdf" },
      ],
      files: [
        {
          id: "fil_public_nested",
          channelId: null,
          createdAt: "2026-11-10T00:00:00Z",
          createdBy: { id: "usr_ana", type: "person" },
          deletable: true,
          kind: "file",
          threadId: null,
          title: "report.pdf",
          updatedAt: "2026-11-10T00:00:00Z",
          updatedBy: { id: "usr_ana", type: "person" },
          version: 1,
        },
        {
          id: "fil_only_nested",
          channelId: null,
          createdAt: "2026-11-10T00:00:00Z",
          createdBy: { id: "usr_ana", type: "person" },
          deletable: true,
          kind: "file",
          threadId: null,
          title: "only-nested.pdf",
          updatedAt: "2026-11-10T00:00:00Z",
          updatedBy: { id: "usr_ana", type: "person" },
          version: 1,
        },
      ],
    };
    // Exact attachment `report.pdf` is inaccessible -> MUST return unavailable, never `public/report.pdf`!
    expect(resolveCanvasFileNode("report.pdf", res)).toEqual({ status: "unavailable" });
    // Explicit path to the accessible file still works.
    expect(resolveCanvasFileNode("public/report.pdf", res)).toEqual({
      status: "file",
      fileId: "fil_public_nested",
      title: "report.pdf",
    });
    // When no exact match exists, unique unqualified basename fallback still works.
    expect(resolveCanvasFileNode("only-nested.pdf", res)).toEqual({
      status: "file",
      fileId: "fil_only_nested",
      title: "only-nested.pdf",
    });
  });

  test("missingCanvasAttachmentFileIds finds referenced attachment IDs absent from listFiles", () => {
    const parsed = parseCanvas(
      JSON.stringify({
        nodes: [
          { id: "a", type: "file", file: "assets/diagram.png", x: 0, y: 0, width: 200, height: 100 },
          {
            id: "b",
            type: "file",
            file: "private/secret-roadmap.pdf",
            x: 250,
            y: 0,
            width: 200,
            height: 100,
          },
          { id: "c", type: "file", file: "wrong-dir/diagram.png", x: 500, y: 0, width: 200, height: 100 },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const res = sampleResources();
    expect(missingCanvasAttachmentFileIds(parsed.canvas, res.attachments, new Set(["fil_allowed"]))).toEqual([
      "fil_restricted",
    ]);
  });
});

describe("buildCanvasGraph: preserved layout & safe rendering", () => {
  test("preserves exact x/y/width/height, strips unsafe links, and never leaks restricted file titles", () => {
    const raw = JSON.stringify({
      nodes: [
        {
          id: "t1",
          type: "text",
          text: "# Architecture\nKeep layout",
          x: 110,
          y: 220,
          width: 280,
          height: 150,
          color: "#22c55e",
        },
        {
          id: "l_safe",
          type: "link",
          url: "https://jsoncanvas.org/spec/1.0/",
          x: 450,
          y: 220,
          width: 240,
          height: 120,
        },
        { id: "l_bad", type: "link", url: "javascript:alert(1)", x: 450, y: 380, width: 240, height: 120 },
        { id: "f_ok", type: "file", file: "Docs/Handbook.md", x: 110, y: 410, width: 240, height: 120 },
        {
          id: "f_secret",
          type: "file",
          file: "Confidential/Salary-Plan.md",
          x: 740,
          y: 220,
          width: 240,
          height: 120,
        },
      ],
      edges: [
        {
          id: "e1",
          fromNode: "t1",
          fromSide: "right",
          fromEnd: "arrow",
          toNode: "l_safe",
          toSide: "left",
          toEnd: "none",
          label: "spec",
          color: "4",
        },
        {
          id: "e2",
          fromNode: "t1",
          toNode: "f_ok",
        },
      ],
    });
    const parsed = parseCanvas(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const graph = buildCanvasGraph({
      canvas: parsed.canvas,
      resources: sampleResources(),
      labels: LABELS,
    });

    const e1 = graph.edges.find((e) => e.id === "e1");
    expect(e1?.fromEnd).toBe("arrow");
    expect(e1?.toEnd).toBe("none");
    const e2 = graph.edges.find((e) => e.id === "e2");
    expect(e2?.fromEnd).toBe("none");
    expect(e2?.toEnd).toBe("arrow");

    const t1 = graph.nodes.find((n) => n.id === "t1");
    expect(t1?.position).toEqual({ x: 110, y: 220 });
    expect(t1?.width).toBe(280);
    expect(t1?.height).toBe(150);
    expect(t1?.data.tone).toBe("success");

    const safeLink = graph.nodes.find((n) => n.id === "l_safe");
    expect(safeLink?.data.externalHref).toBe("https://jsoncanvas.org/spec/1.0/");

    const badLink = graph.nodes.find((n) => n.id === "l_bad");
    expect(badLink?.data.externalHref).toBeUndefined();
    expect(badLink?.data.title).toBe("Unsafe link blocked");

    const okFile = graph.nodes.find((n) => n.id === "f_ok");
    expect(okFile?.data.title).toBe("Handbook");

    const secretFile = graph.nodes.find((n) => n.id === "f_secret");
    expect(secretFile?.data.unavailable).toBe(true);
    expect(secretFile?.data.title).toBe("Unavailable file");
    expect(JSON.stringify(secretFile)).not.toContain("Salary-Plan");
    expect(JSON.stringify(secretFile)).not.toContain("Confidential");
  });

  test("derives zIndex from canvas.nodes array order including groups placed after cards", () => {
    const parsed = parseCanvas(
      JSON.stringify({
        nodes: [
          { id: "card_0", type: "text", text: "Under", x: 0, y: 0, width: 200, height: 100 },
          { id: "grp_1", type: "group", label: "Overlay Group", x: 10, y: 10, width: 240, height: 140 },
          { id: "card_2", type: "text", text: "Top", x: 20, y: 20, width: 200, height: 100 },
        ],
      }),
    );
    if (!parsed.ok) throw new Error("expected valid canvas");
    const graph = buildCanvasGraph({ canvas: parsed.canvas, resources: sampleResources(), labels: LABELS });
    expect(graph.nodes.map((n) => `${n.id}:${n.zIndex}`)).toEqual(["card_0:0", "grp_1:1", "card_2:2"]);
  });
});

describe("Drive attachment preview renders .canvas files with CanvasView", () => {
  test("opening a .canvas file in Drive preview renders the preserved-coordinate canvas viewer", async () => {
    const server = newServer();
    const canvasJson = JSON.stringify({
      nodes: [
        { id: "n1", type: "text", text: "System map", x: 50, y: 60, width: 220, height: 120 },
        { id: "n2", type: "file", file: "Missing/Private.md", x: 340, y: 60, width: 220, height: 120 },
      ],
      edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
    });
    server.files.files.push({
      id: "fil_canvas",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "architecture.canvas",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: "wiki import",
          content: {
            kind: "file",
            name: "architecture.canvas",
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
      path: "/workspace/workspace_birchwood/files?file=fil_canvas",
      signedInAs: "usr_ana",
      server,
    });

    await screen.findByRole("dialog", { name: "architecture.canvas" });
    expect(await screen.findByRole("region", { name: "Canvas preview: architecture.canvas" })).toBeDefined();
  });

  test("falls back to existing preview when a .canvas upload has no inline text", async () => {
    const server = newServer();
    server.files.files.push({
      id: "fil_canvas_pdf",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "huge.canvas",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: "upload",
          content: {
            kind: "file",
            name: "huge.canvas",
            size: 5_000_000,
            contentType: "application/pdf",
            detectedType: "application/pdf",
            text: null,
            hasPreview: true,
            hasThumb: false,
            extract: "none",
            extractError: null,
            totalPages: 0,
          },
        },
      ],
    });

    await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_canvas_pdf",
      signedInAs: "usr_ana",
      server,
    });

    await screen.findByRole("dialog", { name: "huge.canvas" });
    expect(server.calls.some((call) => call.method === "getFileBlob")).toBe(true);
  });

  test("ignores stale cached pages and files when a refetch fails after access loss", async () => {
    const server = newServer();
    const wikiPage = server.wiki.pages[0];
    expect(wikiPage).toBeDefined();
    const pageTitle = wikiPage?.title ?? "Handbook";
    const canvasJson = JSON.stringify({
      nodes: [
        { id: "n_page", type: "file", file: `${pageTitle}.md`, x: 40, y: 40, width: 220, height: 120 },
        { id: "n_file", type: "file", file: "field-notes.txt", x: 320, y: 40, width: 220, height: 120 },
      ],
      edges: [],
    });
    server.files.files.push({
      id: "fil_canvas_stale",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "stale-check.canvas",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: "wiki import",
          content: {
            kind: "file",
            name: "stale-check.canvas",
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

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_canvas_stale",
      signedInAs: "usr_ana",
      server,
    });

    const region = await screen.findByRole("region", { name: "Canvas preview: stale-check.canvas" });
    await waitFor(() => {
      expect(region.textContent).toContain(pageTitle);
      expect(region.textContent).toContain("field-notes.txt");
    });

    // Simulate access loss on refetch: both queries error while keeping stale cached data in TanStack Query.
    server.force("listWikiPages", { kind: "error", status: 403, code: "forbidden" }, 1 + QUERY_RETRIES);
    server.force("listFiles", { kind: "error", status: 403, code: "forbidden" }, 1 + QUERY_RETRIES);
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) =>
          query.queryKey.includes("listWikiPages") || query.queryKey.includes("listFiles"),
      });
    });

    await waitFor(() => {
      expect(region.textContent).not.toContain(pageTitle);
      expect(region.textContent).not.toContain("field-notes.txt");
      expect(region.textContent).toContain("Unavailable file");
    });
  });

  test("gates Drive title fallback when listWikiAttachments errors", async () => {
    const server = newServer();
    server.force("listWikiAttachments", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const canvasJson = JSON.stringify({
      nodes: [{ id: "n_file", type: "file", file: "field-notes.txt", x: 40, y: 40, width: 220, height: 120 }],
      edges: [],
    });
    server.files.files.push({
      id: "fil_canvas_att_err",
      workspaceId: "workspace_birchwood",
      channelId: null,
      threadId: null,
      title: "att-error.canvas",
      kind: "file",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deletedAt: null,
      versions: [
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00Z",
          author: { id: "usr_ana", type: "person" },
          note: "wiki import",
          content: {
            kind: "file",
            name: "att-error.canvas",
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

    const app = await renderApp({
      path: "/workspace/workspace_birchwood/files?file=fil_canvas_att_err",
      signedInAs: "usr_ana",
      server,
    });

    const region = await screen.findByRole("region", { name: "Canvas preview: att-error.canvas" });
    // Wait until listWikiAttachments has actually errored (after retries) AND listFiles has succeeded
    // with `field-notes.txt`, so the assertion genuinely proves the Drive title fallback was gated.
    await waitFor(() => {
      const attQueries = app.runtime.queryClient
        .getQueryCache()
        .findAll({ predicate: (q) => q.queryKey.includes("listWikiAttachments") });
      const fileQueries = app.runtime.queryClient
        .getQueryCache()
        .findAll({ predicate: (q) => q.queryKey.includes("listFiles") });
      expect(attQueries.some((q) => q.state.status === "error")).toBe(true);
      const filesData = fileQueries.find((q) => q.state.status === "success")?.state.data as
        | DriveFile[]
        | undefined;
      expect(filesData?.some((f) => f.title === "field-notes.txt")).toBe(true);
    });
    await waitFor(() => {
      expect(region.textContent).toContain("Unavailable file");
      expect(region.textContent).not.toContain("field-notes.txt");
    });
  });
});
