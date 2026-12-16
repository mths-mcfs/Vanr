// Search on Postgres: `search_chunks` with FTS (portuguese + simple), pg_trgm on the title and, when the
// database has pgvector, a halfvec(1024) vector with HNSW. All three legs carry the permission in the
// WHERE (the channels the viewer reads right now, computed in the query) and only then are fused by RRF.
// Passes search-contract.ts on PGlite (no vector) and on a real Postgres (with vector).
import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "./db";
import { EMBED_DIMS, type Embedder, embedderStorageKey, type Reranker } from "./embeddings";
import type {
  AccessWorld,
  ChunkInput,
  SearchFilters,
  SearchHit,
  SearchIndex,
  SearchOptions,
  SourceKind,
  SourceRef,
  Viewer,
} from "./search";
import { boostWithGraph, type GraphEdge, pageRank } from "./search-graph";
import { parseText, snippetFor, type TextQuery, words } from "./search-query";
import { fold } from "./text";

/** What the permission needs to know about the world, asked at query time. */
export interface SearchAccess {
  /**
   * Channels the principal (`user:<id>` or `agent:<id>`) reads right now in the workspace. A person:
   * the public ones and the ones they belong to (private channels and DMs). An agent: only the ones it
   * belongs to. `null`: not in the workspace.
   */
  readable(workspaceId: string, principal: string): Promise<readonly string[] | null>;
  /** Public channel right now: only workspace and public channel chunks go to the vector (an outside service). */
  isPublicChannel(channelId: string): Promise<boolean>;
  /**
   * Optional live SQL predicate evaluating whether `channelIdColumn` is currently a public channel.
   * When provided, cloud embedding load and write-back enforce visibility atomically in SQL.
   */
  publicChannelSql?: (channelIdColumn: SQL) => SQL;
  /**
   * Optional live SQL predicate enforcing current source-row ACL (e.g. project visibility on issues/files)
   * inside every search leg before `LIMIT` and on the final read.
   */
  sourceAccessSql?: (viewer: Viewer, chunk: { sourceKind: SQL; sourceId: SQL }) => SQL | null;
  /**
   * Optional live SQL predicate verifying that a chunk's source row is still publicly embeddable by cloud
   * embedders (e.g. not belonging to a `sector` or `private` project).
   */
  cloudEmbedSourceSql?: (chunk: { sourceKind: SQL; sourceId: SQL }) => SQL;
}

/** The contract test's world as a `SearchAccess` (the same one the `canRead` oracle reads). */
export function worldAccess(world: AccessWorld): SearchAccess {
  return {
    async readable(_workspaceId, principal) {
      const isAgent = principal.startsWith("agent:");
      if (!isAgent && !world.workspaceMembers.has(principal)) return null;
      const out: string[] = [];
      for (const [channelId, members] of world.members) {
        if (members.has(principal) || (!isAgent && world.publicChannels.has(channelId))) out.push(channelId);
      }
      return out;
    },
    async isPublicChannel(channelId) {
      return world.publicChannels.has(channelId);
    },
  };
}

interface PgSearchOptions {
  access: SearchAccess;
  embedder?: Embedder | null;
  /** Optional local reranker applied after viewer permission filtering (skipped in `typing` mode). */
  reranker?: Reranker | null;
  /** Called if the optional reranker fails so the server can log it while preserving RRF/graph results. */
  onRerankError?: (err: unknown) => void;
  /** Viewer-scoped wiki link edges (pre-filtered on both endpoints by the server layer). */
  wikiGraph?: (viewer: Viewer) => Promise<readonly GraphEdge[]>;
  /** Called if loading the viewer wiki graph fails so the server can log it while preserving search results. */
  onGraphError?: (err: unknown) => void;
  /** Called if query-time embedding fails so the server can log it while falling back to lexical + title + graph. */
  onEmbedError?: (err: unknown) => void;
  /** Called with the tokens of every embedder call (the server records them in the ledger). */
  onEmbed?: (e: {
    workspaceId: string;
    model: string;
    isLocal: boolean;
    tokens: number;
    kind: "document" | "query";
  }) => Promise<void> | void;
  now?: () => Date;
}

/** Candidates per leg before the fusion. */
const LEG_LIMIT = 150;
/** RRF constant (Cormack et al.): 60 is the usual value in the literature. */
const RRF_K = 60;
/** Vector work stuck for longer than this goes back to the queue (a process that died). */
const EMBED_STALE_MS = 10 * 60_000;
/** Max rows per multi-row INSERT (500 * 27 params = 13,500, well below Postgres's 65,535 bind limit). */
const INSERT_BATCH = 500;

// biome-ignore lint/suspicious/noExplicitAny: the row shape is the one of the SELECT right below
type Row = Record<string, any>;

/** postgres-js returns the list; PGlite, `{ rows }`. */
function rowsOf(result: unknown): Row[] {
  if (Array.isArray(result)) return result as Row[];
  return ((result as { rows?: Row[] }).rows ?? []) as Row[];
}

/** A chunk's identity across reindexes: `search_chunks_source_uq`. */
const chunkKey = (r: Row) => `${r.source_kind}:${r.ordinal}:${r.source_id}`;

/**
 * What a stored chunk says, without what is derived from it (`title_fold`, `tsv`) and with the vector only as
 * "may go out or not" (its progress is the queue's). Equal on both sides: replacing the chunk changes nothing.
 */
const chunkFacts = (r: {
  workspaceId: string;
  ordinal: number;
  title: string;
  hash: string;
  url: string;
  scope: ChunkInput["scope"];
  authorId: string | null;
  page: number | null;
  has: readonly string[];
  is: readonly string[];
  mentions: readonly string[];
  untrusted: string | null;
  createdAt: Date;
  updatedAt: Date;
  embed: boolean;
  embedModel: string | null;
}) =>
  JSON.stringify([
    r.workspaceId,
    r.ordinal,
    // The hash covers `title\ntext`: a newline moved across the split hashes the same.
    r.title,
    r.hash,
    r.url,
    r.scope.kind,
    r.scope.kind === "channel" ? r.scope.channelId : null,
    storableList(
      r.scope.kind === "private"
        ? r.scope.principals
        : r.scope.kind === "channel"
          ? (r.scope.also ?? [])
          : [],
    ),
    r.authorId,
    r.page,
    storableList(r.has),
    storableList(r.is),
    storableList(r.mentions),
    r.untrusted,
    r.createdAt.getTime(),
    r.updatedAt.getTime(),
    r.embed,
    r.embedModel,
  ]);

/** The facts of a row of `search_chunks`, read back as `chunkFacts` writes them. */
const rowFacts = (r: Row, activeModel: string | null) =>
  chunkFacts({
    workspaceId: r.workspace_id,
    ordinal: Number(r.ordinal),
    title: r.title,
    hash: r.text_hash,
    url: r.url,
    scope:
      r.scope_kind === "channel"
        ? { kind: "channel", channelId: r.channel_id, also: r.principals }
        : r.scope_kind === "private"
          ? { kind: "private", principals: r.principals }
          : { kind: "workspace" },
    authorId: r.author_id ?? null,
    page: r.page ?? null,
    has: r.has,
    is: r.is_facets,
    mentions: r.mentions,
    untrusted: r.untrusted ?? null,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    embed: r.embed_state !== "none",
    embedModel:
      r.embed_state === "none"
        ? null
        : r.embed_state === "done"
          ? activeModel
            ? (r.embedding_model ?? null)
            : null
          : activeModel,
  });

const hashText = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);

function prepareChunk(raw: ChunkInput, embed: boolean, activeKey: string | null) {
  const c = { ...raw, title: storable(raw.title), text: storable(raw.text) };
  const hash = hashText(`${c.title}\n${c.text}`);
  const facts = chunkFacts({
    ...c,
    hash,
    authorId: c.authorId ?? null,
    page: c.page ?? null,
    has: c.facets?.has ?? [],
    is: c.facets?.is ?? [],
    mentions: c.facets?.mentions ?? [],
    untrusted: c.untrusted ?? null,
    createdAt: new Date(c.createdAt ?? c.updatedAt),
    updatedAt: new Date(c.updatedAt),
    embed,
    embedModel: embed ? activeKey : null,
  });
  return { c, hash, embed, facts };
}

/** Postgres text cannot hold NUL: a stored value never has one, so text loses it before it is stored. */
const NUL = "\u0000";
const storable = (s: string) => s.replaceAll(NUL, "");

/**
 * A text[] literal. An element with NUL (a filter id typed in the query) cannot equal any stored value,
 * so it is left out instead of failing the whole statement.
 */
const storableList = (xs: readonly string[]) => xs.filter((x) => !x.includes(NUL));
const textArray = (xs: readonly string[]) =>
  sql`${`{${storableList(xs)
    .map((x) => `"${x.replace(/(["\\])/g, "\\$1")}"`)
    .join(",")}}`}::text[]`;

const bigintArray = (xs: readonly number[]) =>
  sql`${`{${xs.map((x) => Math.trunc(x)).join(",")}}`}::bigint[]`;

const intArray = (xs: readonly number[]) =>
  sql`${`{${xs
    .map((x) => {
      if (!Number.isSafeInteger(x) || x < -2147483648 || x > 2147483647) {
        throw new RangeError(`Expected 32-bit integer, got ${String(x)}`);
      }
      return x;
    })
    .join(",")}}`}::integer[]`;

const vectorLiteral = (v: readonly number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;

export interface UpsertEntry {
  source: SourceRef;
  chunks: readonly ChunkInput[];
}

function sourceWhere(sources: readonly SourceRef[]): SQL {
  const firstKind = sources[0]?.kind;
  if (firstKind && sources.every((s) => s.kind === firstKind)) {
    return sql`source_kind = ${firstKind} and source_id = any(${textArray(sources.map((s) => s.id))})`;
  }
  return sql`(source_kind, source_id) in (
    select s.kind, s.id
    from unnest(${textArray(sources.map((s) => s.kind))}, ${textArray(sources.map((s) => s.id))}) as s(kind, id)
  )`;
}

/**
 * Acquires transaction-scoped advisory locks for deduplicated source keys in strictly ascending
 * `hashtextextended(key, 0)` order so concurrent `upsert`, `upsertMany`, `remove`, and `embedPending`
 * write-backs never deadlock.
 */
async function lockSourceKeys(tx: Db, rawKeys: readonly string[]): Promise<void> {
  const keys = [...new Set(rawKeys)];
  if (!keys.length) return;
  if (keys.length === 1) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${keys[0]!}, 0))`);
    return;
  }
  await tx.execute(sql`
    with locked as materialized (
      select distinct hashtextextended(k, 0) as h
      from unnest(${textArray(keys)}) as k
      order by h asc
    )
    select pg_advisory_xact_lock(h) from locked`);
}

/**
 * Acquires `FOR UPDATE` row locks on `search_chunks` in strictly ascending `id` order as a standalone
 * statement so PostgreSQL's planner can never skip `LockRows` before multi-UPDATE write-backs.
 */
async function lockChunkIds(tx: Db, rawIds: readonly number[]): Promise<void> {
  const ids = [...new Set(rawIds)];
  if (!ids.length) return;
  await tx.execute(sql`
    select id from search_chunks
    where id = any(${bigintArray(ids)})
    order by id asc
    for update`);
}

/**
 * The query's tsquery: each word (stemmed or exact) and each phrase (exact), all of them (`all`) or any
 * (`any`, for a natural-language question), and no exclusion.
 */
function tsQuery(q: TextQuery, prefix: string | undefined, match: "all" | "any"): SQL | null {
  const parts: SQL[] = [];
  for (const t of q.terms)
    parts.push(sql`(plainto_tsquery('portuguese', ${t}) || plainto_tsquery('simple', ${t}))`);
  for (const p of q.phrases) parts.push(sql`phraseto_tsquery('simple', ${p})`);
  // The prefix is only letters and digits (parseText guarantees it): safe inside to_tsquery.
  if (prefix) parts.push(sql`to_tsquery('simple', ${`${prefix}:*`})`);
  if (!parts.length) return null;
  return sql`(${sql.join(parts, match === "any" ? sql` || ` : sql` && `)})`;
}

/** A/D hold one exact sequence; B/C hold stems and must not invent phrase adjacencies. */
const phraseMatch = (phrase: string) =>
  sql`(ts_filter(c.tsv, '{A,D}') @@ phraseto_tsquery('simple', ${phrase}))`;

/** Exclusions apply to every leg; quoted phrases keep stop words and exact positions. */
function excluded(q: TextQuery): SQL | null {
  if (!q.exclude.length) return null;
  return sql`(${sql.join(
    q.exclude.map((e) =>
      e.includes(" ")
        ? phraseMatch(e)
        : sql`(c.tsv @@ (plainto_tsquery('portuguese', ${e}) || plainto_tsquery('simple', ${e})))`,
    ),
    sql` or `,
  )})`;
}

export class PgSearchIndex implements SearchIndex {
  private vector: boolean | null = null;

  constructor(
    private readonly db: Db,
    private readonly opts: PgSearchOptions,
  ) {}

  /** The same index over another connection (the transaction of whoever saves or hides the source). */
  withDb(db: Db): PgSearchIndex {
    const other = new PgSearchIndex(db, this.opts);
    other.vector = this.vector;
    return other;
  }

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  /**
   * Turns the vector on when the database ships pgvector: the column, the partial HNSW index and the
   * queue. Idempotent. A database without the extension is lexical only; any other failure is an error.
   */
  async ensureVector(): Promise<boolean> {
    if (this.vector !== null) return this.vector;
    const available = rowsOf(
      await this.db.execute(sql`select 1 from pg_available_extensions where name = 'vector'`),
    );
    if (!available.length) {
      this.vector = false;
      return false;
    }
    await this.db.execute(sql`create extension if not exists vector`);
    await this.db.execute(
      sql.raw(`alter table search_chunks add column if not exists embedding halfvec(${EMBED_DIMS})`),
    );
    await this.db.execute(sql.raw("alter table search_chunks add column if not exists embedding_model text"));
    await this.db.execute(
      sql.raw(
        "create index if not exists search_chunks_embedding_idx on search_chunks using hnsw (embedding halfvec_cosine_ops) where embedding is not null",
      ),
    );
    this.vector = true;
    return true;
  }

  /** The vector is on (a database with pgvector and an embedder). */
  async vectorOn(): Promise<boolean> {
    return !!this.opts.embedder && (await this.ensureVector());
  }

  private async canEmbed(
    scopeKind: string,
    channelId: string | null,
    isPublicChannel: (channelId: string) => Promise<boolean> = (id) => this.opts.access.isPublicChannel(id),
  ): Promise<boolean> {
    const embedder = this.opts.embedder;
    if (!embedder) return false;
    if (embedder.isLocal) return true;
    if (scopeKind === "workspace") return true;
    if (scopeKind === "channel" && channelId) return isPublicChannel(channelId);
    return false;
  }

  async upsert(source: SourceRef, chunks: readonly ChunkInput[]): Promise<void> {
    await this.upsertMany([{ source, chunks }]);
  }

  /**
   * Atomically replaces chunks for many sources in O(1) SQL statements per `INSERT_BATCH` chunks.
   * Deduplicates sources (last entry wins) and acquires `pg_advisory_xact_lock` in strictly
   * ascending `hashtextextended(key, 0)` order so concurrent batches never deadlock.
   */
  async upsertMany(entries: readonly UpsertEntry[], opts?: { inTx?: boolean }): Promise<void> {
    if (!entries.length) return;
    const byKey = new Map<string, UpsertEntry>();
    for (const entry of entries) {
      byKey.set(`${entry.source.kind}:${entry.source.id}`, entry);
    }
    const deduped = [...byKey.values()];

    const vector = await this.vectorOn();
    const embedder = this.opts.embedder;
    const activeKey = vector && embedder ? embedderStorageKey(embedder) : null;
    const adoptLegacyVoyage = Boolean(
      vector && embedder && !embedder.isLocal && embedder.model === "voyage-4",
    );

    const publicChannels = new Set<string>();
    if (embedder && !embedder.isLocal) {
      const channelIds = [
        ...new Set(
          deduped.flatMap((e) =>
            e.chunks.flatMap((c) => (c.scope.kind === "channel" ? [c.scope.channelId] : [])),
          ),
        ),
      ];
      if (channelIds.length) {
        if (this.opts.access.publicChannelSql) {
          const rows = rowsOf(
            await this.db.execute(sql`
              select cid as id
              from unnest(${textArray(channelIds)}) as cid
              where ${this.opts.access.publicChannelSql(sql`cid`)}`),
          );
          for (const r of rows) publicChannels.add(String(r.id));
        } else {
          await Promise.all(
            channelIds.map(async (cid) => {
              if (await this.opts.access.isPublicChannel(cid)) publicChannels.add(cid);
            }),
          );
        }
      }
    }
    let blockedSources: Set<string> | null = null;
    if (embedder && !embedder.isLocal && this.opts.access.cloudEmbedSourceSql) {
      const blocked = rowsOf(
        await this.db.execute(sql`
          select s.kind, s.id
          from unnest(
            ${textArray(deduped.map((e) => e.source.kind))},
            ${textArray(deduped.map((e) => e.source.id))}
          ) as s(kind, id)
          where not (${this.opts.access.cloudEmbedSourceSql({ sourceKind: sql`s.kind`, sourceId: sql`s.id` })})`),
      );
      if (blocked.length) blockedSources = new Set(blocked.map((r) => `${r.kind}:${r.id}`));
    }
    const isEligible = (sourceKey: string, c: ChunkInput): boolean => {
      if (!embedder) return false;
      if (embedder.isLocal) return true;
      if (blockedSources?.has(sourceKey)) return false;
      if (c.scope.kind === "workspace") return true;
      if (c.scope.kind === "channel") return publicChannels.has(c.scope.channelId);
      return false;
    };

    const preparedSources = deduped.map(({ source, chunks }) => {
      const key = `${source.kind}:${source.id}`;
      const prepared = chunks.map((raw) => prepareChunk(raw, isEligible(key, raw), activeKey));
      return {
        source,
        key,
        prepared,
        wantedFacts: prepared.map((p) => p.facts).sort(),
      };
    });

    const run = async (tx: Db) => {
      // Coordinate complete replacements, even when sources have no rows yet, in strictly ascending
      // advisory hash order so concurrent batches `[A, B]` and `[B, A]`, single `upsert`/`remove`,
      // and `embedPending` write-backs never deadlock.
      await lockSourceKeys(
        tx,
        preparedSources.map((s) => s.key),
      );
      // A replay of sources the index already holds as they are writes nothing: the rows, their ids
      // and their vectors stay.
      const current = rowsOf(
        await tx.execute(sql`
          select source_kind, source_id, workspace_id, ordinal, title, text_hash, url, scope_kind, channel_id,
            principals, author_id, page, has, is_facets, mentions, untrusted, created_at, updated_at, embed_state
            ${vector ? sql`, embedding_model` : sql``}
          from search_chunks
          where ${sourceWhere(preparedSources.map((s) => s.source))}
          order by source_kind, source_id, ordinal`),
      );
      const storedByKey = new Map<string, string[]>();
      for (const r of current) {
        const key = `${r.source_kind}:${r.source_id}`;
        const facts = rowFacts(r, activeKey);
        const list = storedByKey.get(key);
        if (list) list.push(facts);
        else storedByKey.set(key, [facts]);
      }
      const changed = preparedSources.filter(({ key, wantedFacts }) => {
        const stored = (storedByKey.get(key) ?? []).sort();
        return !(wantedFacts.length === stored.length && wantedFacts.every((f, i) => f === stored[i]));
      });
      if (!changed.length) return;

      const existingChanged = changed.filter((s) => storedByKey.has(s.key));
      // The vector of an unchanged chunk (same hash AND same provider-qualified embedding_model) stays:
      // editing a page does not resend it, while switching providers or models never mixes vectors.
      const keepByKey = new Map<string, Map<string, string>>();
      if (vector && activeKey) {
        const needKeep = existingChanged.filter((s) => s.prepared.some((p) => p.embed));
        if (needKeep.length) {
          const modelMatch = adoptLegacyVoyage
            ? sql`(embedding_model = ${activeKey} or embedding_model is null)`
            : sql`embedding_model = ${activeKey}`;
          const old = rowsOf(
            await tx.execute(sql`
              select source_kind, source_id, text_hash, embedding::text as embedding
              from search_chunks
              where ${sourceWhere(needKeep.map((s) => s.source))}
                and embed_state = 'done' and ${modelMatch}`),
          );
          for (const r of old) {
            if (!r.embedding) continue;
            const key = `${r.source_kind}:${r.source_id}`;
            let map = keepByKey.get(key);
            if (!map) {
              map = new Map();
              keepByKey.set(key, map);
            }
            map.set(String(r.text_hash), String(r.embedding));
          }
        }
      }
      if (existingChanged.length) {
        await tx.execute(sql`
          with doomed as materialized (
            select id from search_chunks
            where ${sourceWhere(existingChanged.map((s) => s.source))}
            order by id asc
            for update
          )
          delete from search_chunks
          where id in (select id from doomed)`);
      }
      const toInsert: {
        source: SourceRef;
        prepared: ReturnType<typeof prepareChunk>;
        keep: Map<string, string> | undefined;
      }[] = [];
      for (const s of changed) {
        const keep = keepByKey.get(s.key);
        for (const p of s.prepared) {
          toInsert.push({ source: s.source, prepared: p, keep });
        }
      }
      for (let i = 0; i < toInsert.length; i += INSERT_BATCH) {
        const values = toInsert
          .slice(i, i + INSERT_BATCH)
          .map(({ source, prepared: { c, hash, embed }, keep }) => {
            const titleFold = fold(c.title);
            const titleWords = words(c.title).join(" ");
            const textWords = words(c.text).join(" ");
            const kept = embed && vector ? keep?.get(hash) : undefined;
            const state = !embed ? "none" : kept ? "done" : "pending";
            const created = new Date(c.createdAt ?? c.updatedAt);
            return sql`(${c.workspaceId}, ${source.kind}, ${source.id}, ${c.ordinal}, ${c.title}, ${titleFold}, ${c.text},
              setweight(to_tsvector('simple', ${titleWords}), 'A') || to_tsvector('simple', ${textWords})
                || setweight(to_tsvector('portuguese', ${titleWords}), 'B') || setweight(to_tsvector('portuguese', ${textWords}), 'C'),
              ${c.url}, ${c.scope.kind}, ${c.scope.kind === "channel" ? c.scope.channelId : null},
              ${textArray(c.scope.kind === "private" ? c.scope.principals : c.scope.kind === "channel" ? (c.scope.also ?? []) : [])}, ${c.authorId ?? null}, ${c.page ?? null},
              ${textArray(c.facets?.has ?? [])}, ${textArray(c.facets?.is ?? [])}, ${textArray(c.facets?.mentions ?? [])},
              ${c.untrusted ?? null}, ${created.toISOString()}, ${new Date(c.updatedAt).toISOString()}, ${state}, ${hash}
              ${vector ? sql`, ${kept ?? null}::halfvec, ${kept ? activeKey : null}` : sql``})`;
          });
        await tx.execute(sql`
          insert into search_chunks (workspace_id, source_kind, source_id, ordinal, title, title_fold, text, tsv, url,
            scope_kind, channel_id, principals, author_id, page, has, is_facets, mentions, untrusted, created_at, updated_at,
            embed_state, text_hash${vector ? sql`, embedding, embedding_model` : sql``})
          values ${sql.join(values, sql`, `)}`);
      }
    };

    if (opts?.inTx) {
      await run(this.db);
    } else {
      await this.db.transaction(run);
    }
  }

  /**
   * Returns the IDs from `sources` whose stored `search_chunks` do not match `chunks` (exact same facts
   * comparison as `upsert`, batched over the page in O(1) queries).
   */
  async staleSources(
    kind: SourceKind,
    sources: readonly { id: string; chunks: readonly ChunkInput[] }[],
  ): Promise<string[]> {
    if (!sources.length) return [];
    const vector = await this.vectorOn();
    const embedder = this.opts.embedder;
    const activeKey = vector && embedder ? embedderStorageKey(embedder) : null;
    const publicChannels = new Set<string>();
    if (embedder && !embedder.isLocal) {
      const channelIds = [
        ...new Set(
          sources.flatMap((s) =>
            s.chunks.flatMap((c) => (c.scope.kind === "channel" ? [c.scope.channelId] : [])),
          ),
        ),
      ];
      if (channelIds.length) {
        if (this.opts.access.publicChannelSql) {
          const rows = rowsOf(
            await this.db.execute(sql`
              select cid as id
              from unnest(${textArray(channelIds)}) as cid
              where ${this.opts.access.publicChannelSql(sql`cid`)}`),
          );
          for (const r of rows) publicChannels.add(String(r.id));
        } else {
          await Promise.all(
            channelIds.map(async (cid) => {
              if (await this.opts.access.isPublicChannel(cid)) publicChannels.add(cid);
            }),
          );
        }
      }
    }
    let blockedIds: Set<string> | null = null;
    if (embedder && !embedder.isLocal && this.opts.access.cloudEmbedSourceSql) {
      const blocked = rowsOf(
        await this.db.execute(sql`
          select s.id
          from unnest(${textArray(sources.map((s) => s.id))}) as s(id)
          where not (${this.opts.access.cloudEmbedSourceSql({ sourceKind: sql`${kind}`, sourceId: sql`s.id` })})`),
      );
      if (blocked.length) blockedIds = new Set(blocked.map((r) => String(r.id)));
    }
    const isEligible = (id: string, c: ChunkInput): boolean => {
      if (!embedder) return false;
      if (embedder.isLocal) return true;
      if (blockedIds?.has(id)) return false;
      if (c.scope.kind === "workspace") return true;
      if (c.scope.kind === "channel") return publicChannels.has(c.scope.channelId);
      return false;
    };
    const ids = sources.map((s) => s.id);
    const current = rowsOf(
      await this.db.execute(sql`
        select source_id, workspace_id, ordinal, title, text_hash, url, scope_kind, channel_id, principals,
          author_id, page, has, is_facets, mentions, untrusted, created_at, updated_at, embed_state
          ${vector ? sql`, embedding_model` : sql``}
        from search_chunks
        where source_kind = ${kind} and source_id = any(${textArray(ids)})
        order by source_id, ordinal`),
    );
    const storedById = new Map<string, string[]>();
    for (const r of current) {
      const id = String(r.source_id);
      const facts = rowFacts(r, activeKey);
      const list = storedById.get(id);
      if (list) list.push(facts);
      else storedById.set(id, [facts]);
    }
    const stale: string[] = [];
    for (const { id, chunks } of sources) {
      const wanted = chunks.map((raw) => prepareChunk(raw, isEligible(id, raw), activeKey).facts).sort();
      const stored = (storedById.get(id) ?? []).sort();
      if (wanted.length !== stored.length || !wanted.every((f, i) => f === stored[i])) {
        stale.push(id);
      }
    }
    return stale;
  }

  async remove(source: SourceRef): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockSourceKeys(tx, [`${source.kind}:${source.id}`]);
      await tx.execute(sql`
        with doomed as materialized (
          select id from search_chunks
          where source_kind = ${source.kind} and source_id = ${source.id}
          order by id asc
          for update
        )
        delete from search_chunks
        where id in (select id from doomed)`);
    });
  }

  /** Deletes everything of the workspace (workspace deleted). */
  async purgeWorkspace(workspaceId: string): Promise<void> {
    await this.db.execute(sql`
      with doomed as materialized (
        select id from search_chunks
        where workspace_id = ${workspaceId}
        order by id asc
        for update
      )
      delete from search_chunks
      where id in (select id from doomed)`);
  }

  /**
   * A channel changed visibility. The permission already lives in the query; this only changes the
   * vector: a channel that turns private loses its vectors at once (and leaves the queue), a channel
   * that turns public joins the queue.
   */
  async channelVisibility(channelId: string, isPublic: boolean): Promise<void> {
    if (this.opts.embedder?.isLocal) {
      if (isPublic) {
        await this.db.execute(sql`
          with locked as materialized (
            select id from search_chunks
            where channel_id = ${channelId} and scope_kind = 'channel' and embed_state = 'none'
            order by id asc
            for update
          )
          update search_chunks c set embed_state = 'pending'
          from locked l
          where c.id = l.id and c.embed_state = 'none'`);
      }
      return;
    }
    if (isPublic) {
      if (!this.opts.embedder) return;
      await this.db.execute(sql`
        with locked as materialized (
          select id from search_chunks
          where channel_id = ${channelId} and scope_kind = 'channel' and embed_state = 'none'
          order by id asc
          for update
        )
        update search_chunks c set embed_state = 'pending'
        from locked l
        where c.id = l.id and c.embed_state = 'none'`);
      return;
    }
    const vector = await this.ensureVector();
    await this.db.execute(sql`
      with locked as materialized (
        select id from search_chunks
        where channel_id = ${channelId} and scope_kind = 'channel'
        order by id asc
        for update
      )
      update search_chunks c
      set embed_state = 'none'${vector ? sql`, embedding = null, embedding_model = null` : sql``}
      from locked l
      where c.id = l.id`);
  }

  /**
   * Reconciles stored vectors against the active embedder's provider-qualified identity and privacy boundary:
   * - Under cloud (`!isLocal`), private/DM chunks with stale vectors or queue entries are cleared to `none`.
   * - Pre-upgrade untagged (`embedding_model IS NULL`) Voyage public/workspace vectors are tagged in-place
   *   when Voyage `voyage-4` is active (zero vectors wiped, zero paid re-embeds).
   * - Eligible chunks missing a vector for `embedderStorageKey(embedder)` are queued as `pending`.
   */
  async reconcileEmbeddings(batch = 500): Promise<number> {
    const embedder = this.opts.embedder;
    if (!embedder || !(await this.ensureVector())) return 0;
    const isLocal = Boolean(embedder.isLocal);
    const activeKey = embedderStorageKey(embedder);
    const adoptLegacyVoyage = !isLocal && embedder.model === "voyage-4";
    const publicChannelSql = this.opts.access.publicChannelSql;
    const cloudEmbedSourceSql = this.opts.access.cloudEmbedSourceSql;
    const cloudEligibleSql =
      !isLocal && publicChannelSql
        ? sql`((c.scope_kind = 'workspace'
            or (c.scope_kind = 'channel' and c.channel_id is not null and ${publicChannelSql(sql`c.channel_id`)}))
            ${cloudEmbedSourceSql ? sql`and (${cloudEmbedSourceSql({ sourceKind: sql`c.source_kind`, sourceId: sql`c.source_id` })})` : sql``})`
        : null;
    let updated = 0;
    let after = 0;
    const condition = isLocal
      ? sql`(
          c.embed_state = 'none'
          or (c.embed_state = 'done' and (c.embedding_model is null or c.embedding_model <> ${activeKey} or c.embedding is null))
          or (c.embedding is not null and (c.embedding_model is null or c.embedding_model <> ${activeKey}))
        )`
      : cloudEligibleSql
        ? sql`(
            (c.embed_state = 'none' and ${cloudEligibleSql})
            or (c.embed_state = 'done' and (not (${cloudEligibleSql}) or c.embedding_model is null or c.embedding_model <> ${activeKey} or c.embedding is null))
            or (c.embed_state = 'pending' and not (${cloudEligibleSql}))
            or (c.embedding is not null and (not (${cloudEligibleSql}) or c.embedding_model is null or c.embedding_model <> ${activeKey}))
            or (c.embedding_model is not null and not (${cloudEligibleSql}))
          )`
        : sql`(
            (c.embed_state = 'none' and c.scope_kind <> 'private')
            or (c.embed_state = 'done' and (c.embedding_model is null or c.embedding_model <> ${activeKey} or c.embedding is null))
            or (c.embed_state = 'pending' and c.scope_kind <> 'workspace')
            or (c.embedding is not null and (c.embedding_model is null or c.embedding_model <> ${activeKey}))
          )`;
    for (;;) {
      const rows = rowsOf(
        await this.db.execute(sql`
          select c.id, c.scope_kind, c.channel_id, c.embed_state, c.embedding_model, (c.embedding is not null) as has_vec
            ${cloudEligibleSql ? sql`, (${cloudEligibleSql}) as is_eligible` : sql``}
          from search_chunks c
          where c.id > ${after} and ${condition}
          order by c.id
          limit ${batch}`),
      );
      if (!rows.length) break;
      after = Number(rows.at(-1)?.id ?? after);
      const toClear: number[] = [];
      const toTag: number[] = [];
      const toQueue: number[] = [];
      const channelCache = new Map<string, boolean>();
      for (const r of rows) {
        const id = Number(r.id);
        const scopeKind = String(r.scope_kind);
        const channelId = r.channel_id ? String(r.channel_id) : null;
        let allowed: boolean;
        if (isLocal) {
          allowed = true;
        } else if (cloudEligibleSql) {
          allowed = Boolean(r.is_eligible);
        } else if (scopeKind === "workspace") {
          allowed = true;
        } else if (scopeKind === "channel" && channelId) {
          let pub = channelCache.get(channelId);
          if (pub === undefined) {
            pub = await this.opts.access.isPublicChannel(channelId);
            channelCache.set(channelId, pub);
          }
          allowed = pub;
        } else {
          allowed = false;
        }
        const hasVec = Boolean(r.has_vec);
        if (!allowed) {
          if (r.embed_state !== "none" || hasVec || r.embedding_model !== null) toClear.push(id);
        } else if (adoptLegacyVoyage && r.embed_state === "done" && hasVec && r.embedding_model === null) {
          toTag.push(id);
        } else {
          const matches = r.embed_state === "done" && r.embedding_model === activeKey && hasVec;
          if (!matches && r.embed_state !== "pending" && r.embed_state !== "working") toQueue.push(id);
        }
      }
      if (toClear.length) {
        const ids = sql.join(
          toClear.map((id) => sql`${id}`),
          sql`, `,
        );
        const res = rowsOf(
          await this.db.execute(sql`
            with locked as materialized (
              select id from search_chunks
              where id in (${ids})
              order by id asc
              for update
            )
            update search_chunks c
            set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
            from locked l
            where c.id = l.id and c.embed_state <> 'working'
            returning c.id`),
        );
        updated += res.length;
      }
      if (toTag.length) {
        const ids = sql.join(
          toTag.map((id) => sql`${id}`),
          sql`, `,
        );
        const res = rowsOf(
          await this.db.execute(sql`
            with locked as materialized (
              select id from search_chunks
              where id in (${ids})
              order by id asc
              for update
            )
            update search_chunks c
            set embedding_model = ${activeKey}
            from locked l
            where c.id = l.id and c.embed_state = 'done' and c.embedding is not null and c.embedding_model is null
            returning c.id`),
        );
        updated += res.length;
      }
      if (toQueue.length) {
        const ids = sql.join(
          toQueue.map((id) => sql`${id}`),
          sql`, `,
        );
        const res = rowsOf(
          await this.db.execute(sql`
            with locked as materialized (
              select id from search_chunks
              where id in (${ids})
              order by id asc
              for update
            )
            update search_chunks c
            set embed_state = 'pending', embed_claimed_at = null, embedding = null, embedding_model = null
            from locked l
            where c.id = l.id and c.embed_state <> 'working'
              and not (c.embed_state = 'done' and c.embedding_model is not null and c.embedding_model = ${activeKey} and c.embedding is not null)
            returning c.id`),
        );
        updated += res.length;
      }
    }
    return updated;
  }

  /**
   * The vector queue (a tick): claims up to `batch` pending chunks with SKIP LOCKED (two instances never
   * claim the same one), enforces live cloud privacy atomically on load and on write-back (without holding
   * a DB transaction open across the provider call), and stores provider-qualified provenance.
   */
  async embedPending(batch = 64): Promise<number> {
    const embedder = this.opts.embedder;
    if (!embedder || !(await this.ensureVector())) return 0;
    const activeKey = embedderStorageKey(embedder);
    const isLocal = Boolean(embedder.isLocal);
    const publicChannelSql = this.opts.access.publicChannelSql;
    const cloudEmbedSourceSql = this.opts.access.cloudEmbedSourceSql;
    const cloudEligibleSql =
      !isLocal && publicChannelSql
        ? sql`((c.scope_kind = 'workspace'
            or (c.scope_kind = 'channel' and c.channel_id is not null and ${publicChannelSql(sql`c.channel_id`)}))
            ${cloudEmbedSourceSql ? sql`and (${cloudEmbedSourceSql({ sourceKind: sql`c.source_kind`, sourceId: sql`c.source_id` })})` : sql``})`
        : null;

    const now = this.now();
    const stale = new Date(now.getTime() - EMBED_STALE_MS).toISOString();
    const picked = rowsOf(
      await this.db.execute(sql`
        update search_chunks set embed_state = 'working', embed_claimed_at = ${now.toISOString()}
        where id in (
          select id from search_chunks
          where embed_state = 'pending' or (embed_state = 'working' and embed_claimed_at < ${stale})
          order by id limit ${batch} for update skip locked)
        returning id, workspace_id, source_kind, source_id, scope_kind, channel_id`),
    );
    if (!picked.length) return 0;
    // One call per workspace: the cost goes to the ledger of whoever owns the text.
    const byWorkspace = new Map<string, Row[]>();
    for (const r of picked) byWorkspace.set(r.workspace_id, [...(byWorkspace.get(r.workspace_id) ?? []), r]);
    let n = 0;
    for (const [workspaceId, claims] of byWorkspace) {
      const claimIds = sql.join(
        claims.map((r) => sql`${r.id}`),
        sql`, `,
      );
      let rows: Row[];
      if (cloudEligibleSql) {
        // Single-statement MVCC snapshot: atomically clears ineligible claims (locked in id order)
        // and loads only live-eligible text.
        rows = rowsOf(
          await this.db.execute(sql`
            with locked as materialized (
              select c.id from search_chunks c
              where c.id in (${claimIds}) and c.embed_state = 'working' and not (${cloudEligibleSql})
              order by c.id asc
              for update
            ),
            cleared as (
              update search_chunks c
              set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
              from locked l
              where c.id = l.id and c.embed_state = 'working'
              returning c.id
            )
            select c.id, c.source_kind, c.source_id, c.title, c.text, c.text_hash, c.scope_kind, c.channel_id
            from search_chunks c
            where c.id in (${claimIds}) and c.embed_state = 'working' and ${cloudEligibleSql}`),
        );
      } else {
        const allowed = await Promise.all(
          claims.map((r) => this.canEmbed(String(r.scope_kind), r.channel_id ? String(r.channel_id) : null)),
        );
        const eligible = claims.filter((_, i) => allowed[i]);
        const discarded = claims.filter((_, i) => !allowed[i]);
        if (discarded.length) {
          const discardedIds = sql.join(
            discarded.map((r) => sql`${r.id}`),
            sql`, `,
          );
          await this.db.transaction(async (tx) => {
            await lockSourceKeys(
              tx,
              discarded.map((r) => `${r.source_kind}:${r.source_id}`),
            );
            await tx.execute(sql`
              with locked as materialized (
                select id from search_chunks
                where id in (${discardedIds})
                order by id asc
                for update
              )
              update search_chunks c
              set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
              from locked l
              where c.id = l.id and c.embed_state = 'working'`);
          });
        }
        if (!eligible.length) continue;
        const loaded = rowsOf(
          await this.db.execute(sql`
            select id, source_kind, source_id, title, text, text_hash, scope_kind, channel_id from search_chunks
            where id in (${sql.join(
              eligible.map((r) => sql`${r.id}`),
              sql`, `,
            )}) and embed_state = 'working'`),
        );
        if (!isLocal && loaded.length) {
          // Re-check after text load when no SQL predicate is provided (mock/worldAccess).
          const stillAllowed = await Promise.all(
            loaded.map((r) =>
              this.canEmbed(String(r.scope_kind), r.channel_id ? String(r.channel_id) : null),
            ),
          );
          const lateDiscarded = loaded.filter((_, i) => !stillAllowed[i]);
          if (lateDiscarded.length) {
            const lateIds = sql.join(
              lateDiscarded.map((r) => sql`${r.id}`),
              sql`, `,
            );
            await this.db.transaction(async (tx) => {
              await lockSourceKeys(
                tx,
                lateDiscarded.map((r) => `${r.source_kind}:${r.source_id}`),
              );
              await tx.execute(sql`
                with locked as materialized (
                  select id from search_chunks
                  where id in (${lateIds})
                  order by id asc
                  for update
                )
                update search_chunks c
                set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
                from locked l
                where c.id = l.id and c.embed_state = 'working'`);
            });
          }
          rows = loaded.filter((_, i) => stillAllowed[i]);
        } else {
          rows = loaded;
        }
      }
      if (!rows.length) continue;
      let result: Awaited<ReturnType<Embedder["embed"]>>;
      try {
        result = await embedder.embed(
          rows.map((r) => `${r.title}\n${r.text}`),
          "document",
        );
      } catch (err) {
        // Puts back in the queue what was not written yet (what was written is `done` and stays),
        // acquiring source advisory locks then row locks in `id ASC` order to match `upsertMany`.
        const pickedIds = sql.join(
          picked.map((r) => sql`${r.id}`),
          sql`, `,
        );
        await this.db.transaction(async (tx) => {
          await lockSourceKeys(
            tx,
            picked.map((r) => `${r.source_kind}:${r.source_id}`),
          );
          await tx.execute(sql`
            with locked as materialized (
              select id from search_chunks
              where id in (${pickedIds})
              order by id asc
              for update
            )
            update search_chunks c
            set embed_state = 'pending', embed_claimed_at = null
            from locked l
            where c.id = l.id and c.embed_state = 'working'`);
        });
        throw err;
      }
      await this.opts.onEmbed?.({
        workspaceId,
        model: embedder.model,
        isLocal,
        tokens: result.tokens,
        kind: "document",
      });
      const withVec: {
        id: number;
        sourceKey: string;
        textHash: string;
        scopeKind: string;
        channelId: string | null;
        vec: string;
      }[] = [];
      for (const [i, r] of rows.entries()) {
        const v = result.vectors[i];
        if (!v) continue;
        withVec.push({
          id: Number(r.id),
          sourceKey: `${r.source_kind}:${r.source_id}`,
          textHash: String(r.text_hash),
          scopeKind: String(r.scope_kind),
          channelId: r.channel_id ? String(r.channel_id) : null,
          vec: vectorLiteral(v),
        });
      }
      if (!withVec.length) continue;
      withVec.sort((a, b) => a.id - b.id);

      if (cloudEligibleSql) {
        for (let i = 0; i < withVec.length; i += INSERT_BATCH) {
          const slice = withVec.slice(i, i + INSERT_BATCH);
          const sliceIds = slice.map((w) => w.id);
          const values = sql.join(
            slice.map((w) => sql`(${w.id}::bigint, ${w.textHash}::text, ${w.vec}::halfvec)`),
            sql`, `,
          );
          n += await this.db.transaction(async (tx) => {
            await lockSourceKeys(
              tx,
              slice.map((w) => w.sourceKey),
            );
            await lockChunkIds(tx, sliceIds);
            const done = rowsOf(
              await tx.execute(sql`
                update search_chunks c
                set embedding = v.vec,
                    embedding_model = ${activeKey},
                    embed_state = 'done',
                    embed_claimed_at = null
                from (values ${values}) as v(id, text_hash, vec)
                where c.id = v.id and c.text_hash = v.text_hash and c.embed_state = 'working'
                  and ${cloudEligibleSql}
                returning c.id`),
            );
            if (done.length < slice.length) {
              const doneIds = new Set(done.map((r) => Number(r.id)));
              const missedIds = slice.filter((w) => !doneIds.has(w.id)).map((w) => w.id);
              if (missedIds.length) {
                await tx.execute(sql`
                  update search_chunks c
                  set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
                  where c.id = any(${bigintArray(missedIds)}) and c.embed_state = 'working' and not (${cloudEligibleSql})`);
              }
            }
            return done.length;
          });
        }
        continue;
      }

      let toWrite = withVec;
      if (!isLocal) {
        const stillAllowed = await Promise.all(withVec.map((w) => this.canEmbed(w.scopeKind, w.channelId)));
        const toClear = withVec.filter((_, i) => !stillAllowed[i]);
        toWrite = withVec.filter((_, i) => stillAllowed[i]);
        if (toClear.length) {
          const clearIds = sql.join(
            toClear.map((w) => sql`${w.id}`),
            sql`, `,
          );
          await this.db.transaction(async (tx) => {
            await lockSourceKeys(
              tx,
              toClear.map((w) => w.sourceKey),
            );
            await tx.execute(sql`
              with locked as materialized (
                select id from search_chunks
                where id in (${clearIds})
                order by id asc
                for update
              )
              update search_chunks c
              set embed_state = 'none', embed_claimed_at = null, embedding = null, embedding_model = null
              from locked l
              where c.id = l.id and c.embed_state = 'working'`);
          });
        }
      }
      for (let i = 0; i < toWrite.length; i += INSERT_BATCH) {
        const slice = toWrite.slice(i, i + INSERT_BATCH);
        const sliceIds = slice.map((w) => w.id);
        const values = sql.join(
          slice.map((w) => sql`(${w.id}::bigint, ${w.textHash}::text, ${w.vec}::halfvec)`),
          sql`, `,
        );
        n += await this.db.transaction(async (tx) => {
          await lockSourceKeys(
            tx,
            slice.map((w) => w.sourceKey),
          );
          await lockChunkIds(tx, sliceIds);
          const done = rowsOf(
            await tx.execute(sql`
              update search_chunks c
              set embedding = v.vec,
                  embedding_model = ${activeKey},
                  embed_state = 'done',
                  embed_claimed_at = null
              from (values ${values}) as v(id, text_hash, vec)
              where c.id = v.id and c.text_hash = v.text_hash and c.embed_state = 'working'
              returning c.id`),
          );
          return done.length;
        });
      }
    }
    return n;
  }

  /** The permission in the WHERE: what the person reads AND what the agent reads (intersection). `null`: nothing. */
  private async permission(viewer: Viewer): Promise<SQL | null> {
    if (!viewer.userId && !viewer.agentId) return null;
    const parts: SQL[] = [sql`c.workspace_id = ${viewer.workspaceId}`];
    for (const principal of [
      viewer.userId ? `user:${viewer.userId}` : null,
      viewer.agentId ? `agent:${viewer.agentId}` : null,
    ]) {
      if (!principal) continue;
      const channels = await this.opts.access.readable(viewer.workspaceId, principal);
      if (!channels) return null;
      parts.push(sql`(c.scope_kind = 'workspace'
        or (c.scope_kind = 'channel' and c.channel_id = any(${textArray(channels)}))
        or (c.scope_kind in ('channel', 'private') and ${principal} = any(c.principals)))`);
    }
    const sourceSql = this.opts.access.sourceAccessSql?.(viewer, {
      sourceKind: sql`c.source_kind`,
      sourceId: sql`c.source_id`,
    });
    if (sourceSql) parts.push(sourceSql);
    return sql.join(parts, sql` and `);
  }

  private filters(kinds: readonly SourceKind[] | undefined, f: SearchFilters | undefined): SQL[] {
    const out: SQL[] = [];
    if (kinds?.length) out.push(sql`c.source_kind = any(${textArray(kinds)})`);
    if (!f) return out;
    if (f.authors?.length) out.push(sql`c.author_id = any(${textArray(f.authors)})`);
    if (f.channelIds?.length) out.push(sql`c.channel_id = any(${textArray(f.channelIds)})`);
    if (f.has?.length) out.push(sql`c.has @> ${textArray(f.has)}`);
    if (f.is?.length) out.push(sql`c.is_facets @> ${textArray(f.is)}`);
    if (f.before) out.push(sql`c.created_at < ${new Date(`${f.before}T00:00:00Z`).toISOString()}`);
    if (f.after)
      out.push(
        sql`c.created_at >= ${new Date(Date.parse(`${f.after}T00:00:00Z`) + 86_400_000).toISOString()}`,
      );
    if (f.mentions?.length)
      out.push(sql`(c.author_id = any(${textArray(f.mentions)}) or c.mentions && ${textArray(f.mentions)})`);
    return out;
  }

  async search(viewer: Viewer, query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const q = parseText(query);
    const prefix = opts.mode === "typing" ? q.terms.pop() : undefined;
    const match = opts.match ?? "all";
    const tsq = tsQuery(q, prefix, match);
    if (!tsq) return [];
    const perm = await this.permission(viewer);
    if (!perm) return [];
    const phrases = q.phrases.map(phraseMatch);
    const join = match === "any" ? sql` or ` : sql` and `;
    const terms = phrases.length ? tsQuery({ ...q, phrases: [] }, prefix, match) : null;
    const lexicalMatch = phrases.length
      ? sql`(${sql.join([...(terms ? [sql`c.tsv @@ ${terms}`] : []), ...phrases], join)})`
      : null;
    // With `any`, a free term can match approximately. A phrase-only query still needs a real phrase.
    const requirePhrases = phrases.length && (match === "all" || !terms);
    const excl = excluded(q);
    // Also on the final read: a chunk rewritten after the legs must still pass them.
    const narrowing = [
      ...this.filters(opts.kinds, opts.filters),
      ...(requirePhrases ? [sql`(${sql.join(phrases, join)})`] : []),
      ...(excl ? [sql`not ${excl}`] : []),
    ];
    const where = sql.join([perm, ...narrowing], sql` and `);
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 500));
    const legLimit = Math.max(LEG_LIMIT, limit);

    // A leg names a chunk by its source and ordinal, not by `id`: a reindex between two statements (the
    // backfill replays every live file each tick) deletes and inserts the rows, so the ids a leg read are
    // gone by the final read while the source still has the chunk.
    const legs: Row[][] = [];
    const lexical = rowsOf(
      await this.db.execute(sql`
        select c.id, c.source_kind, c.source_id, c.ordinal from search_chunks c, (select ${tsq} as q) tq
        where ${where} and c.tsv @@ tq.q${lexicalMatch ? sql` and ${lexicalMatch}` : sql``}
        order by ts_rank_cd(c.tsv, tq.q, 32) desc, c.created_at desc
        limit ${legLimit}`),
    );
    legs.push(lexical);

    // Name: a title close to the whole query (a typo, a file name).
    const name = [...q.terms, ...q.phrases, ...(prefix ? [prefix] : [])].join(" ");
    if (name.length >= 3) {
      const byNameLimit = Math.min(legLimit, 50);
      const byName = rowsOf(
        await this.db.execute(sql`
          select id, source_kind, source_id, ordinal from (
            (
              select c.id, c.source_kind, c.source_id, c.ordinal,
                (c.title_fold <->> ${name}) as dist,
                c.created_at
              from search_chunks c
              where ${where} and ${name} <% c.title_fold and c.ordinal = 0 and octet_length(c.title_fold) <= 1000
              order by c.title_fold <->> ${name} asc, c.created_at desc, c.id asc
              limit ${byNameLimit}
            )
            union all
            (
              select c.id, c.source_kind, c.source_id, c.ordinal,
                (c.title_fold <->> ${name}) as dist,
                c.created_at
              from search_chunks c
              where ${where} and ${name} <% c.title_fold and c.ordinal = 0 and octet_length(c.title_fold) > 1000
              order by c.title_fold <->> ${name} asc, c.created_at desc, c.id asc
              limit ${byNameLimit}
            )
          ) t
          order by dist asc, created_at desc, id asc
          limit ${byNameLimit}`),
      );
      legs.push(byName);
    }

    const queryText = [...q.terms, ...q.phrases].join(" ");
    if (opts.mode !== "typing" && !opts.lexicalOnly && (await this.vectorOn()) && this.opts.embedder) {
      if (queryText) {
        try {
          const { vectors, tokens } = await this.opts.embedder.embed([queryText], "query");
          await this.opts.onEmbed?.({
            workspaceId: viewer.workspaceId,
            model: this.opts.embedder.model,
            isLocal: Boolean(this.opts.embedder.isLocal),
            tokens,
            kind: "query",
          });
          const v = vectors[0];
          if (v) {
            const activeKey = embedderStorageKey(this.opts.embedder);
            const byVector = await this.db.transaction(async (tx) => {
              // With a filter, HNSW alone returns few rows (ef_search 40 and 10% readable gives ~4): the
              // iterative scan keeps walking the graph until enough rows pass the WHERE.
              await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
              await tx.execute(sql`set local hnsw.ef_search = 100`);
              return rowsOf(
                await tx.execute(sql`
                  select c.id, c.source_kind, c.source_id, c.ordinal from search_chunks c
                  where ${where} and c.embedding is not null and c.embedding_model = ${activeKey}
                  order by c.embedding <=> ${vectorLiteral(v)}::halfvec
                  limit ${Math.min(legLimit, 100)}`),
              );
            });
            legs.push(byVector);
          }
        } catch (err) {
          this.opts.onEmbedError?.(err);
        }
      }
    }

    // RRF: each leg votes 1/(60 + position); whoever shows up in more than one rises. A tie goes to the
    // smaller id, the older chunk.
    const fused = new Map<string, { row: Row; id: number; score: number }>();
    for (const leg of legs)
      leg.forEach((row, i) => {
        const vote = 1 / (RRF_K + i + 1);
        const seen = fused.get(chunkKey(row));
        if (seen) seen.score += vote;
        else fused.set(chunkKey(row), { row, id: Number(row.id), score: vote });
      });
    const poolLimit =
      opts.mode === "typing" ? limit : Math.max(limit, Math.min(Math.max(limit * 3, 40), 150));
    const top = [...fused.values()].sort((a, b) => b.score - a.score || a.id - b.id).slice(0, poolLimit);
    if (!top.length) return [];
    const currentPerm = await this.permission(viewer);
    if (!currentPerm) return [];
    const topKinds = top.map(({ row }) => String(row.source_kind));
    const topIds = top.map(({ row }) => String(row.source_id));
    const topOrdinals = top.map(({ row }) => Number(row.ordinal));
    const rows = rowsOf(
      await this.db.execute(sql`
        select c.id, c.source_kind, c.source_id, c.ordinal, c.title, c.text, c.url, c.channel_id, c.author_id,
          c.created_at, c.page, c.untrusted
        from unnest(${textArray(topKinds)}, ${textArray(topIds)}, ${intArray(topOrdinals)})
          as k(source_kind, source_id, ordinal)
        join search_chunks c
          on c.source_kind = k.source_kind and c.source_id = k.source_id and c.ordinal = k.ordinal
        where ${sql.join([currentPerm, ...narrowing], sql` and `)}`),
    );
    const byKey = new Map(rows.map((r) => [chunkKey(r), r]));
    let candidates: {
      row: Row;
      sourceKind: string;
      sourceId: string;
      title: string;
      text: string;
      score: number;
      tieId: number;
    }[] = [];
    for (const { row, id, score: s } of top) {
      const r = byKey.get(chunkKey(row));
      if (!r) continue;
      candidates.push({
        row: r,
        sourceKind: String(r.source_kind),
        sourceId: String(r.source_id),
        title: String(r.title),
        text: String(r.text),
        score: s,
        tieId: id,
      });
    }
    if (!candidates.length) return [];

    if (opts.mode !== "typing") {
      let ranks: Map<string, number> | undefined;
      if (this.opts.wikiGraph && candidates.some((c) => c.sourceKind === "wiki")) {
        try {
          const edges = await this.opts.wikiGraph(viewer);
          if (edges.length) ranks = pageRank(edges);
        } catch (err) {
          this.opts.onGraphError?.(err);
        }
      }
      candidates = boostWithGraph(candidates, queryText, ranks, RRF_K);

      if (!opts.lexicalOnly && this.opts.reranker && candidates.length > 1 && queryText) {
        // TEI's default --max-client-batch-size is 32 inputs.
        const rerankCount = Math.min(candidates.length, Math.max(limit * 2, 24), 32);
        const head = candidates.slice(0, rerankCount);
        const tail = candidates.slice(rerankCount);
        try {
          const reranked = await this.opts.reranker.rerank(
            queryText,
            head.map((c) => `${c.title}\n${c.text}`),
          );
          const used = new Set<number>();
          const ordered: typeof candidates = [];
          const baseFloor = (tail[0]?.score ?? 0) + 1;
          for (let i = 0; i < reranked.order.length; i++) {
            const idx = reranked.order[i] as number;
            const item = head[idx];
            if (!item || used.has(idx)) continue;
            used.add(idx);
            ordered.push({ ...item, score: baseFloor + (reranked.order.length - i) / (RRF_K + i + 1) });
          }
          for (let i = 0; i < head.length; i++) {
            if (!used.has(i)) ordered.push(head[i] as (typeof candidates)[number]);
          }
          candidates = [...ordered, ...tail];
        } catch (err) {
          this.opts.onRerankError?.(err);
        }
      }
    }

    const mask = opts.redact;
    const snippetQuery = prefix ? { ...q, terms: [...q.terms, prefix] } : q;
    const hits: SearchHit[] = [];
    for (const { row: r, score: s } of candidates.slice(0, limit)) {
      const rawText = String(r.text);
      const safeText = mask ? mask(rawText) : rawText;
      const safeTitle = mask ? mask(String(r.title)) : String(r.title);
      hits.push({
        source: { kind: r.source_kind as SourceKind, id: r.source_id },
        ordinal: r.ordinal,
        title: safeTitle,
        snippet: snippetFor(safeText, snippetQuery),
        url: r.url,
        score: s,
        channelId: r.channel_id ?? null,
        authorId: r.author_id ?? null,
        createdAt: new Date(r.created_at).toISOString(),
        page: r.page ?? null,
        ...(r.untrusted ? { untrusted: mask ? mask(String(r.untrusted)) : String(r.untrusted) } : {}),
        ...(opts.withText ? { text: safeText } : {}),
      });
    }
    return hits;
  }
}
