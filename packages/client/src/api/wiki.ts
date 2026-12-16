// The wiki: pages with versions, drafts, metadata, the link graph, trash, import and export.
import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { DOWNLOAD, endpoint as e, NOTHING } from "../endpoint.ts";
import { ApiError } from "../errors.ts";
import * as s from "../schema.ts";
import {
  ExternalFaqPackage,
  KnowledgeWatcherCheck,
  WikiGraph,
  WikiImportResult,
  WikiPageVersionBody,
  WikiPromotionOutcome,
  WikiPromotionReport,
  WikiPropSchema,
} from "./shapes.ts";

/** Where appended text came from (the page links back to it). */
export type WikiAppendSource =
  | { kind: "message"; messageId: string; channelId: string }
  | { kind: "debate"; debateId: string }
  | { kind: "assignment"; assignmentId: string };

const Pages = s.field("pages", s.array(C.WikiPageSummary));
const WATCHERS = "/api/v1/workspaces/:workspaceId/wiki/watchers" as const;

/** The number a watcher reads from a Base: rows counted, or `agg` over the number column `prop`. */
export interface WikiWatcherQuery {
  tableId?: string;
  filter?: T.BaseFilter | null;
  agg: T.BaseChartAgg;
  prop?: string;
}

/** The condition the number keeps while the page's premise holds. */
export interface WikiWatcherAssertion {
  op: "lt" | "lte" | "gt" | "gte" | "eq" | "neq";
  value: number;
}

export interface PromoteWikiPageExpect {
  reportHash: string;
}

export interface PromoteWikiPageBody {
  parentVersion: number;
  /** What to do with the check's findings: nothing written, promote anyway (with `reason`), or propose fixes. */
  resolution?: "cancel" | "override" | "propose";
  reason?: string;
  proposals?: {
    slug: string;
    targetVersion?: number;
    note?: string;
    edits: { oldStr: string; newStr: string }[];
  }[];
  /** What the approval saw: refuses to commit if findings or official neighbors changed since the check. */
  expect?: PromoteWikiPageExpect;
}

export const wiki = {
  listWikiPages: e("GET", "/api/v1/workspaces/:workspaceId/wiki/pages", Pages),
  getWikiSearch: e("GET", "/api/v1/workspaces/:workspaceId/wiki/search", Pages).query<{ q: string }>(),
  /** Searches active, reader-visible mention candidates (`page`, `person`, `agent`, `sector`, `base`, `row`, `issue`). */
  searchWikiMentions: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/mentions",
    C.WikiMentionsSearchResult,
  ).query<T.WikiMentionsSearchQuery>(),
  /** Resolves a batch of opaque `@(vanr:<kind>:<id>)` mentions against the current reader's ACL. */
  resolveWikiMentions: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/mentions/resolve",
    C.ResolveWikiMentionsResult,
  ).body<T.ResolveWikiMentionsInput>(),
  getWikiPage: e("GET", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId", C.WikiPage),
  createWikiPage: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages",
    C.WikiPage,
  ).body<T.CreateWikiPageInput>(),
  replaceWikiPage: e("PUT", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId", C.WikiPage).body<{
    body: string;
    /** The version the edit started from; a newer one fails with `page_changed`. */
    parentVersion: number;
    folder?: string;
    tags?: string[];
    note?: string;
  }>(),
  updateWikiPageMeta: e("PATCH", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/meta", C.WikiPage).body<{
    parentVersion: number;
    props?: Record<string, unknown>;
    altTitles?: string[];
    tags?: string[];
    /** How agents change the page: directly, or only through proposals a person reviews. */
    agentEdits?: "direct" | "propose";
    docKind?: T.WikiDocKind;
    /** Official only through `promoteWikiPage`. */
    docStatus?: "draft" | "archived";
    sectorId?: string | null;
    policySpec?: T.WikiPolicySpec | null;
    icon?: string | null;
    cover?: T.WikiCover | null;
    isTemplate?: boolean;
  }>(),
  renameWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/rename", C.WikiPage).body<{
    title: string;
  }>(),
  moveWikiPage: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/move",
    C.WikiPage,
  ).body<T.WikiMoveInput>((body) => {
    if (body && typeof body.sortOrder === "number" && !Number.isFinite(body.sortOrder)) {
      throw new ApiError({
        status: 0,
        code: "invalid_request",
        message: "sortOrder must be a finite number or null",
        params: { field: "sortOrder" },
      });
    }
  }),
  lockWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/lock", C.WikiPage).body<{
    locked: boolean;
  }>(),
  pinWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/pin", C.WikiPage).body<{
    pinned: boolean;
  }>(),
  /** Marks a wiki page as a personal favorite for the current user (idempotent). */
  favoriteWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/favorite", NOTHING),
  /** Removes a wiki page from the current user's personal favorites (idempotent). */
  unfavoriteWikiPage: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/favorite", NOTHING),
  /** Applies an active template's body, icon and cover to an empty wiki page. */
  applyWikiTemplate: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/apply-template",
    C.WikiPage,
  ).body<{
    templateId: string;
    parentVersion?: number;
  }>(),
  appendWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/append", C.WikiPage).body<{
    text: string;
    source: WikiAppendSource;
  }>(),
  deleteWikiPage: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId", NOTHING),
  getWikiPageHistory: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/history",
    s.field("versions", s.array(C.WikiVersion)),
  ),
  getWikiPageVersion: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/versions/:versionId",
    WikiPageVersionBody,
  ),
  restoreWikiPageVersion: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/versions/:versionId/restore",
    C.WikiPage,
  ).body<{ parentVersion: number }>(),
  getWikiPageDiff: e("GET", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/diff", C.WikiDiff).query<{
    from?: number;
    to?: number;
  }>(),
  getWikiPagePanel: e("GET", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/panel", C.WikiPanel),
  publishWikiPageDraft: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/draft/publish",
    C.WikiPage,
  ).body<{ force?: boolean }>(),
  deleteWikiPageDraft: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/draft", C.WikiPage),
  getWikiGraph: e("GET", "/api/v1/workspaces/:workspaceId/wiki/graph", WikiGraph),
  getWikiReads: e("GET", "/api/v1/workspaces/:workspaceId/wiki/reads", s.array(C.WikiTopRead)),
  getWikiTrash: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/trash",
    s.field("pages", s.array(C.WikiTrashedPage)),
  ),
  restoreWikiTrash: e("POST", "/api/v1/workspaces/:workspaceId/wiki/trash/:trashId/restore", C.WikiPage),
  deleteWikiTrash: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/trash/:trashId", NOTHING),
  listWikiProps: e("GET", "/api/v1/workspaces/:workspaceId/wiki/props", WikiPropSchema),
  setWikiProps: e("PUT", "/api/v1/workspaces/:workspaceId/wiki/props", WikiPropSchema).body<{
    defs: T.WikiPropDef[];
    parentVersion: number;
  }>(),
  importWiki: e("POST", "/api/v1/workspaces/:workspaceId/wiki/import", WikiImportResult).body<{
    files: { path: string; text: string }[];
    folder?: string;
  }>(),
  importWikiVault: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/import/vault",
    C.WikiVaultImportResult,
  ).form<{ file: { blob: Blob; fileName: string }; folder?: string }>(),
  exportWiki: e("GET", "/api/v1/workspaces/:workspaceId/wiki/export", DOWNLOAD),
  /** Who reads the page: null gives it back to the whole workspace. Who created it or an admin. */
  setWikiPageAccess: e("PUT", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/access", C.WikiPage).body<{
    access: T.WikiAccessInput;
  }>(),
  /** The page's comments and proposals. */
  getWikiPageAnnotations: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/annotations",
    C.WikiAnnotations,
  ),
  createWikiPageComment: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/comments",
    C.WikiComment,
  ).body<T.WikiCommentInput>(),
  /** Resolves a comment thread; `reopenWikiAnnotation` opens it again. */
  resolveWikiAnnotation: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/wiki/annotations/:annotationId/resolution",
    C.WikiComment,
  ),
  reopenWikiAnnotation: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/wiki/annotations/:annotationId/resolution",
    C.WikiComment,
  ),
  deleteWikiAnnotation: e(
    "DELETE",
    "/api/v1/workspaces/:workspaceId/wiki/annotations/:annotationId",
    NOTHING,
  ),
  /** Accepts or rejects each pending change of a proposal. */
  decideWikiAnnotation: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/annotations/:annotationId/decide",
    C.WikiDecision,
  ).body<T.WikiDecisionInput>(),
  listWikiAttachments: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/attachments",
    s.field("attachments", s.array(C.WikiAttachment)),
  ),
  /** Per-block and per-line authorship provenance (human vs agent) for a wiki page. */
  getWikiPageProvenance: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/provenance",
    C.WikiPageProvenance,
  ),
  /** Workspace admin-only wiki Git sync configuration and last sync summary. */
  getWikiGitConfig: e("GET", "/api/v1/workspaces/:workspaceId/wiki/git", C.WikiGitConfig),
  /** Configures or updates the workspace wiki Git remote and encrypted token (admins only). */
  setWikiGitConfig: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/wiki/git",
    C.WikiGitConfig,
  ).body<T.WikiGitConfigInput>(),
  /** Removes the workspace wiki Git sync configuration and stored token (admins only). */
  deleteWikiGitConfig: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/git", NOTHING),
  /** Manually runs a wiki Git sync against the configured remote (admins only). */
  syncWikiGit: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/git/sync",
    C.WikiGitSyncResult,
  ).body<T.WikiGitSyncInput>(),
  /** The promotion's check alone, for the owner to read before promoting. */
  checkWikiPagePromotion: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/promotion/check",
    WikiPromotionReport,
  ),
  /** Draft (or archived) to official; findings block it until the owner overrides or proposes fixes. */
  promoteWikiPage: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/promote",
    WikiPromotionOutcome,
  ).body<PromoteWikiPageBody>(),
  listWikiWatchers: e("GET", WATCHERS, s.field("watchers", s.array(C.KnowledgeWatcher))).query<{
    pageId?: string;
    databaseId?: string;
  }>(),
  createWikiWatcher: e("POST", WATCHERS, C.KnowledgeWatcher).body<{
    name: string;
    databaseId: string;
    pageId?: string | null;
    sectorId?: string | null;
    query: WikiWatcherQuery;
    assertion: WikiWatcherAssertion;
  }>(),
  updateWikiWatcher: e("PATCH", `${WATCHERS}/:watcherId`, C.KnowledgeWatcher).body<{
    name?: string;
    status?: T.KnowledgeWatcherStatus;
    query?: WikiWatcherQuery;
    assertion?: WikiWatcherAssertion;
  }>(),
  deleteWikiWatcher: e("DELETE", `${WATCHERS}/:watcherId`, NOTHING),
  checkWikiWatcher: e("POST", `${WATCHERS}/:watcherId/check`, KnowledgeWatcherCheck),
  /** The official external FAQ a customer channel answers from, for the workspace or a sector. */
  getWikiFaq: e("GET", "/api/v1/workspaces/:workspaceId/wiki/faq", ExternalFaqPackage).query<{
    sectorId?: string;
  }>(),
};
