// Search on the server: the index in Postgres, the access read from the database and what becomes a chunk.
//
// Each source is reindexed by reading its state from the database (`reindex`), in a transaction that locks
// the source's row (`FOR SHARE`). Whoever hides the source (retracting a message, the trash, deleting a
// page) takes the chunks out in the same transaction as the write (`unindex`). So no execution order
// leaves retracted text in the search: a backfill that read before waits for the lock and reads again.
import type { ActorRef } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import {
  type Embedder,
  fakeEmbedder,
  localEmbedder,
  localReranker,
  type Reranker,
  voyageEmbedder,
} from "@vanr/engine/embeddings";
import type { ChunkInput, SearchFilters, SourceKind, SourceRef, Viewer } from "@vanr/engine/search";
import type { GraphEdge } from "@vanr/engine/search-graph";
import { PgSearchIndex, type SearchAccess } from "@vanr/engine/search-pg";
import {
  chunkText,
  type HasFacet,
  type IsFacet,
  type ParsedQuery,
  type TextPart,
  textFacets,
} from "@vanr/engine/search-query";
import { fold } from "@vanr/engine/text";
import { resolveTarget, slugify, stripMd } from "@vanr/engine/wiki/links";
import { stripWikiMentions } from "@vanr/engine/wiki/mentions";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { type Names, namesOf, type RowRow, rowChunks, type TableRow } from "./bases/core";
import type { Config } from "./config";
import type { AppDeps } from "./context";
import { contentOf } from "./drive";
import { log } from "./logger";
import { accessScope, readablePagesSql, type WikiViewer } from "./wiki-access";

const {
  channels,
  channelMemberships,
  members,
  agents,
  messages,
  knowledgePages,
  pageLinks,
  files,
  fileVersions,
  issues,
  debates,
  debatePosts,
  dbRows,
  dbTables,
  searchChunks,
} = schema;

/**
 * The sources the server indexes. Each one's producer comes in with its area: files with the Drive (here),
 * messages with the chat (S6), wiki pages with the wiki (S4), issues (S4), debates (S3) and the rows of the
 * bases (bases/write.ts).
 */
export type IndexedKind = Extract<SourceKind, "message" | "wiki" | "file" | "issue" | "debate" | "db_row">;

export const actorKey = (a: ActorRef | { type: "person" | "agent"; id: string }) =>
  `${a.type === "person" ? "user" : "agent"}:${a.id}`;

/** The access in the database: the same as `readableChannelsSql` (person) and the agent's channels, without archived ones. */
export function dbAccess(db: Db): SearchAccess {
  return {
    async readable(workspaceId, principal) {
      const [type, id] = principal.split(":") as [string, string];
      if (type === "user") {
        const [m] = await db
          .select({ id: members.userId })
          .from(members)
          .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, id)));
        if (!m) return null;
        const rows = await db.execute(sql`
          select c.id from ${channels} c
          where c.workspace_id = ${workspaceId}
            and ((c.kind = 'channel' and c.visibility = 'public')
              or exists (select 1 from ${channelMemberships} cm
                where cm.channel_id = c.id and cm.member_type = 'person' and cm.member_id = ${id}))`);
        return rowsOf(rows).map((r) => String(r.id));
      }
      if (type === "agent") {
        const [a] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, id)));
        if (!a) return null;
        // An agent: only where it is a member, and an archived channel is left out.
        const rows = await db.execute(sql`
          select c.id from ${channels} c join ${channelMemberships} cm on cm.channel_id = c.id
          where c.workspace_id = ${workspaceId} and c.archived_at is null
            and cm.member_type = 'agent' and cm.member_id = ${id}`);
        return rowsOf(rows).map((r) => String(r.id));
      }
      return null;
    },
    async isPublicChannel(channelId) {
      const [c] = await db
        .select({ kind: channels.kind, visibility: channels.visibility })
        .from(channels)
        .where(eq(channels.id, channelId));
      return c?.kind === "channel" && c.visibility === "public";
    },
    publicChannelSql(channelIdColumn) {
      return sql`exists (
        select 1 from ${channels} ch
        where ch.id = ${channelIdColumn} and ch.kind = 'channel' and ch.visibility = 'public'
      )`;
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: a raw row of db.execute
export function rowsOf(result: unknown): Record<string, any>[] {
  if (Array.isArray(result)) return result;
  return (result as { rows?: Record<string, unknown>[] }).rows ?? [];
}

/** The embedder from the configuration: Voyage with a key, loopback local endpoint, or fake (tests, dev). */
export function embedderFor(config: Config, fetchImpl?: typeof fetch): Embedder | null {
  const e = config.search.embedder;
  if (e.kind === "voyage") return voyageEmbedder({ apiKey: e.apiKey, fetch: fetchImpl });
  if (e.kind === "local") return localEmbedder({ url: e.url, model: e.model, fetch: fetchImpl });
  if (e.kind === "fake") return fakeEmbedder();
  return null;
}

/** Optional local loopback reranker from the configuration. */
export function rerankerFor(config: Config, fetchImpl?: typeof fetch): Reranker | null {
  const r = config.search.reranker;
  if (!r) return null;
  return localReranker({
    url: r.url,
    model: r.model ?? undefined,
    protocol: r.protocol,
    fetch: fetchImpl,
  });
}

const MAX_GRAPH_EDGES = 10_000;
const MAX_SHADOW_SCAN = 50_000;
/** Exact ECMAScript `String.prototype.trim()` whitespace + line-terminator set for locale-independent SQL `btrim`. */
const JS_TRIM_CHARS =
  " \t\n\r\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Resolves shadow links among live (`deletedAt IS NULL`) readable pages only: prefers the stored
 * `targetId` iff that page is both alive and readable to `viewer`, otherwise resolves `targetText`.
 */
async function resolveShadowTargets(
  db: Db,
  viewer: WikiViewer,
  links: readonly { targetId: string | null; targetText: string }[],
): Promise<(string | null)[]> {
  const stored = [...new Set(links.flatMap((l) => (l.targetId ? [l.targetId] : [])))];
  const liveReadable = new Set(
    stored.length
      ? (
          await db
            .select({ id: knowledgePages.id })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, viewer.workspaceId),
                isNull(knowledgePages.deletedAt),
                inArray(knowledgePages.id, stored),
                readablePagesSql(viewer),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const texts = [
    ...new Set(links.filter((l) => l.targetId && !liveReadable.has(l.targetId)).map((l) => l.targetText)),
  ];
  if (!texts.length)
    return links.map((l) => (l.targetId && liveReadable.has(l.targetId) ? l.targetId : null));
  const names = [...new Set(texts.map((t) => stripMd(t).toLowerCase()))];
  const titles = [
    ...new Set(
      names.flatMap((n) => [
        n,
        ...[...n.matchAll(/\//g)].flatMap((m) =>
          n.length - (m.index ?? 0) - 1 <= 300 ? [n.slice((m.index ?? 0) + 1)] : [],
        ),
      ]),
    ),
  ];
  const slugs = [...new Set([...names, ...texts.map((t) => slugify(stripMd(t)))])];
  const pages = await db
    .select({
      id: knowledgePages.id,
      slug: knowledgePages.slug,
      title: knowledgePages.title,
      folder: knowledgePages.folder,
      aliases: knowledgePages.aliases,
      restricted: sql<boolean>`${knowledgePages.access} is not null`,
    })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, viewer.workspaceId),
        isNull(knowledgePages.deletedAt),
        readablePagesSql(viewer),
        sql`(
          lower(${knowledgePages.title}) in ${titles}
          or ${knowledgePages.slug} in ${slugs}
          or exists (select 1 from jsonb_array_elements_text(${knowledgePages.aliases}) a where lower(a) in ${titles})
        )`,
      ),
    );
  return links.map((l) => {
    if (!l.targetId || liveReadable.has(l.targetId)) return l.targetId;
    return resolveTarget(l.targetText, pages)?.id ?? null;
  });
}

/**
 * Viewer-scoped wiki link edges as page IDs for PageRank. Filters BOTH source and target pages
 * directly in SQL via `readablePagesSql` BEFORE applying `LIMIT maxEdges`, so unreadable links
 * never consume the scan budget or alter another viewer's graph.
 */
export async function viewerWikiEdges(
  db: Db,
  viewer: Viewer,
  maxEdges = MAX_GRAPH_EDGES,
): Promise<GraphEdge[]> {
  if ((!viewer.userId && !viewer.agentId) || maxEdges <= 0) return [];
  const wikiViewer: WikiViewer = {
    workspaceId: viewer.workspaceId,
    ...(viewer.userId ? { userId: viewer.userId } : {}),
    ...(viewer.agentId ? { agentId: viewer.agentId } : {}),
  };
  const direct = rowsOf(
    await db.execute(sql`
      with readable_pages as (
        select ${knowledgePages.id} as id
        from ${knowledgePages}
        where ${knowledgePages.workspaceId} = ${viewer.workspaceId}
          and ${knowledgePages.deletedAt} is null
          and ${readablePagesSql(wikiViewer)}
      )
      select distinct pl.source_id, pl.target_id
      from ${pageLinks} pl
      join readable_pages src on src.id = pl.source_id
      join readable_pages tgt on tgt.id = pl.target_id
      where pl.workspace_id = ${viewer.workspaceId}
        and pl.source_id <> pl.target_id
      order by pl.source_id, pl.target_id
      limit ${maxEdges}`),
  );
  const seen = new Set<string>();
  const edges: GraphEdge[] = [];
  for (const r of direct) {
    const from = String(r.source_id);
    const to = String(r.target_id);
    const key = `${from}\n${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to });
  }
  if (edges.length >= maxEdges) return edges;

  // Shadow re-resolution: paginate candidate links whose stored targetId is unreadable or soft-deleted
  // using a keyset cursor and bounded scan cap so duplicate resolved (source, target) pairs never
  // consume unique edge budget before `seen` deduplication.
  const maxScan = Math.min(Math.max(maxEdges * 8, 256), MAX_SHADOW_SCAN);
  let scanned = 0;
  let cursor: { sourceId: string; ordinal: number } | null = null;
  while (edges.length < maxEdges && scanned < maxScan) {
    const pageLimit = Math.min(Math.max(maxEdges - edges.length, 64), maxScan - scanned);
    const cursorSql = cursor
      ? sql`and (pl.source_id > ${cursor.sourceId} or (pl.source_id = ${cursor.sourceId} and pl.ordinal > ${cursor.ordinal}))`
      : sql``;
    const shadowRows = rowsOf(
      await db.execute(sql`
        with readable_pages as (
          select ${knowledgePages.id} as id,
            ${knowledgePages.slug} as slug,
            coalesce(lower(${knowledgePages.folder}), '') as folder_l,
            lower(${knowledgePages.title}) as title_l,
            ${knowledgePages.aliases} as aliases
          from ${knowledgePages}
          where ${knowledgePages.workspaceId} = ${viewer.workspaceId}
            and ${knowledgePages.deletedAt} is null
            and ${readablePagesSql(wikiViewer)}
        )
        select pl.source_id, pl.ordinal, pl.target_id, pl.target_text
        from ${pageLinks} pl
        join readable_pages src on src.id = pl.source_id
        cross join lateral (
          select case
            when lower(right(pl.target_text, 3)) = '.md'
              then lower(btrim(left(pl.target_text, length(pl.target_text) - 3), ${JS_TRIM_CHARS}))
            else lower(btrim(pl.target_text, ${JS_TRIM_CHARS}))
          end as norm_t
        ) nt
        where pl.workspace_id = ${viewer.workspaceId}
          and pl.target_id is not null
          and not exists (select 1 from readable_pages tgt where tgt.id = pl.target_id)
          and exists (
            select 1 from readable_pages cand
            where cand.id <> pl.source_id
              and (
                cand.slug = pl.target_slug
                or (nt.norm_t <> '' and (
                  cand.slug = nt.norm_t
                  or cand.title_l = nt.norm_t
                  or (cand.folder_l <> '' and (cand.folder_l || '/' || cand.title_l) = nt.norm_t)
                  or exists (
                    select 1 from jsonb_array_elements_text(cand.aliases) a
                    where lower(a) = nt.norm_t
                  )
                  or (cand.folder_l <> '' and exists (
                    select 1 from jsonb_array_elements_text(cand.aliases) a
                    where (cand.folder_l || '/' || lower(a)) = nt.norm_t
                  ))
                ))
              )
          )
          ${cursorSql}
        order by pl.source_id, pl.ordinal
        limit ${pageLimit}`),
    );
    if (!shadowRows.length) break;
    scanned += shadowRows.length;
    const last = shadowRows.at(-1);
    cursor = { sourceId: String(last?.source_id), ordinal: Number(last?.ordinal) };
    const links = shadowRows.map((r) => ({
      sourceId: String(r.source_id),
      ordinal: Number(r.ordinal),
      targetId: r.target_id ? String(r.target_id) : null,
      targetText: String(r.target_text),
    }));
    const resolved = await resolveShadowTargets(db, wikiViewer, links);
    for (let i = 0; i < links.length && edges.length < maxEdges; i++) {
      const from = links[i]?.sourceId;
      const to = resolved[i];
      if (!from || !to || from === to) continue;
      const key = `${from}\n${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from, to });
    }
    if (shadowRows.length < pageLimit) break;
  }
  return edges;
}

/** Transaction copies keep pgvector state and read permissions on that same connection. */
class ServerSearchIndex extends PgSearchIndex {
  constructor(
    db: Db,
    private readonly options: ConstructorParameters<typeof PgSearchIndex>[1],
  ) {
    super(db, options);
  }

  override withDb(db: Db): PgSearchIndex {
    const state = super.withDb(db);
    const index = new PgSearchIndex(db, {
      ...this.options,
      access: dbAccess(db),
      wikiGraph: (viewer) => viewerWikiEdges(db, viewer),
    });
    index.ensureVector = () => state.ensureVector();
    return index;
  }
}

/** The server's index. Embeddings go into the ledger as `embedding` (0 USD when local). */
export function createSearchIndex(
  deps: Pick<AppDeps, "db" | "config" | "ledger" | "now">,
  fetchImpl?: typeof fetch,
) {
  return new ServerSearchIndex(deps.db, {
    access: dbAccess(deps.db),
    embedder: embedderFor(deps.config, fetchImpl),
    reranker: rerankerFor(deps.config, fetchImpl),
    onRerankError: (err) => log.warn("search.rerank_failed", { err }),
    wikiGraph: (viewer) => viewerWikiEdges(deps.db, viewer),
    onGraphError: (err) => log.warn("search.graph_failed", { err }),
    onEmbedError: (err) => log.warn("search.query_embed_failed", { err }),
    now: deps.now,
    onEmbed: async (e) => {
      await deps.ledger.record(
        {
          workspaceId: e.workspaceId,
          agentId: null,
          userId: null,
          runId: null,
          source: "embedding",
          model: e.model,
          ...(e.isLocal ? { keySource: "plan" as const } : {}),
          usage: { inputTokens: e.tokens, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at: deps.now(),
        },
        [],
      );
    },
  });
}

/** Handle -> `user:<id>`/`agent:<id>` in the workspace (people and agents share the handle space). */
async function principalsByHandle(db: Db, workspaceId: string, handles: string[]): Promise<string[]> {
  if (!handles.length) return [];
  const people = await db
    .select({ id: members.userId, handle: members.handle })
    .from(members)
    .where(eq(members.workspaceId, workspaceId));
  const bots = await db
    .select({ id: agents.id, handle: agents.handle })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)));
  const out: string[] = [];
  for (const h of handles) {
    for (const p of people) if (fold(p.handle) === h) out.push(`user:${p.id}`);
    for (const a of bots) if (fold(a.handle) === h) out.push(`agent:${a.id}`);
  }
  return out;
}

/** With nobody (or no channel) by that name, the filter can't turn into "no filter". */
const NOBODY = "none:";

/**
 * Operators to filters with ids, for whoever searches (`self`: `user:<id>` or `agent:<id>`). `in:` takes a
 * channel name or an `@handle` (the DM with the person or the agent). The permission stays in the index:
 * an `in:` for a channel the searcher doesn't read opens nothing.
 */
export async function resolveFilters(
  db: Db,
  workspaceId: string,
  self: string,
  q: ParsedQuery,
): Promise<SearchFilters> {
  const f: {
    authors?: string[];
    channelIds?: string[];
    has?: ParsedQuery["has"];
    is?: ParsedQuery["is"];
    before?: string;
    after?: string;
    mentions?: string[];
  } = {};
  if (q.from.length) {
    const ids = await principalsByHandle(
      db,
      workspaceId,
      q.from.filter((h) => h !== "me"),
    );
    if (q.from.includes("me")) ids.push(self);
    f.authors = ids.length ? ids : [NOBODY];
  }
  // `is:mine` is "written by me" and adds to `from:` as an AND (by Beto and mine at once = nothing).
  if (q.is.includes("mine")) f.authors = !f.authors ? [self] : f.authors.includes(self) ? [self] : [NOBODY];
  const is = q.is.filter((x) => x !== "mine");
  if (is.length) f.is = is;
  if (q.has.length) f.has = q.has;
  if (q.before) f.before = q.before;
  if (q.after) f.after = q.after;
  if (q.mentions.length) {
    const ids = await principalsByHandle(db, workspaceId, q.mentions);
    f.mentions = ids.length ? ids : [NOBODY];
  }
  if (q.in.length) {
    const ids: string[] = [];
    const named = q.in.filter((x) => !x.startsWith("@"));
    if (named.length) {
      const rows = await db
        .select({ id: channels.id, name: channels.name })
        .from(channels)
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "channel")));
      for (const r of rows) if (named.includes(fold(r.name))) ids.push(r.id);
    }
    const [selfType, selfId] = self.split(":") as [string, string];
    for (const p of await principalsByHandle(
      db,
      workspaceId,
      q.in.filter((x) => x.startsWith("@")).map((x) => x.slice(1)),
    )) {
      const [type, id] = p.split(":") as [string, string];
      // The DM between the searcher and the handle: both are members.
      const rows = rowsOf(
        await db.execute(sql`
          select c.id from ${channels} c
          where c.workspace_id = ${workspaceId} and c.kind = 'dm'
            and exists (select 1 from ${channelMemberships} a where a.channel_id = c.id
              and a.member_type = ${type === "user" ? "person" : "agent"} and a.member_id = ${id})
            and exists (select 1 from ${channelMemberships} b where b.channel_id = c.id
              and b.member_type = ${selfType === "user" ? "person" : "agent"} and b.member_id = ${selfId})`),
      );
      for (const r of rows) ids.push(String(r.id));
    }
    f.channelIds = ids.length ? ids : [NOBODY];
  }
  return f;
}

// ---- What becomes a chunk ----

const WIKI_CHUNK_CHARS = 1500;
const WIKI_MAX_CHUNKS = 400;

function chunksOf(
  base: Omit<ChunkInput, "ordinal" | "text" | "page">,
  parts: readonly TextPart[],
): ChunkInput[] {
  const pieces = chunkText(parts.filter((p) => p.text.trim()));
  // A source without text (a binary file, an empty page) is still found by its title.
  if (!pieces.length) return [{ ...base, ordinal: 0, text: "" }];
  return pieces.map((p, i) => ({ ...base, ordinal: i, text: p.text, ...(p.page ? { page: p.page } : {}) }));
}

const unique = <T>(xs: T[]) => [...new Set(xs)];

/** A file's search text: the structured content, the file's text or the extracted pages. */
export function fileParts(version: typeof fileVersions.$inferSelect): TextPart[] {
  const content = contentOf(version);
  switch (content.kind) {
    case "document":
      return [{ text: content.markdown }];
    case "table":
      return [{ text: [content.columns.join(" | "), ...content.rows.map((r) => r.join(" | "))].join("\n") }];
    case "diff":
      return [{ text: content.files.map((f) => `${f.path}\n${f.patch}`).join("\n\n") }];
    case "diagram":
      return [{ text: content.mermaid }];
    case "html":
      return [
        {
          text: content.html
            .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " "),
        },
      ];
    case "file": {
      const pages = version.pages;
      if (pages?.length) return pages.map((p) => ({ text: p.markdown, page: p.page }));
      return content.text ? [{ text: content.text }] : [];
    }
  }
}

/** Builds the expected search chunks for a file row and its current version. */
function fileChunks(
  row: typeof files.$inferSelect,
  v: typeof fileVersions.$inferSelect | null,
): ChunkInput[] {
  if (row.deletedAt || !v) return [];
  const parts = fileParts(v);
  const has: HasFacet[] = [];
  if (row.kind === "file") has.push("file");
  if (v.contentType?.startsWith("image/")) has.push("image");
  for (const p of parts) has.push(...textFacets(p.text));
  return chunksOf(
    {
      workspaceId: row.workspaceId,
      title: row.title,
      scope: row.channelId ? { kind: "channel", channelId: row.channelId } : { kind: "workspace" },
      url: `/workspace/${row.workspaceId}/drive?file=${row.id}`,
      authorId: actorKey(row.createdBy),
      updatedAt: row.updatedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      facets: { has: unique(has), is: row.createdBy.type === "agent" ? ["agent"] : [] },
    },
    parts,
  );
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Reads the locked source and returns its chunks (empty: it leaves the search). */
async function build(tx: Tx, ref: { kind: IndexedKind; id: string }): Promise<ChunkInput[]> {
  switch (ref.kind) {
    case "message": {
      const [m] = await tx.select().from(messages).where(eq(messages.id, ref.id)).for("share");
      if (!m) return [];
      const meta = m.meta as { retracted?: unknown; files?: { title?: string }[]; untrusted?: unknown };
      if (meta.retracted) return [];
      const [ch] = await tx.select().from(channels).where(eq(channels.id, m.channelId));
      if (!ch) return [];
      const attached = (meta.files ?? []).map((a) => a.title ?? "").filter(Boolean);
      const text = [m.body, ...attached].join("\n");
      if (!text.trim()) return [];
      const mentions = [
        ...m.mentionedUserIds.map((id) => `user:${id}`),
        ...m.agentMentionIds.map((id) => `agent:${id}`),
      ];
      const has: HasFacet[] = unique([
        ...textFacets(m.body),
        ...(attached.length ? (["file"] as const) : []),
      ]);
      const is: IsFacet[] = [];
      if (m.threadId) is.push("thread");
      if (ch.kind === "dm") is.push("dm");
      if (m.authorKind === "agent") is.push("agent");
      const created = m.createdAt.toISOString();
      return chunksOf(
        {
          workspaceId: m.workspaceId,
          title: ch.kind === "dm" ? "DM" : `#${ch.name}`,
          scope: { kind: "channel", channelId: ch.id },
          url: m.threadId
            ? `/workspace/${m.workspaceId}/threads/${m.threadId}`
            : `/workspace/${m.workspaceId}/c/${ch.id}`,
          authorId: actorKey({ type: m.authorKind, id: m.authorId }),
          updatedAt: created,
          createdAt: created,
          facets: { has, is, mentions: unique(mentions) },
          ...(typeof meta.untrusted === "string" && meta.untrusted ? { untrusted: meta.untrusted } : {}),
        },
        [{ text }],
      );
    }
    case "wiki": {
      const [page] = await tx.select().from(knowledgePages).where(eq(knowledgePages.id, ref.id)).for("share");
      // A page in the trash stays out of the search (whoever trashes it takes it out in the same commit;
      // here the reindex doesn't bring it back).
      if (!page || page.deletedAt) return [];
      const base: Omit<ChunkInput, "ordinal" | "text"> = {
        workspaceId: page.workspaceId,
        title: page.title,
        // The page's own audience: the search filters in SQL, before the limit.
        scope: accessScope(page.access),
        url: `/workspace/${page.workspaceId}/wiki/${page.slug}`,
        authorId: actorKey(page.updatedBy),
        updatedAt: page.updatedAt.toISOString(),
        createdAt: page.createdAt.toISOString(),
        facets: { has: textFacets(page.body), is: page.pinned ? ["pinned"] : [] },
      };
      // Balanced fence-aware Markdown chunking with unambiguous heading breadcrumbs (preserving wiki caps).
      // Strip opaque `@(vanr:<kind>:<id>)` mentions before chunking so global search and Cmd+K never leak raw IDs.
      const searchableBody = stripWikiMentions(page.body);
      const pieces = chunkText([{ text: searchableBody }], WIKI_CHUNK_CHARS).slice(0, WIKI_MAX_CHUNKS);
      if (!pieces.length) return [{ ...base, ordinal: 0, text: "" }];
      return pieces.map((c, ordinal) => ({ ...base, ordinal, text: c.text }));
    }
    case "file": {
      const [row] = await tx.select().from(files).where(eq(files.id, ref.id)).for("share");
      if (!row || row.deletedAt) return [];
      const [v] = await tx
        .select()
        .from(fileVersions)
        .where(and(eq(fileVersions.fileId, row.id), eq(fileVersions.version, row.version)));
      return fileChunks(row, v ?? null);
    }
    case "issue": {
      const [row] = await tx.select().from(issues).where(eq(issues.id, ref.id)).for("share");
      if (!row) return [];
      const text = [row.description, ...row.criteria.map((c) => `- ${c.text}`)].join("\n");
      return chunksOf(
        {
          workspaceId: row.workspaceId,
          title: `#${row.number} ${row.title}`,
          // An issue opened in a channel is read by whoever reads the channel; one of no channel, by everyone.
          scope: row.channelId ? { kind: "channel", channelId: row.channelId } : { kind: "workspace" },
          url: `/workspace/${row.workspaceId}/issues/${row.number}`,
          authorId: actorKey(row.createdBy),
          updatedAt: row.updatedAt.toISOString(),
          createdAt: row.createdAt.toISOString(),
          facets: { has: textFacets(text), is: row.createdBy.type === "agent" ? ["agent"] : [] },
        },
        [{ text }],
      );
    }
    case "debate": {
      const [row] = await tx.select().from(debates).where(eq(debates.id, ref.id)).for("share");
      if (!row) return [];
      const posts = await tx
        .select({ body: debatePosts.body })
        .from(debatePosts)
        // A turn hidden until the round ends (a blind round) only goes in when it opens: before that, not
        // even the search shows it.
        .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.hiddenUntilRoundEnd, false)))
        .orderBy(debatePosts.createdAt);
      const synthesis = row.synthesis ? JSON.stringify(row.synthesis) : "";
      const text = [row.goal, synthesis, ...posts.map((p) => p.body)].filter(Boolean).join("\n\n");
      // The same rule as the debate's visibility: without a channel, the workspace; with a channel, whoever
      // reads it (a person at the table who left the channel no longer does), and the agents at the table.
      const also = unique(row.agentIds.map((id) => `agent:${id}`));
      return chunksOf(
        {
          workspaceId: row.workspaceId,
          title: row.title,
          scope: row.channelId ? { kind: "channel", channelId: row.channelId, also } : { kind: "workspace" },
          url: `/workspace/${row.workspaceId}/debates/${row.id}`,
          authorId: actorKey(row.createdBy),
          updatedAt: row.updatedAt.toISOString(),
          createdAt: row.createdAt.toISOString(),
          facets: { has: textFacets(text) },
          ...(typeof row.origin?.untrusted === "string" && row.origin.untrusted
            ? { untrusted: row.origin.untrusted }
            : {}),
        },
        [{ text }],
      );
    }
    case "db_row": {
      const [row] = await tx.select().from(dbRows).where(eq(dbRows.id, ref.id)).for("share");
      return row ? baseRowChunks(tx, row, new Map(), new Map()) : [];
    }
  }
}

/**
 * Reindexes the source from the database (idempotent: calling it twice gives the same). An error in the index
 * doesn't bring down whoever saved: it stays in the log and the boot's backfill completes what was missing.
 */
export async function reindex(deps: Pick<AppDeps, "db" | "search">, ref: { kind: IndexedKind; id: string }) {
  try {
    await deps.db.transaction(async (tx) => {
      const chunks = await build(tx, ref);
      await deps.search.withDb(tx).upsert(ref, chunks);
    });
  } catch (err) {
    log.error("search.reindex_failed", { kind: ref.kind, id: ref.id, err });
  }
}

/** A base row's chunks; the source and the workspace's names are read once per batch. */
async function baseRowChunks(
  tx: Tx,
  row: RowRow,
  tables: Map<string, TableRow | null>,
  names: Map<string, Names>,
): Promise<ChunkInput[]> {
  if (!tables.has(row.tableId)) {
    const [table] = await tx.select().from(dbTables).where(eq(dbTables.id, row.tableId));
    tables.set(row.tableId, table ?? null);
  }
  const table = tables.get(row.tableId);
  if (!table) return [];
  let n = names.get(row.workspaceId);
  if (!n) {
    n = await namesOf(tx, row.workspaceId);
    names.set(row.workspaceId, n);
  }
  return rowChunks(table, row, n);
}

const ROW_BATCH = 200;

/**
 * Reindexes many rows of the bases (an import, a recalculation) the way `reindex` does one source: the rows
 * locked and read back in the transaction that writes their chunks, one transaction per batch.
 */
export async function reindexRows(deps: Pick<AppDeps, "db" | "search">, rowIds: readonly string[]) {
  for (let i = 0; i < rowIds.length; i += ROW_BATCH) {
    const ids = rowIds.slice(i, i + ROW_BATCH);
    try {
      await deps.db.transaction(async (tx) => {
        const rows = await tx.select().from(dbRows).where(inArray(dbRows.id, ids)).for("share");
        const byId = new Map(rows.map((r) => [r.id, r]));
        const tables = new Map<string, TableRow | null>();
        const names = new Map<string, Names>();
        const index = deps.search.withDb(tx);
        for (const id of ids) {
          const row = byId.get(id);
          await index.upsert({ kind: "db_row", id }, row ? await baseRowChunks(tx, row, tables, names) : []);
        }
      });
    } catch (err) {
      log.error("search.reindex_failed", { kind: "db_row", id: ids[0], count: ids.length, err });
    }
  }
}

/** Takes many sources of one kind out of the search, inside the transaction that deletes them. */
export async function unindexMany(tx: Db | Tx, kind: IndexedKind, ids: readonly string[]) {
  for (let i = 0; i < ids.length; i += 5_000) {
    await tx
      .delete(searchChunks)
      .where(and(eq(searchChunks.sourceKind, kind), inArray(searchChunks.sourceId, ids.slice(i, i + 5_000))));
  }
}

/** Takes the source out of the search inside the transaction of whoever hides or deletes it (same commit). */
export async function unindex(tx: Db, deps: Pick<AppDeps, "search">, ref: SourceRef) {
  await deps.search.withDb(tx).remove(ref);
}

/**
 * Replays live files, including stale chunks left by failed version or extraction indexing, and recovers
 * missing base rows.
 */
export async function backfillSearch(deps: Pick<AppDeps, "db" | "search">, batch = 500): Promise<number> {
  // Reconcile stored vectors first so pre-upgrade untagged Voyage rows are tagged in-place before
  // live files are replayed (zero vectors wiped and zero paid re-embeds on upgrade).
  let n = await deps.search.reconcileEmbeddings(batch);
  let after = "";
  for (;;) {
    const rows = await deps.db
      .select({ file: files, version: fileVersions })
      .from(files)
      .leftJoin(fileVersions, and(eq(fileVersions.fileId, files.id), eq(fileVersions.version, files.version)))
      .where(and(isNull(files.deletedAt), sql`${files.id} > ${after}`))
      .orderBy(files.id)
      .limit(batch);
    if (!rows.length) break;
    const candidates = rows.map(({ file, version }) => ({
      id: file.id,
      chunks: fileChunks(file, version),
    }));
    let stale: string[];
    try {
      stale = await deps.search.staleSources("file", candidates);
    } catch {
      stale = candidates.map((c) => c.id);
    }
    for (const id of stale) {
      await reindex(deps, { kind: "file", id });
      n++;
    }
    const last = rows.at(-1);
    if (last) after = last.file.id;
    if (rows.length < batch) break;
  }
  const query = sql`select t.id from db_rows t
    where not exists (select 1 from search_chunks c where c.source_kind = 'db_row' and c.source_id = t.id)
    limit ${batch}`;
  // A row that makes no chunk comes back as "missing": seen once, it stops.
  const seen = new Set<string>();
  for (;;) {
    const ids = rowsOf(await deps.db.execute(query))
      .map((r) => String(r.id))
      .filter((id) => !seen.has(id));
    if (!ids.length) break;
    for (const id of ids) {
      seen.add(id);
      await reindex(deps, { kind: "db_row", id });
    }
    n += ids.length;
  }
  // Issues of a channel indexed when every issue was the whole workspace's: built again with their channel's scope.
  const widened = sql`select ${issues.id} as id from ${issues}
    where ${issues.channelId} is not null and exists (
      select 1 from ${searchChunks} c
      where c.source_kind = 'issue' and c.source_id = ${issues.id} and c.scope_kind = 'workspace')
    limit ${batch}`;
  const rebuilt = new Set<string>();
  for (;;) {
    const ids = rowsOf(await deps.db.execute(widened))
      .map((r) => String(r.id))
      .filter((id) => !rebuilt.has(id));
    if (!ids.length) break;
    for (const id of ids) {
      rebuilt.add(id);
      await reindex(deps, { kind: "issue", id });
    }
    n += ids.length;
  }
  // Existing chat history missing from search_chunks (non-retracted messages).
  let msgAfter = "";
  for (;;) {
    const rows = rowsOf(
      await deps.db.execute(sql`
        select m.id from ${messages} m
        where m.id > ${msgAfter}
          and (m.meta->'retracted' is null or m.meta->'retracted' = 'false'::jsonb or m.meta->'retracted' = 'null'::jsonb)
          and not exists (
            select 1 from ${searchChunks} c
            where c.source_kind = 'message' and c.source_id = m.id
          )
        order by m.id
        limit ${batch}`),
    );
    if (!rows.length) break;
    for (const r of rows) {
      const id = String(r.id);
      await reindex(deps, { kind: "message", id });
      msgAfter = id;
      n++;
    }
  }
  // Reconcile existing chunks (including chat history) whose vectors do not match the active embedder's model
  // or privacy boundary (Voyage <-> local, or local model switch).
  n += await deps.search.reconcileEmbeddings(batch);
  return n;
}

/** Tick: the vector queue. */
export async function searchTick(deps: Pick<AppDeps, "search">): Promise<number> {
  try {
    return await deps.search.embedPending();
  } catch (err) {
    log.error("search.embed_failed", { err });
    return 0;
  }
}
