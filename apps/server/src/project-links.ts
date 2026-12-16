// ACL-safe links on tasks: Wiki pages, Bases, Base rows and http(s) URLs.
//
// Reads run inside a REPEATABLE READ snapshot and resolve every target kind in batch against the active
// reader's live ACL (zero N+1), omitting deleted or inaccessible targets completely so restricted titles,
// slugs or existence never leak. Writes obey the canonical `projects (asc id FOR SHARE) -> issues` lock order.
import type { IssueLink, IssueLinkInput, IssueLinkMeta } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "./context";
import { conflict, HttpError, notFound } from "./http";
import { lockProjectsShare, ProjectLockRetryError, publishIssue } from "./issues";
import { log } from "./logger";
import { snapshot } from "./wiki";
import { readablePagesSql } from "./wiki-access";
import { visibleDatabasesSql } from "./wiki-mentions";
import { assertTaskAccess, requireTaskAccess } from "./work-access";

const { issues, issueLinks, knowledgePages, dbDatabases, dbTables, dbRows, dbViews } = schema;
type LinkRow = typeof issueLinks.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const MAX_ISSUE_LINKS = 100;
const MAX_URL_LENGTH = 2000;

function rowDisplayTitle(raw: string | null): string {
  const trimmed = (raw ?? "").trim();
  return trimmed || "Untitled";
}

function cleanLabel(label: string | null | undefined): string | null {
  if (label === undefined || label === null) return null;
  const trimmed = label.trim();
  return trimmed ? trimmed : null;
}

/** Parses and validates an http/https URL; rejects javascript:, data:, file:, etc. */
export function parseHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  return trimmed;
}

async function resolveLinksForViewer(db: Db, me: WorkspaceMember, rows: LinkRow[]): Promise<IssueLink[]> {
  if (rows.length === 0) return [];
  const ws = me.workspaceId;
  const viewer = { workspaceId: ws, userId: me.userId };

  const wikiIds = [
    ...new Set(
      rows.filter((r) => r.targetKind === "wiki_page" && r.targetId).map((r) => r.targetId as string),
    ),
  ];
  const baseIds = [
    ...new Set(rows.filter((r) => r.targetKind === "base" && r.targetId).map((r) => r.targetId as string)),
  ];
  const rowLinks = rows.filter(
    (r) => r.targetKind === "base_row" && r.targetId && typeof r.targetMeta?.databaseId === "string",
  );
  const rowIds = [...new Set(rowLinks.map((r) => r.targetId as string))];
  const rowDatabaseIds = [...new Set(rowLinks.map((r) => r.targetMeta?.databaseId as string))];

  const visiblePages = new Map(
    wikiIds.length > 0
      ? (
          await db
            .select({
              id: knowledgePages.id,
              slug: knowledgePages.slug,
              title: knowledgePages.title,
            })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, ws),
                isNull(knowledgePages.deletedAt),
                inArray(knowledgePages.id, wikiIds),
                readablePagesSql(viewer),
              ),
            )
        ).map((p) => [p.id, p])
      : [],
  );

  const allDatabaseIds = [...new Set([...baseIds, ...rowDatabaseIds])];
  const visibleBases = new Map(
    allDatabaseIds.length > 0
      ? (
          await db
            .select({
              id: dbDatabases.id,
              title: dbDatabases.title,
            })
            .from(dbDatabases)
            .where(and(visibleDatabasesSql(viewer), inArray(dbDatabases.id, allDatabaseIds)))
        ).map((b) => [b.id, b])
      : [],
  );

  const visibleRows = new Map(
    rowIds.length > 0
      ? (
          await db
            .select({
              id: dbRows.id,
              tableId: dbRows.tableId,
              ownerDatabaseId: dbTables.databaseId,
              rowTitle: sql<string | null>`${dbRows.props} ->> ${dbTables.titlePropId}`,
            })
            .from(dbRows)
            .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, ws)))
            .innerJoin(
              dbDatabases,
              and(eq(dbDatabases.id, dbTables.databaseId), eq(dbDatabases.workspaceId, ws)),
            )
            .where(and(eq(dbRows.workspaceId, ws), visibleDatabasesSql(viewer), inArray(dbRows.id, rowIds)))
        ).map((r) => [r.id, r])
      : [],
  );

  // For rows accessed through a linked view in another readable database, confirm `(databaseId, tableId)`.
  const crossDbIds: string[] = [];
  const crossTableIds: string[] = [];
  for (const link of rowLinks) {
    const dbId = link.targetMeta?.databaseId;
    const found = link.targetId ? visibleRows.get(link.targetId) : undefined;
    if (dbId && found && found.ownerDatabaseId !== dbId && visibleBases.has(dbId)) {
      crossDbIds.push(dbId);
      crossTableIds.push(found.tableId);
    }
  }
  const linkedViewPairs = new Set<string>();
  if (crossDbIds.length > 0) {
    const views = await db
      .select({ databaseId: dbViews.databaseId, tableId: dbViews.tableId })
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, ws),
          inArray(dbViews.databaseId, [...new Set(crossDbIds)]),
          inArray(dbViews.tableId, [...new Set(crossTableIds)]),
        ),
      );
    for (const v of views) linkedViewPairs.add(`${v.databaseId}:${v.tableId}`);
  }

  const out: IssueLink[] = [];
  for (const row of rows) {
    const label = cleanLabel(row.label);
    const createdAt = row.createdAt.toISOString();
    switch (row.targetKind) {
      case "wiki_page": {
        const page = row.targetId ? visiblePages.get(row.targetId) : undefined;
        if (!page) continue;
        out.push({
          id: row.id,
          issueId: row.issueId,
          targetKind: "wiki_page",
          targetId: page.id,
          targetMeta: { slug: page.slug },
          label: label ?? page.title,
          url: null,
          createdBy: row.createdBy,
          createdAt,
        });
        break;
      }
      case "base": {
        const base = row.targetId ? visibleBases.get(row.targetId) : undefined;
        if (!base) continue;
        out.push({
          id: row.id,
          issueId: row.issueId,
          targetKind: "base",
          targetId: base.id,
          targetMeta: null,
          label: label ?? base.title,
          url: null,
          createdBy: row.createdBy,
          createdAt,
        });
        break;
      }
      case "base_row": {
        const found = row.targetId ? visibleRows.get(row.targetId) : undefined;
        const databaseId = row.targetMeta?.databaseId;
        if (!found || !databaseId || !visibleBases.has(databaseId)) continue;
        if (row.targetMeta?.tableId && row.targetMeta.tableId !== found.tableId) continue;
        if (found.ownerDatabaseId !== databaseId && !linkedViewPairs.has(`${databaseId}:${found.tableId}`)) {
          continue;
        }
        out.push({
          id: row.id,
          issueId: row.issueId,
          targetKind: "base_row",
          targetId: found.id,
          targetMeta: { databaseId, tableId: found.tableId },
          label: label ?? rowDisplayTitle(found.rowTitle),
          url: null,
          createdBy: row.createdBy,
          createdAt,
        });
        break;
      }
      case "url": {
        const safeUrl = row.url ? parseHttpUrl(row.url) : null;
        if (!safeUrl) continue;
        out.push({
          id: row.id,
          issueId: row.issueId,
          targetKind: "url",
          targetId: null,
          targetMeta: null,
          label,
          url: safeUrl,
          createdBy: row.createdBy,
          createdAt,
        });
        break;
      }
    }
  }
  return out;
}

/** Lists ACL-safe links on a task, omitting any deleted or inaccessible target completely. */
export async function listIssueLinks(db: Db, me: WorkspaceMember, issueId: string): Promise<IssueLink[]> {
  return snapshot(db, async (tx) => {
    const txDb = tx as unknown as Db;
    const { issue } = await requireTaskAccess(txDb, me, issueId, "view");
    const rows = await tx
      .select()
      .from(issueLinks)
      .where(and(eq(issueLinks.workspaceId, me.workspaceId), eq(issueLinks.issueId, issue.id)))
      .orderBy(asc(issueLinks.createdAt), asc(issueLinks.id));
    return resolveLinksForViewer(txDb, me, rows);
  });
}

async function withLockedIssueEdit<T>(
  db: Db,
  me: WorkspaceMember,
  issueId: string,
  fn: (tx: Tx, current: typeof issues.$inferSelect) => Promise<T>,
): Promise<T> {
  let hintProjectIds: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.workspaceId, me.workspaceId)));
    const lockProjectIds = [
      ...new Set([...hintProjectIds, ...(probe?.projectId ? [probe.projectId] : [])]),
    ].sort();
    try {
      return await db.transaction(async (tx) => {
        const lockedProjects = await lockProjectsShare(tx, me.workspaceId, lockProjectIds);
        const [current] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.workspaceId, me.workspaceId)))
          .for("no key update");
        if (!current) throw notFound("Issue not found");
        if (current.projectId && !lockedProjects.has(current.projectId)) {
          throw new ProjectLockRetryError([...lockedProjects, current.projectId]);
        }
        await assertTaskAccess(tx as unknown as Db, me, current, "edit");
        return fn(tx, current);
      });
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  throw conflict("version.stale", "This issue changed concurrently; try again");
}

/**
 * Removes links on `issueId` whose targets were permanently hard-deleted from the database so dead rows
 * never exhaust `MAX_ISSUE_LINKS`. Preserves targets that are merely hidden from the caller (private ACL)
 * or recoverable in the trash (`deleted_at IS NOT NULL`).
 */
async function pruneDeadLinks(tx: Tx, ws: string, issueId: string, rows: LinkRow[]): Promise<LinkRow[]> {
  if (rows.length === 0) return rows;

  const wikiIds = [
    ...new Set(
      rows.filter((r) => r.targetKind === "wiki_page" && r.targetId).map((r) => r.targetId as string),
    ),
  ];
  const baseIds = [
    ...new Set(rows.filter((r) => r.targetKind === "base" && r.targetId).map((r) => r.targetId as string)),
  ];
  const rowLinks = rows.filter(
    (r) => r.targetKind === "base_row" && r.targetId && typeof r.targetMeta?.databaseId === "string",
  );
  const rowIds = [...new Set(rowLinks.map((r) => r.targetId as string))];
  const rowDbIds = [...new Set(rowLinks.map((r) => r.targetMeta?.databaseId as string))];

  // No ACL or `deleted_at IS NULL` filters: preserve private and trashed (recoverable) targets.
  const livePages = new Set(
    wikiIds.length > 0
      ? (
          await tx
            .select({ id: knowledgePages.id })
            .from(knowledgePages)
            .where(and(eq(knowledgePages.workspaceId, ws), inArray(knowledgePages.id, wikiIds)))
        ).map((p) => p.id)
      : [],
  );

  const allDbIds = [...new Set([...baseIds, ...rowDbIds])];
  const liveDatabases = new Set(
    allDbIds.length > 0
      ? (
          await tx
            .select({ id: dbDatabases.id })
            .from(dbDatabases)
            .where(and(eq(dbDatabases.workspaceId, ws), inArray(dbDatabases.id, allDbIds)))
        ).map((b) => b.id)
      : [],
  );

  const liveRows = new Map(
    rowIds.length > 0
      ? (
          await tx
            .select({
              id: dbRows.id,
              tableId: dbRows.tableId,
              ownerDatabaseId: dbTables.databaseId,
            })
            .from(dbRows)
            .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, ws)))
            .where(and(eq(dbRows.workspaceId, ws), inArray(dbRows.id, rowIds)))
        ).map((r) => [r.id, r])
      : [],
  );

  const crossDbIds: string[] = [];
  const crossTableIds: string[] = [];
  for (const link of rowLinks) {
    const dbId = link.targetMeta?.databaseId;
    const found = link.targetId ? liveRows.get(link.targetId) : undefined;
    if (dbId && found && found.ownerDatabaseId !== dbId && liveDatabases.has(dbId)) {
      crossDbIds.push(dbId);
      crossTableIds.push(found.tableId);
    }
  }
  const liveViews = new Set<string>();
  if (crossDbIds.length > 0) {
    const views = await tx
      .select({ databaseId: dbViews.databaseId, tableId: dbViews.tableId })
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, ws),
          inArray(dbViews.databaseId, [...new Set(crossDbIds)]),
          inArray(dbViews.tableId, [...new Set(crossTableIds)]),
        ),
      );
    for (const v of views) liveViews.add(`${v.databaseId}:${v.tableId}`);
  }

  const orphanIds: string[] = [];
  for (const row of rows) {
    switch (row.targetKind) {
      case "wiki_page":
        if (!row.targetId || !livePages.has(row.targetId)) orphanIds.push(row.id);
        break;
      case "base":
        if (!row.targetId || !liveDatabases.has(row.targetId)) orphanIds.push(row.id);
        break;
      case "base_row": {
        const dbId = row.targetMeta?.databaseId;
        const found = row.targetId ? liveRows.get(row.targetId) : undefined;
        if (
          !found ||
          !dbId ||
          !liveDatabases.has(dbId) ||
          (row.targetMeta?.tableId && row.targetMeta.tableId !== found.tableId) ||
          (found.ownerDatabaseId !== dbId && !liveViews.has(`${dbId}:${found.tableId}`))
        ) {
          orphanIds.push(row.id);
        }
        break;
      }
      case "url":
        break;
    }
  }
  if (orphanIds.length === 0) return rows;

  await tx
    .delete(issueLinks)
    .where(
      and(eq(issueLinks.workspaceId, ws), eq(issueLinks.issueId, issueId), inArray(issueLinks.id, orphanIds)),
    );
  const orphanSet = new Set(orphanIds);
  return rows.filter((r) => !orphanSet.has(r.id));
}

/** Creates an ACL-verified link on a task (deduplicating identical targets under the issue lock). */
export async function createIssueLink(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  input: IssueLinkInput,
): Promise<{ link: IssueLink; created: boolean }> {
  const label = cleanLabel(input.label);
  let validatedUrl: string | null = null;
  let targetId: string | null = null;
  let requestedDatabaseId: string | null = null;
  let requestedTableId: string | null = null;

  switch (input.targetKind) {
    case "url": {
      if (!input.url) throw new HttpError(400, "invalid_url", "URL is required");
      if (input.targetId) throw new HttpError(400, "invalid_request", "URL links do not take targetId");
      validatedUrl = parseHttpUrl(input.url);
      if (!validatedUrl) throw new HttpError(400, "invalid_url", "URL must use http:// or https://");
      break;
    }
    case "wiki_page":
    case "base": {
      if (!input.targetId?.trim()) {
        throw new HttpError(400, "invalid_request", "targetId is required");
      }
      if (input.url) {
        throw new HttpError(400, "invalid_request", "url is only allowed for url links");
      }
      targetId = input.targetId.trim();
      break;
    }
    case "base_row": {
      if (!input.targetId?.trim() || !input.targetMeta?.databaseId?.trim()) {
        throw new HttpError(
          400,
          "invalid_request",
          "base_row links require targetId and targetMeta.databaseId",
        );
      }
      if (input.url) {
        throw new HttpError(400, "invalid_request", "url is only allowed for url links");
      }
      targetId = input.targetId.trim();
      requestedDatabaseId = input.targetMeta.databaseId.trim();
      requestedTableId = input.targetMeta.tableId?.trim() || null;
      break;
    }
  }

  const at = deps.now();
  const ws = me.workspaceId;
  const viewer = { workspaceId: ws, userId: me.userId };

  const result = await withLockedIssueEdit(deps.db, me, issueId, async (tx, current) => {
    const txDb = tx as unknown as Db;
    let storedMeta: IssueLinkMeta | null = null;
    let resolvedLabel: string | null = label;

    if (input.targetKind === "wiki_page" && targetId) {
      const [page] = await tx
        .select({
          id: knowledgePages.id,
          slug: knowledgePages.slug,
          title: knowledgePages.title,
        })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, ws),
            eq(knowledgePages.id, targetId),
            isNull(knowledgePages.deletedAt),
            readablePagesSql(viewer),
          ),
        );
      if (!page) throw notFound("Page not found");
      storedMeta = { slug: page.slug };
      resolvedLabel = label ?? page.title;
    } else if (input.targetKind === "base" && targetId) {
      const [base] = await tx
        .select({ id: dbDatabases.id, title: dbDatabases.title })
        .from(dbDatabases)
        .where(and(eq(dbDatabases.id, targetId), visibleDatabasesSql(viewer)));
      if (!base) throw notFound("Database not found");
      resolvedLabel = label ?? base.title;
    } else if (input.targetKind === "base_row" && targetId && requestedDatabaseId) {
      const [requestedDb] = await tx
        .select({ id: dbDatabases.id })
        .from(dbDatabases)
        .where(and(eq(dbDatabases.id, requestedDatabaseId), visibleDatabasesSql(viewer)));
      if (!requestedDb) throw notFound("Row not found");

      const [foundRow] = await tx
        .select({
          id: dbRows.id,
          tableId: dbRows.tableId,
          ownerDatabaseId: dbTables.databaseId,
          rowTitle: sql<string | null>`${dbRows.props} ->> ${dbTables.titlePropId}`,
        })
        .from(dbRows)
        .innerJoin(dbTables, and(eq(dbTables.id, dbRows.tableId), eq(dbTables.workspaceId, ws)))
        .innerJoin(dbDatabases, and(eq(dbDatabases.id, dbTables.databaseId), eq(dbDatabases.workspaceId, ws)))
        .where(and(eq(dbRows.workspaceId, ws), eq(dbRows.id, targetId), visibleDatabasesSql(viewer)));
      if (!foundRow) throw notFound("Row not found");
      if (requestedTableId && foundRow.tableId !== requestedTableId) throw notFound("Row not found");
      if (foundRow.ownerDatabaseId !== requestedDatabaseId) {
        const [view] = await tx
          .select({ id: dbViews.id })
          .from(dbViews)
          .where(
            and(
              eq(dbViews.workspaceId, ws),
              eq(dbViews.databaseId, requestedDatabaseId),
              eq(dbViews.tableId, foundRow.tableId),
            ),
          )
          .limit(1);
        if (!view) throw notFound("Row not found");
      }
      storedMeta = { databaseId: requestedDatabaseId, tableId: foundRow.tableId };
      resolvedLabel = label ?? rowDisplayTitle(foundRow.rowTitle);
    }

    const existingRows = await tx
      .select()
      .from(issueLinks)
      .where(and(eq(issueLinks.workspaceId, ws), eq(issueLinks.issueId, current.id)));

    const duplicate = existingRows.find((r) => {
      if (r.targetKind !== input.targetKind) return false;
      if (input.targetKind === "url") return r.url === validatedUrl;
      if (input.targetKind === "base_row") {
        return r.targetId === targetId && r.targetMeta?.databaseId === requestedDatabaseId;
      }
      return r.targetId === targetId;
    });
    if (duplicate) {
      const [hydrated] = await resolveLinksForViewer(txDb, me, [duplicate]);
      if (hydrated) return { link: hydrated, created: false };
    }

    let activeRows = existingRows;
    if (activeRows.length >= MAX_ISSUE_LINKS) {
      activeRows = await pruneDeadLinks(tx, ws, current.id, activeRows);
    }
    if (activeRows.length >= MAX_ISSUE_LINKS) {
      throw conflict("issue.too_many_links", `A task can have at most ${MAX_ISSUE_LINKS} links`);
    }

    const [inserted] = await tx
      .insert(issueLinks)
      .values({
        id: newId("ilnk"),
        workspaceId: ws,
        issueId: current.id,
        targetKind: input.targetKind,
        targetId,
        targetMeta: storedMeta,
        label,
        url: validatedUrl,
        createdBy: me.userId,
        createdAt: at,
      })
      .returning();
    if (!inserted) throw new Error("issue link insert returned nothing");

    await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, current.id));
    await insertDomainEvent(tx, {
      workspaceId: current.workspaceId,
      type: "issue.updated",
      subjectKind: "issue",
      subjectId: current.id,
      actor: { type: "person", id: me.userId },
      payload: { number: current.number, changes: ["links"] },
      dedupeKey: null,
    });

    const link: IssueLink = {
      id: inserted.id,
      issueId: inserted.issueId,
      targetKind: inserted.targetKind,
      targetId: inserted.targetId,
      targetMeta: storedMeta,
      label: resolvedLabel,
      url: inserted.url,
      createdBy: inserted.createdBy,
      createdAt: inserted.createdAt.toISOString(),
    };
    return { link, created: true };
  });

  if (result.created) {
    await publishIssue(deps, issueId).catch((err) => log.error("issue.publish_failed", { issueId, err }));
  }
  return result;
}

/** Deletes a link belonging to the given task and workspace (404 otherwise). */
export async function deleteIssueLink(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  linkId: string,
): Promise<void> {
  const at = deps.now();
  await withLockedIssueEdit(deps.db, me, issueId, async (tx, current) => {
    const [deleted] = await tx
      .delete(issueLinks)
      .where(
        and(
          eq(issueLinks.id, linkId),
          eq(issueLinks.issueId, current.id),
          eq(issueLinks.workspaceId, me.workspaceId),
        ),
      )
      .returning({ id: issueLinks.id });
    if (!deleted) throw notFound("Link not found");
    await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, current.id));
    await insertDomainEvent(tx, {
      workspaceId: current.workspaceId,
      type: "issue.updated",
      subjectKind: "issue",
      subjectId: current.id,
      actor: { type: "person", id: me.userId },
      payload: { number: current.number, changes: ["links"] },
      dedupeKey: null,
    });
  });
  await publishIssue(deps, issueId).catch((err) => log.error("issue.publish_failed", { issueId, err }));
}
