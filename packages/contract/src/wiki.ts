// Wiki pages, drafts, versions, links and properties.

import type { ActorRef } from "./common.ts";

/** `policy`: a rule Business CI checks actions against; `faq_external`: compiled for customer channels. */
export type WikiDocKind = "doc" | "faq_external" | "policy";

/** Promoting a draft to `official` runs the wiki CI. */
export type WikiDocStatus = "archived" | "draft" | "official";

/** Machine-checkable limits of a `policy` page (`{ "discountMaxPct": 15 }`). */
export type WikiPolicySpec = Record<string, unknown>;

/** A page cover: a built-in preset or an active Drive file the editor can see (no arbitrary URLs). */
export type WikiCover =
  | { kind: "preset"; positionY?: number; value: string }
  | { fileId: string; kind: "file"; positionY?: number };

export type KnowledgeWatcherStatus = "active" | "archived" | "paused";

/** Watches a premise of the wiki against a Base query; a broken condition raises `knowledge.premise_challenged`. */
export interface KnowledgeWatcher {
  id: string;
  assertion: Record<string, unknown>;
  createdAt: string;
  createdBy: ActorRef;
  databaseId: string;
  fireCount: number;
  lastCheckedAt: string | null;
  lastFiredAt: string | null;
  name: string;
  pageId: string | null;
  query: Record<string, unknown>;
  sectorId: string | null;
  status: KnowledgeWatcherStatus;
  updatedAt: string;
}

export interface WikiPageSummary {
  /** How an agent changes the page: directly or through a proposal a person reviews. */
  agentEdits: "direct" | "propose";
  altTitles: string[];
  cover?: WikiCover | null;
  docKind?: WikiDocKind;
  docStatus?: WikiDocStatus;
  excerpt: string;
  favorited?: boolean;
  folder: string;
  icon?: string | null;
  /** Stable page identifier (immutable across renames and access restrictions). */
  id?: string;
  isTemplate?: boolean;
  locked: boolean;
  /** Pinned official version in effect (equals `version` when `docStatus === "official"`, `< version` while under review, null otherwise). */
  officialVersion?: number | null;
  parentId?: string | null;
  pinned: boolean;
  /** Typed properties (`{ [propId]: value }`), defined by `listWikiProps`. */
  props: Record<string, unknown>;
  /** Only some people, agents or a channel's readers read it (the padlock in the tree). */
  restricted: boolean;
  /** Sector the page belongs to; null = global to the workspace. */
  sectorId?: string | null;
  slug: string;
  sortOrder?: number | null;
  sourceType: "obsidian" | null;
  tags: string[];
  title: string;
  untrusted?: boolean;
  untrustedReason?: string | null;
  updatedAt: string;
  updatedBy: ActorRef & { actingFor?: string };
  version: number;
}

/** Promotion record persisted on a promoted revision (or recovered from historical override events). */
export interface WikiPromotionMeta {
  brokenLinks: number;
  contradictions: number;
  exception: boolean;
  reason: string | null;
  /** Null when recovered from historical events recorded before `testModel` was stored. */
  testModel: boolean | null;
  uncheckedNeighbors: number;
}

export interface WikiVersion {
  at: string;
  author: ActorRef & { actingFor?: string };
  note: string | null;
  promotion?: WikiPromotionMeta | null;
  version: number;
}

export interface WikiPage extends WikiPageSummary {
  /** Who reads it, when the page is restricted (null: the whole workspace). */
  access: WikiAccess | null;
  /** Whether the reader may change who reads it: who created the page or an admin. */
  accessEditable: boolean;
  /** Whether the reader may change how agents edit this page (`agentEdits`). */
  agentEditsEditable: boolean;
  authors: ActorRef[];
  body: string;
  /** Live draft not yet published as a version. */
  draft: WikiDraft | null;
  editable: boolean;
  history: WikiVersion[];
  inboundLinks: { slug: string; title: string }[];
  reads: { agents: string[]; last: string | null; total: number };
  /** Only on rename: pages whose [[links]] were rewritten and the ones left alone (locked). */
  relinked?: { rewritten: { slug: string; title: string }[]; skipped: { slug: string; title: string }[] };
}

export interface WikiDraft {
  dirty: boolean;
  editedAt: string | null;
  editors: ActorRef[];
  parentVersion: number;
}

export interface WikiPanel {
  inboundLinks: { count: number; slug: string; snippet: string; title: string }[];
  /** Pages that mention the title (or an alternate title) without a [[link]]. */
  mentions: { slug: string; snippet: string; title: string }[];
  outgoing: {
    anchor: string | null;
    embed: boolean;
    label: string | null;
    page: { slug: string; title: string } | null;
    state: "broken_anchor" | "missing" | "ok" | "trashed";
    target: string;
  }[];
  outline: { level: number; line: number; text: string }[];
}

export interface WikiDiffLine {
  kind: "add" | "del" | "same";
  /** Changed line: segments with what changed inside it. */
  parts?: { kind: "add" | "del" | "same"; text: string }[];
  text: string;
}

export interface WikiDiff {
  from: WikiVersion & { title: string };
  /** Lines with context; `null` is a collapsed run of unchanged lines. */
  lines: (WikiDiffLine | { count: number; kind: "gap" })[];
  props: { after: string; before: string; name: string; propId: string }[];
  stats: { added: number; removed: number };
  to: WikiVersion & { title: string };
}

export interface WikiTrashedPage {
  canPurge: boolean;
  deletedAt: string;
  deletedBy: ActorRef | null;
  expungeAt: string;
  folder: string;
  slug: string;
  title: string;
}

/** Property definition, as the contract sees it. */
export interface WikiPropDef {
  id: string;
  groups?: { done: string[]; inProgress: string[]; todo: string[] };
  name: string;
  numberFormat?: "currency_brl" | "currency_usd" | "percent" | "plain";
  options?: { id: string; color?: string; name: string }[];
  type: string;
  withTime?: boolean;
}

export interface WikiVaultImportResult {
  attachments: number;
  created: number;
  failed: { error: string; path: string }[];
  propsCreated: string[];
  skipped: number;
}

export interface WikiAttachment {
  contentType: string | null;
  fileId: string;
  path: string;
}

/** Who reads a restricted page, with the names for the screen. */
export type WikiAccess =
  | { channelId: string; channelName: string | null; kind: "channel" }
  | {
      agents: { id: string; name: string | null }[];
      kind: "private";
      people: { id: string; name: string | null }[];
    };

/** The body of `createWikiPage`. */
export interface CreateWikiPageInput {
  access?: WikiAccessInput;
  altTitles?: string[];
  body?: string;
  cover?: WikiCover | null;
  /** A new page is a draft whatever its kind: official only through `promoteWikiPage`. */
  docKind?: WikiDocKind;
  folder?: string;
  fromTemplateId?: string;
  icon?: string | null;
  /** When true with `parentId` and no explicit `access`, copy the parent's current access inside the creation transaction. */
  inheritParentAccess?: boolean;
  isTemplate?: boolean;
  parentId?: string | null;
  policySpec?: WikiPolicySpec | null;
  props?: Record<string, unknown>;
  sectorId?: string | null;
  sortOrder?: number | null;
  tags?: string[];
  title?: string;
}

/** The body of `moveWikiPage`: change folder, parent page (`null` moves to root), and/or sibling sort order. */
export interface WikiMoveInput {
  folder?: string;
  parentId?: string | null;
  sortOrder?: number | null;
}

/** The body of `setWikiPageAccess`: null gives the page back to the whole workspace. Who asks is always in `private`. */
export type WikiAccessInput =
  | null
  | { channelId: string; kind: "channel" }
  | { agentIds: string[]; kind: "private"; userIds: string[] };

/** A quoted passage (TextQuoteSelector): the text and a little of what comes before and after. */
export interface WikiAnchor {
  /**
   * Where the quote started in the text the comment was made on. On every read the passage is looked for there
   * first; it also picks among passages with the same context. If the whole context is gone, the occurrence
   * that keeps the most of it holds the comment only if it keeps 60% of it or one whole side of at least 8
   * characters; otherwise the comment is an orphan.
   */
  position?: number;
  prefix: string;
  quote: string;
  suffix: string;
}

export interface WikiComment {
  /** The agent asked to act on the comment. */
  agentId: string | null;
  anchor: WikiAnchor | null;
  /** `orphan`: the passage is gone from the published text. */
  anchorState: "ok" | "orphan" | null;
  author: ActorRef & { actingFor?: string };
  body: string;
  createdAt: string;
  /** When the thread was resolved, and by whom (null while open). */
  handledAt: string | null;
  handledBy: ActorRef | null;
  id: string;
  /** A reply: the comment it answers (always the thread's first comment). */
  parentId: string | null;
  status: "open" | "resolved";
}

export interface WikiHunk {
  id: string;
  newStr: string;
  oldStr: string;
  status: "accepted" | "pending" | "rejected" | "stale";
}

export interface WikiProposal {
  author: ActorRef & { actingFor?: string };
  createdAt: string;
  /** When the last pending change was decided, and by whom (null while pending). */
  handledAt: string | null;
  handledBy: ActorRef | null;
  hunks: WikiHunk[];
  id: string;
  note: string;
  /** The page version the proposal's changes were checked against (the latest when it was made). */
  parentVersion: number;
  status: "done" | "pending";
}

export interface WikiAnnotations {
  comments: WikiComment[];
  proposals: WikiProposal[];
}

/** The body of `createWikiPageComment`. */
export interface WikiCommentInput {
  /**
   * "Act on this comment": validates that the agent is active in the workspace and both the commenter and the
   * agent can read the page, persists `agentId`, and sends the request in the commenter's DM with it after commit.
   */
  agentId?: string;
  anchor?: WikiAnchor;
  body: string;
  parentId?: string;
}

/** The body of `decideWikiAnnotation`: each pending change of the proposal, accepted or rejected. */
export interface WikiDecisionInput {
  decisions: { accept: boolean; hunkId: string }[];
}

export interface WikiDecision {
  page: WikiPage;
  proposal: WikiProposal;
}

export interface WikiChange {
  action: "comment" | "create" | "move" | "proposal" | "rename" | "restore" | "trash" | "update";
  at: string;
  author: ActorRef & { actingFor?: string };
  detail: string | null;
  id: string;
  /** Null: the page is in the trash. */
  slug: string | null;
  title: string;
}

/** index.md: the pages the reader reads, by folder, each with a one-line summary. */
export interface WikiIndex {
  markdown: string;
  pages: number;
  updatedAt: string | null;
}

export type WikiCheckFinding =
  | { kind: "orphan"; page: { slug: string; title: string } }
  | {
      kind: "broken_link";
      page: { slug: string; title: string };
      state: "missing" | "trashed";
      target: string;
    }
  | {
      kind: "contradiction";
      pages: [{ slug: string; title: string }, { slug: string; title: string }];
      summary: string;
    };

export interface WikiCheckReport {
  findings: WikiCheckFinding[];
  ranAt: string | null;
  /** No Anthropic key: the contradictions were not checked by a real model. */
  testModel: boolean;
}

export interface WikiGraph {
  /** The local graph: the page at its center (null: the whole wiki). */
  center: string | null;
  edges: { from: string; to: string }[];
  nodes: { folder: string; slug: string; title: string }[];
}

export interface WikiTopRead {
  agents: string[];
  slug: string;
  title: string;
  total: number;
}

export type WikiAuthorKind = "person" | "agent";

export type WikiProvenanceBlockType =
  | "blockquote"
  | "code"
  | "heading"
  | "list"
  | "paragraph"
  | "table"
  | "thematic_break"
  | "toggle";

export interface WikiProvenanceBlock {
  author: ActorRef & { actingFor?: string };
  authorKind: WikiAuthorKind;
  blockIndex: number;
  blockType: WikiProvenanceBlockType;
  endLine: number;
  source: "live" | "revision";
  startLine: number;
  textHash: string;
  updatedAt: string;
  version: number | null;
}

export interface WikiProvenanceLine {
  author: ActorRef & { actingFor?: string };
  authorKind: WikiAuthorKind;
  line: number;
  source: "live" | "revision";
  updatedAt: string;
  version: number | null;
}

export interface WikiPageProvenance {
  blocks: WikiProvenanceBlock[];
  hasLiveEdits: boolean;
  lines: WikiProvenanceLine[];
  version: number;
}

export type WikiGitConflictKind =
  | "branch_missing"
  | "content"
  | "delete_modify"
  | "frontmatter_error"
  | "path_unsupported"
  | "restricted_collision";

export interface WikiGitConflict {
  detail?: string | null;
  kind: WikiGitConflictKind;
  localContent: string | null;
  path: string;
  remoteContent: string | null;
  slug: string | null;
  title: string;
}

export interface WikiGitSyncSummary {
  at: string;
  commitSha: string | null;
  conflicts: WikiGitConflict[];
  created: number;
  deleted: number;
  pushed: number;
  skippedRestricted: number;
  status: "conflict" | "error" | "ok";
  updated: number;
}

export interface WikiGitConfig {
  baseDir: string;
  branch: string;
  configured: boolean;
  hasToken: boolean;
  lastCommitSha: string | null;
  lastError: string | null;
  lastSync: WikiGitSyncSummary | null;
  lastSyncAt: string | null;
  remoteUrl: string | null;
  tokenPreview: string | null;
  username: string | null;
}

export interface WikiGitConfigInput {
  baseDir?: string;
  branch?: string;
  remoteUrl: string;
  token?: string | null;
  username?: string | null;
}

export interface WikiGitSyncInput {
  direction?: "both" | "pull" | "push";
  message?: string;
}

export interface WikiGitSyncResult {
  config: WikiGitConfig;
  summary: WikiGitSyncSummary;
}

/** Entity kinds that can be referenced with opaque `@(vanr:<kind>:<id>)` inline mentions in wiki Markdown. */
export type WikiMentionKind = "person" | "agent" | "sector" | "base" | "row" | "issue";
export const WIKI_MENTION_KINDS = [
  "person",
  "agent",
  "sector",
  "base",
  "row",
  "issue",
] as const satisfies readonly WikiMentionKind[];

/** Candidate kinds returned by the wiki `@` mention search (includes wiki pages alongside entity mentions). */
export type WikiMentionSearchKind = "page" | "person" | "agent" | "sector" | "base" | "row" | "issue";
export const WIKI_MENTION_SEARCH_KINDS = [
  "page",
  "person",
  "agent",
  "sector",
  "base",
  "row",
  "issue",
] as const satisfies readonly WikiMentionSearchKind[];

/** One active, reader-visible candidate returned by `GET /wiki/mentions`. */
export interface WikiMentionCandidate {
  folder?: string | null;
  href: string;
  icon?: string | null;
  id: string;
  kind: WikiMentionSearchKind;
  label: string;
  slug?: string | null;
  subtitle?: string | null;
}

/** Opaque entity mention reference sent to `POST /wiki/mentions/resolve`. */
export interface WikiMentionRef {
  id: string;
  kind: WikiMentionKind;
}

/**
 * ACL-evaluated resolution of one opaque mention reference for the current reader.
 * When `accessible` is `false`, `label`, `subtitle` and `href` are always `null`.
 */
export interface WikiResolvedMention {
  accessible: boolean;
  href: string | null;
  id: string;
  kind: WikiMentionKind;
  label: string | null;
  subtitle?: string | null;
}

/** Query parameters of `GET /wiki/mentions`. */
export interface WikiMentionsSearchQuery {
  kind?: WikiMentionSearchKind;
  limit?: number;
  q?: string;
}

/** Response body of `GET /wiki/mentions`. */
export interface WikiMentionsSearchResult {
  items: WikiMentionCandidate[];
}

/** Request body of `POST /wiki/mentions/resolve`. */
export interface ResolveWikiMentionsInput {
  refs: WikiMentionRef[];
}

/** Response body of `POST /wiki/mentions/resolve`. */
export interface ResolveWikiMentionsResult {
  mentions: WikiResolvedMention[];
}
