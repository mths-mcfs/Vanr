import {
  type ActorRef,
  can,
  type RiskReason,
  type TrustPromotion,
  type WikiCover,
  type WikiDocStatus,
} from "@vanr/contract";
import type { RunRisk } from "@vanr/core/effects";
import { untrustedSources } from "@vanr/core/memory";
import { isStorable } from "@vanr/core/props";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type BaseViewer, readableDatabasesSql } from "../bases/access";
import type { AppDeps, WorkspaceMember } from "../context";
import { badRequest, forbidden, HttpError, notFound } from "../http";
import { readablePagesSql, type WikiViewer } from "./access";
import {
  afterWrite,
  bypassesLock,
  checkVersion,
  isGovernedStatus,
  livePage,
  pageBySlug,
  pageLocked,
  requirePageGovernor,
  requireReader,
  requireWriter,
  viewerOf,
  writeTx,
  writeVersion,
} from "./wiki";

const { dbDatabases, domainEvents, knowledgePages, pageRevisions } = schema;

type WikiRow = typeof schema.knowledgePages.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const MAX_UNTRUSTED_REASON = 500;
const INT32_MAX = 2_147_483_647;
const UNTRUSTED_REF_RE = /\b(wiki|base):([A-Za-z0-9_-]+)/g;

export const promoteTrustInputSchema = z
  .object({
    parentVersion: z.number().int().min(1).max(INT32_MAX),
    note: z.string().trim().max(1000).refine(isStorable, "Text with a NUL or a broken character").optional(),
  })
  .strict();

export function normalizeUntrustedReason(reason?: string | null): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  return trimmed ? trimmed.slice(0, MAX_UNTRUSTED_REASON) : null;
}

export function wikiUntrustedFromRisk(
  risk: RunRisk,
): { untrusted: true; untrustedReason: string } | undefined {
  if (!risk.flags.has("A")) return undefined;
  const sources = [...new Set(untrustedSources(risk))];
  const untrustedReason = (sources.length ? sources.join("; ") : "flag:A").slice(0, MAX_UNTRUSTED_REASON);
  return { untrusted: true, untrustedReason };
}

export type ProjectableWikiRow = {
  id: string;
  parentId: string | null;
  cover: WikiCover | null;
  untrusted?: boolean;
  untrustedReason?: string | null;
};

export type SummaryProjection = {
  favorited?: boolean;
  parentId?: string | null;
  cover?: WikiCover | null;
  untrustedReason?: string | null;
};

export async function projectUntrustedReasons(
  db: Db | Tx,
  viewer: WikiViewer | { workspaceId: string; system: true },
  rows: readonly { id: string; untrusted?: boolean; untrustedReason?: string | null }[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if ("system" in viewer) {
    for (const row of rows) out.set(row.id, row.untrusted ? (row.untrustedReason ?? null) : null);
    return out;
  }
  const wikiSlugs = new Set<string>();
  const baseIds = new Set<string>();
  for (const row of rows) {
    if (!row.untrusted || !row.untrustedReason) {
      out.set(row.id, null);
      continue;
    }
    for (const m of row.untrustedReason.matchAll(UNTRUSTED_REF_RE)) {
      if (m[1] === "wiki" && m[2]) wikiSlugs.add(m[2]);
      else if (m[1] === "base" && m[2]) baseIds.add(m[2]);
    }
  }
  const readableWiki = new Set<string>();
  if (wikiSlugs.size) {
    const found = await db
      .select({ slug: knowledgePages.slug })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, viewer.workspaceId),
          isNull(knowledgePages.deletedAt),
          inArray(knowledgePages.slug, [...wikiSlugs]),
          readablePagesSql(viewer),
        ),
      );
    for (const f of found) readableWiki.add(f.slug);
  }
  const readableBases = new Set<string>();
  if (baseIds.size && (viewer.userId || viewer.agentId)) {
    const baseViewer: BaseViewer = {
      workspaceId: viewer.workspaceId,
      ...(viewer.userId ? { userId: viewer.userId } : {}),
      ...(viewer.agentId ? { agentId: viewer.agentId } : {}),
    };
    const found = await db
      .select({ id: dbDatabases.id })
      .from(dbDatabases)
      .where(and(inArray(dbDatabases.id, [...baseIds]), readableDatabasesSql(baseViewer)));
    for (const f of found) readableBases.add(f.id);
  }
  for (const row of rows) {
    if (!row.untrusted || !row.untrustedReason) continue;
    out.set(
      row.id,
      row.untrustedReason.replace(UNTRUSTED_REF_RE, (full, kind: string, ref: string) => {
        if (kind === "wiki") return readableWiki.has(ref) ? full : "restricted wiki page";
        return readableBases.has(ref) ? full : "restricted base";
      }),
    );
  }
  return out;
}

export function wikiUntrustedReadReasons(
  page: Pick<WikiRow, "slug" | "untrusted">,
  projectedReason?: string | null,
): RiskReason[] {
  if (!page.untrusted) return [];
  const reason = projectedReason?.trim();
  return [{ flag: "A", source: reason ? `wiki:${page.slug} (${reason})` : `wiki:${page.slug}` }];
}

export function templateTrust(
  tmpl: Pick<WikiRow, "slug" | "untrusted" | "untrustedReason">,
): { untrusted: true; untrustedReason: string } | undefined {
  if (!tmpl.untrusted) return undefined;
  return { untrusted: true, untrustedReason: tmpl.untrustedReason ?? `wiki:${tmpl.slug}` };
}

export function resolveNewPageTrust(input: {
  untrusted?: boolean;
  untrustedReason?: string | null;
  docStatus: WikiDocStatus;
}): { untrusted: boolean; untrustedReason: string | null } {
  const untrusted = Boolean(input.untrusted);
  if (input.docStatus === "official" && untrusted) {
    throw new HttpError(403, "wiki.untrusted_official", "Untrusted pages cannot be created as official");
  }
  return { untrusted, untrustedReason: untrusted ? normalizeUntrustedReason(input.untrustedReason) : null };
}

export function resolveNextPageTrust(
  current: Pick<WikiRow, "untrusted" | "untrustedReason">,
  input: {
    untrusted?: boolean;
    untrustedReason?: string | null;
    clearUntrusted?: boolean;
    author: ActorRef;
    nextDocStatus: WikiDocStatus;
  },
): { untrusted: boolean; untrustedReason: string | null } {
  if (input.clearUntrusted) {
    if (input.author.type !== "person") throw forbidden("Only a person can clear untrusted status");
    return { untrusted: false, untrustedReason: null };
  }
  const untrusted = current.untrusted || Boolean(input.untrusted);
  if (input.nextDocStatus === "official" && untrusted) {
    throw new HttpError(
      403,
      "wiki.untrusted_official",
      "Promote trust before making an untrusted page official",
    );
  }
  if (!untrusted) return { untrusted: false, untrustedReason: null };
  const untrustedReason = current.untrusted
    ? (current.untrustedReason ?? normalizeUntrustedReason(input.untrustedReason))
    : normalizeUntrustedReason(input.untrustedReason);
  return { untrusted: true, untrustedReason };
}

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
    untrusted: page.untrusted,
    source: page.untrusted ? (page.untrustedReason ?? `wiki:${page.slug}`) : null,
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

export async function recordWikiTrustPromoted(
  tx: Tx,
  page: WikiRow,
  actor: ActorRef,
  promotion: TrustPromotion,
  previousReason: string | null,
) {
  await insertDomainEvent(tx, {
    workspaceId: page.workspaceId,
    sectorId: page.sectorId,
    type: "wiki.trust_promoted",
    subjectKind: "wiki_page",
    subjectId: page.id,
    actor: { type: actor.type, id: actor.id },
    untrusted: false,
    source: null,
    payload: {
      pageId: page.id,
      slug: page.slug,
      version: page.version,
      previousReason,
      promotion,
    },
  });
}

export async function promoteWikiPageTrust(
  deps: AppDeps,
  me: WorkspaceMember,
  slug: string,
  input: { parentVersion: number; note?: string },
): Promise<WikiRow> {
  const who: ActorRef = { type: "person", id: me.userId };
  const initial = await pageBySlug(deps.db, viewerOf(me), slug);
  const at = deps.now();
  const note = input.note?.trim() || null;
  const { row, changed } = await writeTx(deps.db, async (tx) => {
    const page = await livePage(tx, initial.id);
    await requireWriter(tx, page.workspaceId, who);
    await requireReader(tx, page, who);
    if (page.locked && !(await bypassesLock(tx, page.workspaceId, who))) throw pageLocked();
    if (isGovernedStatus(page)) await requirePageGovernor(tx, page, who);
    if (page.version !== input.parentVersion) {
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: page.version,
      });
    }
    if (!page.untrusted) return { row: page, changed: false };
    const next = page.version + 1;
    const [updated] = await tx
      .update(knowledgePages)
      .set({ version: next, untrusted: false, untrustedReason: null, updatedBy: who, updatedAt: at })
      .where(eq(knowledgePages.id, page.id))
      .returning();
    if (!updated) throw notFound("Page not found");
    await tx.insert(pageRevisions).values({
      pageId: page.id,
      version: next,
      title: page.title,
      body: page.body,
      props: page.props,
      docKind: page.docKind,
      sectorId: page.sectorId,
      policySpec: page.policySpec,
      promotionMeta: null,
      author: who,
      note: note ? `trust promoted: ${note}` : "trust promoted",
      createdAt: at,
    });
    const promotion: TrustPromotion = {
      promotedByUserId: me.userId,
      promotedAt: at.toISOString(),
      ...(note ? { note } : {}),
    };
    await recordWikiTrustPromoted(tx, updated, who, promotion, page.untrustedReason ?? null);
    return { row: updated, changed: true };
  });
  if (changed) await afterWrite(deps, row, "api");
  return row;
}

async function resolveRestoreTrust(
  tx: Tx,
  page: Pick<WikiRow, "id" | "workspaceId" | "slug">,
  targetVersion: number,
): Promise<{ untrusted: true; untrustedReason: string } | { untrusted: false }> {
  const [evt] = await tx
    .select({ untrusted: domainEvents.untrusted, source: domainEvents.source })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, page.workspaceId),
        eq(domainEvents.subjectId, page.id),
        eq(domainEvents.type, "wiki.page_updated"),
        eq(domainEvents.dedupeKey, `wiki.page_updated:${page.id}:v${targetVersion}`),
      ),
    )
    .limit(1);
  if (evt) {
    return evt.untrusted
      ? { untrusted: true, untrustedReason: evt.source ?? `wiki:${page.slug}` }
      : { untrusted: false };
  }
  const [promo] = await tx
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, page.workspaceId),
        eq(domainEvents.subjectId, page.id),
        eq(domainEvents.type, "wiki.trust_promoted"),
        eq(domainEvents.untrusted, false),
        sql`jsonb_typeof(${domainEvents.payload} -> 'version') = 'number' and (${domainEvents.payload} ->> 'version') = ${String(targetVersion)}`,
      ),
    )
    .limit(1);
  if (promo) return { untrusted: false };
  return { untrusted: true, untrustedReason: `wiki:${page.slug}` };
}

export async function restoreWikiPageVersion(
  deps: AppDeps,
  me: WorkspaceMember,
  slug: string,
  targetVersion: number,
  parentVersion: number,
): Promise<WikiRow> {
  const who: ActorRef = { type: "person", id: me.userId };
  const initial = await pageBySlug(deps.db, viewerOf(me), slug);
  if (!Number.isInteger(targetVersion) || targetVersion < 1) throw notFound("Version not found");
  if (targetVersion > INT32_MAX) throw badRequest("Invalid version");
  const at = deps.now();
  const result = await writeTx(deps.db, async (tx) => {
    const page = await livePage(tx, initial.id);
    await requireReader(tx, page, who);
    const [v] = await tx
      .select()
      .from(pageRevisions)
      .where(and(eq(pageRevisions.pageId, page.id), eq(pageRevisions.version, targetVersion)));
    if (!v) throw notFound("Version not found");
    const trust = await resolveRestoreTrust(tx, page, targetVersion);
    const input = {
      author: who,
      canBypassLock: can(me.role, "configure"),
      body: v.body,
      props: v.props ?? undefined,
      note: `restore:v${v.version}`,
      ...trust,
    };
    checkVersion(input, page);
    return writeVersion(tx, page.id, parentVersion, input, at);
  });
  if (result.saved) await afterWrite(deps, result.row, "api");
  return result.row;
}
