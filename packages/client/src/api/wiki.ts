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

export type WikiAppendSource =
  | { kind: "message"; messageId: string; channelId: string }
  | { kind: "debate"; debateId: string }
  | { kind: "assignment"; assignmentId: string };

const Pages = s.field("pages", s.array(C.WikiPageSummary));
const WATCHERS = "/api/v1/workspaces/:workspaceId/wiki/watchers" as const;

export interface WikiWatcherQuery {
  tableId?: string;
  filter?: T.BaseFilter | null;
  agg: T.BaseChartAgg;
  prop?: string;
}

export interface WikiWatcherAssertion {
  op: "lt" | "lte" | "gt" | "gte" | "eq" | "neq";
  value: number;
}

export interface PromoteWikiPageExpect {
  reportHash: string;
}

export interface PromoteWikiPageBody {
  parentVersion: number;
  resolution?: "cancel" | "override" | "propose";
  reason?: string;
  proposals?: {
    slug: string;
    targetVersion?: number;
    note?: string;
    edits: { oldStr: string; newStr: string }[];
  }[];
  expect?: PromoteWikiPageExpect;
}

export const wiki = {
  listWikiPages: e("GET", "/api/v1/workspaces/:workspaceId/wiki/pages", Pages),
  getWikiSearch: e("GET", "/api/v1/workspaces/:workspaceId/wiki/search", Pages).query<{ q: string }>(),
  searchWikiMentions: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/mentions",
    C.WikiMentionsSearchResult,
  ).query<T.WikiMentionsSearchQuery>(),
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
    /** Fails with `page_changed` if a newer version exists. */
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
    agentEdits?: "direct" | "propose";
    docKind?: T.WikiDocKind;
    /** `official` is only set via `promoteWikiPage`. */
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
  favoriteWikiPage: e("POST", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/favorite", NOTHING),
  unfavoriteWikiPage: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/favorite", NOTHING),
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
  setWikiPageAccess: e("PUT", "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/access", C.WikiPage).body<{
    access: T.WikiAccessInput;
  }>(),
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
  getWikiPageProvenance: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/provenance",
    C.WikiPageProvenance,
  ),
  getWikiGitConfig: e("GET", "/api/v1/workspaces/:workspaceId/wiki/git", C.WikiGitConfig),
  setWikiGitConfig: e(
    "PUT",
    "/api/v1/workspaces/:workspaceId/wiki/git",
    C.WikiGitConfig,
  ).body<T.WikiGitConfigInput>(),
  deleteWikiGitConfig: e("DELETE", "/api/v1/workspaces/:workspaceId/wiki/git", NOTHING),
  syncWikiGit: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/git/sync",
    C.WikiGitSyncResult,
  ).body<T.WikiGitSyncInput>(),
  checkWikiPagePromotion: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/promotion/check",
    WikiPromotionReport,
  ),
  promoteWikiPage: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/promote",
    WikiPromotionOutcome,
  ).body<PromoteWikiPageBody>(),
  promoteWikiPageTrust: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/wiki/pages/:pageId/promote-trust",
    C.WikiPage,
  ).body<{ parentVersion: number; note?: string }>(),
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
  getWikiFaq: e("GET", "/api/v1/workspaces/:workspaceId/wiki/faq", ExternalFaqPackage).query<{
    sectorId?: string;
  }>(),
};
