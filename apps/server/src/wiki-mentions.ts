// Wiki inline mention search (`GET /wiki/mentions`) and batch ACL resolution (`POST /wiki/mentions/resolve`).
// Every query runs inside a REPEATABLE READ snapshot and enforces the active reader's ACL per entity kind.
// Inaccessible, deleted, archived, or foreign-workspace references always resolve to `accessible: false`
// with `label: null`, `subtitle: null` and `href: null` so restricted metadata never leaks.
import {
  WIKI_MENTION_SEARCH_KINDS,
  type WikiMentionCandidate,
  type WikiMentionKind,
  type WikiMentionRef,
  type WikiMentionSearchKind,
  type WikiResolvedMention,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, desc, eq, ilike, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { visibleFilesSql } from "./drive";
import { snapshot } from "./wiki";
import { readablePagesSql } from "./wiki-access";
import { visibleIssuesSql } from "./work-access";

const { agents, dbDatabases, dbRows, dbTables, files, issues, knowledgePages, members, sectors, users } =
  schema;

export const DEFAULT_MENTIONS_LIMIT = 20;
export const MAX_MENTIONS_LIMIT = 50;
export const MAX_RESOLVE_REFS = 200;

/** Escapes PostgreSQL `LIKE`/`ILIKE` wildcard and escape characters (`\`, `%`, `_`). */
export function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

/** Clamps a requested search limit to `[1, MAX_MENTIONS_LIMIT]`, defaulting to `DEFAULT_MENTIONS_LIMIT`. */
export function sanitizeMentionsLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MENTIONS_LIMIT;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MENTIONS_LIMIT;
  return Math.min(MAX_MENTIONS_LIMIT, Math.max(1, Math.trunc(n)));
}

const enc = (value: string) => encodeURIComponent(value);

const hrefFor = {
  page: (ws: string, slug: string) => `/workspace/${enc(ws)}/wiki/${enc(slug)}`,
  person: (ws: string, userId: string) => `/workspace/${enc(ws)}/dm/person/${enc(userId)}`,
  agent: (ws: string, agentId: string) => `/workspace/${enc(ws)}/agents/${enc(agentId)}`,
  sector: (ws: string, sectorId: string) => `/workspace/${enc(ws)}/sectors/${enc(sectorId)}`,
  base: (ws: string, baseId: string) => `/workspace/${enc(ws)}/bases/${enc(baseId)}`,
  row: (ws: string, databaseId: string, rowId: string) =>
    `/workspace/${enc(ws)}/bases/${enc(databaseId)}/rows/${enc(rowId)}`,
  issue: (ws: string, issueNumber: number) => `/workspace/${enc(ws)}/issues/${issueNumber}`,
};

function visibleAgentsSql(workspaceId: string, userId: string): SQL {
  return and(
    eq(agents.workspaceId, workspaceId),
    isNull(agents.archivedAt),
    sql`(
      ${agents.visibilityMode} = 'everyone'
      or ${agents.ownerUserId} = ${userId}
      or (
        ${agents.visibilityMode} = 'people'
        and ${agents.audienceUserIds} @> jsonb_build_array(${userId}::text)
      )
    )`,
  ) as SQL;
}

/**
 * Databases readable by `viewer`:
 * - belongs to `viewer.workspaceId`
 * - if embedded in a wiki page (`pageId`), that page is active and passes `readablePagesSql(viewer)`
 * - if backed by a Drive file (`sourceFileId`), that file is active and passes `visibleFilesSql`
 */
export function visibleDatabasesSql(viewer: { workspaceId: string; userId: string }): SQL {
  return and(
    eq(dbDatabases.workspaceId, viewer.workspaceId),
    sql`(${dbDatabases.pageId} is null or exists (
      select 1 from ${knowledgePages}
      where ${knowledgePages.id} = ${dbDatabases.pageId}
        and ${knowledgePages.workspaceId} = ${viewer.workspaceId}
        and ${knowledgePages.deletedAt} is null
        and ${readablePagesSql(viewer)}
    ))`,
    sql`(${dbDatabases.sourceFileId} is null or exists (
      select 1 from ${files}
      where ${files.id} = ${dbDatabases.sourceFileId}
        and ${files.workspaceId} = ${viewer.workspaceId}
        and ${files.deletedAt} is null
        and ${visibleFilesSql({ type: "person", id: viewer.userId }, viewer.workspaceId)}
    ))`,
  ) as SQL;
}

function inaccessibleMention(ref: WikiMentionRef): WikiResolvedMention {
  return {
    kind: ref.kind,
    id: ref.id,
    accessible: false,
    label: null,
    subtitle: null,
    href: null,
  };
}

function matchScore(candidate: WikiMentionCandidate, qLower: string): number {
  const label = candidate.label.toLowerCase();
  const rawSub = (candidate.subtitle ?? "").toLowerCase();
  const slug = (candidate.slug ?? "").toLowerCase();

  if (candidate.kind === "issue") {
    const numTarget = qLower.startsWith("#") ? qLower.slice(1) : qLower;
    const numSub = rawSub.startsWith("#") ? rawSub.slice(1) : rawSub;
    if (label === qLower || (numTarget !== "" && numSub === numTarget)) return 0;
    if (label.startsWith(qLower) || (numTarget !== "" && numSub.startsWith(numTarget))) return 1;
    if (label.includes(qLower) || (numTarget !== "" && numSub.includes(numTarget))) return 2;
    return 3;
  }

  if (candidate.kind === "person" || candidate.kind === "agent") {
    const handleSub = rawSub.startsWith("@") ? rawSub.slice(1) : rawSub;
    if (label === qLower || (handleSub !== "" && handleSub === qLower)) return 0;
    if (label.startsWith(qLower) || (handleSub !== "" && handleSub.startsWith(qLower))) return 1;
    if (label.includes(qLower) || (handleSub !== "" && handleSub.includes(qLower))) return 2;
    return 3;
  }

  if (candidate.kind === "page" || candidate.kind === "sector") {
    if (label === qLower || (slug !== "" && slug === qLower)) return 0;
    if (label.startsWith(qLower) || (slug !== "" && slug.startsWith(qLower))) return 1;
    if (label.includes(qLower) || (candidate.kind === "sector" && slug !== "" && slug.includes(qLower))) {
      return 2;
    }
    return 3;
  }

  if (label === qLower) return 0;
  if (label.startsWith(qLower)) return 1;
  if (label.includes(qLower)) return 2;
  return 3;
}

function interleaveByKind(groups: WikiMentionCandidate[][], limit: number): WikiMentionCandidate[] {
  const out: WikiMentionCandidate[] = [];
  for (let idx = 0; out.length < limit; idx++) {
    let added = false;
    for (const group of groups) {
      const item = group[idx];
      if (!item) continue;
      out.push(item);
      added = true;
      if (out.length >= limit) break;
    }
    if (!added) break;
  }
  return out;
}

function rankAndInterleaveByKind(
  groups: WikiMentionCandidate[][],
  qLower: string,
  limit: number,
): WikiMentionCandidate[] {
  const out: WikiMentionCandidate[] = [];
  for (const tier of [0, 1, 2, 3]) {
    if (out.length >= limit) break;
    const tierGroups = groups.map((group) => group.filter((item) => matchScore(item, qLower) === tier));
    out.push(...interleaveByKind(tierGroups, limit - out.length));
  }
  return out;
}

function rowDisplayTitle(raw: string | null): string {
  const trimmed = (raw ?? "").trim();
  return trimmed || "Untitled";
}

/** Searches active, reader-visible mention candidates across one or all supported kinds. */
export async function searchWikiMentions(
  db: Db,
  me: WorkspaceMember,
  input: { q?: string; kind?: WikiMentionSearchKind; limit?: number },
): Promise<WikiMentionCandidate[]> {
  const workspaceId = me.workspaceId;
  const viewer = { workspaceId, userId: me.userId };
  const q = (input.q ?? "").trim();
  const qLower = q.toLowerCase();
  const limit = sanitizeMentionsLimit(input.limit);
  const escaped = q ? escapeLike(q) : null;
  const like = escaped ? `%${escaped}%` : null;
  const prefixLike = escaped ? `${escaped}%` : null;
  const issueNumQuery = q.startsWith("#") ? q.slice(1) : q;
  const issueNumLower = issueNumQuery.toLowerCase();
  const issueNumEscaped = issueNumQuery ? escapeLike(issueNumQuery) : null;
  const issueNumLike = issueNumEscaped ? `%${issueNumEscaped}%` : null;
  const issueNumPrefixLike = issueNumEscaped ? `${issueNumEscaped}%` : null;
  const kinds: readonly WikiMentionSearchKind[] = input.kind ? [input.kind] : WIKI_MENTION_SEARCH_KINDS;

  return snapshot(db, async (tx) => {
    const [activeMember] = await tx
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, me.userId)));
    if (!activeMember) return [];

    const groups: WikiMentionCandidate[][] = [];

    for (const kind of kinds) {
      switch (kind) {
        case "page": {
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${knowledgePages.title}) = ${qLower} or lower(${knowledgePages.slug}) = ${qLower} then 0
                  when ${knowledgePages.title} ilike ${prefixLike} or ${knowledgePages.slug} ilike ${prefixLike} then 1
                  when ${knowledgePages.title} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: knowledgePages.id,
              slug: knowledgePages.slug,
              title: knowledgePages.title,
              folder: knowledgePages.folder,
              icon: knowledgePages.icon,
            })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, workspaceId),
                isNull(knowledgePages.deletedAt),
                readablePagesSql(viewer),
                like
                  ? or(
                      ilike(knowledgePages.title, like),
                      ilike(knowledgePages.slug, like),
                      ilike(knowledgePages.folder, like),
                      sql`${knowledgePages.aliases}::text ilike ${like}`,
                    )
                  : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), desc(knowledgePages.updatedAt), asc(knowledgePages.title))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "page",
              id: r.id,
              label: r.title,
              subtitle: r.folder || null,
              slug: r.slug,
              folder: r.folder,
              icon: r.icon ?? null,
              href: hrefFor.page(workspaceId, r.slug),
            })),
          );
          break;
        }
        case "person": {
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${users.name}) = ${qLower} or lower(${members.handle}) = ${qLower} then 0
                  when ${users.name} ilike ${prefixLike} or ${members.handle} ilike ${prefixLike} then 1
                  when ${users.name} ilike ${like} or ${members.handle} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: members.userId,
              name: users.name,
              handle: members.handle,
            })
            .from(members)
            .innerJoin(users, eq(users.id, members.userId))
            .where(
              and(
                eq(members.workspaceId, workspaceId),
                like ? or(ilike(users.name, like), ilike(members.handle, like)) : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), asc(users.name), asc(members.userId))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "person",
              id: r.id,
              label: r.name,
              subtitle: `@${r.handle}`,
              href: hrefFor.person(workspaceId, r.id),
            })),
          );
          break;
        }
        case "agent": {
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${agents.name}) = ${qLower} or lower(${agents.handle}) = ${qLower} then 0
                  when ${agents.name} ilike ${prefixLike} or ${agents.handle} ilike ${prefixLike} then 1
                  when ${agents.name} ilike ${like} or ${agents.handle} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: agents.id,
              name: agents.name,
              handle: agents.handle,
            })
            .from(agents)
            .where(
              and(
                visibleAgentsSql(workspaceId, me.userId),
                like ? or(ilike(agents.name, like), ilike(agents.handle, like)) : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), asc(agents.name), asc(agents.id))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "agent",
              id: r.id,
              label: r.name,
              subtitle: `@${r.handle}`,
              href: hrefFor.agent(workspaceId, r.id),
            })),
          );
          break;
        }
        case "sector": {
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${sectors.name}) = ${qLower} or lower(${sectors.slug}) = ${qLower} then 0
                  when ${sectors.name} ilike ${prefixLike} or ${sectors.slug} ilike ${prefixLike} then 1
                  when ${sectors.name} ilike ${like} or ${sectors.slug} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: sectors.id,
              name: sectors.name,
              slug: sectors.slug,
            })
            .from(sectors)
            .where(
              and(
                eq(sectors.workspaceId, workspaceId),
                isNull(sectors.archivedAt),
                like ? or(ilike(sectors.name, like), ilike(sectors.slug, like)) : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), asc(sectors.name), asc(sectors.id))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "sector",
              id: r.id,
              label: r.name,
              subtitle: r.slug,
              slug: r.slug,
              href: hrefFor.sector(workspaceId, r.id),
            })),
          );
          break;
        }
        case "base": {
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${dbDatabases.title}) = ${qLower} then 0
                  when ${dbDatabases.title} ilike ${prefixLike} then 1
                  when ${dbDatabases.title} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: dbDatabases.id,
              title: dbDatabases.title,
              icon: dbDatabases.icon,
            })
            .from(dbDatabases)
            .where(and(visibleDatabasesSql(viewer), like ? ilike(dbDatabases.title, like) : undefined))
            .orderBy(...(rank ? [rank] : []), desc(dbDatabases.updatedAt), asc(dbDatabases.title))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "base",
              id: r.id,
              label: r.title,
              subtitle: null,
              icon: r.icon ?? null,
              href: hrefFor.base(workspaceId, r.id),
            })),
          );
          break;
        }
        case "row": {
          const rowTitle = sql<string | null>`${dbRows.props} ->> ${dbTables.titlePropId}`;
          const rowTitleTrimmed = sql`btrim(coalesce(${dbRows.props} ->> ${dbTables.titlePropId}, ''))`;
          const rank =
            like && prefixLike
              ? sql<number>`case
                  when lower(${rowTitleTrimmed}) = ${qLower} then 0
                  when ${rowTitleTrimmed} ilike ${prefixLike} then 1
                  when ${rowTitleTrimmed} ilike ${like} then 2
                  else 3
                end`
              : null;
          const rows = await tx
            .select({
              id: dbRows.id,
              databaseId: dbTables.databaseId,
              databaseTitle: dbDatabases.title,
              rowTitle,
            })
            .from(dbRows)
            .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, workspaceId)))
            .innerJoin(
              dbDatabases,
              and(eq(dbDatabases.id, dbTables.databaseId), eq(dbDatabases.workspaceId, workspaceId)),
            )
            .where(
              and(
                eq(dbRows.workspaceId, workspaceId),
                visibleDatabasesSql(viewer),
                like
                  ? or(
                      sql`coalesce(${dbRows.props} ->> ${dbTables.titlePropId}, '') ilike ${like}`,
                      ilike(dbDatabases.title, like),
                    )
                  : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), desc(dbRows.editedAt), asc(dbRows.id))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "row",
              id: r.id,
              label: rowDisplayTitle(r.rowTitle),
              subtitle: r.databaseTitle,
              href: hrefFor.row(workspaceId, r.databaseId, r.id),
            })),
          );
          break;
        }
        case "issue": {
          const rank =
            like && prefixLike
              ? issueNumLike && issueNumPrefixLike
                ? sql<number>`case
                    when lower(${issues.title}) = ${qLower} or ${issues.number}::text = ${issueNumLower} then 0
                    when ${issues.title} ilike ${prefixLike} or ${issues.number}::text ilike ${issueNumPrefixLike} then 1
                    when ${issues.title} ilike ${like} or ${issues.number}::text ilike ${issueNumLike} then 2
                    else 3
                  end`
                : sql<number>`case
                    when lower(${issues.title}) = ${qLower} then 0
                    when ${issues.title} ilike ${prefixLike} then 1
                    when ${issues.title} ilike ${like} then 2
                    else 3
                  end`
              : null;
          const rows = await tx
            .select({
              id: issues.id,
              number: issues.number,
              title: issues.title,
            })
            .from(issues)
            .where(
              and(
                eq(issues.workspaceId, workspaceId),
                isNull(issues.archivedAt),
                visibleIssuesSql(me),
                like
                  ? or(
                      ilike(issues.title, like),
                      issueNumLike ? sql`${issues.number}::text ilike ${issueNumLike}` : undefined,
                    )
                  : undefined,
              ),
            )
            .orderBy(...(rank ? [rank] : []), desc(issues.updatedAt), desc(issues.number))
            .limit(limit);
          groups.push(
            rows.map((r) => ({
              kind: "issue",
              id: r.id,
              label: r.title,
              subtitle: `#${r.number}`,
              href: hrefFor.issue(workspaceId, r.number),
            })),
          );
          break;
        }
      }
    }

    if (groups.length <= 1) return (groups[0] ?? []).slice(0, limit);
    if (!q) return interleaveByKind(groups, limit);

    return rankAndInterleaveByKind(groups, qLower, limit);
  });
}

/**
 * Deduplicates and resolves a batch of opaque `@(vanr:<kind>:<id>)` mentions in at most one query per kind
 * inside a single REPEATABLE READ snapshot, strictly enforcing the current reader's ACL.
 */
export async function resolveWikiMentions(
  db: Db,
  me: WorkspaceMember,
  refs: readonly WikiMentionRef[],
): Promise<WikiResolvedMention[]> {
  if (refs.length === 0) return [];

  const uniqueRefs: WikiMentionRef[] = [];
  const seen = new Set<string>();
  const idsByKind = new Map<WikiMentionKind, string[]>();
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueRefs.push(ref);
    const list = idsByKind.get(ref.kind);
    if (list) list.push(ref.id);
    else idsByKind.set(ref.kind, [ref.id]);
  }

  const workspaceId = me.workspaceId;
  const viewer = { workspaceId, userId: me.userId };

  return snapshot(db, async (tx) => {
    const [activeMember] = await tx
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, me.userId)));
    if (!activeMember) return uniqueRefs.map(inaccessibleMention);

    const resolved = new Map<string, WikiResolvedMention>();

    const personIds = idsByKind.get("person");
    if (personIds?.length) {
      const rows = await tx
        .select({ id: members.userId, name: users.name, handle: members.handle })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, personIds)));
      for (const r of rows) {
        resolved.set(`person:${r.id}`, {
          kind: "person",
          id: r.id,
          accessible: true,
          label: r.name,
          subtitle: `@${r.handle}`,
          href: hrefFor.person(workspaceId, r.id),
        });
      }
    }

    const agentIds = idsByKind.get("agent");
    if (agentIds?.length) {
      const rows = await tx
        .select({ id: agents.id, name: agents.name, handle: agents.handle })
        .from(agents)
        .where(and(visibleAgentsSql(workspaceId, me.userId), inArray(agents.id, agentIds)));
      for (const r of rows) {
        resolved.set(`agent:${r.id}`, {
          kind: "agent",
          id: r.id,
          accessible: true,
          label: r.name,
          subtitle: `@${r.handle}`,
          href: hrefFor.agent(workspaceId, r.id),
        });
      }
    }

    const sectorIds = idsByKind.get("sector");
    if (sectorIds?.length) {
      const rows = await tx
        .select({ id: sectors.id, name: sectors.name, slug: sectors.slug })
        .from(sectors)
        .where(
          and(
            eq(sectors.workspaceId, workspaceId),
            isNull(sectors.archivedAt),
            inArray(sectors.id, sectorIds),
          ),
        );
      for (const r of rows) {
        resolved.set(`sector:${r.id}`, {
          kind: "sector",
          id: r.id,
          accessible: true,
          label: r.name,
          subtitle: r.slug,
          href: hrefFor.sector(workspaceId, r.id),
        });
      }
    }

    const baseIds = idsByKind.get("base");
    if (baseIds?.length) {
      const rows = await tx
        .select({ id: dbDatabases.id, title: dbDatabases.title })
        .from(dbDatabases)
        .where(and(visibleDatabasesSql(viewer), inArray(dbDatabases.id, baseIds)));
      for (const r of rows) {
        resolved.set(`base:${r.id}`, {
          kind: "base",
          id: r.id,
          accessible: true,
          label: r.title,
          subtitle: null,
          href: hrefFor.base(workspaceId, r.id),
        });
      }
    }

    const rowIds = idsByKind.get("row");
    if (rowIds?.length) {
      const rowTitle = sql<string | null>`${dbRows.props} ->> ${dbTables.titlePropId}`;
      const rows = await tx
        .select({
          id: dbRows.id,
          databaseId: dbTables.databaseId,
          databaseTitle: dbDatabases.title,
          rowTitle,
        })
        .from(dbRows)
        .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, workspaceId)))
        .innerJoin(
          dbDatabases,
          and(eq(dbDatabases.id, dbTables.databaseId), eq(dbDatabases.workspaceId, workspaceId)),
        )
        .where(
          and(eq(dbRows.workspaceId, workspaceId), visibleDatabasesSql(viewer), inArray(dbRows.id, rowIds)),
        );
      for (const r of rows) {
        resolved.set(`row:${r.id}`, {
          kind: "row",
          id: r.id,
          accessible: true,
          label: rowDisplayTitle(r.rowTitle),
          subtitle: r.databaseTitle,
          href: hrefFor.row(workspaceId, r.databaseId, r.id),
        });
      }
    }

    const issueIds = idsByKind.get("issue");
    if (issueIds?.length) {
      const rows = await tx
        .select({ id: issues.id, number: issues.number, title: issues.title })
        .from(issues)
        .where(
          and(
            eq(issues.workspaceId, workspaceId),
            isNull(issues.archivedAt),
            visibleIssuesSql(me),
            inArray(issues.id, issueIds),
          ),
        );
      for (const r of rows) {
        resolved.set(`issue:${r.id}`, {
          kind: "issue",
          id: r.id,
          accessible: true,
          label: r.title,
          subtitle: `#${r.number}`,
          href: hrefFor.issue(workspaceId, r.number),
        });
      }
    }

    return uniqueRefs.map((ref) => resolved.get(`${ref.kind}:${ref.id}`) ?? inaccessibleMention(ref));
  });
}
