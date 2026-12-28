// Search contract: `search(viewer, query)` enforces viewer permissions inside the query/WHERE
// before applying `LIMIT` or RRF fusion, never by post-filtering results after the cut.
// `canRead` is the permission oracle that every implementation must match.
import type { HasFacet, IsFacet } from "./search-query";
import { matchesText, parseText, snippetFor } from "./search-query";

export type SourceKind = "message" | "wiki" | "file" | "issue" | "debate" | "db_row" | "event";

export interface SourceRef {
  kind: SourceKind;
  id: string;
}

export type ChunkScope =
  /** Readable by workspace members and workspace agents. */
  | { kind: "workspace" }
  /** Public channels: workspace people + member agents; private/DM: members only. `also`: extra principals (e.g. debate seats). */
  | { kind: "channel"; channelId: string; also?: readonly string[] }
  /** Readable only by the listed principals (`user:<id>` or `agent:<id>`). */
  | { kind: "private"; principals: string[] };

export interface ChunkInput {
  workspaceId: string;
  ordinal: number;
  title: string;
  text: string;
  scope: ChunkScope;
  url: string;
  authorId?: string;
  updatedAt: string;
  createdAt?: string;
  page?: number;
  facets?: { has?: readonly HasFacet[]; is?: readonly IsFacet[]; mentions?: readonly string[] };
  untrusted?: string;
}

/** When both `userId` and `agentId` are set, results intersect both permissions. */
export interface Viewer {
  workspaceId: string;
  userId?: string;
  agentId?: string;
}

export interface SearchFilters {
  authors?: readonly string[];
  channelIds?: readonly string[];
  has?: readonly HasFacet[];
  is?: readonly IsFacet[];
  before?: string;
  after?: string;
  mentions?: readonly string[];
}

export interface SearchOptions {
  kinds?: readonly SourceKind[];
  limit?: number;
  filters?: SearchFilters;
  mode?: "typing" | "full";
  match?: "all" | "any";
  withText?: boolean;
  lexicalOnly?: boolean;
  /** Redacts raw chunk text before building snippets so secrets never straddle edges. */
  redact?: (text: string) => string;
}

export interface SearchHit {
  source: SourceRef;
  ordinal: number;
  title: string;
  snippet: string;
  url: string;
  score: number;
  channelId: string | null;
  authorId: string | null;
  createdAt: string;
  page: number | null;
  untrusted?: string;
  text?: string;
}

export interface SearchIndex {
  /** Replaces all chunks of the source; an empty list removes it from search. */
  upsert(source: SourceRef, chunks: readonly ChunkInput[]): Promise<void>;
  remove(source: SourceRef): Promise<void>;
  /** Enforces viewer ACLs inside the query before `LIMIT`/RRF, never by post-filtering. */
  search(viewer: Viewer, query: string, opts?: SearchOptions): Promise<SearchHit[]>;
}

export interface AccessWorld {
  publicChannels: ReadonlySet<string>;
  members: ReadonlyMap<string, ReadonlySet<string>>;
  workspaceMembers: ReadonlySet<string>;
}

function principalCan(world: AccessWorld, principal: string, scope: ChunkScope): boolean {
  const isAgent = principal.startsWith("agent:");
  switch (scope.kind) {
    case "workspace":
      return isAgent || world.workspaceMembers.has(principal);
    case "channel": {
      if (scope.also?.includes(principal)) return true;
      const member = world.members.get(scope.channelId)?.has(principal) ?? false;
      if (isAgent) return member;
      return member || (world.publicChannels.has(scope.channelId) && world.workspaceMembers.has(principal));
    }
    case "private":
      return scope.principals.includes(principal);
  }
}

export function canRead(world: AccessWorld, viewer: Viewer, workspaceId: string, scope: ChunkScope): boolean {
  if (viewer.workspaceId !== workspaceId) return false;
  if (!viewer.userId && !viewer.agentId) return false;
  if (viewer.userId && !principalCan(world, `user:${viewer.userId}`, scope)) return false;
  if (viewer.agentId && !principalCan(world, `agent:${viewer.agentId}`, scope)) return false;
  return true;
}

function passesFilters(c: ChunkInput, f: SearchFilters | undefined): boolean {
  if (!f) return true;
  const channelId = c.scope.kind === "channel" ? c.scope.channelId : null;
  const created = (c.createdAt ?? c.updatedAt).slice(0, 10);
  if (f.authors?.length && !(c.authorId && f.authors.includes(c.authorId))) return false;
  if (f.channelIds?.length && !(channelId && f.channelIds.includes(channelId))) return false;
  if (f.has?.some((h) => !c.facets?.has?.includes(h))) return false;
  if (f.is?.some((i) => !c.facets?.is?.includes(i))) return false;
  if (f.before && !(created < f.before)) return false;
  if (f.after && !(created > f.after)) return false;
  if (f.mentions?.length && !f.mentions.some((m) => c.authorId === m || c.facets?.mentions?.includes(m)))
    return false;
  return true;
}

export function memorySearch(world: AccessWorld): SearchIndex & { size(): number } {
  const bySource = new Map<string, { source: SourceRef; chunks: readonly ChunkInput[] }>();
  const key = (s: SourceRef) => `${s.kind}:${s.id}`;
  return {
    size: () => [...bySource.values()].reduce((n, e) => n + e.chunks.length, 0),
    async upsert(source, chunks) {
      if (chunks.length) bySource.set(key(source), { source, chunks });
      else bySource.delete(key(source));
    },
    async remove(source) {
      bySource.delete(key(source));
    },
    async search(viewer, query, opts = {}) {
      const q = parseText(query);
      const prefix = opts.mode === "typing" ? q.terms.pop() : undefined;
      if (!q.terms.length && !q.phrases.length && !prefix) return [];
      const hits: SearchHit[] = [];
      for (const { source, chunks } of bySource.values()) {
        if (opts.kinds && !opts.kinds.includes(source.kind)) continue;
        for (const c of chunks) {
          if (!canRead(world, viewer, c.workspaceId, c.scope)) continue;
          if (!passesFilters(c, opts.filters)) continue;
          if (!matchesText(q, `${c.title} ${c.text}`, prefix, opts.match)) continue;
          const mask = opts.redact;
          const safeText = mask ? mask(c.text) : c.text;
          const safeTitle = mask ? mask(c.title) : c.title;
          hits.push({
            source,
            ordinal: c.ordinal,
            title: safeTitle,
            snippet: snippetFor(safeText, q),
            url: c.url,
            score: 1,
            channelId: c.scope.kind === "channel" ? c.scope.channelId : null,
            authorId: c.authorId ?? null,
            createdAt: c.createdAt ?? c.updatedAt,
            page: c.page ?? null,
            ...(c.untrusted ? { untrusted: mask ? mask(c.untrusted) : c.untrusted } : {}),
            ...(opts.withText ? { text: safeText } : {}),
          });
        }
      }
      return hits.slice(0, opts.limit ?? 20);
    },
  };
}
