import type { ActorRef, RiskReason, TrustPromotion, WikiDocStatus } from "@vanr/contract";
import type { RunRisk } from "@vanr/core/effects";
import { untrustedSources } from "@vanr/core/memory";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound } from "../http";
import {
  afterWrite,
  bypassesLock,
  isGovernedStatus,
  livePage,
  pageBySlug,
  pageLocked,
  requirePageGovernor,
  requireReader,
  requireWriter,
  viewerOf,
  writeTx,
} from "./wiki";

const { knowledgePages } = schema;

type WikiRow = typeof schema.knowledgePages.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const MAX_UNTRUSTED_REASON = 500;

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

export function wikiUntrustedReadReasons(
  page: Pick<WikiRow, "slug" | "untrusted" | "untrustedReason">,
): RiskReason[] {
  if (!page.untrusted) return [];
  const reason = page.untrustedReason?.trim();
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
    source: page.untrusted ? page.untrustedReason : null,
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
  input: { note?: string } = {},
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
    if (!page.untrusted) return { row: page, changed: false };
    const [updated] = await tx
      .update(knowledgePages)
      .set({ untrusted: false, untrustedReason: null, updatedBy: who, updatedAt: at })
      .where(eq(knowledgePages.id, page.id))
      .returning();
    if (!updated) throw notFound("Page not found");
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
