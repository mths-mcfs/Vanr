// A wiki page: the document itself in a reading column, its title as the first line. Reading is the default;
// "Edit" (`?mode=edit`) makes the same live document writable. Editing changes the page's shared draft, kept
// in sync with everyone on the page and saved by the server on its own; "Publish" makes it a version. A change
// an agent proposes stands by its passage in the text, to accept or reject there, and a passage selected
// offers a comment by it. The bar above says where the page is, who is here and where the draft stands.
// Everything else about the page (its facts, where it stands as knowledge, its properties, comments,
// watched premises, links, history and who reads it) is one drawer opened from the "more" menu (About.tsx).
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { type KeyPrefix, prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import { can, type WikiAnchor, type WikiMentionRef, type WikiPropDef } from "@vanr/contract";
import { PRODUCT } from "@vanr/product";
import {
  AgentSigil,
  Avatar,
  Button,
  Callout,
  ConfirmDialog,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Screen,
  useToast,
} from "@vanr/ui";
import {
  BadgeCheck,
  BookTemplate,
  Check,
  EyeOff,
  History,
  Info,
  Lock,
  LockOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Star,
  Trash2,
  Undo2,
  UserRoundCheck,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { useGo, useGoToAddress, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { href } from "../../../routes.ts";
import type { CommentHighlights } from "../editor/comments-plugin.ts";
import { Editor, type EditorHandle, type EditorSource, type Picked } from "../editor/Editor.tsx";
import type { ResolvedLink } from "../editor/plugins.ts";
import type { ProvenanceOverlay } from "../editor/provenance.ts";
import { createWikiFileUploader, type WikiUploadAccess } from "../editor/upload.ts";
import {
  consumeNewlyCreated,
  linkResolver,
  REFRESH_MS,
  TITLE_MAX,
  useActorName,
  useRole,
  useWikiRefresh,
} from "../shared.tsx";
import { WhiteboardDialog } from "../whiteboard/WhiteboardDialog.tsx";
import { ABOUT_VIEWS, AboutDrawer, AboutMain, type AboutView } from "./About.tsx";
import { AccessView, accessSummary } from "./Access.tsx";
import {
  Annotations,
  anchorFor,
  inPublished,
  ProposedChangeCard,
  useProposed,
  useReview,
} from "./Annotations.tsx";
import { BacklinksFooter } from "./BacklinksFooter.tsx";
import { type LiveEvent, settle, useLive } from "./collab.ts";
import { EmptyTemplates } from "./EmptyTemplates.tsx";
import {
  docKindOf,
  docStatusOf,
  GovernanceBar,
  hasActiveOfficial,
  isInReview,
  officialVersionOf,
  useGoverns,
  waitsForDraft,
} from "./Governance.tsx";
import { HistoryView } from "./History.tsx";
import { Links } from "./Links.tsx";
import { PageBreadcrumbs, PageCover, PageHeader } from "./PageHeader.tsx";
import { PageStatusStrip } from "./PageStatusStrip.tsx";
import {
  extractTocHeadingsFromMarkdown,
  PageToc,
  sameTocHeadings,
  TOC_MIN_HEADINGS,
  type TocHeading,
} from "./PageToc.tsx";
import { PageVersionChangedError, PromotionView } from "./Promotion.tsx";
import { type MetaWrite, PropsBar } from "./Props.tsx";
import { Watchers } from "./Watchers.tsx";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
/** A target with a file extension other than Markdown names an attachment. */
const ATTACHMENT = /\.[a-z0-9]{2,12}$/i;
/**
 * `?at=Heading`: the heading a link to this page points at, scrolled to once the editor is ready.
 * `?mode=edit`: the page is being edited. `?about=`: the drawer is open, on this view.
 */
const PageAddress = z.object({
  at: z.string().max(400).optional(),
  mode: z.enum(["edit"]).optional(),
  about: z.enum(ABOUT_VIEWS).optional(),
  version: z.coerce.number().int().min(1).optional(),
});
type Address = z.infer<typeof PageAddress>;
const NO_ANCHOR: z.infer<typeof PageAddress> = {};

export function WikiPageScreen() {
  const { workspaceId, pageId } = useRouteParams("wikiPage");
  // Each address is its own page: its own live document and its own state.
  return <PageView key={`${workspaceId}/${pageId}`} workspaceId={workspaceId} slug={pageId} />;
}

const PAGE_WIDTH_KEY = `${PRODUCT.storagePrefix}wiki.pageWidth`;

function readWidePreference(): boolean {
  try {
    return window.localStorage.getItem(PAGE_WIDTH_KEY) === "wide";
  } catch {
    return false;
  }
}

/** The writes to the page's fields: queued one after another, never dropped as duplicates. */
const QUEUED: ReadonlySet<string> = new Set(["meta", "move", "rename"]);

type Busy =
  | null
  | "publish"
  | "discard"
  | "rename"
  | "meta"
  | "move"
  | "pin"
  | "lock"
  | "delete"
  | "favorite"
  | "template";

function PageView({ workspaceId, slug }: { workspaceId: string; slug: string }) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const when = useRelativeTime();
  const name = useActorName(workspaceId);
  const go = useGo();
  const goToAddress = useGoToAddress();
  const toast = useToast();
  const { api } = useVanrClient();
  const uploadInlineFile = useMemo(() => createWikiFileUploader(api), [api]);
  const resolveUploadAccess = useCallback(
    async (signal?: AbortSignal): Promise<WikiUploadAccess> => {
      const fresh = await api.getWikiPage(
        { workspaceId, pageId: slug },
        signal !== undefined ? { signal } : undefined,
      );
      if (!fresh.editable) throw new Error("upload.readOnly");
      return fresh.access;
    },
    [api, slug, workspaceId],
  );
  const { role, userId } = useRole(workspaceId);
  const refresh = useWikiRefresh(workspaceId);
  const page = useApiQuery("getWikiPage", { workspaceId, pageId: slug }, { refetchOnMount: "always" });
  const tree = useApiQuery("listWikiPages", { workspaceId }, { refetchInterval: REFRESH_MS });
  const schema = useApiQuery("listWikiProps", { workspaceId });
  const attachments = useApiQuery("listWikiAttachments", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  const [conflict, setConflict] = useState<number | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  // The actions on their way, each on its own: one ending never clears another's progress.
  const [busy, setBusy] = useState<ReadonlySet<Exclude<Busy, null>>>(new Set());
  const [title, setTitle] = useState<string | null>(null);
  const [openWhiteboardId, setOpenWhiteboardId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmingDirectEdits, setConfirmingDirectEdits] = useState(false);
  // Who reads the page is being saved: restricting moves it to a new address and closes this live document.
  const [restricting, setRestricting] = useState(false);
  const restrictingNow = useRef(false);
  restrictingNow.current = restricting;
  // Restricted by this person, the page is on its way to its new address: the old one answering
  // "not found" meanwhile is expected, not a loss.
  const [moving, setMoving] = useState(false);
  const [anchor, setAnchor] = useState<WikiAnchor | null>(null);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [commentFocusSeq, setCommentFocusSeq] = useState(0);
  const [liveHeadings, setLiveHeadings] = useState<TocHeading[] | null>(null);
  const [editorReadyCount, setEditorReadyCount] = useState(0);
  const [showProvenance, setShowProvenance] = useState(false);
  const [syncedDirty, setSyncedDirty] = useState(false);
  const [liveEditorReady, setLiveEditorReady] = useState(false);
  const [wide, setWide] = useState<boolean>(readWidePreference);
  const editor = useRef<EditorHandle>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const autoFocusedRef = useRef(false);
  const pendingStarterRef = useRef<string | null>(null);
  const liveEditorReadyRef = useRef(false);
  const liveSyncedRef = useRef(false);
  const editableRef = useRef(false);
  const editorEditableRef = useRef(false);
  const canApplyTemplateRef = useRef(false);
  const renameInFlightRef = useRef<Promise<number | "failed"> | null>(null);
  const ownVersionRef = useRef(0);
  const pending = useRef(new Set<Exclude<Busy, null>>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const mayWrite = useRef(true);
  const unpublishedNow = useRef(false);
  const address = useSearch(PageAddress, NO_ANCHOR);
  const { at, about } = address;
  const editing = address.mode === "edit";
  const addressNow = useRef(address);
  addressNow.current = address;
  /** Changes the page's address: the drawer's view, or reading and editing. */
  const goTo = useCallback(
    (change: Partial<Address>) => {
      const next: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries({ ...addressNow.current, ...change }))
        if (value !== undefined) next[key] = String(value);
      void go("wikiPage", { workspaceId, pageId: slug }, { search: next });
    },
    [go, slug, workspaceId],
  );
  const openAbout = useCallback(
    (view: AboutView | undefined, version?: number) =>
      goTo({ about: view, version: view === "history" ? version : undefined }),
    [goTo],
  );
  const openOfficialVersion = useCallback((version: number) => openAbout("history", version), [openAbout]);
  const setMode = (mode: Address["mode"]) => goTo({ mode });
  const sheet = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const panelOpenerRef = useRef<HTMLElement | null>(null);
  const menuOpenedPanelRef = useRef(false);
  const [panelFocusRequest, setPanelFocusRequest] = useState(0);
  const [overlayPanel, setOverlayPanel] = useState(false);
  const [narrowForToc, setNarrowForToc] = useState(false);
  const openAboutFrom = useCallback(
    (nextView: AboutView, opener: HTMLElement | null) => {
      if (opener !== null) panelOpenerRef.current = opener;
      setPanelFocusRequest((n) => n + 1);
      openAbout(nextView);
    },
    [openAbout],
  );
  /** The `?at=` heading the live editor reached: a new one in the address is sought again. */
  const reachedAnchor = useRef<string | null>(null);
  // Not found or not readable any more (a restriction, a trash): what was read of it before leaves the
  // screen and the cache, so no title, text, comment or button of it stays for who lost it.
  // Once lost, it stays lost until the server gives the page again: a later failed read (a dropped
  // connection, a 500) is no reason to show what was read before.
  const lostSince = useRef<number | null>(null);
  if (
    !restricting &&
    !moving &&
    page.isError &&
    isApiError(page.error) &&
    (page.error.status === 404 || page.error.status === 403)
  )
    lostSince.current ??= page.errorUpdatedAt;
  if (lostSince.current !== null && page.dataUpdatedAt > lostSince.current) lostSince.current = null;
  const gone = lostSince.current !== null && !restricting && !moving;
  const p = gone ? undefined : page.data;
  const queries = useQueryClient();
  const client = useVanrClient();
  useEffect(() => {
    if (!gone) return;
    for (const method of ["getWikiPageAnnotations", "getWikiPagePanel", "getWikiPageProvenance"] as const)
      queries.removeQueries({
        queryKey: prefixKey(client, { method, args: { workspaceId, pageId: slug } } as KeyPrefix),
      });
  }, [client, gone, queries, slug, workspaceId]);
  // The page's own read goes when this view does, so coming back never shows it again first.
  const goneNow = useRef(gone);
  goneNow.current = gone;
  useEffect(
    () => () => {
      if (goneNow.current)
        queries.removeQueries({
          queryKey: prefixKey(client, {
            method: "getWikiPage",
            args: { workspaceId, pageId: slug },
          } as KeyPrefix),
        });
    },
    [client, queries, slug, workspaceId],
  );
  useDocumentTitle(p?.title ?? t("index.title"));

  const invalidateAnnotations = useCallback(async () => {
    const queryKey = prefixKey(client, {
      method: "getWikiPageAnnotations",
      args: { workspaceId, pageId: slug },
    } as KeyPrefix);
    const pendingInitial = queries
      .getQueryCache()
      .findAll({ queryKey })
      .filter((q) => q.state.fetchStatus === "fetching" && (q.state.data === undefined || !q.isActive()));
    if (pendingInitial.length > 0) {
      await Promise.all(
        pendingInitial.map((q) =>
          queries.cancelQueries({ queryKey: q.queryKey, exact: true }, { revert: true }),
        ),
      );
    }
    await queries.invalidateQueries({ queryKey });
  }, [client, queries, slug, workspaceId]);

  const hasPage = p !== undefined;
  useEffect(() => {
    if (!hasPage) return;
    const el = pageRef.current;
    if (el === null) return;
    const media = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 1199px)") : null;
    const update = (width: number) => {
      const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const rem = Number.isFinite(rootPx) && rootPx > 0 ? rootPx : 16;
      if (width > 0) {
        setOverlayPanel(width < rem * 40);
        setNarrowForToc(width < rem * 60 || media?.matches === true);
      } else if (typeof window.matchMedia === "function") {
        setOverlayPanel(window.matchMedia("(max-width: 39.999rem)").matches);
        setNarrowForToc(media?.matches === true);
      }
    };
    const onMediaChange = () => update(el.clientWidth);
    update(el.clientWidth);
    media?.addEventListener?.("change", onMediaChange);
    if (typeof ResizeObserver === "undefined") {
      return () => media?.removeEventListener?.("change", onMediaChange);
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth;
      update(width);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", onMediaChange);
    };
  }, [hasPage]);

  const onEvent = useCallback(
    (event: LiveEvent) => {
      if (event.type === "annotations_changed" || event.type === "synced") {
        void invalidateAnnotations();
        return;
      }
      if (event.type === "conflict") setConflict(event.version);
      else if (event.type === "published" || event.type === "discarded") {
        setConflict(null);
        setSyncedDirty(false);
      }
      if (event.type === "rights") {
        // A1/A4: revoke editability and uploads synchronously in the same tick as 4409/4403 before React flushes effects.
        mayWrite.current = false;
        editableRef.current = false;
        editorEditableRef.current = false;
        editor.current?.lockEditing();
        setConflict(null);
        setDeleting(false);
        setConfirmingDirectEdits(false);
        // Who reads the page is the creator's or an admin's: a lock or a lost read takes it away. The
        // close this person's own restriction causes leaves their save to finish.
        if (!restrictingNow.current && addressNow.current.about === "access") openAbout("page");
      }
      if (event.type === "publish_failed" || event.type === "draft_save_failed")
        setFailure(
          new Error(t(event.type === "publish_failed" ? "draft.publishFailed" : "draft.saveFailed")),
        );
      void refresh();
    },
    [invalidateAnnotations, openAbout, refresh, t],
  );
  const live = useLive(workspaceId, slug, p !== undefined, onEvent);

  const review = useReview(
    { workspaceId, pageId: slug, enabled: p !== undefined },
    ({ page: saved, applied, rejected, stale }) => {
      // Only a change that landed made a version; a stale one is said not to have.
      if (applied > 0)
        toast.push({ tone: "success", title: t("proposals.decided", { version: saved.version }) });
      if (stale > 0) toast.push({ tone: "warning", title: t("proposals.staleCount", { count: stale }) });
      if (applied === 0 && stale === 0 && rejected > 0)
        toast.push({ tone: "info", title: t("proposals.rejected", { count: rejected }) });
      void refresh();
    },
  );
  const proposed = useProposed(review, p?.body ?? "");
  const reviewComments = review.notes.data?.comments;
  const publishedBody = p?.body ?? "";
  const activeCommentInView = about === "notes" ? selectedCommentId : null;
  const commentHighlights = useMemo<CommentHighlights>(
    () => ({
      body: publishedBody,
      comments: reviewComments ?? [],
      activeId: activeCommentInView,
    }),
    [activeCommentInView, publishedBody, reviewComments],
  );
  const fallbackHeadings = useMemo(() => extractTocHeadingsFromMarkdown(publishedBody), [publishedBody]);
  const fallbackHeadingsRef = useRef(fallbackHeadings);
  fallbackHeadingsRef.current = fallbackHeadings;
  const tocHeadings = liveHeadings ?? fallbackHeadings;
  const handleHeadingsChange = useCallback((next: TocHeading[]) => {
    setLiveHeadings((current) => {
      if (current === null && sameTocHeadings(fallbackHeadingsRef.current, next)) return null;
      if (current !== null && sameTocHeadings(current, next)) return current;
      return next;
    });
  }, []);
  const handleSelectInlineComment = useCallback(
    (annotationId: string) => {
      setSelectedCommentId(annotationId);
      setCommentFocusSeq((n) => n + 1);
      if (addressNow.current.about !== "notes") openAbout("notes");
    },
    [openAbout],
  );
  const overlayPanelRef = useRef(overlayPanel);
  overlayPanelRef.current = overlayPanel;
  const pendingScrollCommentRef = useRef<string | null>(null);
  const handleSelectPanelComment = useCallback(
    (commentId: string) => {
      setSelectedCommentId(commentId);
      if (overlayPanelRef.current) {
        pendingScrollCommentRef.current = commentId;
        openAbout(undefined);
        return;
      }
      editor.current?.scrollToComment(commentId);
    },
    [openAbout],
  );
  useEffect(() => {
    if (about !== "notes") setSelectedCommentId(null);
    if (about === undefined && pendingScrollCommentRef.current !== null) {
      const targetId = pendingScrollCommentRef.current;
      pendingScrollCommentRef.current = null;
      editor.current?.scrollToComment(targetId);
    }
  }, [about]);
  const provenanceQuery = useApiQuery(
    "getWikiPageProvenance",
    { workspaceId, pageId: slug },
    { enabled: p !== undefined && showProvenance },
  );
  const provenanceData = showProvenance && !provenanceQuery.isError ? provenanceQuery.data : undefined;
  const provenanceOverlay = useMemo<ProvenanceOverlay | null>(() => {
    if (!showProvenance || provenanceData === undefined) return null;
    const humanLabel = t("provenance.human");
    const agentLabel = t("provenance.agent");
    return {
      blocks: provenanceData.blocks,
      humanLabel,
      agentLabel,
      titleFor: (block) => {
        const who = name(block.author);
        const kind = block.authorKind === "agent" ? agentLabel : humanLabel;
        return block.source === "live" || block.version === null
          ? t("provenance.blockLive", { kind, who, when: when(block.updatedAt) })
          : t("provenance.blockVersion", {
              kind,
              who,
              version: block.version,
              when: when(block.updatedAt),
            });
      },
    };
  }, [showProvenance, provenanceData, name, t, when]);
  const provenanceCounts = useMemo(() => {
    if (provenanceData === undefined) return null;
    let human = 0;
    let agent = 0;
    for (const block of provenanceData.blocks) {
      if (block.authorKind === "agent") agent++;
      else human++;
    }
    return { human, agent };
  }, [provenanceData]);

  const governs = useGoverns(workspaceId, p?.sectorId ?? null, role, userId);
  const pages = tree.data ?? [];
  const resolveSlug = useMemo(() => linkResolver(pages), [pages]);
  const resolve = useCallback(
    (target: string): ResolvedLink => {
      const clean = target.trim();
      if (ATTACHMENT.test(clean) && !/\.md$/i.test(clean)) {
        const wanted = clean.toLowerCase();
        const hit = (attachments.data ?? []).find(
          (file) => file.path.toLowerCase() === wanted || file.path.toLowerCase().endsWith(`/${wanted}`),
        );
        if (hit !== undefined)
          return {
            kind: "file",
            fileId: hit.fileId,
            name: hit.path.split("/").pop() ?? hit.path,
            image: (hit.contentType ?? "").startsWith("image/") || IMAGE.test(hit.path),
          };
      }
      // `[[#Heading]]` points inside this page.
      const found = clean === "" ? slug : resolveSlug(clean);
      return found === null ? { kind: "missing" } : { kind: "page", slug: found };
    },
    [attachments.data, resolveSlug, slug],
  );
  const create = useCallback(
    (target: string) => void go("wiki", { workspaceId }, { search: { new: target } }),
    [go, workspaceId],
  );
  const searchMentions = useCallback(
    async (q: string) => {
      const result = await api.searchWikiMentions({ workspaceId, query: { q, limit: 20 } });
      return result.items;
    },
    [api, workspaceId],
  );
  const resolveMentions = useCallback(
    async (refs: readonly WikiMentionRef[]) => {
      const result = await api.resolveWikiMentions({ workspaceId, body: { refs: [...refs] } });
      return result.mentions;
    },
    [api, workspaceId],
  );
  const createSubpage = useCallback(
    async (subpageTitle: string): Promise<{ slug: string; title: string } | null> => {
      const current = page.data;
      const parentId = current?.id?.trim() ?? "";
      // A5 & A1: require a verified parent id and active write access; never create an open root page.
      if (current === undefined || parentId === "" || !mayWrite.current || !editorEditableRef.current) {
        return null;
      }
      try {
        const created = await api.createWikiPage({
          workspaceId,
          body: {
            title: subpageTitle,
            parentId,
            inheritParentAccess: true,
            ...(current.folder !== "" && { folder: current.folder }),
          },
        });
        void refresh();
        return { slug: created.slug, title: created.title };
      } catch (error) {
        setFailure(error);
        return null;
      }
    },
    [api, page.data, refresh, workspaceId],
  );
  const canEditNow = useCallback(() => mayWrite.current && editorEditableRef.current, []);
  const hooks = useMemo(
    () => ({
      resolve,
      create,
      open: (to: string, anchor: string | null) => {
        // A heading of this page is a scroll; of another page, it waits for that page's editor.
        if (to === slug && anchor !== null && editor.current?.scrollToHeading(anchor) === true) return;
        void go("wikiPage", { workspaceId, pageId: to }, anchor === null ? {} : { search: { at: anchor } });
      },
      openFile: (fileId: string) => {
        const attachment = (attachments.data ?? []).find((file) => file.fileId === fileId);
        if (attachment !== undefined && /\.excalidraw$/i.test(attachment.path)) {
          setOpenWhiteboardId(fileId);
          return;
        }
        void go("files", { workspaceId }, { search: { file: fileId } });
      },
      imageUrl: async (fileId: string) => {
        const download = await api.getFileBlob({ workspaceId, fileId, query: {} });
        return URL.createObjectURL(await download.blob());
      },
      href: (resolved: ResolvedLink, target: string, anchor: string | null) =>
        resolved.kind === "page"
          ? href(
              "wikiPage",
              { workspaceId, pageId: resolved.slug },
              anchor === null ? undefined : { at: anchor },
            )
          : resolved.kind === "file"
            ? href("files", { workspaceId }, { file: resolved.fileId })
            : href("wiki", { workspaceId }, { new: target }),
    }),
    [api, attachments.data, create, go, resolve, slug, workspaceId],
  );
  // Each source keeps its identity while its document is the same: a new object would make the editor
  // again, losing the cursor and the undo history (a pin or a status change gives a new page object).
  const liveSource = useMemo<EditorSource | null>(
    () => (live.live === null ? null : { kind: "live", live: live.live }),
    [live.live],
  );
  const body = p?.body;
  const latestBody = useRef(body);
  latestBody.current = body;
  const staticSource = useMemo<EditorSource | null>(
    () => (body === undefined ? null : { kind: "static", body }),
    [body],
  );
  const outdatedWithUnsynced =
    live.status === "outdated" &&
    live.ready &&
    (live.unsynced > 0 || live.live?.provider.hasUnsyncedChanges === true);
  const source =
    liveSource !== null &&
    live.ready &&
    live.status !== "denied" &&
    (live.status !== "outdated" || outdatedWithUnsynced)
      ? liveSource
      : staticSource;

  // Scrolls to the `?at=` heading in the editor on screen. The published text is scrolled while it is
  // there, but the live editor that replaces it starts at the top, so only the live one counts as arrived;
  // its document fills in just after it is made, so it is tried until the heading is there.
  // The address's heading now: a search for an earlier one stops instead of scrolling there late.
  const wantedAnchor = useRef(at);
  wantedAnchor.current = at;
  const seekAnchor = useCallback(
    (kind: EditorSource["kind"]) => {
      if (at === undefined || reachedAnchor.current === at) return;
      if (kind === "static") {
        editor.current?.scrollToHeading(at);
        return;
      }
      let tries = 0;
      const attempt = () => {
        if (wantedAnchor.current !== at || reachedAnchor.current === at || tries > 40) return;
        tries += 1;
        if (editor.current?.scrollToHeading(at) === true) reachedAnchor.current = at;
        else setTimeout(attempt, 50);
      };
      attempt();
    },
    [at],
  );
  const tryApplyStarter = useCallback(
    (markdown: string): boolean => {
      if (!canApplyTemplateRef.current) {
        pendingStarterRef.current = null;
        return false;
      }
      if (!editableRef.current || !liveSyncedRef.current || !liveEditorReadyRef.current) {
        return false;
      }
      const handle = editor.current;
      if (handle === null) return false;
      const isEmptyDoc = handle.isEmpty();
      if (isEmptyDoc === null) return false;
      const publishedBody = latestBody.current ?? "";
      const differsFromPublished = handle.liveDiffers(publishedBody);
      if (publishedBody.trim() !== "" || !isEmptyDoc || differsFromPublished) {
        pendingStarterRef.current = null;
        if (differsFromPublished) setSyncedDirty(true);
        setFailure(new Error(t("templates.notEmpty")));
        return false;
      }
      const applied = handle.setMarkdown(markdown, { onlyIfEmpty: true });
      pendingStarterRef.current = null;
      if (!applied) {
        setFailure(new Error(t("templates.notEmpty")));
        return false;
      }
      setFailure(null);
      return true;
    },
    [t],
  );
  const onEditorReady = useCallback(
    (readyKind: EditorSource["kind"]) => {
      setEditorReadyCount((n) => n + 1);
      seekAnchor(readyKind);
      if (readyKind === "live") {
        liveEditorReadyRef.current = true;
        setLiveEditorReady(true);
        if (latestBody.current !== undefined) {
          setSyncedDirty(editor.current?.liveDiffers(latestBody.current) === true);
        }
        if (pendingStarterRef.current !== null && liveSyncedRef.current) {
          tryApplyStarter(pendingStarterRef.current);
        }
      }
    },
    [seekAnchor, tryApplyStarter],
  );
  // A new `?at=` on the same page (back, forward, a link) is sought in the editor already open.
  const kind = source?.kind;
  useEffect(() => {
    if (kind !== undefined) seekAnchor(kind);
  }, [kind, seekAnchor]);
  // Reset live-editor readiness whenever the live document source changes or falls back to static.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `source` identity changes on static/live switch or Y.Doc regeneration.
  useEffect(() => {
    liveEditorReadyRef.current = false;
    setLiveEditorReady(false);
    setLiveHeadings(null);
  }, [source]);
  // Clear an initial-sync mismatch once the published HTTP body catches up, without flagging a clean live editor
  // as dirty merely because HTTP advanced to a newer published version before the Yjs update arrived.
  useEffect(() => {
    if (!syncedDirty || body === undefined || source?.kind !== "live" || editor.current === null) return;
    if (!editor.current.liveDiffers(body)) setSyncedDirty(false);
  }, [body, source, syncedDirty]);
  const canEditNotionMetaNow =
    p?.editable === true &&
    live.status !== "denied" &&
    !live.readOnly &&
    !restricting &&
    (docKindOf(p) !== "policy" || (!hasActiveOfficial(p) && docStatusOf(p) !== "archived") || governs);
  const canApplyTemplateNow = canEditNotionMetaNow && editing;
  const liveEditableNow = canApplyTemplateNow && source?.kind === "live";
  const liveSyncedNow = live.status === "synced";
  editableRef.current = liveEditableNow;
  canApplyTemplateRef.current = canApplyTemplateNow;
  liveSyncedRef.current = liveSyncedNow;
  useEffect(() => {
    if (!canApplyTemplateNow) {
      pendingStarterRef.current = null;
      return;
    }
    if (!liveEditableNow || !liveSyncedNow || !liveEditorReady || pendingStarterRef.current === null) return;
    tryApplyStarter(pendingStarterRef.current);
  }, [canApplyTemplateNow, liveEditableNow, liveEditorReady, liveSyncedNow, tryApplyStarter]);
  const canFocusNewTitle =
    p?.editable === true && live.status !== "denied" && !live.readOnly && !restricting && editing;
  useEffect(() => {
    if (!canFocusNewTitle || autoFocusedRef.current || p === undefined) return;
    const shouldFocus =
      consumeNewlyCreated(workspaceId, slug) ||
      (p.title === "Untitled" && p.body.trim() === "" && p.version === 1);
    autoFocusedRef.current = true;
    if (!shouldFocus) return;
    const input = titleRef.current;
    if (input === null) return;
    input.focus();
    if (input.value === "Untitled") input.select();
  }, [canFocusNewTitle, p, slug, workspaceId]);

  // A read the live document revoked counts at once, even before (or if never) the page reads again.
  const denied = live.status === "denied";
  const outdated = live.status === "outdated";
  useEffect(() => {
    if (!gone && !denied) return;
    queries.removeQueries({
      queryKey: prefixKey(client, {
        method: "listWikiWatchers",
        args: { workspaceId, query: { pageId: slug } },
      } as KeyPrefix),
    });
  }, [client, denied, gone, queries, slug, workspaceId]);
  // Offline, the live document still takes edits: they wait in it and sync on reconnect.
  // One rule for every write control: the page says this person may edit it, and the live document has
  // not said otherwise since (a lock seen live, a revoked read, an outdated editor schema). While who reads
  // it is being saved the controls rest too, but the writes already waiting their turn still go: they are finished first.
  const mayEdit = p?.editable === true && !denied && !outdated && !live.readOnly;
  const canWrite = mayEdit && !restricting;
  const canChangeAgentEdits = canWrite && p?.agentEditsEditable === true;
  useEffect(() => {
    if (!canChangeAgentEdits || p?.agentEdits !== "propose") setConfirmingDirectEdits(false);
  }, [canChangeAgentEdits, p?.agentEdits]);

  if (p === undefined) {
    if (gone || (page.isError && isApiError(page.error) && page.error.status === 404))
      return (
        <Screen width="narrow" className="wiki-missing">
          <h1 className="wiki-missing__title">{t("page.missing.title")}</h1>
          <p className="wiki-missing__body">{t("page.missing.body")}</p>
          <Button variant="primary" onClick={() => create(slug)}>
            {t("page.missing.create")}
          </Button>
        </Screen>
      );
    if (page.isError)
      return (
        <ScreenError
          title={t("page.failed")}
          error={page.error}
          onRetry={() => void page.refetch()}
          namespace="wiki"
        />
      );
    return <ScreenLoading />;
  }

  const admin = can(role, "configure");
  const firstAuthor = p.history.at(-1)?.author;
  // The trash is for who wrote the first version, or an admin: the server's rule (an agent's version
  // made for someone doesn't count).
  const createdIt = firstAuthor?.type === "person" && firstAuthor.id === userId;
  const pageGoverned = hasActiveOfficial(p) || docStatusOf(p) === "archived";
  const mayDelete =
    !denied && (admin || (!p.locked && !live.readOnly && (pageGoverned ? governs : createdIt)));
  const canEditMeta = canWrite && (docKindOf(p) !== "policy" || !pageGoverned || governs);
  const editable = canWrite && editing && source?.kind === "live";
  editorEditableRef.current = editable;
  if (p.version > ownVersionRef.current) ownVersionRef.current = p.version;
  const toggleWide = () => {
    setWide((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(PAGE_WIDTH_KEY, next ? "wide" : "narrow");
      } catch {
        // Storage can be blocked in private contexts; keep the in-memory toggle.
      }
      return next;
    });
  };
  const applyStarter = (markdown: string) => {
    if (!canEditMeta || !editing) return;
    if (editable && liveSyncedNow && liveEditorReadyRef.current && editor.current !== null) {
      tryApplyStarter(markdown);
      return;
    }
    pendingStarterRef.current = markdown;
  };
  mayWrite.current = mayEdit;
  const dirty = live.touched || syncedDirty || p.draft?.dirty === true;
  // Changes in the shared draft not published yet, or still on their way: the page's status waits for them.
  const unpublished = dirty || live.unsynced > 0;
  unpublishedNow.current = unpublished;
  const agentName = (id: string) => agents.data?.find((agent) => agent.id === id)?.name;
  const mayPublish = canWrite && dirty && conflict === null && live.status === "synced";

  /** Runs one action of the page at a time, shows its failure, and reads the wiki again after it. */
  const run = async (what: Exclude<Busy, null>, action: () => Promise<void>): Promise<boolean> => {
    if (QUEUED.has(what)) {
      // Each change of the page's fields is its own write: they wait their turn, none is dropped.
      // A write waiting its turn when the right to edit goes away (a lock, a revoked read) is dropped.
      const turn = queue.current.then(() => (mayWrite.current ? execute(what, action) : false));
      queue.current = turn.then(
        () => undefined,
        () => undefined,
      );
      return turn;
    }
    // The same action twice at once (a second Publish click) would send it twice.
    if (pending.current.has(what)) return false;
    return execute(what, action);
  };

  const execute = async (what: Exclude<Busy, null>, action: () => Promise<void>): Promise<boolean> => {
    pending.current.add(what);
    setBusy(new Set(pending.current));
    setFailure(null);
    try {
      await action();
      return true;
    } catch (error) {
      setFailure(error);
      return false;
    } finally {
      pending.current.delete(what);
      setBusy(new Set(pending.current));
      await refresh();
    }
  };

  const publish = (force = false) =>
    run("publish", async () => {
      // What is still on its way to the server goes in first.
      if (!(await settle(live.live))) throw new Error(t("draft.stillSyncing"));
      try {
        const saved = await api.publishWikiPageDraft({
          workspaceId,
          pageId: slug,
          body: force ? { force } : {},
        });
        setConflict(null);
        setSyncedDirty(false);
        live.clearTouched();
        toast.push({ tone: "success", title: t("draft.publishedToast", { version: saved.version }) });
      } catch (error) {
        if (isApiError(error) && error.status === 409) {
          const current = error.params?.currentVersion;
          setConflict(typeof current === "number" ? current : p.version);
          return;
        }
        throw error;
      }
    });

  const discard = () =>
    run("discard", async () => {
      await api.deleteWikiPageDraft({ workspaceId, pageId: slug });
      setConflict(null);
      live.clearTouched();
    });

  const rename = (next: string) => {
    let resolveRename: (result: number | "failed") => void = () => {};
    const inflight = new Promise<number | "failed">((resolve) => {
      resolveRename = resolve;
    });
    renameInFlightRef.current = inflight;
    return run("rename", async () => {
      try {
        const saved = await api.renameWikiPage({ workspaceId, pageId: slug, body: { title: next } });
        if (saved.version > ownVersionRef.current) ownVersionRef.current = saved.version;
        resolveRename(saved.version);
        setTitle(null);
        const rewritten = saved.relinked?.rewritten.length ?? 0;
        const skipped = saved.relinked?.skipped.length ?? 0;
        if (rewritten > 0) toast.push({ tone: "success", title: t("page.relinked", { count: rewritten }) });
        if (skipped > 0)
          toast.push({ tone: "warning", title: t("page.relinkSkipped", { count: skipped, title: p.title }) });
      } catch (error) {
        resolveRename("failed");
        throw error;
      } finally {
        if (renameInFlightRef.current === inflight) renameInFlightRef.current = null;
      }
    }).finally(() => {
      // If queued rename was dropped because write access disappeared, unblock any waiter cleanly.
      resolveRename("failed");
      if (renameInFlightRef.current === inflight) renameInFlightRef.current = null;
    });
  };

  /**
   * Right before a write after which the server keeps only the published text (a promotion, archiving, a policy's
   * kind or scope), the page is read again: someone's text may have reached the shared draft since it was read,
   * and the page may be on a newer version than the one decided on.
   */
  const confirmPublished = async (version: number) => {
    const fresh = await api.getWikiPage({ workspaceId, pageId: slug });
    if (fresh.draft?.dirty === true) throw new Error(t("governance.publishFirst"));
    if (fresh.version !== version) throw new PageVersionChangedError(t("governance.changed"));
    if (unpublishedNow.current || editor.current?.liveDiffers(fresh.body) === true)
      throw new Error(t("governance.publishFirst"));
  };

  /** Writes the page's fields over `decidedOn`, the version on screen when the change was decided. */
  const writeMeta = (write: MetaWrite, decidedOn = p.version) =>
    run("meta", async () => {
      if (waitsForDraft(p, write)) await confirmPublished(decidedOn);
      try {
        await api.updateWikiPageMeta({
          workspaceId,
          pageId: slug,
          body: { parentVersion: decidedOn, ...write },
        });
      } catch (error) {
        if (!(isApiError(error) && error.status === 409)) throw error;
        // Someone saved in between: once more, on the version that is current now. A list is sent whole,
        // so what this person added and removed is applied to the fresh list, never the old one.
        const fresh = (await page.refetch()).data;
        if (fresh === undefined) throw error;
        // Where the page stands (its status, kind or sector) was decided on what this person saw: on a newer
        // version they look again at where it stands now and choose again, never sent over it unseen.
        if (write.docStatus !== undefined || write.docKind !== undefined || write.sectorId !== undefined)
          throw new Error(t("governance.changed"));
        const rebase = (
          before: readonly string[],
          after: readonly string[] | undefined,
          now: readonly string[],
        ) => {
          if (after === undefined) return undefined;
          const added = after.filter((each) => !before.includes(each));
          const removed = before.filter((each) => !after.includes(each));
          return [
            ...now.filter((each) => !removed.includes(each)),
            ...added.filter((each) => !now.includes(each)),
          ];
        };
        const tags = rebase(p.tags, write.tags, fresh.tags);
        const altTitles = rebase(p.altTitles, write.altTitles, fresh.altTitles);
        await api.updateWikiPageMeta({
          workspaceId,
          pageId: slug,
          body: {
            parentVersion: fresh.version,
            ...write,
            ...(tags !== undefined && { tags }),
            ...(altTitles !== undefined && { altTitles }),
          },
        });
      }
    });

  const saveDefs = async (defs: WikiPropDef[]) => {
    const current = schema.data ?? { defs: [], version: 0 };
    await api.setWikiProps({ workspaceId, body: { defs, parentVersion: current.version } });
    await refresh();
  };

  const copyLocalDraft = async () => {
    const markdown = editor.current?.readMarkdown();
    if (markdown === null || markdown === undefined) return;
    try {
      if (navigator.clipboard?.writeText === undefined) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(markdown);
      toast.push({ tone: "success", title: t("draft.copiedLocal") });
    } catch {
      toast.push({ tone: "danger", title: t("draft.copyLocalFailed") });
    }
  };

  const pinnedOfficial = officialVersionOf(p);
  const inReview = isInReview(p);
  const docStatus = docStatusOf(p);
  const status: {
    tone: "neutral" | "warning" | "danger" | "success";
    text: string;
    officialVersion?: number;
  } =
    live.status === "outdated"
      ? { tone: "warning", text: t("draft.outdated") }
      : live.status === "denied"
        ? { tone: "neutral", text: t("draft.readOnly") }
        : live.status === "offline"
          ? { tone: "warning", text: t("draft.offline") }
          : live.status === "connecting"
            ? { tone: "neutral", text: t("draft.connecting") }
            : conflict !== null
              ? { tone: "danger", text: t("draft.conflict") }
              : live.unsynced > 0
                ? { tone: "neutral", text: t("draft.saving") }
                : dirty
                  ? { tone: "warning", text: t("draft.unpublished") }
                  : docStatus === "official"
                    ? { tone: "success", text: t("draft.official", { version: p.version }) }
                    : inReview && pinnedOfficial !== null
                      ? { tone: "warning", text: t("draft.inReview"), officialVersion: pinnedOfficial }
                      : docStatus === "archived"
                        ? { tone: "neutral", text: t("draft.archived", { version: p.version }) }
                        : { tone: "success", text: t("draft.published", { version: p.version }) };

  const statusOfficial = status.officialVersion;
  const pendingProposals = canWrite
    ? (review.notes.data?.proposals ?? []).filter((proposal) => proposal.status === "pending").length
    : 0;
  const aboutTitle = (view: AboutView) => {
    switch (view) {
      case "page":
        return t("side.label");
      case "properties":
        return t("props.label");
      case "notes":
        return t("about.notes");
      case "watchers":
        return t("watchers.title");
      case "links":
        return t("about.links");
      case "history":
        return t("history.title", { title: p.title });
      case "access":
        return t("access.title", { title: p.title });
      case "promotion":
        return t("promotion.title", { title: p.title });
    }
  };
  // A tool this person may not use now (who reads it, the promotion) shows the drawer's first view instead.
  // Their own restriction closes the live document: the access view stays until its save finishes.
  const view: AboutView | undefined =
    about === "access" && !(p.accessEditable && (!denied || restricting))
      ? "page"
      : about === "promotion" && !governs
        ? "page"
        : about;
  const showToc = view === undefined && !narrowForToc && tocHeadings.length >= TOC_MIN_HEADINGS;
  const governance = (
    <GovernanceBar
      workspaceId={workspaceId}
      page={p}
      role={role}
      userId={userId}
      editable={canWrite}
      governs={governs}
      unpublished={unpublished}
      busy={busy.has("meta")}
      onMeta={writeMeta}
      onPromote={() => openAbout("promotion")}
      onOpenOfficialVersion={openOfficialVersion}
    />
  );
  const comment = (selected: Picked) => {
    // A comment holds to the published text. A passage written since isn't there yet (nor should it hold
    // to the same words elsewhere), and one across Markdown marks (bold, a link) has no exact place in it:
    // the person is told instead of making an orphan. Unpublished changes make the editor's text differ
    // from the published one: the passage is sought in the published text read the editor's way, so
    // formatting nearby is no difference.
    const published = dirty ? editor.current?.textOf(p.body) : undefined;
    const found = anchorFor(p.body, selected);
    if (dirty && (published == null || !inPublished(published, selected)))
      setFailure(new Error(t("comments.publishFirst")));
    else if (found.position === undefined) setFailure(new Error(t("comments.cantAnchor")));
    else {
      setFailure(null);
      setAnchor(found);
      openAboutFrom("notes", null);
    }
  };

  return (
    <div
      ref={pageRef}
      className="wiki-page"
      data-drawer={
        view === undefined ? undefined : view === "history" || view === "promotion" ? "wide" : "narrow"
      }
    >
      <div ref={mainRef} className="wiki-page__main" inert={view !== undefined && overlayPanel}>
        <header className="wiki-page__bar">
          <PageBreadcrumbs workspaceId={workspaceId} page={p} pages={pages} />
          <ul className="wiki-page__presence" aria-label={t("live.presence")}>
            {live.peers.map((peer) => (
              <li key={peer.clientId} title={peer.name}>
                {peer.kind === "agent" ? (
                  <AgentSigil
                    agentId={peer.id}
                    name={t("live.agent", { name: peer.name })}
                    size="sm"
                    working
                  />
                ) : (
                  <Avatar name={peer.name} size="sm" />
                )}
              </li>
            ))}
          </ul>
          <span className="wiki-page__status" role="status" data-tone={status.tone}>
            {status.text}
            {statusOfficial !== undefined && (
              <>
                {" · "}
                <button
                  type="button"
                  className="wiki-about__missing"
                  onClick={() => openOfficialVersion(statusOfficial)}
                >
                  {t("draft.officialPinned", { version: statusOfficial })}
                </button>
              </>
            )}
          </span>
          {statusOfficial === undefined && inReview && pinnedOfficial !== null && (
            <button
              type="button"
              className="wiki-page__flag wiki-about__missing"
              onClick={() => openOfficialVersion(pinnedOfficial)}
            >
              {t("draft.officialPinned", { version: pinnedOfficial })}
            </button>
          )}
          {p.locked && (
            <span className="wiki-page__flag">
              <Icon icon={Lock} /> {t("page.locked")}
            </span>
          )}
          {p.restricted && (
            <span className="wiki-page__flag">
              <Icon icon={EyeOff} /> {accessSummary(p, t)}
            </span>
          )}
          <span className="wiki-page__actions">
            {!denied && (
              <Button
                variant="ghost"
                className="wiki-page__favorite"
                data-favorited={p.favorited === true || undefined}
                aria-pressed={p.favorited === true}
                aria-label={p.favorited === true ? t("page.unfavorite") : t("page.favorite")}
                disabled={busy.has("favorite")}
                icon={<Icon icon={Star} />}
                onClick={() =>
                  void run("favorite", async () => {
                    if (p.favorited === true) await api.unfavoriteWikiPage({ workspaceId, pageId: slug });
                    else await api.favoriteWikiPage({ workspaceId, pageId: slug });
                  })
                }
              />
            )}
            {pendingProposals > 0 && (
              <Button
                variant="ghost"
                className="wiki-page__waiting"
                onClick={(event) => openAboutFrom("notes", event.currentTarget)}
              >
                {t("proposals.title", { count: pendingProposals })}
              </Button>
            )}
            {canWrite && governs && docStatus !== "official" && docStatus !== "archived" && !unpublished && (
              <Button
                variant="quiet"
                icon={<Icon icon={BadgeCheck} />}
                onClick={(event) => openAboutFrom("promotion", event.currentTarget)}
              >
                {t("governance.promote")}
              </Button>
            )}
            {canWrite && !editing && (
              <Button
                variant={mayPublish ? "quiet" : "primary"}
                icon={<Icon icon={Pencil} />}
                onClick={() => setMode("edit")}
              >
                {t("page.edit")}
              </Button>
            )}
            {canWrite && editing && (
              <Button variant={mayPublish ? "quiet" : "primary"} onClick={() => setMode(undefined)}>
                {t("page.done")}
              </Button>
            )}
            {mayPublish && (
              <Button
                variant="primary"
                icon={<Icon icon={Check} />}
                loading={busy.has("publish")}
                disabled={live.unsynced > 0}
                onClick={() => void publish()}
              >
                {t("draft.publish")}
              </Button>
            )}
            <Menu>
              <MenuTrigger asChild>
                <Button
                  ref={actionsButtonRef}
                  variant="ghost"
                  icon={<Icon icon={MoreHorizontal} />}
                  aria-label={t("page.actions")}
                />
              </MenuTrigger>
              <MenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  if (menuOpenedPanelRef.current) {
                    menuOpenedPanelRef.current = false;
                    event.preventDefault();
                  }
                }}
              >
                <MenuItem
                  icon={<Icon icon={Info} />}
                  onSelect={() => {
                    menuOpenedPanelRef.current = true;
                    openAboutFrom("page", actionsButtonRef.current);
                  }}
                >
                  {t("side.label")}
                </MenuItem>
                <MenuItem
                  icon={<Icon icon={History} />}
                  onSelect={() => {
                    menuOpenedPanelRef.current = true;
                    openAboutFrom("history", actionsButtonRef.current);
                  }}
                >
                  {t("page.history")}
                </MenuItem>
                {p.accessEditable && !denied && (
                  <MenuItem
                    icon={<Icon icon={Users} />}
                    onSelect={() => {
                      menuOpenedPanelRef.current = true;
                      openAboutFrom("access", actionsButtonRef.current);
                    }}
                  >
                    {t("access.open")}
                  </MenuItem>
                )}
                {canWrite && dirty && (
                  <MenuItem icon={<Icon icon={Undo2} />} onSelect={() => void discard()}>
                    {t("draft.discard")}
                  </MenuItem>
                )}
                {!denied && (
                  // Pinning stays open on a locked page: any member may pin, as the server allows.
                  <MenuItem
                    icon={<Icon icon={p.pinned ? PinOff : Pin} />}
                    onSelect={() =>
                      void run("pin", async () => {
                        await api.pinWikiPage({ workspaceId, pageId: slug, body: { pinned: !p.pinned } });
                      })
                    }
                  >
                    {p.pinned ? t("page.unpin") : t("page.pin")}
                  </MenuItem>
                )}
                {admin && !denied && (
                  <MenuItem
                    icon={<Icon icon={p.locked ? LockOpen : Lock} />}
                    onSelect={() =>
                      void run("lock", async () => {
                        await api.lockWikiPage({ workspaceId, pageId: slug, body: { locked: !p.locked } });
                      })
                    }
                  >
                    {p.locked ? t("page.unlock") : t("page.lock")}
                  </MenuItem>
                )}
                {canEditMeta && (
                  <MenuItem
                    icon={<Icon icon={BookTemplate} />}
                    onSelect={() => void writeMeta({ isTemplate: p.isTemplate !== true })}
                  >
                    {p.isTemplate === true ? t("template.unmark") : t("template.mark")}
                  </MenuItem>
                )}
                {canChangeAgentEdits && (
                  <MenuItem
                    icon={<Icon icon={UserRoundCheck} />}
                    onSelect={() => {
                      if (p.agentEdits === "propose") {
                        setConfirmingDirectEdits(true);
                      } else {
                        void writeMeta({ agentEdits: "propose" });
                      }
                    }}
                  >
                    {p.agentEdits === "propose" ? t("page.agentsEdit") : t("page.agentsPropose")}
                  </MenuItem>
                )}
                {mayDelete && (
                  <MenuItem tone="danger" icon={<Icon icon={Trash2} />} onSelect={() => setDeleting(true)}>
                    {t("page.delete")}
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
          </span>
        </header>
        <PageCover
          workspaceId={workspaceId}
          page={p}
          editable={canEditMeta}
          busy={busy.has("meta")}
          onCover={(cover) => writeMeta({ cover })}
        />
        <div className="wiki-page__body" data-toc={showToc || undefined}>
          <Screen width={wide ? "wide" : "narrow"} className="wiki-page__column">
            <article ref={sheet} className="wiki-doc" data-editing={editable || undefined}>
              {failure !== null && (
                <Callout tone="danger" role="alert" title={t("page.actionFailed")}>
                  {failure instanceof Error && !isApiError(failure) ? failure.message : describe(failure)}
                </Callout>
              )}
              {conflict !== null && (
                <Callout
                  tone="warning"
                  role="alert"
                  title={t("draft.conflictTitle")}
                  actions={
                    <>
                      <Button
                        size="sm"
                        variant="quiet"
                        onClick={(event) => openAboutFrom("history", event.currentTarget)}
                      >
                        {t("draft.seeHistory")}
                      </Button>
                      {canWrite && live.status === "synced" && (
                        <>
                          <Button
                            size="sm"
                            variant="quiet"
                            loading={busy.has("discard")}
                            onClick={() => void discard()}
                          >
                            {t("draft.discardMine")}
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busy.has("publish")}
                            onClick={() => void publish(true)}
                          >
                            {t("draft.publishOver", { version: conflict })}
                          </Button>
                        </>
                      )}
                    </>
                  }
                >
                  {t("draft.conflictBody", { version: conflict })}
                </Callout>
              )}
              {live.status === "outdated" && (
                <Callout
                  tone="warning"
                  role="alert"
                  title={t("draft.outdatedTitle")}
                  actions={
                    outdatedWithUnsynced ? (
                      <>
                        <Button size="sm" variant="primary" onClick={() => void copyLocalDraft()}>
                          {t("draft.copyLocal")}
                        </Button>
                        <Button size="sm" variant="quiet" onClick={() => window.location.reload()}>
                          {t("draft.reload")}
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
                        {t("draft.reload")}
                      </Button>
                    )
                  }
                >
                  {outdatedWithUnsynced ? t("draft.outdatedUnsyncedBody") : t("draft.outdatedBody")}
                </Callout>
              )}
              {live.status === "denied" && (
                <p className="wiki-doc__note" role="note">
                  {t("draft.readOnlyBody")}
                </p>
              )}
              <PageHeader
                workspaceId={workspaceId}
                page={p}
                editable={canEditMeta}
                editing={editing}
                wide={wide}
                busy={busy.has("meta")}
                onIcon={(icon) => writeMeta({ icon })}
                onCover={(cover) => writeMeta({ cover })}
                onToggleWide={toggleWide}
              />
              {canWrite && editing ? (
                <>
                  {/* The field is the visible title: the page keeps its one level-1 heading for who reads by headings. */}
                  <h1 className="vr-visually-hidden">{p.title}</h1>
                  <input
                    ref={titleRef}
                    className="wiki-doc__title"
                    aria-label={t("page.title")}
                    value={title ?? p.title}
                    maxLength={TITLE_MAX}
                    onChange={(event) => setTitle(event.target.value)}
                    onBlur={() => {
                      const next = (title ?? p.title).trim();
                      if (next !== "" && next !== p.title) void rename(next);
                      else setTitle(null);
                    }}
                    onKeyDown={(event) => {
                      // The Enter that ends an input method's composition only picks the text.
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        if (editor.current !== null) editor.current.focus();
                        else event.currentTarget.blur();
                      } else if (event.key === "Escape") setTitle(null);
                    }}
                  />
                </>
              ) : (
                <h1 className="wiki-doc__title">{p.title}</h1>
              )}
              <PageStatusStrip
                workspaceId={workspaceId}
                page={p}
                denied={denied}
                isAccessRevoked={() => live.live?.isRevoked?.() === true}
                showProvenance={showProvenance}
                provenancePending={provenanceQuery.isPending}
                provenanceError={provenanceQuery.isError}
                provenanceCounts={provenanceCounts}
                provenanceHasLiveEdits={provenanceData?.hasLiveEdits === true}
                onToggleProvenance={() => setShowProvenance((current) => !current)}
                onOpenGovernance={(opener) => openAboutFrom("page", opener)}
                onOpenWatchers={(opener) => {
                  if (!denied && live.live?.isRevoked?.() !== true) openAboutFrom("watchers", opener);
                }}
              />
              {source !== null && source.kind === "static" && p.body.trim() === "" ? (
                <p className="wiki-doc__empty">{t("page.empty")}</p>
              ) : (
                source !== null && (
                  <Editor
                    // A new published text, while the live document is away, is a new read-only document.
                    key={source.kind}
                    ref={editor}
                    workspaceId={workspaceId}
                    source={source}
                    editable={editable}
                    label={t("page.editor", { title: p.title })}
                    pages={pages}
                    hooks={hooks}
                    searchMentions={searchMentions}
                    resolveMentions={resolveMentions}
                    openAddress={(next) => void goToAddress(next)}
                    onCreateSubpage={createSubpage}
                    allowCreateSubpage={Boolean(p.id?.trim())}
                    canEditNow={canEditNow}
                    proposed={proposed}
                    commentHighlights={commentHighlights}
                    provenance={provenanceOverlay}
                    pageId={slug}
                    access={p.access}
                    onUploadFile={uploadInlineFile}
                    onResolveAccess={resolveUploadAccess}
                    renderChange={(change, edited) => (
                      <ProposedChangeCard
                        workspaceId={workspaceId}
                        review={review}
                        change={change}
                        edited={edited}
                        editable={canWrite}
                      />
                    )}
                    onComment={comment}
                    onSelectComment={handleSelectInlineComment}
                    onHeadingsChange={handleHeadingsChange}
                    onReady={onEditorReady}
                  />
                )
              )}
              {canEditMeta && editing && p.body.trim() === "" && !dirty && (
                <EmptyTemplates
                  page={p}
                  pages={pages}
                  busy={busy.has("template")}
                  onApplyStarter={applyStarter}
                  onApplyWorkspace={async (templateId) => {
                    await run("template", async () => {
                      const inflight = renameInFlightRef.current;
                      let parentVersion = Math.max(p.version, ownVersionRef.current);
                      if (inflight !== null) {
                        const renamed = await inflight;
                        if (renamed === "failed") return;
                        parentVersion = Math.max(parentVersion, renamed);
                      }
                      await api.applyWikiTemplate({
                        workspaceId,
                        pageId: slug,
                        body: { templateId, parentVersion },
                      });
                    });
                  }}
                />
              )}
              <BacklinksFooter
                workspaceId={workspaceId}
                slug={p.slug}
                inboundLinks={p.inboundLinks}
                pages={pages}
              />
            </article>
          </Screen>
          {showToc && (
            <PageToc
              headings={tocHeadings}
              scrollContainerRef={mainRef}
              contentRef={sheet}
              readyKey={editorReadyCount}
              onSelect={(item) => {
                editor.current?.scrollToTocHeading(item.index);
              }}
            />
          )}
        </div>
      </div>
      {view !== undefined && (
        <AboutDrawer
          view={view}
          title={aboutTitle(view)}
          holdOpen={restricting}
          focusRequest={panelFocusRequest}
          returnFocusTo={panelOpenerRef}
          onBack={() => openAbout("page")}
          onClose={() => openAbout(undefined)}
        >
          {view === "page" ? (
            <AboutMain
              workspaceId={workspaceId}
              page={{ ...p, editable: canWrite }}
              review={review}
              agentName={agentName}
              mayShare={p.accessEditable && !denied}
              governance={governance}
              provenance={showProvenance}
              onProvenance={setShowProvenance}
              onView={openAbout}
            />
          ) : view === "properties" ? (
            schema.data === undefined ? (
              <ScreenLoading />
            ) : (
              <PropsBar
                workspaceId={workspaceId}
                page={p}
                defs={schema.data.defs}
                editable={canWrite}
                busy={busy.has("meta")}
                onMeta={writeMeta}
                onMove={(folder) =>
                  run("move", async () => {
                    await api.moveWikiPage({ workspaceId, pageId: slug, body: { folder } });
                  })
                }
                onDefs={(defs) => run("meta", () => saveDefs(defs))}
              />
            )
          ) : view === "notes" ? (
            <Annotations
              workspaceId={workspaceId}
              page={{ ...p, editable: canWrite }}
              draft={anchor}
              onDraftDone={() => setAnchor(null)}
              review={review}
              activeCommentId={selectedCommentId}
              focusSeq={commentFocusSeq}
              onSelectComment={handleSelectPanelComment}
            />
          ) : view === "watchers" ? (
            <Watchers workspaceId={workspaceId} page={p} role={role} userId={userId} editable={canWrite} />
          ) : view === "links" ? (
            <Links
              workspaceId={workspaceId}
              page={p}
              onHeading={(text, nth) => editor.current?.scrollToHeading(text, nth)}
              onCreate={create}
            />
          ) : view === "history" ? (
            <HistoryView
              workspaceId={workspaceId}
              page={{ ...p, editable: canEditMeta }}
              initialVersion={address.version}
              isLiveReadOnly={() => live.live?.isReadOnly?.() === true}
              onRestored={(saved, from, options) => {
                if (options.close) openAbout(undefined);
                toast.push({
                  tone: "success",
                  title: t("history.restored", { from, version: saved.version }),
                });
                void refresh();
              }}
            />
          ) : view === "access" ? (
            <AccessView
              workspaceId={workspaceId}
              page={p}
              userId={userId}
              beforeSave={async () => {
                // The field writes already accepted go to the page's current address first.
                await queue.current;
                return settle(live.live);
              }}
              onBusy={setRestricting}
              onClose={() => openAbout("page")}
              onSaved={(saved) => {
                void refresh();
                // Restricting gives the page a new address, so the old one no longer tells it exists. This
                // view stays as it is until the new address opens its own.
                if (saved.slug !== slug) {
                  setMoving(true);
                  void go("wikiPage", { workspaceId, pageId: saved.slug }, { replace: true });
                } else openAbout("page");
              }}
            />
          ) : (
            <PromotionView
              workspaceId={workspaceId}
              page={p}
              unpublished={unpublished}
              confirmPublished={confirmPublished}
              onClose={() => openAbout("page")}
              onDone={() => void refresh()}
            />
          )}
        </AboutDrawer>
      )}
      {openWhiteboardId !== null && (
        <WhiteboardDialog
          workspaceId={workspaceId}
          initialFileId={openWhiteboardId}
          onClose={() => setOpenWhiteboardId(null)}
        />
      )}
      <ConfirmDialog
        open={confirmingDirectEdits && canChangeAgentEdits && p.agentEdits === "propose"}
        onOpenChange={setConfirmingDirectEdits}
        title={t("page.agentsEditConfirmTitle", { title: p.title })}
        description={t("page.agentsEditConfirmBody")}
        confirmLabel={t("page.agentsEditConfirm")}
        cancelLabel={common("action.cancel")}
        confirming={busy.has("meta")}
        onConfirm={() => {
          void writeMeta({ agentEdits: "direct" }).finally(() => {
            setConfirmingDirectEdits(false);
          });
        }}
      />
      <ConfirmDialog
        // A confirmation open when the right to delete goes away closes with it.
        open={deleting && mayDelete}
        onOpenChange={setDeleting}
        tone="danger"
        title={t("page.deleteTitle", { title: p.title })}
        description={t("page.deleteBody")}
        confirmLabel={t("page.delete")}
        cancelLabel={common("action.cancel")}
        confirming={busy.has("delete")}
        onConfirm={() =>
          void run("delete", async () => {
            await api.deleteWikiPage({ workspaceId, pageId: slug });
            setDeleting(false);
            await go("wiki", { workspaceId });
          })
        }
      />
    </div>
  );
}
