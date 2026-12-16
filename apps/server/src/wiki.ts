// The workspace's wiki: markdown pages with versions, folders, tags, typed properties, alternate titles,
// [[page]] links (page_links table), a 30-day trash and the agents' reads. Every saved version updates the
// links, the search (seam 5) and the page's live session, if there is one.
import type {
  ActorRef,
  WikiAccessInput,
  WikiCover,
  WikiDocKind,
  WikiDocStatus,
  WikiDraft,
  WikiMoveInput,
  WikiPage,
  WikiPageProvenance,
  WikiPageSummary,
  WikiPolicySpec,
  WikiPromotionMeta,
  WikiVersion,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import type { BlobStore } from "@vanr/engine/blobs";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { applyProps, type PropDef, type PropError, type Props } from "@vanr/engine/props";
import { slugify } from "@vanr/engine/wiki/links";
import { stripWikiMentions } from "@vanr/engine/wiki/mentions";
import {
  deriveWikiProvenance,
  type LiveProvenanceStep,
  type RevisionSnapshot,
} from "@vanr/engine/wiki/provenance";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "./context";
import { isUniqueViolation, pgCode, pgConstraint } from "./db-errors";
import { visibleFilesSql } from "./drive";
import { forbidden, HttpError, notFound } from "./http";
import { reindex, reindexMany, unindex } from "./search-index";
import {
  accessView,
  audienceWithin,
  canReadPage,
  parseAccess,
  readablePagesSql,
  type WikiAccess,
  type WikiViewer,
} from "./wiki-access";
import { logChange } from "./wiki-changes";
import { checkLinks, inboundFor, namesOf, reresolveLinks, syncLinks } from "./wiki-links";

const {
  domainEvents,
  files,
  knowledgePages,
  pageRevisions,
  wikiPageViews,
  wikiPageDocs,
  wikiPageFavorites,
  wikiPropSchemas,
  members,
  sectorMembers,
} = schema;
export type WikiRow = typeof knowledgePages.$inferSelect;
export type Author = ActorRef & { actingFor?: string };

/** Whether the page's current tip version is itself official. */
export const isTipOfficial = (row: Pick<WikiRow, "docStatus">) => row.docStatus === "official";

/** Whether the page has an active official version (either the tip itself, or an earlier pinned version). */
export const hasActiveOfficial = (row: Pick<WikiRow, "docStatus" | "officialVersion">) =>
  row.docStatus === "official" || row.officialVersion !== null;

/** Whether the page is governed rather than a plain draft (active official version or archived). */
export const isGovernedStatus = (row: Pick<WikiRow, "docStatus" | "officialVersion">) =>
  hasActiveOfficial(row) || row.docStatus === "archived";

/** Alias used by all official readers to LEFT JOIN the pinned official revision in `page_revisions`. */
export const officialRev = alias(pageRevisions, "official_rev");

/** SQL predicate: the page has an active official version (tip official, or diverged with its pinned revision present). */
export const hasActiveOfficialSql = () =>
  or(
    eq(knowledgePages.docStatus, "official"),
    and(
      eq(knowledgePages.docStatus, "draft"),
      isNotNull(knowledgePages.officialVersion),
      isNotNull(officialRev.pageId),
    ),
  ) as SQL;

/** SQL predicate: the page's tip diverged from its pinned official version (`draft` with `official_version`). */
export const divergedOfficialSql = () =>
  and(eq(knowledgePages.docStatus, "draft"), isNotNull(knowledgePages.officialVersion)) as SQL;

/** Effective official version number for a page with an active official version. */
export const officialVersionExpr = () =>
  sql<number>`coalesce(${knowledgePages.officialVersion}, ${knowledgePages.version})`;

/** LEFT JOIN condition pairing each page with its pinned official revision. */
export const officialRevisionJoinOn = () =>
  and(eq(officialRev.pageId, knowledgePages.id), eq(officialRev.version, officialVersionExpr())) as SQL;

/**
 * Projected fields of the pinned official version. Falls back to `knowledge_pages` ONLY when the tip itself
 * is official (`doc_status = 'official'`); when diverged (`draft`), requires the pinned `page_revisions` row
 * so draft tip content or metadata can never leak as official.
 */
export const officialColumns = {
  version: officialVersionExpr(),
  title: sql<string>`case when ${officialRev.pageId} is not null then ${officialRev.title} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.title} else null end`,
  body: sql<string>`case when ${officialRev.pageId} is not null then ${officialRev.body} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.body} else null end`,
  docKind: sql<WikiDocKind>`case when ${officialRev.docKind} is not null then ${officialRev.docKind} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.docKind} else null end`,
  sectorId: sql<
    string | null
  >`case when ${officialRev.docKind} is not null then ${officialRev.sectorId} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.sectorId} else null end`,
  policySpec: sql<WikiPolicySpec | null>`case when ${officialRev.docKind} is not null then ${officialRev.policySpec} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.policySpec} else null end`,
};

export const officialDocKindIs = (kind: WikiDocKind): SQL => sql`${officialColumns.docKind} = ${kind}`;
export const officialSectorIsNull = (): SQL => sql`${officialColumns.sectorId} is null`;
export const officialSectorEq = (sectorId: string): SQL => sql`${officialColumns.sectorId} = ${sectorId}`;
export const officialSectorScope = (sectorId: string): SQL =>
  or(officialSectorIsNull(), officialSectorEq(sectorId)) as SQL;
export const officialSectorIn = (sectorIds: readonly string[]): SQL =>
  sectorIds.length > 0
    ? (or(
        officialSectorIsNull(),
        sql`${officialColumns.sectorId} in (${sql.join(
          sectorIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      ) as SQL)
    : officialSectorIsNull();

export function parsePolicySpec(raw: unknown): WikiPolicySpec | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as WikiPolicySpec)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? (raw as WikiPolicySpec) : null;
}

export const MAX_BODY = 500_000;
export const MAX_ICON = 64;
export const DEFAULT_UNTITLED_TITLE = "Untitled";
export const COVER_PRESET_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Characters that break a [[link]] by title (Obsidian rejects them too; the vault import strips them). */
export const TITLE_BREAKS_LINK = /[[\]|#^]/;

/**
 * Text with a NUL character anywhere (Postgres text can't hold it): rejected at the border with 400, in a
 * value or a key, however deep.
 */
export function rejectNul(value: unknown): void {
  const has = (v: unknown): boolean =>
    typeof v === "string"
      ? v.includes("\0")
      : Array.isArray(v)
        ? v.some(has)
        : v !== null && typeof v === "object"
          ? Object.entries(v).some(([k, x]) => k.includes("\0") || has(x))
          : false;
  if (has(value)) throw new HttpError(400, "wiki.invalid_text", "Text can't contain a NUL character");
}

function checkTitle(title: string) {
  if (TITLE_BREAKS_LINK.test(title))
    throw new HttpError(400, "wiki.title_chars", "A page title can't have [ ] | # or ^");
}

export function checkIcon(icon: string | null | undefined): string | null | undefined {
  if (icon === undefined || icon === null) return icon;
  rejectNul(icon);
  const trimmed = icon.trim();
  if (!trimmed || trimmed.length > MAX_ICON)
    throw new HttpError(400, "wiki.icon", `Page icon must be 1 to ${MAX_ICON} characters`);
  return trimmed;
}

export function checkCoverShape(cover: WikiCover | null | undefined): void {
  if (cover === undefined || cover === null) return;
  rejectNul(cover);
  if (
    cover.positionY !== undefined &&
    (!Number.isFinite(cover.positionY) || cover.positionY < 0 || cover.positionY > 100)
  ) {
    throw new HttpError(400, "wiki.cover", "Cover positionY must be between 0 and 100");
  }
  if (cover.kind === "preset") {
    if (typeof cover.value !== "string" || !COVER_PRESET_RE.test(cover.value))
      throw new HttpError(400, "wiki.cover", "Invalid cover preset");
    return;
  }
  if (cover.kind === "file") {
    if (typeof cover.fileId !== "string" || cover.fileId.length < 1 || cover.fileId.length > 64)
      throw new HttpError(400, "wiki.cover", "Invalid cover fileId");
    return;
  }
  throw new HttpError(400, "wiki.cover", "Invalid cover");
}

export async function isVisibleCoverFile(
  tx: Tx,
  workspaceId: string,
  who: ActorRef,
  fileId: string,
): Promise<boolean> {
  const [file] = await tx
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.id, fileId),
        eq(files.workspaceId, workspaceId),
        isNull(files.deletedAt),
        visibleFilesSql(who, workspaceId),
      ),
    )
    .for("share");
  return !!file;
}

export async function requireVisibleCover(
  tx: Tx,
  workspaceId: string,
  who: ActorRef,
  cover: WikiCover | null | undefined,
): Promise<void> {
  if (!cover) return;
  checkCoverShape(cover);
  if (cover.kind === "file" && !(await isVisibleCoverFile(tx, workspaceId, who, cover.fileId))) {
    throw new HttpError(400, "wiki.cover.file", "Pick an active file you can see");
  }
}

async function resolveInheritedCover(
  tx: Tx,
  workspaceId: string,
  who: ActorRef,
  cover: WikiCover | null,
): Promise<WikiCover | null> {
  if (!cover) return null;
  if (cover.kind === "preset") return cover;
  return (await isVisibleCoverFile(tx, workspaceId, who, cover.fileId)) ? cover : null;
}
const EXCERPT = 160;
export const EXCERPT_PREFIX_LEN = 2048;
const TRASH_DAYS = 30;
const MAX_ALT_TITLES = 20;

export function normalizeFolder(folder: string | undefined): string {
  return (folder ?? "")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..")
    .join("/")
    .slice(0, 200);
}

function normalizeTags(tags: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const t of tags ?? []) {
    const v = t.trim().replace(/^#/, "").toLowerCase().slice(0, 40);
    if (v) out.add(v);
    if (out.size === 20) break;
  }
  return [...out];
}

function normalizeAltTitles(aliases: string[] | undefined, title: string): string[] {
  const out: string[] = [];
  const seen = new Set([title.toLowerCase()]);
  for (const a of aliases ?? []) {
    const v = a
      .replace(/[[\]|#^]/g, "")
      .trim()
      .slice(0, 200);
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
    if (out.length === MAX_ALT_TITLES) break;
  }
  return out;
}

/**
 * `[[target#…|…]]` (or `![[…]]`) → `target`, as `/!?\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g` would replace it,
 * in one pass: the inner text runs to the first `]`. That expression rescanned the rest of the text from
 * every `[[` with no closing.
 */
function linkTargets(text: string): string {
  const stop = new Int32Array(text.length + 1).fill(text.length);
  for (let i = text.length - 1; i >= 0; i--) stop[i] = text[i] === "]" ? i : (stop[i + 1] as number);
  let out = "";
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const bang = text[i] === "!" && text.startsWith("[[", i + 1);
    if (!bang && !text.startsWith("[[", i)) continue;
    const from = i + (bang ? 3 : 2);
    const k = stop[from] as number;
    const first = text[from];
    if (k === from || first === "|" || first === "#" || text[k + 1] !== "]") continue;
    const inner = text.slice(from, k);
    const cut = inner.search(/[|#]/);
    out += text.slice(last, i) + (cut < 0 ? inner : inner.slice(0, cut));
    last = k + 2;
    i = k + 1;
  }
  return out + text.slice(last);
}

export function excerptOf(body: string): string {
  const plain = linkTargets(
    stripWikiMentions(body.replace(/```[\s\S]*?```/g, " ").replace(/%%[\s\S]*?%%/g, " "), " "),
  )
    .replace(/[#>*_`~[\]()!-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > EXCERPT ? `${plain.slice(0, EXCERPT - 1)}…` : plain;
}

/**
 * Computes the exact `excerptOf(fullBody)` from a strict prefix of `fullBody`, or returns `null` when
 * the suffix past the prefix could still alter the first `EXCERPT` normalized characters or the `…`
 * truncation decision (e.g. an unclosed code fence, `%%` comment, `@(vanr:...` mention, `[[target|alias`
 * cut at the boundary, or fewer than `EXCERPT + 1` stable normalized characters).
 */
export function excerptFromPrefix(prefix: string): string | null {
  const afterFences = prefix.replace(/```[\s\S]*?```/g, " ");
  const fenceIdx = afterFences.indexOf("```");
  const s1 = fenceIdx >= 0 ? afterFences.slice(0, fenceIdx) : afterFences.replace(/`{1,2}$/, "");

  const afterComments = s1.replace(/%%[\s\S]*?%%/g, " ");
  const commentIdx = afterComments.indexOf("%%");
  const s2Raw =
    commentIdx >= 0
      ? afterComments.slice(0, commentIdx)
      : afterComments.endsWith("%")
        ? afterComments.slice(0, -1)
        : afterComments;

  const lastAt = s2Raw.lastIndexOf("@");
  let s2Safe = s2Raw;
  if (lastAt >= 0 && s2Raw.length - lastAt <= 160) {
    const tail = s2Raw.slice(lastAt);
    if (
      "@(vanr:".startsWith(tail) ||
      (tail.startsWith("@(vanr:") && !tail.includes(")") && /^[A-Za-z0-9_.:-]*$/.test(tail.slice(7)))
    ) {
      s2Safe = s2Raw.slice(0, lastAt);
    }
  }
  const s2 = stripWikiMentions(s2Safe, " ");

  const len = s2.length;
  const stop = new Int32Array(len + 1).fill(len);
  for (let i = len - 1; i >= 0; i--) stop[i] = s2[i] === "]" ? i : (stop[i + 1] as number);
  let out = "";
  let last = 0;
  let cutPos = len;
  for (let i = 0; i < len; i++) {
    const ch = s2[i];
    if (ch === "!" && i + 2 >= len && (i + 1 === len || s2[i + 1] === "[")) {
      cutPos = i;
      break;
    }
    if (ch === "[" && i + 1 === len) {
      cutPos = i;
      break;
    }
    const bang = ch === "!" && s2.startsWith("[[", i + 1);
    if (!bang && !s2.startsWith("[[", i)) continue;
    const from = i + (bang ? 3 : 2);
    const k = stop[from] as number;
    const first = s2[from];
    if (from < len && (k === from || first === "|" || first === "#")) continue;
    if (k >= len - 1) {
      cutPos = i;
      break;
    }
    if (s2[k + 1] !== "]") continue;
    const inner = s2.slice(from, k);
    const cut = inner.search(/[|#]/);
    out += s2.slice(last, i) + (cut < 0 ? inner : inner.slice(0, cut));
    last = k + 2;
    i = k + 1;
  }
  const safeOut = out + s2.slice(last, cutPos);

  const plain = safeOut
    .replace(/[#>*_`~[\]()!-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > EXCERPT ? `${plain.slice(0, EXCERPT - 1)}…` : null;
}

/**
 * Who asks for the page: a reader (a person, an agent or both, with the per-page access) or the server
 * itself (the live session loading a document, a rename's relinking), which sees the whole workspace.
 */
export type Reader = WikiViewer | { workspaceId: string; system: true };
const readerWhere = (r: Reader) => ("system" in r ? undefined : readablePagesSql(r));
export function readerFilesWhere(r: Reader): SQL | undefined {
  if ("system" in r) return undefined;
  const parts: SQL[] = [];
  if (r.userId) parts.push(visibleFilesSql({ type: "person", id: r.userId }, r.workspaceId));
  if (r.agentId) parts.push(visibleFilesSql({ type: "agent", id: r.agentId }, r.workspaceId));
  if (parts.length === 0) return isNull(files.channelId);
  return parts.length === 1 ? parts[0] : and(...parts);
}
export const viewerOf = (me: WorkspaceMember): WikiViewer => ({
  workspaceId: me.workspaceId,
  userId: me.userId,
});
export const viewerOfAuthor = (workspaceId: string, author: Author): WikiViewer => {
  if (author.type === "person") return { workspaceId, userId: author.id };
  return author.actingFor
    ? { workspaceId, userId: author.actingFor, agentId: author.id }
    : { workspaceId, agentId: author.id };
};

export const canEditPage = (row: WikiRow, me: WorkspaceMember | null) =>
  !!me && !row.deletedAt && (!row.locked || can(me.role, "configure"));

export interface ReaderProjection {
  favorites: Set<string>;
  readableParents: Set<string>;
  visibleCoverFiles: Set<string>;
}

/** Projects a cover for a reader: presets pass through; Drive files pass only if active and visible. */
export function projectCover(
  cover: WikiCover | null,
  visibleCoverFiles?: ReadonlySet<string>,
): WikiCover | null {
  if (!cover) return null;
  if (cover.kind === "preset") return cover;
  return visibleCoverFiles?.has(cover.fileId) ? cover : null;
}

/**
 * Batch reader projection for list, search and detail views: resolves which pages the current user
 * favorited, which referenced `parentId` rows are active and readable, and which Drive `cover.fileId`
 * values are active and visible to this reader (preserving person+agent intersection).
 */
export async function projectForReader(
  db: Db | Tx,
  reader: Reader,
  rows: readonly { id: string; parentId: string | null; cover: WikiCover | null }[],
): Promise<ReaderProjection> {
  const favorites = new Set<string>();
  const readableParents = new Set<string>();
  const visibleCoverFiles = new Set<string>();
  if (rows.length === 0) return { favorites, readableParents, visibleCoverFiles };
  const pageIds = rows.map((r) => r.id);
  const parentIds = [...new Set(rows.flatMap((r) => (r.parentId ? [r.parentId] : [])))];
  const coverFileIds = [...new Set(rows.flatMap((r) => (r.cover?.kind === "file" ? [r.cover.fileId] : [])))];
  const userId = "system" in reader ? undefined : reader.userId;

  const favTask = async () => {
    if (!userId) return;
    for (let i = 0; i < pageIds.length; i += 10_000) {
      const chunk = pageIds.slice(i, i + 10_000);
      const favRows = await db
        .select({ pageId: wikiPageFavorites.pageId })
        .from(wikiPageFavorites)
        .where(
          and(
            eq(wikiPageFavorites.workspaceId, reader.workspaceId),
            eq(wikiPageFavorites.userId, userId),
            inArray(wikiPageFavorites.pageId, chunk),
          ),
        );
      for (const r of favRows) favorites.add(r.pageId);
    }
  };

  const parentTask = async () => {
    if (parentIds.length === 0) return;
    for (let i = 0; i < parentIds.length; i += 10_000) {
      const chunk = parentIds.slice(i, i + 10_000);
      const parentRows = await db
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, reader.workspaceId),
            inArray(knowledgePages.id, chunk),
            isNull(knowledgePages.deletedAt),
            readerWhere(reader),
          ),
        );
      for (const r of parentRows) readableParents.add(r.id);
    }
  };

  const coverTask = async () => {
    if (coverFileIds.length === 0) return;
    const filesWhere = readerFilesWhere(reader);
    for (let i = 0; i < coverFileIds.length; i += 10_000) {
      const chunk = coverFileIds.slice(i, i + 10_000);
      const fileRows = await db
        .select({ id: files.id })
        .from(files)
        .where(
          and(
            eq(files.workspaceId, reader.workspaceId),
            inArray(files.id, chunk),
            isNull(files.deletedAt),
            filesWhere,
          ),
        );
      for (const r of fileRows) visibleCoverFiles.add(r.id);
    }
  };

  await Promise.all([favTask(), parentTask(), coverTask()]);
  return { favorites, readableParents, visibleCoverFiles };
}

export function toSummary(
  row: WikiRow,
  projection?: { favorited?: boolean; parentId?: string | null; cover?: WikiCover | null },
): WikiPageSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    folder: row.folder,
    tags: row.tags,
    excerpt: excerptOf(row.body),
    sourceType: row.sourceType ?? null,
    pinned: row.pinned,
    locked: row.locked,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    props: row.props,
    altTitles: row.aliases,
    restricted: row.access !== null,
    agentEdits: row.agentEdits,
    docKind: row.docKind,
    docStatus: row.docStatus,
    officialVersion: row.officialVersion ?? null,
    sectorId: row.sectorId,
    parentId: projection ? (projection.parentId ?? null) : null,
    sortOrder: row.sortOrder ?? null,
    icon: row.icon ?? null,
    cover: projection ? (projection.cover ?? null) : projectCover(row.cover),
    isTemplate: row.isTemplate,
    favorited: projection?.favorited ?? false,
  };
}

/**
 * A page by its slug. One in the trash only with `trashed: true`. A page the reader doesn't read is 404,
 * like one that doesn't exist.
 */
export async function pageBySlug(
  db: Db,
  reader: Reader,
  slug: string,
  opts: { trashed?: boolean } = {},
): Promise<WikiRow> {
  const [row] = await db
    .select()
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, reader.workspaceId),
        eq(knowledgePages.slug, slug),
        opts.trashed ? isNotNull(knowledgePages.deletedAt) : isNull(knowledgePages.deletedAt),
        readerWhere(reader),
      ),
    );
  if (!row) throw notFound("Page not found");
  return row;
}

/** Pages outside the trash that the reader reads. */
export async function allPages(db: Db, reader: Reader, opts?: { limit?: number }): Promise<WikiRow[]> {
  const query = db
    .select()
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, reader.workspaceId),
        isNull(knowledgePages.deletedAt),
        readerWhere(reader),
      ),
    )
    .orderBy(asc(knowledgePages.folder), asc(knowledgePages.title));
  return opts?.limit !== undefined ? query.limit(opts.limit) : query;
}

export interface WikiPageNode {
  slug: string;
  title: string;
  folder: string;
}

/** Light page rows for the graph: slug, title and folder only, without loading page bodies. */
export async function listPageNodes(db: Db, reader: Reader): Promise<WikiPageNode[]> {
  return db
    .select({
      slug: knowledgePages.slug,
      title: knowledgePages.title,
      folder: knowledgePages.folder,
    })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, reader.workspaceId),
        isNull(knowledgePages.deletedAt),
        readerWhere(reader),
      ),
    )
    .orderBy(asc(knowledgePages.folder), asc(knowledgePages.title));
}

function hasMoreThanCodePoints(s: string, limit: number): boolean {
  if (s.length <= limit) return false;
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
    if (count > limit) return true;
  }
  return false;
}

/**
 * Page summaries for `GET /wiki/pages`, reading only a prefix of each body and falling back to full
 * bodies inside the same REPEATABLE READ snapshot only for rows whose prefix cannot guarantee the
 * exact `excerptOf(body)` output.
 */
export async function listPageSummaries(
  db: Db,
  reader: Reader,
  opts?: { limit?: number },
): Promise<WikiPageSummary[]> {
  return snapshot(db, async (tx) => {
    const query = tx
      .select({
        id: knowledgePages.id,
        slug: knowledgePages.slug,
        title: knowledgePages.title,
        folder: knowledgePages.folder,
        tags: knowledgePages.tags,
        bodyPrefix: sql<string>`left(${knowledgePages.body}, ${EXCERPT_PREFIX_LEN + 1})`,
        sourceType: knowledgePages.sourceType,
        pinned: knowledgePages.pinned,
        locked: knowledgePages.locked,
        version: knowledgePages.version,
        updatedAt: knowledgePages.updatedAt,
        updatedBy: knowledgePages.updatedBy,
        props: knowledgePages.props,
        aliases: knowledgePages.aliases,
        restricted: sql<boolean>`${knowledgePages.access} is not null`,
        agentEdits: knowledgePages.agentEdits,
        docKind: knowledgePages.docKind,
        docStatus: knowledgePages.docStatus,
        officialVersion: knowledgePages.officialVersion,
        sectorId: knowledgePages.sectorId,
        parentId: knowledgePages.parentId,
        sortOrder: knowledgePages.sortOrder,
        icon: knowledgePages.icon,
        cover: knowledgePages.cover,
        isTemplate: knowledgePages.isTemplate,
      })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, reader.workspaceId),
          isNull(knowledgePages.deletedAt),
          readerWhere(reader),
        ),
      )
      .orderBy(asc(knowledgePages.folder), asc(knowledgePages.title));
    const rows = opts?.limit !== undefined ? await query.limit(opts.limit) : await query;

    const excerpts = new Map<string, string>();
    const needFull: string[] = [];
    for (const row of rows) {
      if (!hasMoreThanCodePoints(row.bodyPrefix, EXCERPT_PREFIX_LEN)) {
        excerpts.set(row.id, excerptOf(row.bodyPrefix));
      } else {
        const fast = excerptFromPrefix(row.bodyPrefix);
        if (fast !== null) excerpts.set(row.id, fast);
        else needFull.push(row.id);
      }
    }

    if (needFull.length > 0) {
      for (let i = 0; i < needFull.length; i += 10_000) {
        const chunk = needFull.slice(i, i + 10_000);
        const fullRows = await tx
          .select({ id: knowledgePages.id, body: knowledgePages.body })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, reader.workspaceId),
              isNull(knowledgePages.deletedAt),
              inArray(knowledgePages.id, chunk),
              readerWhere(reader),
            ),
          );
        for (const r of fullRows) excerpts.set(r.id, excerptOf(r.body));
      }
    }

    const proj = await projectForReader(tx, reader, rows);

    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      folder: row.folder,
      tags: row.tags,
      excerpt: excerpts.get(row.id) ?? "",
      sourceType: row.sourceType ?? null,
      pinned: row.pinned,
      locked: row.locked,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
      props: row.props,
      altTitles: row.aliases,
      restricted: Boolean(row.restricted),
      agentEdits: row.agentEdits,
      docKind: row.docKind,
      docStatus: row.docStatus,
      officialVersion: row.officialVersion ?? null,
      sectorId: row.sectorId,
      parentId: row.parentId && proj.readableParents.has(row.parentId) ? row.parentId : null,
      sortOrder: row.sortOrder ?? null,
      icon: row.icon ?? null,
      cover: projectCover(row.cover, proj.visibleCoverFiles),
      isTemplate: row.isTemplate,
      favorited: proj.favorites.has(row.id),
    }));
  });
}

export async function historyOf(db: Db, pageId: string): Promise<WikiVersion[]> {
  const rows = await db
    .select({
      version: pageRevisions.version,
      author: pageRevisions.author,
      createdAt: pageRevisions.createdAt,
      note: pageRevisions.note,
      promotionMeta: pageRevisions.promotionMeta,
    })
    .from(pageRevisions)
    .where(eq(pageRevisions.pageId, pageId))
    .orderBy(desc(pageRevisions.version));
  const overrideByVersion = new Map<number, WikiPromotionMeta>();
  if (rows.some((r) => r.promotionMeta === null)) {
    const overrides = await db
      .select({ payload: domainEvents.payload })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.type, "wiki.promotion_overridden"),
          eq(domainEvents.subjectKind, "wiki_page"),
          eq(domainEvents.subjectId, pageId),
        ),
      )
      .orderBy(desc(domainEvents.occurredAt), desc(domainEvents.id));
    for (const ev of overrides) {
      const p = ev.payload;
      const ver = typeof p.version === "number" ? p.version : Number(p.version);
      if (!Number.isInteger(ver) || overrideByVersion.has(ver)) continue;
      overrideByVersion.set(ver, {
        exception: true,
        reason: typeof p.reason === "string" ? p.reason : null,
        brokenLinks: typeof p.brokenLinks === "number" ? p.brokenLinks : 0,
        contradictions: typeof p.contradictions === "number" ? p.contradictions : 0,
        uncheckedNeighbors: typeof p.uncheckedNeighbors === "number" ? p.uncheckedNeighbors : 0,
        testModel: null,
      });
    }
  }
  return rows.map((v) => ({
    version: v.version,
    author: v.author,
    at: v.createdAt.toISOString(),
    note: v.note,
    promotion: v.promotionMeta ?? overrideByVersion.get(v.version) ?? null,
  }));
}

const MAX_PROVENANCE_REVISIONS = 500;

/**
 * Per-block and per-line authorship provenance for an already ACL-verified page row, derived from
 * committed `page_revisions` (bounded to `version <= row.version`) plus an optional live Hocuspocus
 * draft overlay when the draft sits on `row.version`.
 */
const provenanceStepSchema = z.object({
  body: z.string(),
  author: z.object({
    type: z.enum(["person", "agent"]),
    id: z.string(),
    actingFor: z.string().optional(),
  }),
  at: z.string(),
});

const provenanceSidecarSchema = z.object({
  parentVersion: z.number().int().min(0).optional(),
  steps: z.array(provenanceStepSchema).max(64),
});

const provenanceIndexSchema = z.object({
  versions: z.array(z.number().int().min(1)),
  hasDraft: z.boolean().optional(),
});

const SIDECAR_IO_CONCURRENCY = 8;
const pageSidecarLocks = new Map<string, Promise<void>>();

/** Test seam for deterministic publish-vs-purge provenance sidecar race tests; no-op in production. */
export const wikiProvenanceHooks = {
  beforeSidecarWrite: async (_key: string): Promise<void> => {},
};

async function withPageSidecarLock<T>(workspaceId: string, pageId: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = `${workspaceId}:${pageId}`;
  const prev = pageSidecarLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.catch(() => {}).then(() => gate);
  pageSidecarLocks.set(lockKey, next);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (pageSidecarLocks.get(lockKey) === next) {
      pageSidecarLocks.delete(lockKey);
    }
  }
}

export const wikiProvIndexKey = (workspaceId: string, pageId: string) =>
  `wiki-prov/${workspaceId}/${pageId}/index.json`;

export const wikiProvDraftKey = (workspaceId: string, pageId: string) =>
  `wiki-prov/${workspaceId}/${pageId}/draft.json`;

export const wikiProvRevKey = (workspaceId: string, pageId: string, version: number) =>
  `wiki-prov/${workspaceId}/${pageId}/rev-${version}.json`;

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: limit }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx] as T, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function parseSidecarKeyMeta(
  key: string,
):
  | { workspaceId: string; pageId: string; kind: "draft" }
  | { workspaceId: string; pageId: string; kind: "rev"; version: number }
  | null {
  const m = /^wiki-prov\/([^/]+)\/([^/]+)\/(draft|rev-(\d+))\.json$/.exec(key);
  if (!m) return null;
  const workspaceId = m[1] ?? "";
  const pageId = m[2] ?? "";
  if (m[3] === "draft") return { workspaceId, pageId, kind: "draft" };
  const version = Number.parseInt(m[4] ?? "", 10);
  return Number.isInteger(version) && version >= 1 ? { workspaceId, pageId, kind: "rev", version } : null;
}

async function readProvenanceIndex(
  blobs: BlobStore | undefined,
  workspaceId: string,
  pageId: string,
): Promise<{ versions: number[]; hasDraft: boolean } | null> {
  if (!blobs) return null;
  try {
    const entry = await blobs.get(wikiProvIndexKey(workspaceId, pageId));
    if (!entry) return null;
    const raw: unknown = JSON.parse(new TextDecoder("utf-8").decode(entry.bytes));
    const parsed = provenanceIndexSchema.safeParse(raw);
    if (!parsed.success) return null;
    return { versions: parsed.data.versions, hasDraft: parsed.data.hasDraft ?? false };
  } catch {
    return null;
  }
}

async function updateProvenanceIndexUnlocked(
  blobs: BlobStore,
  meta: NonNullable<ReturnType<typeof parseSidecarKeyMeta>>,
  present: boolean,
): Promise<void> {
  const key = wikiProvIndexKey(meta.workspaceId, meta.pageId);
  const current = (await readProvenanceIndex(blobs, meta.workspaceId, meta.pageId)) ?? {
    versions: [],
    hasDraft: false,
  };
  const versions = new Set(current.versions);
  let hasDraft = current.hasDraft;
  if (meta.kind === "draft") {
    hasDraft = present;
  } else if (present) {
    versions.add(meta.version);
  } else {
    versions.delete(meta.version);
  }
  const sortedVersions = [...versions].sort((a, b) => a - b);
  if (sortedVersions.length === 0 && !hasDraft) {
    await blobs.delete(key);
    return;
  }
  const bytes = new TextEncoder().encode(JSON.stringify({ versions: sortedVersions, hasDraft }));
  await blobs.put(key, bytes, "application/json");
}

/**
 * Deletes all provenance sidecar blobs (draft, index manifest, known revision versions, indexed
 * versions, and any matching keys under the page prefix) for a purged page.
 * Serialized with `writeProvenanceSidecar` via `withPageSidecarLock` so delayed publishes cannot
 * recreate sidecar or index blobs after purge.
 */
export async function deletePageProvenanceSidecars(
  blobs: BlobStore | undefined,
  workspaceId: string,
  pageId: string,
  knownVersions: readonly number[] = [],
): Promise<void> {
  if (!blobs) return;
  try {
    await withPageSidecarLock(workspaceId, pageId, async () => {
      const prefix = `wiki-prov/${workspaceId}/${pageId}/`;
      const [index, allKeys] = await Promise.all([
        readProvenanceIndex(blobs, workspaceId, pageId),
        blobs.keys().catch(() => [] as string[]),
      ]);
      const keys = new Set<string>([
        wikiProvDraftKey(workspaceId, pageId),
        wikiProvIndexKey(workspaceId, pageId),
      ]);
      for (const version of knownVersions) {
        if (Number.isInteger(version) && version >= 1) {
          keys.add(wikiProvRevKey(workspaceId, pageId, version));
        }
      }
      if (index) {
        for (const version of index.versions) {
          keys.add(wikiProvRevKey(workspaceId, pageId, version));
        }
      }
      for (const rawKey of allKeys) {
        const normalized = rawKey.replaceAll("\\", "/");
        if (normalized.startsWith(prefix)) {
          keys.add(normalized);
        }
      }
      await runBounded([...keys], SIDECAR_IO_CONCURRENCY, async (key) => {
        await blobs.delete(key).catch(() => {});
      });
    });
  } catch {
    // Non-fatal: blob cleanup never fails an already-committed purge.
  }
}

export async function readProvenanceSidecar(
  blobs: BlobStore | undefined,
  key: string,
  expectedParentVersion?: number,
): Promise<LiveProvenanceStep[] | null> {
  if (!blobs) return null;
  try {
    const entry = await blobs.get(key);
    if (!entry) return null;
    const raw: unknown = JSON.parse(new TextDecoder("utf-8").decode(entry.bytes));
    const parsed = provenanceSidecarSchema.safeParse(raw);
    if (!parsed.success) return null;
    if (
      expectedParentVersion !== undefined &&
      parsed.data.parentVersion !== undefined &&
      parsed.data.parentVersion !== expectedParentVersion
    ) {
      return null;
    }
    return parsed.data.steps;
  } catch {
    return null;
  }
}

export async function writeProvenanceSidecar(
  blobs: BlobStore | undefined,
  key: string,
  payload: { parentVersion?: number; steps: readonly LiveProvenanceStep[] },
  db?: Db,
): Promise<void> {
  if (!blobs) return;
  const meta = parseSidecarKeyMeta(key);
  try {
    await wikiProvenanceHooks.beforeSidecarWrite(key);
    const run = async () => {
      if (meta && db) {
        const [exists] = await db
          .select({ id: knowledgePages.id })
          .from(knowledgePages)
          .where(and(eq(knowledgePages.id, meta.pageId), eq(knowledgePages.workspaceId, meta.workspaceId)))
          .limit(1);
        if (!exists) {
          if (payload.steps.length === 0) {
            await blobs.delete(key).catch(() => {});
          }
          return;
        }
      }
      if (payload.steps.length === 0) {
        await blobs.delete(key);
        if (meta) await updateProvenanceIndexUnlocked(blobs, meta, false);
        return;
      }
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          ...(payload.parentVersion !== undefined ? { parentVersion: payload.parentVersion } : {}),
          steps: payload.steps.slice(-64),
        }),
      );
      await blobs.put(key, bytes, "application/json");
      if (meta) await updateProvenanceIndexUnlocked(blobs, meta, true);
    };
    if (meta) {
      await withPageSidecarLock(meta.workspaceId, meta.pageId, run);
    } else {
      await run();
    }
  } catch {
    // Non-fatal: provenance sidecars never block wiki edits or publishes.
  }
}

/**
 * Derives per-line and per-block authorship provenance from the page's committed revision history
 * (`page_revisions`), indexed multi-author publish sidecars (read with bounded concurrency), and
 * optional live Hocuspocus edits. Callers MUST verify page read access before calling.
 */
export async function provenanceOf(
  db: Db,
  row: Pick<WikiRow, "id" | "workspaceId" | "version" | "body" | "updatedBy" | "updatedAt">,
  liveOverlay?: { parentVersion: number; steps: LiveProvenanceStep[] } | null,
  blobs?: BlobStore,
): Promise<WikiPageProvenance> {
  const recent = await db
    .select({
      version: pageRevisions.version,
      body: pageRevisions.body,
      author: pageRevisions.author,
      createdAt: pageRevisions.createdAt,
    })
    .from(pageRevisions)
    .where(and(eq(pageRevisions.pageId, row.id), lte(pageRevisions.version, row.version)))
    .orderBy(desc(pageRevisions.version))
    .limit(MAX_PROVENANCE_REVISIONS);
  const ordered = recent.reverse();
  const sidecarByVersion = new Map<number, LiveProvenanceStep[]>();
  if (blobs && ordered.length > 0) {
    const index = await readProvenanceIndex(blobs, row.workspaceId, row.id);
    if (index && index.versions.length > 0) {
      const indexedSet = new Set(index.versions);
      const versionsToFetch = ordered.map((r) => r.version).filter((v) => indexedSet.has(v));
      const fetched = await runBounded(versionsToFetch, SIDECAR_IO_CONCURRENCY, (version) =>
        readProvenanceSidecar(blobs, wikiProvRevKey(row.workspaceId, row.id, version)),
      );
      for (let i = 0; i < versionsToFetch.length; i++) {
        const v = versionsToFetch[i];
        const steps = fetched[i];
        if (v !== undefined && steps && steps.length > 0) {
          sidecarByVersion.set(v, steps);
        }
      }
    }
  }
  const snapshots: RevisionSnapshot[] =
    ordered.length > 0
      ? ordered.map((r) => {
          const subSteps = sidecarByVersion.get(r.version);
          return {
            version: r.version,
            body: r.body,
            author: r.author,
            createdAt: r.createdAt.toISOString(),
            ...(subSteps && subSteps.length > 0 ? { subSteps } : {}),
          };
        })
      : [
          {
            version: row.version,
            body: row.body,
            author: row.updatedBy,
            createdAt: row.updatedAt.toISOString(),
          },
        ];
  if (liveOverlay && liveOverlay.steps.length > 0 && liveOverlay.parentVersion <= row.version) {
    const baseSnapshots =
      liveOverlay.parentVersion === row.version
        ? snapshots
        : snapshots.filter((s) => s.version <= liveOverlay.parentVersion);
    const derived = deriveWikiProvenance(
      baseSnapshots.length > 0 ? baseSnapshots : snapshots,
      liveOverlay.steps,
    );
    return { ...derived, version: row.version };
  }
  return deriveWikiProvenance(snapshots, []);
}

async function draftOf(db: Db, pageId: string): Promise<WikiDraft | null> {
  const [d] = await db
    .select({
      parentVersion: wikiPageDocs.parentVersion,
      dirty: wikiPageDocs.dirty,
      editors: wikiPageDocs.editors,
      editedAt: wikiPageDocs.editedAt,
    })
    .from(wikiPageDocs)
    .where(eq(wikiPageDocs.pageId, pageId));
  if (!d) return null;
  return { ...d, editedAt: d.editedAt?.toISOString() ?? null };
}

export async function toPage(db: Db, row: WikiRow, me: WorkspaceMember | null): Promise<WikiPage> {
  // An inbound link from a page the reader doesn't read stays out (not even its title shows).
  const viewer: WikiViewer = me ? viewerOf(me) : { workspaceId: row.workspaceId };
  const [history, reads, inbound, draft, access, accessEditable, agentEditsEditable, projection] =
    await Promise.all([
      historyOf(db, row.id),
      db.select().from(wikiPageViews).where(eq(wikiPageViews.pageId, row.id)),
      inboundFor(db, row, viewer),
      draftOf(db, row.id),
      accessView(db, row.access),
      canManageAccess(db, row, me),
      canManageAgentEdits(db, row, me),
      projectForReader(db, viewer, [row]),
    ]);
  const back: { slug: string; title: string }[] = [];
  for (const l of inbound)
    if (!back.some((b) => b.slug === l.slug)) back.push({ slug: l.slug, title: l.title });
  const authors: ActorRef[] = [];
  for (const v of history) {
    if (!authors.some((a) => a.type === v.author.type && a.id === v.author.id))
      authors.push({ type: v.author.type, id: v.author.id });
  }
  const last = reads.reduce<Date | null>((acc, r) => (!acc || r.lastAt > acc ? r.lastAt : acc), null);
  return {
    ...toSummary(row, {
      favorited: projection.favorites.has(row.id),
      parentId: row.parentId && projection.readableParents.has(row.parentId) ? row.parentId : null,
      cover: projectCover(row.cover, projection.visibleCoverFiles),
    }),
    body: row.body,
    authors,
    reads: {
      total: reads.reduce((n, r) => n + r.count, 0),
      agents: reads.filter((r) => r.readerType === "agent").map((r) => r.readerId),
      last: last?.toISOString() ?? null,
    },
    inboundLinks: back,
    history,
    editable: canEditPage(row, me),
    accessEditable,
    agentEditsEditable,
    draft,
    access,
  };
}

/**
 * The slug of a page being restricted: the title's with 8 drawn letters, so neither `-2` nor another
 * title lands on it (a new page of someone else with the same title would otherwise show it exists).
 */
export function restrictedSlug(title: string): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const tail = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => letters[b % 26]).join("");
  return `${slugify(title)}-${tail}`;
}

async function freeSlug(db: Db | Tx, workspaceId: string, title: string): Promise<string> {
  const base = slugify(title);
  const taken = new Set(
    (
      await db
        .select({ slug: knowledgePages.slug })
        .from(knowledgePages)
        .where(
          and(eq(knowledgePages.workspaceId, workspaceId), sql`${knowledgePages.slug} like ${`${base}%`}`),
        )
    ).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Mutable seam for deterministic `23505` slug collision retry tests. */
export const wikiSlug = {
  free: freeSlug,
};

const MAX_SLUG_RETRIES = 8;
const isSlugCollision = (err: unknown) =>
  isUniqueViolation(err) && pgConstraint(err) === "knowledge_pages_slug_uq";

/** Retries a page-creation transaction when a concurrent `freeSlug` loses a `23505` slug race. */
export async function createWithSlugRetry<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await writeTx(db, fn);
    } catch (err) {
      if (isSlugCollision(err) && attempt + 1 < MAX_SLUG_RETRIES) continue;
      if (isSlugCollision(err))
        throw new HttpError(409, "wiki.busy", "The page is busy with another change; try again", {
          retry: true,
        });
      throw err;
    }
  }
}

/** After a write: search and live session. A failure here doesn't undo the version (it goes to the log). */
export async function afterWrite(deps: AppDeps, row: WikiRow, origin: SaveOrigin) {
  await reindex(deps, { kind: "wiki", id: row.id });
  if (origin !== "live") deps.wikiLive.pageSaved(row);
}

/** Where the write came from: the live session doesn't get back what it published itself. */
export type SaveOrigin = "api" | "live";

/** What kind of document a page is: its kind, its status, its sector and a policy's limits. */
export interface DocFields {
  docKind?: WikiDocKind;
  docStatus?: WikiDocStatus;
  sectorId?: string | null;
  policySpec?: WikiPolicySpec | null;
}

/**
 * `wiki.page_updated` in the write's transaction: the event exists exactly when the change committed. Only ids
 * and the page's document fields go in it, never the title or the text, so a consumer can't leak a page its
 * reader doesn't read. Every change it records is a new version, keyed by it (a retried producer records it
 * once).
 */
export async function recordPageUpdated(
  tx: Tx,
  page: WikiRow,
  action: "created" | "updated" | "promoted",
  actor: ActorRef,
  extra: Record<string, unknown> = {},
) {
  await insertDomainEvent(tx, {
    workspaceId: page.workspaceId,
    sectorId: page.sectorId,
    type: "wiki.page_updated",
    subjectKind: "wiki_page",
    subjectId: page.id,
    actor: { type: actor.type, id: actor.id },
    payload: {
      ...extra,
      pageId: page.id,
      version: page.version,
      action,
      docKind: page.docKind,
      docStatus: page.docStatus,
    },
    dedupeKey: `wiki.page_updated:${page.id}:v${page.version}`,
  });
}

/** A new page's fields. */
export interface NewPage {
  workspaceId: string;
  title: string;
  folder?: string;
  body?: string;
  tags?: string[];
  aliases?: string[];
  props?: Props;
  author: Author;
  sourceType?: "obsidian";
  note?: string | null;
  /** Who reads the new page; absent, the whole workspace. A restricted page gets an unguessable slug. */
  access?: WikiAccess | null;
  /** The document fields; the caller checked the sector and who may make the page official. */
  doc?: DocFields;
  parentId?: string | null;
  sortOrder?: number | null;
  icon?: string | null;
  cover?: WikiCover | null;
  isTemplate?: boolean;
}

export async function createPage(
  deps: AppDeps,
  input: NewPage & { propSchema?: { defs: PropDef[]; version: number } },
): Promise<WikiRow> {
  const [row] = await createPages(deps, input.workspaceId, input.author, [input], input.propSchema);
  if (!row) throw new Error("wiki insert failed");
  return row;
}

/**
 * New pages (and the property schema they need) in one transaction: all of them or none. Each one is
 * checked (title, text, links) before anything is written.
 */
export async function createPages(
  deps: AppDeps,
  workspaceId: string,
  author: Author,
  inputs: readonly NewPage[],
  propSchema?: { defs: PropDef[]; version: number },
  inTx?: (tx: Tx) => Promise<void>,
): Promise<WikiRow[]> {
  for (const input of inputs) {
    checkTitle(input.title);
    rejectNul(input);
    checkLinks(input.body ?? "");
  }
  if (propSchema) rejectNul(propSchema.defs);
  const at = deps.now();
  const rows = await createWithSlugRetry(deps.db, async (tx) => {
    await requireWriter(tx, workspaceId, author);
    if (inTx) await inTx(tx);
    if (propSchema) await writePropSchema(tx, workspaceId, propSchema.defs, propSchema.version, at);
    const out: WikiRow[] = [];
    for (const input of inputs) out.push(await insertPage(tx, { ...input, workspaceId }, at));
    return out;
  });
  if (rows.length === 1) {
    await afterWrite(deps, rows[0]!, "api");
  } else if (rows.length > 1) {
    await reindexMany(
      deps,
      "wiki",
      rows.map((r) => r.id),
    );
    for (const row of rows) deps.wikiLive.pageSaved(row);
  }
  return rows;
}

export interface CreateRoutePageInput {
  title?: string;
  folder?: string;
  body?: string;
  tags?: string[];
  altTitles?: string[];
  props?: Props;
  doc: DocFields;
  parentId?: string | null;
  sortOrder?: number | null;
  icon?: string | null;
  cover?: WikiCover | null;
  isTemplate?: boolean;
  fromTemplateId?: string;
  inheritParentAccess?: boolean;
  access?: WikiAccessInput;
}

/**
 * Route page creation: defaults missing/blank title to `"Untitled"`, validates parent, cover file and
 * template inside the same transaction (inheriting restricted template access or enforcing `audienceWithin`),
 * and retries safely on `23505` slug collisions.
 */
export async function createPageFromRoute(
  deps: AppDeps,
  me: WorkspaceMember,
  input: CreateRoutePageInput,
  checkDoc: (tx: Tx) => Promise<void>,
): Promise<WikiRow> {
  const who: Author = { type: "person", id: me.userId };
  const pageTitle =
    input.title && input.title.trim().length > 0 ? input.title.trim() : DEFAULT_UNTITLED_TITLE;
  checkTitle(pageTitle);
  const checkedIcon = checkIcon(input.icon);
  checkCoverShape(input.cover);
  rejectNul(input);
  if (input.body !== undefined) checkLinks(input.body);

  const at = deps.now();
  const row = await createWithSlugRetry(deps.db, async (tx) => {
    await requireWriter(tx, me.workspaceId, who);
    await checkDoc(tx);
    const viewer = viewerOf(me);

    let parentAccess: WikiAccess | null = null;
    if (input.parentId) {
      const [parent] = await tx
        .select({ id: knowledgePages.id, access: knowledgePages.access })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, me.workspaceId),
            eq(knowledgePages.id, input.parentId),
            isNull(knowledgePages.deletedAt),
            readablePagesSql(viewer),
          ),
        )
        .for("share");
      if (!parent) throw notFound("Parent page not found");
      parentAccess = parent.access;
    }

    if (input.cover !== undefined) {
      await requireVisibleCover(tx, me.workspaceId, who, input.cover);
    }

    const inheritParent = input.inheritParentAccess === true && Boolean(input.parentId);
    let resolvedAccess: WikiAccess | null = null;
    let resolvedBody = input.body;
    let resolvedIcon = checkedIcon;
    let resolvedCover = input.cover;

    if (input.fromTemplateId) {
      const [tmpl] = await tx
        .select()
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, me.workspaceId),
            eq(knowledgePages.id, input.fromTemplateId),
            isNull(knowledgePages.deletedAt),
            readablePagesSql(viewer),
          ),
        )
        .for("share");
      if (!tmpl) throw notFound("Template not found");
      if (!tmpl.isTemplate)
        throw new HttpError(400, "wiki.template.invalid", "The selected page is not a template");

      if (input.access !== undefined) {
        const requested = await parseAccess(tx, me, input.access);
        if (!audienceWithin(requested, tmpl.access))
          throw new HttpError(
            403,
            "wiki.template.access",
            "A page created from a restricted template cannot have a wider audience than the template",
          );
        resolvedAccess = requested;
      } else if (inheritParent) {
        if (!audienceWithin(parentAccess, tmpl.access))
          throw new HttpError(
            403,
            "wiki.template.access",
            "A page created from a restricted template cannot have a wider audience than the template",
          );
        resolvedAccess = parentAccess;
      } else {
        resolvedAccess = tmpl.access;
      }

      if (resolvedBody === undefined) {
        resolvedBody = tmpl.body;
        checkLinks(resolvedBody);
      }
      if (resolvedIcon === undefined) resolvedIcon = tmpl.icon;
      if (resolvedCover === undefined) {
        resolvedCover = await resolveInheritedCover(tx, me.workspaceId, who, tmpl.cover);
      }
    } else if (input.access !== undefined) {
      resolvedAccess = await parseAccess(tx, me, input.access);
    } else if (inheritParent) {
      resolvedAccess = parentAccess;
    }

    return insertPage(
      tx,
      {
        workspaceId: me.workspaceId,
        title: pageTitle,
        folder: input.folder,
        body: resolvedBody,
        tags: input.tags,
        aliases: input.altTitles,
        props: input.props,
        author: who,
        access: resolvedAccess,
        doc: input.doc,
        parentId: input.parentId ?? null,
        sortOrder: input.sortOrder ?? null,
        icon: resolvedIcon ?? null,
        cover: resolvedCover ?? null,
        isTemplate: input.isTemplate ?? false,
      },
      at,
    );
  });
  await afterWrite(deps, row, "api");
  return row;
}

export async function insertPage(tx: Tx, input: NewPage, at: Date): Promise<WikiRow> {
  const access = input.access ?? null;
  const slug = access ? restrictedSlug(input.title) : await wikiSlug.free(tx, input.workspaceId, input.title);
  const id = newId("wiki");
  const body = input.body ?? "";
  const icon = checkIcon(input.icon);
  checkCoverShape(input.cover);
  const docStatus = input.doc?.docStatus ?? "draft";
  const officialVersion = docStatus === "official" ? 1 : null;
  const [created] = await tx
    .insert(knowledgePages)
    .values({
      id,
      workspaceId: input.workspaceId,
      slug,
      title: input.title,
      folder: normalizeFolder(input.folder),
      tags: normalizeTags(input.tags),
      aliases: normalizeAltTitles(input.aliases, input.title),
      props: input.props ?? {},
      body,
      version: 1,
      sourceType: input.sourceType ?? null,
      access,
      docKind: input.doc?.docKind ?? "doc",
      docStatus,
      officialVersion,
      sectorId: input.doc?.sectorId ?? null,
      policySpec: input.doc?.policySpec ?? null,
      parentId: input.parentId ?? null,
      sortOrder: input.sortOrder ?? null,
      icon: icon ?? null,
      cover: input.cover ?? null,
      isTemplate: input.isTemplate ?? false,
      updatedBy: input.author,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!created) throw new Error("wiki insert failed");
  await tx.insert(pageRevisions).values({
    pageId: id,
    version: 1,
    title: input.title,
    body,
    props: created.props,
    docKind: created.docKind,
    sectorId: created.sectorId,
    policySpec: created.policySpec,
    promotionMeta: null,
    author: input.author,
    note: input.note ?? null,
    createdAt: at,
  });
  await syncLinks(tx, created);
  await reresolveLinks(tx, created.workspaceId, namesOf(created));
  await logChange(tx, { page: created, action: "create", author: input.author, at });
  await recordPageUpdated(tx, created, "created", input.author);
  return created;
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The page's row read for a write: locked until the write's transaction ends, so a lock, a trash or another
 * save that lands meanwhile waits and the write decides on the state it read here. FOR NO KEY UPDATE: no
 * write but the delete changes the page's key, and that lock doesn't conflict with the key-share lock a new
 * [[link]] row takes on the page it points to (so two saves that link to each other don't deadlock).
 * `forDelete` is the strong lock of the delete for good. Each write locks one page; a write that ever
 * needs more must lock them all first, in id order. A mutable seam: the Postgres race tests swap `row` for
 * an unlocked read (VANR_TEST_WIKI_UNLOCKED) and for the old FOR UPDATE (VANR_TEST_WIKI_FOR_UPDATE).
 */
export const pageLock = {
  row: async (tx: Tx, id: string): Promise<WikiRow | null> => {
    const [row] = await tx
      .select()
      .from(knowledgePages)
      .where(eq(knowledgePages.id, id))
      .for("no key update");
    return row ?? null;
  },
  forDelete: async (tx: Tx, id: string): Promise<WikiRow | null> => {
    const [row] = await tx.select().from(knowledgePages).where(eq(knowledgePages.id, id)).for("update");
    return row ?? null;
  },
};

/**
 * A wiki write's transaction. A deadlock or a serialization failure Postgres aborted becomes `wiki.busy`
 * (409, nothing was written), which the client may repeat, never a 500.
 */
export async function writeTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(fn);
  } catch (err) {
    const code = pgCode(err);
    if (code === "40P01" || code === "40001")
      throw new HttpError(409, "wiki.busy", "The page is busy with another change; try again", {
        retry: true,
      });
    throw err;
  }
}

/** A person's role in the workspace read inside the write's transaction (null: not a member any more). */
/**
 * A person's membership read for a write: FOR SHARE, so a removal that comes after waits for the write to
 * commit, and one that committed before leaves nothing to read. A mutable seam: the Postgres race test
 * swaps it for a read without the lock (VANR_TEST_WIKI_MEMBER_UNLOCKED).
 */
export const memberLock = {
  role: async (tx: Tx, workspaceId: string, userId: string) => {
    const [m] = await tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
      .for("share");
    return m?.role ?? null;
  },
};

const roleIn = (tx: Tx, workspaceId: string, userId: string) => memberLock.role(tx, workspaceId, userId);

/** The person's role in the sector (null: not in it), held until the write that reads it ends (`lock`). */
export async function sectorRole(db: Db, workspaceId: string, userId: string, sectorId: string, lock = true) {
  const q = db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, userId),
      ),
    );
  const [m] = lock ? await q.for("share") : await q;
  return m?.role ?? null;
}

/** Whether a person with `role` governs official pages of `sectorId`: an admin, or the sector's lead. */
async function governsWith(
  db: Db,
  workspaceId: string,
  userId: string,
  role: WorkspaceMember["role"] | null,
  sectorId: string | null,
  lock = true,
) {
  if (!role) return false;
  if (can(role, "configure")) return true;
  return !!sectorId && (await sectorRole(db, workspaceId, userId, sectorId, lock)) === "lead";
}

/**
 * Whether `who` governs the official pages of `sectorId` (null: the workspace's), by the roles read in `tx`: a
 * workspace admin, or the sector's lead. Never an agent: making a rule official is a person's decision.
 */
export async function governs(tx: Tx, workspaceId: string, who: ActorRef, sectorId: string | null) {
  if (who.type !== "person") return false;
  return governsWith(tx, workspaceId, who.id, await roleIn(tx, workspaceId, who.id), sectorId);
}

export interface OfficialMeta {
  docKind: WikiDocKind;
  sectorId: string | null;
}

/**
 * Reads the pinned official revision's `{ docKind, sectorId }` when the tip diverged from an active official
 * version, or returns the tip's values when the tip itself is official (null when there is no active official).
 */
export async function pinnedOfficialMeta(
  db: Db | Tx,
  row: Pick<WikiRow, "id" | "version" | "docKind" | "docStatus" | "sectorId" | "officialVersion">,
): Promise<OfficialMeta | null> {
  if (!hasActiveOfficial(row)) return null;
  if (row.officialVersion === null || row.officialVersion === row.version) {
    return { docKind: row.docKind, sectorId: row.sectorId };
  }
  const [rev] = await db
    .select({ docKind: pageRevisions.docKind, sectorId: pageRevisions.sectorId })
    .from(pageRevisions)
    .where(and(eq(pageRevisions.pageId, row.id), eq(pageRevisions.version, row.officialVersion)));
  if (!rev || rev.docKind === null) return { docKind: row.docKind, sectorId: row.sectorId };
  return { docKind: rev.docKind, sectorId: rev.sectorId };
}

/** Distinct sectors whose governor authority applies to `row` (tip sector plus pinned official sector if different). */
export function governedSectors(
  row: Pick<WikiRow, "sectorId">,
  pinned?: Pick<OfficialMeta, "sectorId"> | null,
): (string | null)[] {
  if (!pinned || pinned.sectorId === row.sectorId) return [row.sectorId];
  return [row.sectorId, pinned.sectorId];
}

/**
 * A policy page with an active official version (tip or pinned earlier version) or archived: what Business CI
 * enforces is its text, so only its governor changes it, through any path (an edit, an agent's tool, an
 * accepted proposal, the live session). Also protects pages whose pinned official revision is a policy even
 * if the tip draft changed `docKind`.
 */
export const governedText = (
  row: Pick<WikiRow, "docKind" | "docStatus" | "officialVersion">,
  pinned?: Pick<OfficialMeta, "docKind"> | null,
) => isGovernedStatus(row) && (row.docKind === "policy" || pinned?.docKind === "policy");

/** Checks that `who` governs every sector required for `row` (tip sector and pinned official sector). */
export async function requirePageGovernor(
  tx: Tx,
  row: Pick<
    WikiRow,
    "id" | "workspaceId" | "version" | "docKind" | "docStatus" | "sectorId" | "officialVersion"
  >,
  who: ActorRef,
  pinned?: OfficialMeta | null,
) {
  const meta = pinned !== undefined ? pinned : await pinnedOfficialMeta(tx, row);
  for (const sectorId of governedSectors(row, meta)) {
    if (!(await governs(tx, row.workspaceId, who, sectorId))) throw governorOnly(sectorId);
  }
}

async function governsPageWith(
  db: Db | Tx,
  row: Pick<
    WikiRow,
    "id" | "workspaceId" | "version" | "docKind" | "docStatus" | "sectorId" | "officialVersion"
  >,
  userId: string,
  role: WorkspaceMember["role"] | null,
  lock: boolean,
  pinned?: OfficialMeta | null,
): Promise<{ ok: true } | { ok: false; sectorId: string | null }> {
  const meta = pinned !== undefined ? pinned : await pinnedOfficialMeta(db, row);
  for (const sectorId of governedSectors(row, meta)) {
    if (!(await governsWith(db, row.workspaceId, userId, role, sectorId, lock)))
      return { ok: false, sectorId };
  }
  return { ok: true };
}

/** Whether the member may write the text of `row` live: any page but a governed policy, which needs its governor. */
export async function mayWriteText(
  db: Db,
  row: Pick<
    WikiRow,
    "id" | "version" | "docKind" | "docStatus" | "officialVersion" | "workspaceId" | "sectorId"
  >,
  userId: string,
  role: WorkspaceMember["role"] | null,
): Promise<boolean> {
  const pinned = hasActiveOfficial(row) ? await pinnedOfficialMeta(db, row) : null;
  if (!governedText(row, pinned)) return true;
  return (await governsPageWith(db, row, userId, role, false, pinned)).ok;
}

export const governorOnly = (sectorId: string | null) =>
  new HttpError(
    403,
    "wiki.official.governor",
    sectorId
      ? "Only the sector's lead or an admin can change its official pages"
      : "Only an admin can change the workspace's official pages",
  );

/** Whether `who` may write a locked page, decided with the role read in `tx`: only a person who is an admin. */
export async function bypassesLock(tx: Tx, workspaceId: string, who: ActorRef): Promise<boolean> {
  if (who.type !== "person") return false;
  const role = await roleIn(tx, workspaceId, who.id);
  return !!role && can(role, "configure");
}

/** A person who writes must still be a member when the write commits; an agent's access is its run's. */
/**
 * One read-only snapshot of the database (REPEATABLE READ): a page read through it is checked against its
 * access and its content is read in the same version, so whoever loses the read between the check and
 * the content gets a 404 or the content of before, never what was written after. A mutable seam: the
 * Postgres race test holds a read at `checked` (right after the access check) and swaps `snapshot` for
 * plain statements (VANR_TEST_WIKI_NO_SNAPSHOT) to see the leak come back.
 */
export const wikiRead = {
  snapshot<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return db.transaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" });
  },
  checked: async (): Promise<void> => {},
};

export const snapshot = <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> => wikiRead.snapshot(db, fn);

/**
 * A person who writes on a page must still read it, decided on the row the write locked: one restricted
 * away from them between their request's check and the write is 404, like a page that doesn't exist (the
 * write would otherwise answer with what was written after). An agent's access is its run's.
 */
export async function requireReader(tx: Tx, page: WikiRow, who: ActorRef) {
  if (who.type !== "person") return;
  if (!(await canReadPage(tx, { workspaceId: page.workspaceId, userId: who.id }, page)))
    throw notFound("Page not found");
}

export async function requireWriter(tx: Tx, workspaceId: string, who: ActorRef) {
  if (who.type === "person" && !(await roleIn(tx, workspaceId, who.id)))
    throw forbidden("You are not a member of this workspace any more");
}

export const pageLocked = () => new HttpError(403, "wiki.page_locked", "This page is locked");

/** The page's row for a write that needs it outside the trash, locked in `tx`. */
export async function livePage(tx: Tx, id: string): Promise<WikiRow> {
  const row = await pageLock.row(tx, id);
  if (!row || row.deletedAt) throw notFound("Page not found");
  return row;
}

/** A new version's fields, for `savePage` and for a write inside a caller's transaction (`writeVersion`). */
export interface VersionInput {
  author: Author;
  canBypassLock: boolean;
  body?: string;
  title?: string;
  folder?: string;
  tags?: string[];
  aliases?: string[];
  props?: Props;
  note?: string | null;
  /** The document fields written with the version; the caller checked who may change them. */
  doc?: DocFields;
  icon?: string | null;
  cover?: WikiCover | null;
  inTx?: (tx: Tx, page: WikiRow) => Promise<void>;
  /** Automatic publication may credit a former member for edits accepted before they left. */
  attributionOnly?: boolean;
  /** Whose role decides the lock when the author is only the credit (a proposal's decider). */
  lockBypassBy?: ActorRef;
  /**
   * The body computed on the locked row, after `inTx` (a proposal's accepted changes land on the text
   * as it is now, so there is no parent version to check). Null: nothing to save; the transaction
   * still commits what `inTx` and `bodyFor` wrote, and the page comes back unchanged.
   */
  bodyFor?: (tx: Tx, page: WikiRow) => Promise<string | null>;
  /** What `wiki.page_updated` says the version was (a promotion's own action), when not a plain update. */
  event?: { action: "promoted"; extra?: Record<string, unknown> };
  /** Promotion metadata persisted on the new revision (only set by `promotePage`). */
  promotionMeta?: WikiPromotionMeta | null;
}

/**
 * Saves a new version. The page is re-read locked inside the transaction: a lock, a trash or a newer
 * version that landed after the caller read `row` decides here. On a locked page only who may bypass the
 * lock writes: `canBypassLock` is the caller's ceiling, and the author's role is read again in the
 * transaction. `inTx` runs with the locked row before anything is written (the live session checks its
 * editors there).
 */
export async function savePage(
  deps: AppDeps,
  input: VersionInput & { row: WikiRow; parentVersion?: number; origin?: SaveOrigin },
): Promise<WikiRow> {
  checkVersion(input, input.row);
  const at = deps.now();
  // Without a parent version the caller saves over the version it read.
  const expected = input.parentVersion ?? input.row.version;
  const result = await writeTx(deps.db, (tx) => writeVersion(tx, input.row.id, expected, input, at));
  if (result.saved) await afterWrite(deps, result.row, input.origin ?? "api");
  return result.row;
}

/** The checks of a version's fields that need no database, against the row the caller read. */
export function checkVersion(input: VersionInput, row: Pick<WikiRow, "title">) {
  if (input.title !== undefined && input.title !== row.title) checkTitle(input.title);
  rejectNul([
    input.body,
    input.title,
    input.folder,
    input.tags,
    input.aliases,
    input.props,
    input.note,
    input.doc,
    input.icon,
    input.cover,
  ]);
  checkIcon(input.icon);
  checkCoverShape(input.cover);
  if (input.body !== undefined) checkLinks(input.body);
}

/**
 * The version written in `tx`, the caller's transaction, over the page `pageId` locked here: `expected` is
 * the version the edit was made over (another save first is 409). The search and the live session wait for
 * the caller's commit (`afterWrite`). `checkVersion` ran before.
 */
export async function writeVersion(
  tx: Tx,
  pageId: string,
  expected: number,
  input: VersionInput,
  at: Date,
): Promise<{ saved: boolean; row: WikiRow }> {
  const row = await livePage(tx, pageId);
  if (!input.attributionOnly) {
    await requireWriter(tx, row.workspaceId, input.author);
    await requireReader(tx, row, input.author);
  }
  const decider = input.lockBypassBy ?? input.author;
  // Who decides for someone else's text must still read the page: a 404 before the lock's 403, which
  // would tell them the page is locked.
  if (input.lockBypassBy) await requireReader(tx, row, input.lockBypassBy);
  if (row.locked && !(input.canBypassLock && (await bypassesLock(tx, row.workspaceId, decider))))
    throw pageLocked();
  if (!input.bodyFor && expected !== row.version)
    throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
      currentVersion: row.version,
    });
  await input.inTx?.(tx, row);
  const computed = input.bodyFor ? await input.bodyFor(tx, row) : undefined;
  if (computed === null) return { saved: false, row };
  const next = row.version + 1;
  const body = computed ?? input.body ?? row.body;
  const title = input.title ?? row.title;
  // Who decides the text of a governed policy is its governor, read in this transaction: the author, or the
  // decider who accepts someone else's text.
  const pinned = hasActiveOfficial(row) ? await pinnedOfficialMeta(tx, row) : null;
  if (governedText(row, pinned) && (body !== row.body || title !== row.title))
    await requirePageGovernor(tx, row, decider, pinned);
  const aliases = input.aliases !== undefined ? normalizeAltTitles(input.aliases, title) : row.aliases;
  const props = input.props ?? row.props;
  const doc = input.doc ?? {};
  // Any new version without explicit `docStatus: "official"` never inherits the official stamp: an active
  // official page keeps `officialVersion` pinned on its approved version while the new tip enters review
  // (`draft`). Explicit `draft` or `archived` clears `officialVersion` to null.
  let nextDocStatus: WikiDocStatus;
  let nextOfficialVersion: number | null;
  if (doc.docStatus === "official") {
    nextDocStatus = "official";
    nextOfficialVersion = next;
  } else if (doc.docStatus === "archived") {
    nextDocStatus = "archived";
    nextOfficialVersion = null;
  } else if (doc.docStatus === "draft") {
    nextDocStatus = "draft";
    nextOfficialVersion = null;
  } else if (row.docStatus === "official") {
    nextDocStatus = "draft";
    nextOfficialVersion = row.officialVersion ?? row.version;
  } else {
    nextDocStatus = row.docStatus;
    nextOfficialVersion = row.officialVersion;
  }
  if (row.docStatus === "official") {
    await tx
      .insert(pageRevisions)
      .values({
        pageId: row.id,
        version: row.version,
        title: row.title,
        body: row.body,
        props: row.props,
        docKind: row.docKind,
        sectorId: row.sectorId,
        policySpec: row.policySpec,
        promotionMeta: null,
        author: row.updatedBy,
        note: null,
        createdAt: row.updatedAt,
      })
      .onConflictDoNothing();
  }
  const [updated] = await tx
    .update(knowledgePages)
    .set({
      body,
      title,
      version: next,
      aliases,
      props,
      docStatus: nextDocStatus,
      officialVersion: nextOfficialVersion,
      updatedBy: input.author,
      updatedAt: at,
      ...(input.folder !== undefined ? { folder: normalizeFolder(input.folder) } : {}),
      ...(input.tags !== undefined ? { tags: normalizeTags(input.tags) } : {}),
      ...(doc.docKind !== undefined ? { docKind: doc.docKind } : {}),
      ...(doc.sectorId !== undefined ? { sectorId: doc.sectorId } : {}),
      ...(doc.policySpec !== undefined ? { policySpec: doc.policySpec } : {}),
      ...(input.icon !== undefined ? { icon: checkIcon(input.icon) ?? null } : {}),
      ...(input.cover !== undefined ? { cover: input.cover } : {}),
    })
    .where(eq(knowledgePages.id, row.id))
    .returning();
  if (!updated) throw notFound("Page not found");
  await tx.insert(pageRevisions).values({
    pageId: row.id,
    version: next,
    title,
    body,
    props,
    docKind: updated.docKind,
    sectorId: updated.sectorId,
    policySpec: updated.policySpec,
    promotionMeta: input.promotionMeta ?? null,
    author: input.author,
    note: input.note ?? null,
    createdAt: at,
  });
  if (body !== row.body) await syncLinks(tx, updated);
  const renamed =
    title !== row.title || updated.folder !== row.folder || aliases.join("\n") !== row.aliases.join("\n");
  if (renamed) await reresolveLinks(tx, updated.workspaceId, [...namesOf(row), ...namesOf(updated)]);
  if (title !== row.title)
    await logChange(tx, { page: updated, action: "rename", author: input.author, at, detail: row.title });
  if (updated.folder !== row.folder)
    await logChange(tx, {
      page: updated,
      action: "move",
      author: input.author,
      at,
      detail: updated.folder,
    });
  // A rename or a move alone has its own line; anything else (body, properties, tags) is an "update".
  if (body !== row.body || props !== row.props || (title === row.title && updated.folder === row.folder))
    await logChange(tx, {
      page: updated,
      action: "update",
      author: input.author,
      at,
      detail: String(next),
    });
  await recordPageUpdated(tx, updated, input.event?.action ?? "updated", input.author, input.event?.extra);
  return { saved: true, row: updated };
}

/**
 * A state change without a new version (pin, lock, move), on the page re-read locked; `guard` decides with
 * that row inside the transaction. Only the one with an author (move) counts as a change of the page;
 * pinning and locking keep the "who changed it and when" the page shows.
 */
export async function patchPage(
  deps: AppDeps,
  row: WikiRow,
  set: Partial<typeof knowledgePages.$inferInsert>,
  guard?: (tx: Tx, page: WikiRow) => Promise<void>,
) {
  rejectNul(set);
  const at = deps.now();
  const updated = await writeTx(deps.db, async (tx) => {
    const page = await livePage(tx, row.id);
    await guard?.(tx, page);
    const [changed] = await tx
      .update(knowledgePages)
      .set(set.updatedBy ? { ...set, updatedAt: at } : set)
      .where(eq(knowledgePages.id, row.id))
      .returning();
    if (!changed) throw notFound("Page not found");
    // The folder, the slug and the access change who wins a link's tie (`resolveTarget`).
    if (set.folder !== undefined || set.slug !== undefined || set.access !== undefined)
      await reresolveLinks(tx, changed.workspaceId, [...namesOf(page), ...namesOf(changed)]);
    return changed;
  });
  // The lock, the folder and the access change who may keep a live connection: checked again now.
  if (set.locked !== undefined || set.folder !== undefined || set.access !== undefined)
    await deps.wikiLive.recheckPage(updated);
  await reindex(deps, { kind: "wiki", id: updated.id });
  return updated;
}

const MAX_ANCESTOR_DEPTH = 1000;

/**
 * Moves a wiki page's folder, parent page (`null` moves to root), and/or sibling `sortOrder`.
 * Omitting `parentId` or `sortOrder` leaves that column untouched. When `parentId` is specified,
 * acquires a workspace-scoped advisory transaction lock before checking direct parent readability
 * and walking the full ancestor chain (including restricted and trashed ancestors without leaking
 * them) so concurrent moves can never close a cycle.
 */
export async function movePage(
  deps: AppDeps,
  row: WikiRow,
  author: Author,
  input: WikiMoveInput,
  opts?: { viewer?: WikiViewer },
): Promise<WikiRow> {
  if (input.folder === undefined && input.parentId === undefined && input.sortOrder === undefined) {
    throw new HttpError(400, "wiki.move.empty", "Provide at least one of folder, parentId, or sortOrder");
  }
  rejectNul(input);
  if (input.sortOrder !== undefined && input.sortOrder !== null && !Number.isFinite(input.sortOrder)) {
    throw new HttpError(400, "wiki.move.sort_order", "Sort order must be a finite number");
  }
  if (typeof input.parentId === "string" && (input.parentId.length === 0 || input.parentId.length > 64)) {
    throw new HttpError(400, "wiki.move.parent", "Invalid parent page id");
  }
  const nextFolder = input.folder !== undefined ? normalizeFolder(input.folder) : undefined;
  const at = deps.now();

  const updated = await writeTx(deps.db, async (tx) => {
    if (input.parentId !== undefined) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('wiki_move'), hashtext(${row.workspaceId}))`,
      );
    }
    const viewer = opts?.viewer ?? viewerOfAuthor(row.workspaceId, author);
    const parentIdToLock =
      input.parentId !== undefined && input.parentId !== null && input.parentId !== row.id
        ? input.parentId
        : null;
    const fetchPage = () => pageLock.row(tx, row.id);
    const fetchParent = async () => {
      if (!parentIdToLock) return null;
      const [p] = await tx
        .select({
          id: knowledgePages.id,
          parentId: knowledgePages.parentId,
        })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, row.workspaceId),
            eq(knowledgePages.id, parentIdToLock),
            isNull(knowledgePages.deletedAt),
            readablePagesSql(viewer),
          ),
        )
        .for("share");
      return p ?? null;
    };
    const { lockedPage, lockedParent } =
      parentIdToLock && parentIdToLock < row.id
        ? { lockedParent: await fetchParent(), lockedPage: await fetchPage() }
        : { lockedPage: await fetchPage(), lockedParent: await fetchParent() };

    if (!lockedPage || lockedPage.deletedAt || lockedPage.workspaceId !== row.workspaceId) {
      throw notFound("Page not found");
    }
    const page = lockedPage;
    await unlockedFor(author)(tx, page);
    if (viewer.agentId && !(await canReadPage(tx, viewer, page))) {
      throw notFound("Page not found");
    }

    if (input.parentId !== undefined && input.parentId !== null) {
      if (input.parentId === page.id) {
        throw new HttpError(
          400,
          "wiki.move.cycle",
          "A page cannot be moved inside itself or its descendants",
        );
      }
      if (!lockedParent) {
        throw notFound("Parent page not found");
      }

      const visited = new Set<string>([page.id, lockedParent.id]);
      let cursor: string | null = lockedParent.parentId;
      let steps = 0;
      while (cursor !== null) {
        if (cursor === page.id || visited.has(cursor) || ++steps > MAX_ANCESTOR_DEPTH) {
          throw new HttpError(
            400,
            "wiki.move.cycle",
            "A page cannot be moved inside itself or its descendants",
          );
        }
        visited.add(cursor);
        const [ancestor] = await tx
          .select({ parentId: knowledgePages.parentId })
          .from(knowledgePages)
          .where(and(eq(knowledgePages.workspaceId, page.workspaceId), eq(knowledgePages.id, cursor)));
        cursor = ancestor?.parentId ?? null;
      }
    }

    const set: Partial<typeof knowledgePages.$inferInsert> = {
      updatedBy: author,
      updatedAt: at,
      ...(nextFolder !== undefined ? { folder: nextFolder } : {}),
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    };
    const [changed] = await tx
      .update(knowledgePages)
      .set(set)
      .where(eq(knowledgePages.id, page.id))
      .returning();
    if (!changed) throw notFound("Page not found");

    const folderChanged = nextFolder !== undefined && page.folder !== nextFolder;
    const parentChanged = input.parentId !== undefined && page.parentId !== input.parentId;
    if (nextFolder !== undefined) {
      await reresolveLinks(tx, changed.workspaceId, [...namesOf(page), ...namesOf(changed)]);
    }
    if (folderChanged || parentChanged) {
      await logChange(tx, {
        page,
        action: "move",
        author,
        at,
        detail: folderChanged ? nextFolder : null,
      });
    }
    return changed;
  });

  if (nextFolder !== undefined) await deps.wikiLive.recheckPage(updated);
  await reindex(deps, { kind: "wiki", id: updated.id });
  return updated;
}

/** Guard of a write that a lock forbids (move): only who bypasses the lock, by the role read in `tx`. */
export const unlockedFor = (who: ActorRef) => async (tx: Tx, page: WikiRow) => {
  await requireWriter(tx, page.workspaceId, who);
  await requireReader(tx, page, who);
  if (page.locked && !(await bypassesLock(tx, page.workspaceId, who))) throw pageLocked();
};

/** Guard of the lock itself: an admin by the role read in `tx`. */
export const adminOnly = (who: ActorRef) => async (tx: Tx, page: WikiRow) => {
  if (!(await bypassesLock(tx, page.workspaceId, who))) throw forbidden("Only admins can lock pages");
  await requireReader(tx, page, who);
};

/** Guard of a write any member may do (pin): still a member when it commits. */
export const memberOnly = (who: ActorRef) => async (tx: Tx, page: WikiRow) => {
  await requireWriter(tx, page.workspaceId, who);
  await requireReader(tx, page, who);
};

export async function recordRead(deps: AppDeps, pageId: string, reader: ActorRef) {
  const at = deps.now();
  await deps.db
    .insert(wikiPageViews)
    .values({ pageId, readerType: reader.type, readerId: reader.id, count: 1, lastAt: at })
    .onConflictDoUpdate({
      target: [wikiPageViews.pageId, wikiPageViews.readerType, wikiPageViews.readerId],
      set: { count: sql`${wikiPageViews.count} + 1`, lastAt: at },
    });
}

async function firstAuthor(db: Db | Tx, pageId: string): Promise<Author | undefined> {
  const [first] = await db
    .select({ author: pageRevisions.author })
    .from(pageRevisions)
    .where(eq(pageRevisions.pageId, pageId))
    .orderBy(asc(pageRevisions.version))
    .limit(1);
  return first?.author;
}

/** Whether `userId` created the page: its first version is theirs, or an agent's made for them. */
const createdBy = (first: Author | undefined, userId: string) =>
  first?.type === "person" ? first.id === userId : first?.actingFor === userId;

/**
 * Whether the reader may change who reads the page: who created it and an admin. Being able to edit is not
 * enough, or any member would lock the workspace's page away even from who wrote it. A read for the page's
 * `accessEditable`; the write checks it again in its transaction (`accessManagerOnly`).
 */
export async function canManageAccess(db: Db, row: WikiRow, me: WorkspaceMember | null): Promise<boolean> {
  if (!me || row.deletedAt) return false;
  if (can(me.role, "configure")) return true;
  if (row.locked) return false;
  // An official (or in-review over official) or archived page's audience is its governor's: who created it
  // doesn't hide or open it alone.
  if (isGovernedStatus(row)) return (await governsPageWith(db, row, me.userId, me.role, false)).ok;
  return createdBy(await firstAuthor(db, row.id), me.userId);
}

/**
 * Whether the reader may change how agents edit this page (`agentEdits`): an admin, the governor of the
 * page's sector (and its pinned official sector if different), or the creator of a plain draft with no
 * active official version. A read for `agentEditsEditable`; `patchMeta` checks it again on the locked row
 * (`requireAgentEditsManager`).
 */
export async function canManageAgentEdits(
  db: Db | Tx,
  row: WikiRow,
  me: WorkspaceMember | null,
): Promise<boolean> {
  if (!me || row.deletedAt) return false;
  if (can(me.role, "configure")) return true;
  if (row.locked) return false;
  if ((await governsPageWith(db, row, me.userId, me.role, false)).ok) return true;
  if (isGovernedStatus(row)) return false;
  return createdBy(await firstAuthor(db, row.id), me.userId);
}

/**
 * Guard for changing `agentEdits` inside a write transaction, evaluated on the original locked page row
 * before any `sectorId` change in the same PATCH.
 */
export async function requireAgentEditsManager(tx: Tx, page: WikiRow, userId: string): Promise<void> {
  const role = await roleIn(tx, page.workspaceId, userId);
  if (!role) throw forbidden("You are not a member of this workspace any more");
  await requireReader(tx, page, { type: "person", id: userId });
  if (can(role, "configure")) return;
  if (page.locked) throw pageLocked();
  const check = await governsPageWith(tx, page, userId, role, true);
  if (check.ok) return;
  if (isGovernedStatus(page)) throw governorOnly(check.sectorId);
  if (!createdBy(await firstAuthor(tx, page.id), userId))
    throw new HttpError(
      403,
      "wiki.agent_edits.owner",
      "Only who created the page, the sector's lead or an admin can change how agents edit it",
    );
}

/** Guard of the access change, with the role read in `tx`: an admin, or who created the unlocked page. */
export const accessManagerOnly = (userId: string) => async (tx: Tx, page: WikiRow) => {
  const role = await roleIn(tx, page.workspaceId, userId);
  if (!role) throw forbidden("You are not a member of this workspace any more");
  await requireReader(tx, page, { type: "person", id: userId });
  if (can(role, "configure")) return;
  if (page.locked) throw pageLocked();
  if (isGovernedStatus(page)) {
    const check = await governsPageWith(tx, page, userId, role, true);
    if (check.ok) return;
    throw governorOnly(check.sectorId);
  }
  if (!createdBy(await firstAuthor(tx, page.id), userId))
    throw new HttpError(
      403,
      "wiki.access.owner",
      "Only who created the page or an admin can change who reads it",
    );
};

/** Who may trash, restore or delete for good: who created the page or an admin, never past a lock. */
async function deleterCheck(
  db: Db | Tx,
  row: WikiRow,
  userId: string,
  role: WorkspaceMember["role"] | null,
  lock = true,
) {
  if (!role) throw forbidden("You are not a member of this workspace any more");
  const admin = can(role, "configure");
  if (row.locked && !admin) throw pageLocked();
  if (isGovernedStatus(row)) {
    const check = await governsPageWith(db, row, userId, role, lock);
    if (check.ok) return;
    throw governorOnly(check.sectorId);
  }
  const first = await firstAuthor(db, row.id);
  if (!admin && !(first?.type === "person" && first.id === userId))
    throw forbidden("Only who created the page or an admin can delete it");
}

/** The trash list's `canPurge`: the same rule, on the role the request carries (a read, nothing is written). */
export async function requireDeleter(db: Db, row: WikiRow, me: WorkspaceMember) {
  await deleterCheck(db, row, me.userId, me.role, false);
}

/** The page of a trash write, re-read locked, and the rule checked on it with the role read in `tx`. */
async function deletablePage(
  tx: Tx,
  id: string,
  me: WorkspaceMember,
  trashed: boolean,
  lock: (tx: Tx, id: string) => Promise<WikiRow | null> = pageLock.row,
): Promise<WikiRow> {
  const row = await lock(tx, id);
  if (!row || !!row.deletedAt !== trashed) throw notFound("Page not found");
  await requireReader(tx, row, { type: "person", id: me.userId });
  await deleterCheck(tx, row, me.userId, await roleIn(tx, row.workspaceId, me.userId));
  return row;
}

/** Sends to the trash: gone from lists, inbound links and search; comes back within 30 days. */
export async function trashPage(
  deps: AppDeps,
  row: WikiRow,
  me: WorkspaceMember,
  inTx?: (tx: Tx, page: WikiRow) => Promise<void>,
): Promise<WikiRow> {
  const at = deps.now();
  // Leaves the search in the same commit that puts it in the trash (seam 5).
  const trashed = await writeTx(deps.db, async (tx) => {
    const locked = await deletablePage(tx, row.id, me, false);
    await inTx?.(tx, locked);
    const [r] = await tx
      .update(knowledgePages)
      .set({
        deletedAt: at,
        deletedBy: { type: "person", id: me.userId },
        expungeAt: new Date(at.getTime() + TRASH_DAYS * 86_400_000),
      })
      .where(eq(knowledgePages.id, row.id))
      .returning();
    if (!r) throw notFound("Page not found");
    await unindex(tx, deps, { kind: "wiki", id: r.id });
    await logChange(tx, { page: r, action: "trash", author: { type: "person", id: me.userId }, at });
    return r;
  });
  deps.wikiLive.pageClosed(trashed);
  // A link with the same name moves to another page outside the trash, if there is one.
  await reresolveLinks(deps.db, trashed.workspaceId, namesOf(trashed));
  return trashed;
}

export async function untrashPage(deps: AppDeps, row: WikiRow, me: WorkspaceMember): Promise<WikiRow> {
  const restored = await writeTx(deps.db, async (tx) => {
    await deletablePage(tx, row.id, me, true);
    const [r] = await tx
      .update(knowledgePages)
      .set({ deletedAt: null, deletedBy: null, expungeAt: null })
      .where(eq(knowledgePages.id, row.id))
      .returning();
    if (!r) throw notFound("Page not found");
    await logChange(tx, {
      page: r,
      action: "restore",
      author: { type: "person", id: me.userId },
      at: deps.now(),
    });
    return r;
  });
  await reresolveLinks(deps.db, restored.workspaceId, namesOf(restored));
  await reindex(deps, { kind: "wiki", id: restored.id });
  return restored;
}

/**
 * Deletes for good (with versions, links and draft, by the cascade). From the trash route, `me` must still
 * be allowed when it commits; the trash tick passes none and checks the page is still due.
 */
export async function purgePage(deps: AppDeps, row: WikiRow, me?: WorkspaceMember) {
  const purgedRevisions = await writeTx(deps.db, async (tx) => {
    if (me) await deletablePage(tx, row.id, me, true, pageLock.forDelete);
    else {
      const page = await pageLock.forDelete(tx, row.id);
      if (!page?.deletedAt || !page.expungeAt || page.expungeAt > deps.now()) return null;
    }
    const revRows = await tx
      .select({ version: pageRevisions.version })
      .from(pageRevisions)
      .where(eq(pageRevisions.pageId, row.id));
    await tx.delete(knowledgePages).where(eq(knowledgePages.id, row.id));
    await unindex(tx, deps, { kind: "wiki", id: row.id });
    return revRows.map((r) => r.version);
  });
  if (purgedRevisions !== null) {
    deps.wikiLive.pageClosed(row);
    await deletePageProvenanceSidecars(deps.blobs, row.workspaceId, row.id, purgedRevisions);
    return true;
  }
  return false;
}

/** A page written outside createPage (redoing an undone creation): links and search. */
export async function refreshPage(deps: AppDeps, id: string) {
  const [row] = await deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, id));
  if (!row || row.deletedAt) return;
  await syncLinks(deps.db, row);
  await reresolveLinks(deps.db, row.workspaceId, namesOf(row));
  await reindex(deps, { kind: "wiki", id: row.id });
}

/** Tick: deletes for good what passed the 30 days in the trash (up to 100 at a time). */
export async function purgeWikiTrash(deps: AppDeps): Promise<number> {
  const due = await deps.db
    .select()
    .from(knowledgePages)
    .where(and(isNotNull(knowledgePages.deletedAt), lte(knowledgePages.expungeAt, deps.now())))
    .limit(100);
  let purged = 0;
  for (const row of due) if (await purgePage(deps, row)) purged++;
  return purged;
}

/** Property definitions of the workspace's pages (seam 4). */
export async function propSchemaOf(
  db: Db | Tx,
  workspaceId: string,
): Promise<{ defs: PropDef[]; version: number }> {
  const [row] = await db.select().from(wikiPropSchemas).where(eq(wikiPropSchemas.workspaceId, workspaceId));
  return { defs: (row?.defs ?? []) as PropDef[], version: row?.version ?? 0 };
}

/** Replaces the definitions, checking the version (0 = doesn't exist yet). */
export async function savePropSchema(
  deps: AppDeps,
  workspaceId: string,
  defs: PropDef[],
  parentVersion: number,
  author: Author,
  inTx?: (tx: Tx) => Promise<void>,
): Promise<{ defs: PropDef[]; version: number }> {
  return writeTx(deps.db, async (tx) => {
    await requireWriter(tx, workspaceId, author);
    if (inTx) await inTx(tx);
    return writePropSchema(tx, workspaceId, defs, parentVersion, deps.now());
  });
}

async function writePropSchema(
  tx: Tx,
  workspaceId: string,
  defs: PropDef[],
  parentVersion: number,
  at: Date,
): Promise<{ defs: PropDef[]; version: number }> {
  if (parentVersion === 0) {
    const inserted = await tx
      .insert(wikiPropSchemas)
      .values({ workspaceId, defs, version: 1, updatedAt: at })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) return { defs, version: 1 };
  } else {
    const [row] = await tx
      .update(wikiPropSchemas)
      .set({ defs, version: parentVersion + 1, updatedAt: at })
      .where(and(eq(wikiPropSchemas.workspaceId, workspaceId), eq(wikiPropSchemas.version, parentVersion)))
      .returning();
    if (row) return { defs, version: row.version };
  }
  const current = await propSchemaOf(tx, workspaceId);
  throw new HttpError(409, "wiki.stale_draft", "Someone changed the properties", {
    currentVersion: current.version,
  });
}

/** Partial write of properties through seam 4; a validation error becomes 400 with the list. */
export function writeProps(defs: PropDef[], current: Props, write: Record<string, unknown>): Props {
  const result = applyProps(defs, current, write);
  if (!result.ok)
    throw new HttpError(400, "wiki.invalid_props", "Invalid property values", {
      errors: result.errors as PropError[],
    });
  return result.props;
}

async function setFavorite(deps: AppDeps, me: WorkspaceMember, slug: string, on: boolean): Promise<void> {
  const who: ActorRef = { type: "person", id: me.userId };
  const at = deps.now();
  await writeTx(deps.db, async (tx) => {
    await requireWriter(tx, me.workspaceId, who);
    const q = tx
      .select({ id: knowledgePages.id })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, me.workspaceId),
          eq(knowledgePages.slug, slug),
          isNull(knowledgePages.deletedAt),
          readablePagesSql(viewerOf(me)),
        ),
      );
    const [row] = on ? await q.for("share") : await q;
    if (!row) throw notFound("Page not found");
    if (on) {
      await tx
        .insert(wikiPageFavorites)
        .values({ workspaceId: me.workspaceId, userId: me.userId, pageId: row.id, createdAt: at })
        .onConflictDoNothing();
    } else {
      await tx
        .delete(wikiPageFavorites)
        .where(
          and(
            eq(wikiPageFavorites.workspaceId, me.workspaceId),
            eq(wikiPageFavorites.userId, me.userId),
            eq(wikiPageFavorites.pageId, row.id),
          ),
        );
    }
  });
}

/** Marks a readable, active page as a personal favorite for `me` (idempotent). */
export const favoritePage = (deps: AppDeps, me: WorkspaceMember, slug: string) =>
  setFavorite(deps, me, slug, true);

/** Removes a readable, active page from `me`'s personal favorites (idempotent). */
export const unfavoritePage = (deps: AppDeps, me: WorkspaceMember, slug: string) =>
  setFavorite(deps, me, slug, false);

/**
 * Applies an active, readable workspace template (`isTemplate === true`) to an empty page without
 * concurrent dirty live edits, enforcing `audienceWithin(target, template)` so restricted template
 * content never leaks to a wider audience.
 */
export async function applyTemplate(
  deps: AppDeps,
  row: WikiRow,
  me: WorkspaceMember,
  input: { templateId: string; parentVersion?: number },
): Promise<WikiRow> {
  const who: ActorRef = { type: "person", id: me.userId };
  if (input.templateId === row.id)
    throw new HttpError(400, "wiki.template.invalid", "Cannot apply a page as its own template");
  const at = deps.now();
  const write = async (tx: Tx): Promise<WikiRow> => {
    await requireWriter(tx, row.workspaceId, who);
    const fetchTarget = () => pageLock.row(tx, row.id);
    const fetchTemplate = async () => {
      const [t] = await tx
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, input.templateId))
        .for("share");
      return t ?? null;
    };
    const { target, tmpl } =
      row.id < input.templateId
        ? { target: await fetchTarget(), tmpl: await fetchTemplate() }
        : { tmpl: await fetchTemplate(), target: await fetchTarget() };

    if (!target || target.workspaceId !== me.workspaceId || target.deletedAt)
      throw notFound("Page not found");
    await requireReader(tx, target, who);
    if (target.locked && !(can(me.role, "configure") && (await bypassesLock(tx, target.workspaceId, who))))
      throw pageLocked();
    if (input.parentVersion !== undefined && target.version !== input.parentVersion)
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: target.version,
      });
    if (target.body.trim().length > 0)
      throw new HttpError(409, "wiki.not_empty", "Templates can only be applied to an empty page");

    const [draft] = await tx
      .select({ dirty: wikiPageDocs.dirty })
      .from(wikiPageDocs)
      .where(eq(wikiPageDocs.pageId, target.id))
      .for("share");
    if (draft?.dirty)
      throw new HttpError(
        409,
        "wiki.dirty_draft",
        "Cannot apply a template while the page has unsaved live edits",
      );

    if (
      !tmpl ||
      tmpl.workspaceId !== target.workspaceId ||
      tmpl.deletedAt ||
      !(await canReadPage(tx, viewerOf(me), tmpl))
    )
      throw notFound("Template not found");
    if (!tmpl.isTemplate)
      throw new HttpError(400, "wiki.template.invalid", "The selected page is not a template");
    if (!audienceWithin(target.access, tmpl.access))
      throw new HttpError(403, "wiki.template.access", "This page has a wider audience than the template");

    checkLinks(tmpl.body);
    const inheritedCover = await resolveInheritedCover(tx, target.workspaceId, who, tmpl.cover);
    const nextIcon = tmpl.icon ?? target.icon;
    const nextCover = inheritedCover ?? target.cover;
    const metaChanged =
      nextIcon !== target.icon || JSON.stringify(nextCover) !== JSON.stringify(target.cover);
    const pinned = hasActiveOfficial(target) ? await pinnedOfficialMeta(tx, target) : null;
    if ((tmpl.body !== target.body || metaChanged) && governedText(target, pinned))
      await requirePageGovernor(tx, target, who, pinned);
    const saved = await writeVersion(
      tx,
      target.id,
      target.version,
      {
        author: who,
        canBypassLock: can(me.role, "configure"),
        body: tmpl.body,
        icon: nextIcon,
        cover: nextCover,
        note: `applied template "${tmpl.title}"`,
      },
      at,
    );
    return saved.row;
  };
  const updated = await deps.wikiLive.runOnClean(row, () => writeTx(deps.db, write));
  await afterWrite(deps, updated, "live");
  return updated;
}
