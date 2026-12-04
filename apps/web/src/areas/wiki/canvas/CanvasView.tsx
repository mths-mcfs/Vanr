// Read-only Obsidian JSON Canvas 1.0 (.canvas) viewer rendered inside Drive attachment previews.
// Preserves exact saved x/y/width/height coordinates, sanitizes links to http(s): only, resolves
// file nodes strictly under viewer-accessible workspace resources, and renders missing/inaccessible
// files with a neutral placeholder that never leaks restricted titles.
import { useQueries } from "@tanstack/react-query";
import { queryKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { File as DriveFile, WikiAttachment, WikiPageSummary } from "@vanr/contract";
import { Callout } from "@vanr/ui";
import { useMemo } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { GraphCanvas, type GraphEdgeInput, type GraphNodeInput } from "../../work/GraphCanvas.tsx";
import {
  type CanvasDocument,
  type CanvasWorkspaceResources,
  canvasColorToTone,
  missingCanvasAttachmentFileIds,
  parseCanvas,
  resolveCanvasFileNode,
  sanitizeCanvasUrl,
} from "./canvas-parse.ts";

export interface CanvasGraphLabels {
  kindText: string;
  kindFile: string;
  kindLink: string;
  kindGroup: string;
  fileUnavailable: string;
  fileUnavailableBody: string;
  openPage: string;
  openFile: string;
  openLink: string;
  linkBlocked: string;
}

/** Pure builder from validated JSON Canvas 1.0 to preserved-coordinate GraphCanvas inputs. */
export function buildCanvasGraph(input: {
  canvas: CanvasDocument;
  resources: CanvasWorkspaceResources;
  labels: CanvasGraphLabels;
  onOpenPage?: (slug: string) => void;
  onOpenFile?: (fileId: string) => void;
}): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
  const { canvas, resources, labels, onOpenPage, onOpenFile } = input;

  const nodes: GraphNodeInput[] = canvas.nodes.map((node, index): GraphNodeInput => {
    const tone = canvasColorToTone(node.color);
    const position = { x: node.x, y: node.y };
    const size = { width: node.width, height: node.height };
    const zIndex = index;

    if (node.type === "group") {
      return {
        id: node.id,
        position,
        ...size,
        zIndex,
        data: {
          eyebrow: labels.kindGroup,
          title: node.label ?? "",
          tone,
          isGroup: true,
          awaitingDecision: false,
        },
      };
    }

    if (node.type === "text") {
      const lines = node.text.split("\n");
      const firstLine = (lines[0] ?? "").replace(/^#+\s*/, "").trim();
      const rest = lines.slice(1).join("\n").trim();
      return {
        id: node.id,
        position,
        ...size,
        zIndex,
        data: {
          eyebrow: labels.kindText,
          title: firstLine !== "" ? firstLine : labels.kindText,
          ...(rest !== "" && { body: rest }),
          tone,
          awaitingDecision: false,
        },
      };
    }

    if (node.type === "link") {
      const safeUrl = sanitizeCanvasUrl(node.url);
      if (safeUrl === null) {
        return {
          id: node.id,
          position,
          ...size,
          zIndex,
          data: {
            eyebrow: labels.kindLink,
            title: labels.linkBlocked,
            tone: "neutral",
            unavailable: true,
            awaitingDecision: false,
          },
        };
      }
      const host = new URL(safeUrl).hostname;
      return {
        id: node.id,
        position,
        ...size,
        zIndex,
        data: {
          eyebrow: labels.kindLink,
          title: host,
          subtitle: safeUrl,
          externalHref: safeUrl,
          externalLabel: labels.openLink,
          tone,
          awaitingDecision: false,
        },
      };
    }

    const resolved = resolveCanvasFileNode(node.file, resources);
    if (resolved.status === "wiki") {
      return {
        id: node.id,
        position,
        ...size,
        zIndex,
        data: {
          eyebrow: labels.kindFile,
          title: resolved.title,
          ...(node.subpath !== undefined && node.subpath !== "" && { subtitle: node.subpath }),
          tone,
          awaitingDecision: false,
          ...(onOpenPage !== undefined && {
            action: { label: labels.openPage, onActivate: () => onOpenPage(resolved.slug) },
          }),
        },
      };
    }
    if (resolved.status === "file") {
      return {
        id: node.id,
        position,
        ...size,
        zIndex,
        data: {
          eyebrow: labels.kindFile,
          title: resolved.title,
          tone,
          awaitingDecision: false,
          ...(onOpenFile !== undefined && {
            action: { label: labels.openFile, onActivate: () => onOpenFile(resolved.fileId) },
          }),
        },
      };
    }
    // Neutral unavailable placeholder: never leaks restricted titles or paths.
    return {
      id: node.id,
      position,
      ...size,
      zIndex,
      data: {
        eyebrow: labels.kindFile,
        title: labels.fileUnavailable,
        subtitle: labels.fileUnavailableBody,
        tone: "neutral",
        unavailable: true,
        awaitingDecision: false,
      },
    };
  });

  const edges: GraphEdgeInput[] = canvas.edges.map((edge) => ({
    id: edge.id,
    source: edge.fromNode,
    target: edge.toNode,
    ...(edge.fromSide !== undefined && { sourceSide: edge.fromSide }),
    ...(edge.toSide !== undefined && { targetSide: edge.toSide }),
    fromEnd: edge.fromEnd ?? "none",
    toEnd: edge.toEnd ?? "arrow",
    ...(edge.label !== undefined && edge.label !== "" && { label: edge.label }),
    tone: canvasColorToTone(edge.color),
  }));

  return { nodes, edges };
}

const EMPTY_PAGES: readonly WikiPageSummary[] = [];
const EMPTY_ATTACHMENTS: readonly WikiAttachment[] = [];
const EMPTY_FILES: readonly DriveFile[] = [];

export default function CanvasView({
  workspaceId,
  raw,
  title,
}: {
  workspaceId: string;
  raw: string;
  title: string;
}) {
  const t = useMessages("work");
  const go = useGo();
  const client = useVanrClient();
  const parsed = useMemo(() => parseCanvas(raw), [raw]);

  const pages = useApiQuery("listWikiPages", { workspaceId }, { enabled: parsed.ok });
  const attachments = useApiQuery("listWikiAttachments", { workspaceId }, { enabled: parsed.ok });
  const files = useApiQuery("listFiles", { workspaceId }, { enabled: parsed.ok });

  // Ignore cached data whenever a query errors so a viewer who lost access never sees stale titles.
  // Also gate Drive title fallback when `listWikiAttachments` errors so an inaccessible exact
  // attachment cannot fall back to an unrelated Drive file sharing the same title.
  const accessiblePages = pages.isError ? EMPTY_PAGES : (pages.data ?? EMPTY_PAGES);
  const liveAttachments = attachments.isError ? EMPTY_ATTACHMENTS : (attachments.data ?? EMPTY_ATTACHMENTS);
  const listedFiles = files.isError || attachments.isError ? EMPTY_FILES : (files.data ?? EMPTY_FILES);

  // When listFiles (capped at 500 items) omits an attachment referenced by this canvas, verify
  // viewer access per referenced fileId via authorized getFile (403/404 stays unavailable).
  const missingIds = useMemo(() => {
    if (
      !parsed.ok ||
      files.isError ||
      attachments.isError ||
      files.data === undefined ||
      attachments.data === undefined
    ) {
      return [];
    }
    const knownIds = new Set(files.data.map((file) => file.id));
    return missingCanvasAttachmentFileIds(parsed.canvas, attachments.data, knownIds);
  }, [parsed, files.isError, files.data, attachments.isError, attachments.data]);

  const extraFiles = useQueries({
    queries: missingIds.map((fileId) => ({
      queryKey: queryKey(client, "getFile", { workspaceId, fileId }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.api.getFile({ workspaceId, fileId }, { signal }),
      retry: false,
      staleTime: 60_000,
    })),
    combine: (results) =>
      results.flatMap((result) => (!result.isError && result.data !== undefined ? [result.data] : [])),
  });

  const resolvedFiles = useMemo(() => {
    const merged: DriveFile[] = [...listedFiles];
    const seen = new Set(merged.map((file) => file.id));
    for (const file of extraFiles) {
      if (!seen.has(file.id)) {
        seen.add(file.id);
        merged.push(file);
      }
    }
    return merged;
  }, [listedFiles, extraFiles]);

  const graph = useMemo(() => {
    if (!parsed.ok) return null;
    return buildCanvasGraph({
      canvas: parsed.canvas,
      resources: {
        pages: accessiblePages,
        attachments: liveAttachments,
        files: resolvedFiles,
      },
      labels: {
        kindText: t("canvas.kind.text"),
        kindFile: t("canvas.kind.file"),
        kindLink: t("canvas.kind.link"),
        kindGroup: t("canvas.kind.group"),
        fileUnavailable: t("canvas.file.unavailable"),
        fileUnavailableBody: t("canvas.file.unavailableBody"),
        openPage: t("canvas.file.openPage"),
        openFile: t("canvas.file.openFile"),
        openLink: t("graph.openLink"),
        linkBlocked: t("canvas.link.blocked"),
      },
      onOpenPage: (slug) => void go("wikiPage", { workspaceId, pageId: slug }),
      onOpenFile: (fileId) => void go("files", { workspaceId }, { search: { file: fileId } }),
    });
  }, [parsed, accessiblePages, liveAttachments, resolvedFiles, t, go, workspaceId]);

  if (!parsed.ok || graph === null) {
    return (
      <div className="files__stack">
        <Callout tone="warning" title={t("canvas.invalid.title")}>
          {t("canvas.invalid.body")}
        </Callout>
        <details className="work-canvas-raw">
          <summary>{t("canvas.rawToggle")}</summary>
          <pre className="files__text">{raw}</pre>
        </details>
      </div>
    );
  }

  return (
    <GraphCanvas
      className="work-graph--canvas"
      ariaLabel={title !== "" ? `${t("canvas.label")}: ${title}` : t("canvas.label")}
      nodes={graph.nodes}
      edges={graph.edges}
      layout="preserved"
    />
  );
}
