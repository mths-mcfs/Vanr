import type { ActorRef, WikiChange, WikiIndex } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, isNull, lt } from "drizzle-orm";
import { readablePagesSql, type WikiViewer } from "./wiki-access";

const { wikiChangeLog, knowledgePages } = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Conn = Db | Tx;
type Action = (typeof wikiChangeLog.$inferInsert)["action"];

export async function logChange(
  db: Conn,
  e: {
    page: { id: string; workspaceId: string; title: string };
    action: Action;
    author: ActorRef & { actingFor?: string };
    at: Date;
    detail?: string | null;
  },
): Promise<void> {
  await db.insert(wikiChangeLog).values({
    id: newId("wchg"),
    workspaceId: e.page.workspaceId,
    pageId: e.page.id,
    action: e.action,
    title: e.page.title,
    author: e.author.actingFor
      ? { type: e.author.type, id: e.author.id, actingFor: e.author.actingFor }
      : { type: e.author.type, id: e.author.id },
    detail: e.detail ?? null,
    at: e.at,
  });
}

export const CHANGES_PAGE = 50;

export async function readChanges(
  db: Db,
  viewer: WikiViewer,
  opts: { before?: Date; limit?: number } = {},
): Promise<WikiChange[]> {
  const rows = await db
    .select({ log: wikiChangeLog, slug: knowledgePages.slug, trashed: knowledgePages.deletedAt })
    .from(wikiChangeLog)
    .innerJoin(knowledgePages, eq(knowledgePages.id, wikiChangeLog.pageId))
    .where(
      and(
        eq(wikiChangeLog.workspaceId, viewer.workspaceId),
        eq(knowledgePages.workspaceId, viewer.workspaceId),
        readablePagesSql(viewer),
        opts.before ? lt(wikiChangeLog.at, opts.before) : undefined,
      ),
    )
    .orderBy(desc(wikiChangeLog.at), desc(wikiChangeLog.id))
    .limit(opts.limit ?? CHANGES_PAGE);
  return rows.map((r) => ({
    id: r.log.id,
    action: r.log.action,
    title: r.log.title,
    slug: r.trashed ? null : r.slug,
    author: r.log.author,
    detail: r.log.detail,
    at: r.log.at.toISOString(),
  }));
}

const SUMMARY = 140;

export function summaryLine(body: string): string {
  const paragraphs = body.replace(/^---\n[\s\S]*?\n---\n/, "").split(/\n\s*\n/);
  const prose = paragraphs.filter((p) => !/^\s*#{1,6}\s/.test(p));
  const text = (prose.length ? prose : paragraphs)
    .map((p) =>
      p
        .replace(/^#{1,6}\s+/gm, "")
        .replace(
          /!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|([^\]]+))?\]\]/g,
          (_m, t: string, a?: string) => a ?? t,
        )
        .replace(/[*_`>~]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find((p) => p.length > 0);
  if (!text) return "";
  return text.length > SUMMARY ? `${text.slice(0, SUMMARY - 1)}…` : text;
}

export async function readIndex(db: Db, viewer: WikiViewer): Promise<WikiIndex> {
  const pages = await db
    .select({
      slug: knowledgePages.slug,
      title: knowledgePages.title,
      folder: knowledgePages.folder,
      body: knowledgePages.body,
      updatedAt: knowledgePages.updatedAt,
    })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, viewer.workspaceId),
        isNull(knowledgePages.deletedAt),
        readablePagesSql(viewer),
      ),
    )
    .orderBy(asc(knowledgePages.folder), asc(knowledgePages.title));
  const lines = ["# Index", ""];
  // A title two listed pages share links by slug (`[[slug|Title]]`), so each line opens its own page.
  const titles = new Map<string, number>();
  for (const p of pages) titles.set(p.title.toLowerCase(), (titles.get(p.title.toLowerCase()) ?? 0) + 1);
  let folder: string | null = null;
  for (const p of pages) {
    if (p.folder !== folder) {
      folder = p.folder;
      lines.push(`## ${folder || "/"}`, "");
    }
    const summary = summaryLine(p.body);
    const link = (titles.get(p.title.toLowerCase()) ?? 0) > 1 ? `${p.slug}|${p.title}` : p.title;
    lines.push(`- [[${link}]]${summary ? ` — ${summary}` : ""}`);
  }
  if (pages.length === 0) lines.push("(no pages yet)");
  return {
    markdown: `${lines.join("\n").trimEnd()}\n`,
    pages: pages.length,
    updatedAt:
      pages
        .reduce<Date | null>((acc, p) => (!acc || p.updatedAt > acc ? p.updatedAt : acc), null)
        ?.toISOString() ?? null,
  };
}
