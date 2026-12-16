// Official wiki: a page's document fields (kind, status, sector, a policy's limits), who may make a page
// official, the promotion with its check and the owner's way out of a conflict, the writer other modules use
// inside their own transaction, and the external FAQ compiled for customer channels.
//
// A draft stays as free as any page. Making a page official, archiving it, or changing the document fields of a
// page that isn't a draft is the governor's: a workspace admin, or the lead of the page's sector. Putting a page
// in a sector (or taking it out) takes being in that sector. A change of kind, sector or limits is a new
// version, so a promotion of the version the governor read never carries a change made after. A promotion
// never waits on someone else: the owner sees the report and cancels, promotes with an exception (recorded as
// `wiki.promotion_overridden`) or opens proposals on the pages in conflict and keeps the draft. A promotion that
// official pages contradict also waits in Decisions (`wiki_promote_conflict`) until the page goes official.
// Promotions of one workspace commit one at a time and only over the official pages their check saw.
import { createHash } from "node:crypto";
import type {
  ActorRef,
  CompiledFaqPackage,
  FaqCompilerPort,
  WikiCover,
  WikiTxPageWrite,
  WikiTxWriterPort,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { applyEdits, editFailureMessage } from "@vanr/engine/wiki-edit";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "./context";
import { type DecisionRow, fromWikiPromoteConflict } from "./decisions/projectors";
import { enqueueDecision } from "./decisions/service";
import { forbidden, HttpError, notFound } from "./http";
import { log } from "./logger";
import { decisionChanged } from "./realtime/signals";
import {
  afterWrite,
  bypassesLock,
  checkCoverShape,
  checkIcon,
  checkVersion,
  type DocFields,
  governedText,
  governorOnly,
  governs,
  hasActiveOfficial,
  hasActiveOfficialSql,
  insertPage,
  isGovernedStatus,
  isTipOfficial,
  livePage,
  MAX_BODY,
  memberLock,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorIsNull,
  officialSectorScope,
  pageBySlug,
  pageLock,
  pageLocked,
  pinnedOfficialMeta,
  rejectNul,
  requirePageGovernor,
  requireReader,
  requireVisibleCover,
  requireWriter,
  sectorRole,
  type Tx,
  viewerOf,
  type WikiRow,
  writeTx,
  writeVersion,
} from "./wiki";
import { canReadPage, readablePagesSql, viewerOfActor } from "./wiki-access";
import { MAX_HUNKS } from "./wiki-annotations";
import { logChange } from "./wiki-changes";
import {
  blocksPromotion,
  brokenLinksOf,
  checkWikiPromotion,
  officialSnapshot,
  type PromotionReport,
} from "./wiki-checks";

const { sectors, agents, knowledgePages, pageAnnotations, decisionItems } = schema;

/** The largest policy spec a page keeps (it is read on every Business CI check). */
export const MAX_POLICY_SPEC_BYTES = 32 * 1024;

/** The sector, active and in the workspace, held until the write commits (an archive waits for it). */
export async function requireSector(tx: Tx, workspaceId: string, sectorId: string) {
  const [row] = await tx
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId), isNull(sectors.archivedAt)))
    .for("share");
  if (!row) throw new HttpError(400, "wiki.sector", "Pick an active sector of this workspace");
}

export { governs };

async function requireGovernor(tx: Tx, workspaceId: string, who: ActorRef, sectorId: string | null) {
  if (!(await governs(tx, workspaceId, who, sectorId))) throw governorOnly(sectorId);
}

/** The route's check that `me` governs the page's official status (before the promotion's check is paid). */
export async function requireGovernorOf(deps: AppDeps, row: WikiRow, me: WorkspaceMember) {
  await writeTx(deps.db, (tx) => requirePageGovernor(tx, row, { type: "person", id: me.userId }));
}

/** A page goes into or out of a sector only by someone in it (or an admin): no team moves another's pages. */
async function requireInSector(tx: Tx, workspaceId: string, who: ActorRef, sectorId: string) {
  if (who.type !== "person") throw forbidden("Only a person can move a page between sectors");
  const role = await memberLock.role(tx, workspaceId, who.id);
  if (role && can(role, "configure")) return;
  if (!(await sectorRole(tx, workspaceId, who.id, sectorId)))
    throw new HttpError(403, "wiki.sector.member", "Only who is in the sector can put a page in it");
}

function checkPolicySpec(spec: DocFields["policySpec"]) {
  if (spec === undefined || spec === null) return;
  if (typeof spec !== "object" || Array.isArray(spec))
    throw new HttpError(400, "wiki.policy_spec", "A policy spec is a JSON object");
  if (new TextEncoder().encode(JSON.stringify(spec)).byteLength > MAX_POLICY_SPEC_BYTES)
    throw new HttpError(400, "wiki.policy_spec", "The policy spec is too large", {
      maxBytes: MAX_POLICY_SPEC_BYTES,
    });
}

/**
 * The checks of a change of document fields on `page` (null: a new page), by `who`, in `tx`. A draft's kind
 * and limits are free; anything that touches an official or archived page, or makes one, is the governor's,
 * for the sector the page leaves and the one it goes to. An agent changes them only for the person who asked it
 * (`requesterUserId`), on that person's authority; with nobody asking, it changes none.
 */
async function checkDocChange(
  tx: Tx,
  workspaceId: string,
  page: WikiRow | null,
  doc: DocFields,
  who: ActorRef,
  requesterUserId: string | null = null,
) {
  rejectNul(doc);
  checkPolicySpec(doc.policySpec);
  const before = { status: page?.docStatus ?? "draft", sectorId: page?.sectorId ?? null };
  const after = {
    status: doc.docStatus ?? before.status,
    sectorId: doc.sectorId !== undefined ? doc.sectorId : before.sectorId,
  };
  const removingOfficial = doc.docStatus === "draft" && page !== null && hasActiveOfficial(page);
  const touched =
    (doc.docKind !== undefined && doc.docKind !== page?.docKind) ||
    (doc.policySpec !== undefined && page !== null) ||
    after.sectorId !== before.sectorId ||
    after.status !== before.status ||
    removingOfficial;
  if (!touched) return;
  const authority = who.type === "agent" ? requesterOf(requesterUserId) : who;
  // The requester an agent stands on must still be a member of the workspace (S7).
  if (who.type === "agent") await requireWriter(tx, workspaceId, authority);
  if (after.sectorId !== before.sectorId) {
    if (after.sectorId) await requireSector(tx, workspaceId, after.sectorId);
    for (const id of [before.sectorId, after.sectorId])
      if (id) await requireInSector(tx, workspaceId, authority, id);
  } else if (after.sectorId && who.type === "agent") {
    // A sector page's kind or limits change for a requester in that sector only, as a move would.
    await requireInSector(tx, workspaceId, authority, after.sectorId);
  }
  const beforeGoverned = page !== null && isGovernedStatus(page);
  if (beforeGoverned) await requirePageGovernor(tx, page, authority);
  const afterGoverned =
    after.status !== "draft" || (doc.docStatus === undefined && page !== null && hasActiveOfficial(page));
  if (afterGoverned) await requireGovernor(tx, workspaceId, authority, after.sectorId);
}

/** The person an agent's document change stands on; an agent nobody asked has none. */
function requesterOf(requesterUserId: string | null): ActorRef {
  if (requesterUserId === null)
    throw new HttpError(
      403,
      "wiki.requester",
      "An agent writes a page, or changes its kind, sector or status, only for the person who asked it",
    );
  return { type: "person", id: requesterUserId };
}

/** The checks of a new page's document fields, in the creation's transaction. */
export const checkNewDoc = (tx: Tx, workspaceId: string, doc: DocFields, who: ActorRef) =>
  checkDocChange(tx, workspaceId, null, doc, who);

/**
 * The meta PATCH in one transaction over the page locked at `parentVersion`: properties, alternate titles,
 * tags and the document fields are one new version (a change of kind, sector or limits included), and the
 * agents' edit mode rides along. Anything refused leaves the whole patch unwritten. Official only through
 * `promotePage`, which runs the check.
 */
export async function patchMeta(
  deps: AppDeps,
  row: WikiRow,
  me: WorkspaceMember,
  input: {
    parentVersion: number;
    props?: WikiRow["props"];
    aliases?: string[];
    tags?: string[];
    agentEdits?: WikiRow["agentEdits"];
    icon?: string | null;
    cover?: WikiCover | null;
    isTemplate?: boolean;
    doc: DocFields;
  },
): Promise<WikiRow> {
  const { doc } = input;
  if (doc.docStatus === "official")
    throw new HttpError(400, "wiki.official.promote", "Promote the page to make it official");
  const who: ActorRef = { type: "person", id: me.userId };
  const checkedIcon = checkIcon(input.icon);
  checkCoverShape(input.cover);
  const version = { author: who, canBypassLock: can(me.role, "configure"), note: "meta" };
  checkVersion({ ...version, aliases: input.aliases, tags: input.tags, props: input.props, doc }, row);
  const removingOfficial = doc.docStatus === "draft" && hasActiveOfficial(row);
  const docChanged =
    (doc.docKind !== undefined && doc.docKind !== row.docKind) ||
    (doc.docStatus !== undefined && doc.docStatus !== row.docStatus) ||
    removingOfficial ||
    (doc.sectorId !== undefined && doc.sectorId !== row.sectorId) ||
    (doc.policySpec !== undefined && JSON.stringify(doc.policySpec) !== JSON.stringify(row.policySpec));
  const versioned = !!(input.props || input.aliases || input.tags || docChanged);
  const result = await writeTx(deps.db, async (tx) => {
    let page = await livePage(tx, row.id);
    // Before the version: who lost the page gets a 404, never the version it is at now.
    await requireWriter(tx, page.workspaceId, who);
    await requireReader(tx, page, who);
    if (page.version !== input.parentVersion)
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: page.version,
      });
    if (input.cover !== undefined) {
      await requireVisibleCover(tx, page.workspaceId, who, input.cover);
    }
    if (versioned) {
      const saved = await writeVersion(
        tx,
        page.id,
        input.parentVersion,
        {
          ...version,
          props: input.props,
          aliases: input.aliases,
          tags: input.tags,
          doc,
          inTx: (t, p) => checkDocChange(t, p.workspaceId, p, doc, who),
        },
        deps.now(),
      );
      page = saved.row;
    }
    const directPatch: Partial<typeof knowledgePages.$inferInsert> = {};
    if (input.agentEdits && input.agentEdits !== page.agentEdits) {
      directPatch.agentEdits = input.agentEdits;
    }
    let notionMetaChanged = false;
    if (checkedIcon !== undefined && checkedIcon !== page.icon) {
      directPatch.icon = checkedIcon;
      notionMetaChanged = true;
    }
    if (input.cover !== undefined && JSON.stringify(input.cover) !== JSON.stringify(page.cover)) {
      directPatch.cover = input.cover;
      notionMetaChanged = true;
    }
    if (input.isTemplate !== undefined && input.isTemplate !== page.isTemplate) {
      directPatch.isTemplate = input.isTemplate;
      notionMetaChanged = true;
    }
    if (Object.keys(directPatch).length > 0) {
      if (page.locked && !(await bypassesLock(tx, page.workspaceId, who))) throw pageLocked();
      if (notionMetaChanged) {
        const pinned = hasActiveOfficial(page) ? await pinnedOfficialMeta(tx, page) : null;
        if (governedText(page, pinned)) await requirePageGovernor(tx, page, who, pinned);
      }
      const [updated] = await tx
        .update(knowledgePages)
        .set(directPatch)
        .where(eq(knowledgePages.id, page.id))
        .returning();
      if (!updated) throw notFound("Page not found");
      page = updated;
    }
    return page;
  });
  if (versioned) await afterWrite(deps, result, "api");
  if (
    (doc.docKind !== undefined && doc.docKind !== row.docKind) ||
    (doc.docStatus !== undefined && doc.docStatus !== row.docStatus) ||
    removingOfficial ||
    (doc.sectorId !== undefined && doc.sectorId !== row.sectorId) ||
    result.docStatus !== row.docStatus ||
    result.officialVersion !== row.officialVersion
  )
    await deps.wikiLive.recheckPage(result);
  return result;
}

/** A proposal opened on a page in conflict: what to change there, checked like an agent's proposal. */
export interface ConflictProposal {
  slug: string;
  note: string;
  edits: { oldStr: string; newStr: string }[];
}

/** What an approval of a promotion saw: `promotePage` refuses to commit over anything else. */
export interface PromotionExpectation {
  officialSnapshot: string;
  brokenLinks: readonly PromotionReport["brokenLinks"][number][];
  contradictionSlugs: readonly string[];
  uncheckedNeighbors: number;
}

const slugsKey = (slugs: readonly string[]) => JSON.stringify([...slugs].sort());
const linksKey = (links: readonly { target: string; state: string }[]) =>
  slugsKey(links.map((l) => `${l.state}:${l.target}`));

export type PromotionOutcome =
  | { outcome: "cancelled" }
  | { outcome: "conflicts"; report: PromotionReport }
  | { outcome: "promoted"; report: PromotionReport; exception: boolean; page: WikiRow }
  | { outcome: "proposed"; report: PromotionReport; proposals: { slug: string; id: string }[] };

/**
 * Promotes a draft (or an archived page) to official. The check runs on the version the owner promotes
 * (`parentVersion`); a save in between is 409. Without findings it promotes. With findings it promotes only
 * on `override` (with the reason, recorded as `wiki.promotion_overridden`), or opens the owner's proposals
 * on the pages in conflict (`propose`) and keeps the draft. `cancel` writes nothing.
 *
 * `expect`: what an approval saw (the official pages compared, the broken links, the pages in conflict). A check
 * that finds anything else, or links that broke before the commit, is `wiki.official.changed`: an override never
 * covers a conflict nobody approved.
 */
export async function promotePage(
  deps: AppDeps,
  input: {
    row: WikiRow;
    me: WorkspaceMember;
    parentVersion: number;
    resolution?: "cancel" | "override" | "propose";
    reason?: string;
    proposals?: ConflictProposal[];
    expect?: PromotionExpectation;
  },
): Promise<PromotionOutcome> {
  const { row, me, expect } = input;
  const changed = () =>
    new HttpError(409, "wiki.official.changed", "The check found something else than what was approved", {
      retry: true,
    });
  const who: ActorRef = { type: "person", id: me.userId };
  if (isTipOfficial(row)) throw new HttpError(409, "wiki.official.already", "The page is already official");
  // Checked before the model is paid for, and again in the promotion's transaction.
  await requireGovernorOf(deps, row, me);
  if (input.parentVersion !== row.version)
    throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
      currentVersion: row.version,
    });
  if (input.resolution === "cancel") return { outcome: "cancelled" };
  const report = await checkWikiPromotion(deps, row, viewerOf(me), {
    model: () => deps.runtime.providerForWorkspace(row.workspaceId),
  });
  if (
    expect &&
    (report.officialSnapshot !== expect.officialSnapshot ||
      report.uncheckedNeighbors !== expect.uncheckedNeighbors ||
      linksKey(report.brokenLinks) !== linksKey(expect.brokenLinks) ||
      slugsKey(report.contradictions.map((c) => c.page.slug)) !== slugsKey(expect.contradictionSlugs))
  )
    throw changed();
  // Proposals never promote: with no page in conflict left there is nothing to propose to.
  if (input.resolution === "propose") {
    if (!report.contradictions.length)
      throw new HttpError(409, "wiki.official.no_conflicts", "No page contradicts this one any more");
    const proposals = await openProposals(deps, me, row, input.parentVersion, report, input.proposals ?? []);
    return { outcome: "proposed", report, proposals };
  }
  const blocked = blocksPromotion(report);
  if (blocked && input.resolution !== "override") {
    await queueConflicts(deps, row, me, report);
    return { outcome: "conflicts", report };
  }
  const reason = input.reason?.trim() ?? "";
  if (blocked && !reason)
    throw new HttpError(400, "wiki.official.reason", "Say why the page is promoted over its conflicts");
  let closed: DecisionRow[] = [];
  const page = await writeTx(deps.db, async (tx) => {
    // One promotion of the workspace at a time, so the official pages it compares against are the committed
    // ones: a draft promoted meanwhile changes them, and this one has to be checked again.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`wiki-promote:${row.workspaceId}`}, 0))`,
    );
    const locked = await livePage(tx, row.id);
    await requireWriter(tx, locked.workspaceId, who);
    await requireReader(tx, locked, who);
    if (locked.locked && !(await bypassesLock(tx, locked.workspaceId, who))) throw pageLocked();
    await requirePageGovernor(tx, locked, who);
    if (locked.version !== input.parentVersion)
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: locked.version,
      });
    if (isTipOfficial(locked))
      throw new HttpError(409, "wiki.official.already", "The page is already official");
    if ((locked.sectorId ?? null) !== (row.sectorId ?? null))
      throw new HttpError(409, "wiki.official.moved", "The page changed sector; check it again");
    if ((await officialSnapshot(tx, locked, viewerOf(me))) !== report.officialSnapshot)
      throw new HttpError(409, "wiki.official.changed", "The official pages changed; check the page again", {
        retry: true,
      });
    // A link target trashed or restricted after the check: the approval didn't see that link broken.
    if (expect && linksKey(await brokenLinksOf(tx, locked, viewerOf(me))) !== linksKey(expect.brokenLinks))
      throw changed();
    // A version of its own: what was written before it (an agent's draft, its undo) no longer stands alone.
    const { row: updated } = await writeVersion(
      tx,
      locked.id,
      input.parentVersion,
      {
        author: who,
        canBypassLock: true,
        note: blocked ? "promoted with an exception" : "promoted",
        doc: { docStatus: "official" },
        event: { action: "promoted", extra: { exception: blocked } },
        promotionMeta: {
          exception: blocked,
          reason: blocked ? reason.slice(0, 1000) : null,
          brokenLinks: report.brokenLinks.length,
          contradictions: report.contradictions.length,
          uncheckedNeighbors: report.uncheckedNeighbors,
          testModel: report.testModel,
        },
      },
      deps.now(),
    );
    closed = await closeConflicts(tx, updated, me, blocked ? reason : null, deps.now());
    if (blocked)
      await insertDomainEvent(tx, {
        workspaceId: updated.workspaceId,
        sectorId: updated.sectorId,
        type: "wiki.promotion_overridden",
        subjectKind: "wiki_page",
        subjectId: updated.id,
        actor: who,
        payload: {
          pageId: updated.id,
          version: updated.version,
          reason: reason.slice(0, 1000),
          brokenLinks: report.brokenLinks.length,
          contradictions: report.contradictions.length,
          uncheckedNeighbors: report.uncheckedNeighbors,
        },
      });
    return updated;
  });
  await afterWrite(deps, page, "api");
  await deps.wikiLive.recheckPage(page);
  for (const item of closed) await signalDecision(deps, item);
  return { outcome: "promoted", report, exception: blocked, page };
}

async function signalDecision(deps: AppDeps, item: DecisionRow) {
  await decisionChanged(deps, item.workspaceId, { decisionId: item.id, sectorId: item.sectorId }).catch(
    (err) => log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: item.id, err }),
  );
}

/**
 * A promotion blocked by official pages that contradict it waits in Decisions for the page's governor: one item
 * per checked version, the same one when the check runs again. The item names the conflicting pages by id, and
 * the queue shows each only to whoever reads it (`withoutUnreadPages`). It is queued under the promotions' lock
 * and only while the page is still the one the check read: a promotion, edit, move, trash or lost access that
 * landed during the model's answers queues nothing.
 */
async function queueConflicts(deps: AppDeps, row: WikiRow, me: WorkspaceMember, report: PromotionReport) {
  if (!report.contradictions.length) return;
  const who: ActorRef = { type: "person", id: me.userId };
  const queued = await writeTx(deps.db, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`wiki-promote:${row.workspaceId}`}, 0))`,
    );
    const page = await pageLock.row(tx, row.id);
    if (
      !page ||
      page.workspaceId !== row.workspaceId ||
      page.deletedAt ||
      isTipOfficial(page) ||
      page.version !== row.version ||
      (page.sectorId ?? null) !== (row.sectorId ?? null)
    )
      return null;
    if (!(await memberLock.role(tx, page.workspaceId, me.userId))) return null;
    if (!(await canReadPage(tx, viewerOf(me), page))) return null;
    try {
      await requirePageGovernor(tx, page, who);
    } catch {
      return null;
    }
    const slugs = [...new Set(report.contradictions.map((c) => c.page.slug))];
    const ids = new Map(
      (
        await tx
          .select({ id: knowledgePages.id, slug: knowledgePages.slug })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, page.workspaceId),
              inArray(knowledgePages.slug, slugs),
              isNull(knowledgePages.deletedAt),
              readablePagesSql(viewerOf(me)),
            ),
          )
      ).map((p) => [p.slug, p.id]),
    );
    const conflicts = report.contradictions.flatMap((c) => {
      const pageId = ids.get(c.page.slug);
      return pageId ? [{ pageId, title: c.page.title, reason: c.summary }] : [];
    });
    if (!conflicts.length) return null;
    return enqueueDecision(
      tx,
      fromWikiPromoteConflict({
        workspaceId: page.workspaceId,
        sectorId: page.sectorId,
        pageId: page.id,
        pageTitle: page.title,
        version: page.version,
        conflicts,
        createdBy: who,
      }),
    );
  }).catch((err) => {
    // Resolved between the insert and the read: the report still answers, and the next check queues again.
    if (err instanceof HttpError && err.code === "decision.changed") return null;
    throw err;
  });
  if (queued?.queued) await signalDecision(deps, queued.row);
}

/** The page went official: its promotion conflicts still waiting close with it, as the governor's answer. */
async function closeConflicts(tx: Tx, page: WikiRow, me: WorkspaceMember, reason: string | null, at: Date) {
  return tx
    .update(decisionItems)
    .set({
      status: "resolved",
      resolution: { choice: "promoted", note: reason },
      resolvedBy: me.userId,
      resolvedAt: at,
      updatedAt: at,
    })
    .where(
      and(
        eq(decisionItems.workspaceId, page.workspaceId),
        eq(decisionItems.kind, "wiki_promote_conflict"),
        eq(decisionItems.subjectKind, "page"),
        eq(decisionItems.subjectId, page.id),
        eq(decisionItems.status, "pending"),
      ),
    )
    .returning();
}

/**
 * The owner's proposals on the pages the report found in conflict (and only those: the endpoint is not a way
 * to open proposals anywhere), in one transaction: the target pages are locked in id order (two batches over
 * the same pages never deadlock), each change must hold on the text there, and one that doesn't writes none.
 * The draft they come from is locked with them and must still be the version the report checked.
 */
async function openProposals(
  deps: AppDeps,
  me: WorkspaceMember,
  source: WikiRow,
  parentVersion: number,
  report: PromotionReport,
  proposals: ConflictProposal[],
): Promise<{ slug: string; id: string }[]> {
  if (!proposals.length)
    throw new HttpError(400, "wiki.official.proposals", "Write at least one proposal for a page in conflict");
  const allowed = new Set(report.contradictions.map((c) => c.page.slug));
  const targets: { page: WikiRow; p: ConflictProposal }[] = [];
  for (const p of proposals) {
    if (!allowed.has(p.slug))
      throw new HttpError(400, "wiki.official.proposals", "A proposal goes to a page in conflict", {
        slug: p.slug,
      });
    if (p.edits.length > MAX_HUNKS) throw new HttpError(400, "wiki.proposal.invalid", "Too many changes");
    targets.push({ page: await pageBySlug(deps.db, viewerOf(me), p.slug), p });
  }
  targets.sort((a, b) => (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : 0));
  const author: ActorRef = { type: "person", id: me.userId };
  const at = deps.now();
  const created = await writeTx(deps.db, async (tx) => {
    await requireWriter(tx, me.workspaceId, author);
    const ids = [...new Set([source.id, ...targets.map((t) => t.page.id)])].sort();
    const rows = new Map<string, WikiRow>();
    for (const id of ids) rows.set(id, await livePage(tx, id));
    const from = rows.get(source.id) as WikiRow;
    await requireReader(tx, from, author);
    await requirePageGovernor(tx, from, author);
    if (from.version !== parentVersion)
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: from.version,
      });
    if (isTipOfficial(from))
      throw new HttpError(409, "wiki.official.already", "The page is already official");
    if ((from.sectorId ?? null) !== (source.sectorId ?? null))
      throw new HttpError(409, "wiki.official.moved", "The page changed sector; check it again");
    const out: { slug: string; id: string }[] = [];
    for (const { page, p } of targets) {
      const locked = rows.get(page.id) as WikiRow;
      await requireReader(tx, locked, author);
      if (locked.locked) throw pageLocked();
      for (const [index, edit] of p.edits.entries()) {
        const res = applyEdits(locked.body, [edit]);
        if (!res.ok) throw new HttpError(400, "wiki.proposal.invalid", editFailureMessage({ ...res, index }));
      }
      const growth = p.edits.reduce((n, e) => n + Math.max(0, e.newStr.length - e.oldStr.length), 0);
      if (locked.body.length + growth > MAX_BODY)
        throw new HttpError(400, "wiki.too_large", `The page would pass ${MAX_BODY} characters`);
      const id = newId("ann");
      await tx.insert(pageAnnotations).values({
        id,
        workspaceId: locked.workspaceId,
        pageId: locked.id,
        kind: "proposal",
        author,
        body: p.note,
        hunks: p.edits.map((e, i) => ({ id: `h${i + 1}`, ...e, status: "pending" as const })),
        parentVersion: locked.version,
        status: "pending",
        createdAt: at,
        updatedAt: at,
      });
      await logChange(tx, {
        page: locked,
        action: "proposal",
        author,
        at,
        detail: `${p.edits.length} changes`,
      });
      out.push({ slug: locked.slug, id });
    }
    return out;
  });
  for (const item of created) {
    deps.wikiLive.annotationsChanged(
      { workspaceId: source.workspaceId, slug: item.slug },
      { action: "proposal_created", annotationId: item.id },
    );
  }
  return created;
}

/** An agent writes a page directly only where the page lets agents edit and the agent reads it. */
async function requireAgentWriter(tx: Tx, workspaceId: string, agentId: string, page: WikiRow | null) {
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), isNull(agents.archivedAt)));
  if (!agent) throw forbidden("The agent is not in this workspace");
  if (!page) return;
  if (!(await canReadPage(tx, viewerOfActor(workspaceId, { type: "agent", id: agentId }), page)))
    throw notFound("Page not found");
  if (page.agentEdits === "propose")
    throw new HttpError(403, "wiki.agent_edits.propose", "Agents propose changes to this page");
}

/**
 * The person an agent's page write stands on (S7): someone asked it, and they are still a member of the workspace,
 * whatever the write touches (a plain page, a body edit or document fields).
 */
async function requireRequester(tx: Tx, workspaceId: string, requesterUserId: string | null | undefined) {
  const requester = requesterOf(requesterUserId ?? null);
  await requireWriter(tx, workspaceId, requester);
  return requester;
}

/**
 * The wiki's writer inside a caller's transaction (`WikiTxWriterPort`): the same checks as the routes (member,
 * reader, lock, sector, governor), and the version and `wiki.page_updated` written in `tx`. The search and the
 * live session go to `afterCommit`, which the caller runs once it committed. It runs no promotion check: the
 * caller that makes a page official here (a resolved decision) is that check's outcome.
 */
export function wikiTxWriter(deps: AppDeps): WikiTxWriterPort<Tx> {
  return {
    async writePage(tx, input: WikiTxPageWrite) {
      const doc: DocFields = {
        ...(input.docKind !== undefined ? { docKind: input.docKind } : {}),
        ...(input.docStatus !== undefined ? { docStatus: input.docStatus } : {}),
        ...(input.sectorId !== undefined ? { sectorId: input.sectorId } : {}),
        ...(input.policySpec !== undefined ? { policySpec: input.policySpec } : {}),
      };
      const version = { author: input.actor, canBypassLock: input.actor.type === "person", body: input.body };
      if (input.body.length > MAX_BODY)
        throw new HttpError(400, "wiki.too_large", `The page would pass ${MAX_BODY} characters`, {
          max: MAX_BODY,
        });
      const at = deps.now();
      let row: WikiRow;
      if (input.pageId === null) {
        checkVersion({ ...version, title: input.title }, { title: "" });
        await requireWriter(tx, input.workspaceId, input.actor);
        if (input.actor.type === "agent") {
          await requireAgentWriter(tx, input.workspaceId, input.actor.id, null);
          await requireRequester(tx, input.workspaceId, input.requesterUserId);
        }
        await checkDocChange(tx, input.workspaceId, null, doc, input.actor, input.requesterUserId ?? null);
        row = await insertPage(
          tx,
          { workspaceId: input.workspaceId, title: input.title, body: input.body, author: input.actor, doc },
          at,
        );
      } else {
        const current = await livePage(tx, input.pageId);
        if (current.workspaceId !== input.workspaceId) throw notFound("Page not found");
        // Before the lock and the version: an agent that doesn't read the page learns nothing about it, and
        // neither does the person it writes for (a restricted page answers as missing).
        if (input.actor.type === "agent") {
          await requireAgentWriter(tx, input.workspaceId, input.actor.id, current);
          const requester = await requireRequester(tx, input.workspaceId, input.requesterUserId);
          await requireReader(tx, current, requester);
        }
        checkVersion({ ...version, title: input.title }, current);
        const saved = await writeVersion(
          tx,
          current.id,
          input.version ?? current.version,
          {
            ...version,
            title: input.title,
            doc,
            ...(doc.docStatus === "official" ? { event: { action: "promoted" as const } } : {}),
            inTx: (t, page) =>
              checkDocChange(t, page.workspaceId, page, doc, input.actor, input.requesterUserId ?? null),
          },
          at,
        );
        row = saved.row;
      }
      const written = row;
      const recheckLive =
        doc.docKind !== undefined || doc.docStatus !== undefined || doc.sectorId !== undefined;
      return {
        value: { pageId: written.id, version: written.version },
        afterCommit: async () => {
          await afterWrite(deps, written, "api");
          if (recheckLive) await deps.wikiLive.recheckPage(written);
        },
      };
    },
  };
}

/** The `faq_external` compiler (`FaqCompilerPort`). */
export function faqCompiler(deps: AppDeps): FaqCompilerPort {
  return { compileExternalFaqPackage: (input) => compileExternalFaqPackage(deps, input) };
}

/**
 * The official `faq_external` pages a customer channel answers from, in the compiled order: the workspace's, then
 * the sector's, each by slug. A restricted page never goes out to a customer. Each body is trimmed as compiled.
 */
export async function externalFaqPages(
  deps: AppDeps,
  input: { workspaceId: string; sectorId: string | null },
): Promise<{ id: string; title: string; body: string }[]> {
  if (input.sectorId) {
    const [sector] = await deps.db
      .select({ id: sectors.id })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, input.workspaceId), eq(sectors.id, input.sectorId)));
    if (!sector) throw notFound("Sector not found");
  }
  const rows = await deps.db
    .select({
      id: knowledgePages.id,
      slug: knowledgePages.slug,
      title: officialColumns.title,
      body: officialColumns.body,
      sectorId: officialColumns.sectorId,
    })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(
      and(
        eq(knowledgePages.workspaceId, input.workspaceId),
        isNull(knowledgePages.deletedAt),
        isNull(knowledgePages.access),
        hasActiveOfficialSql(),
        officialDocKindIs("faq_external"),
        input.sectorId ? officialSectorScope(input.sectorId) : officialSectorIsNull(),
      ),
    );
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rows
    .sort((a, b) => Number(!!a.sectorId) - Number(!!b.sectorId) || cmp(a.slug, b.slug) || cmp(a.id, b.id))
    .map((p) => ({ id: p.id, title: p.title, body: p.body.trim() }));
}

/**
 * The sector's `externalFaqPages` as one text and its SHA-256 (the cache key). The same pages give the same text
 * and hash; only `compiledAt` changes.
 */
export async function compileExternalFaqPackage(
  deps: AppDeps,
  input: { workspaceId: string; sectorId: string | null },
): Promise<CompiledFaqPackage> {
  const pages = await externalFaqPages(deps, input);
  const text = pages.map((p) => `## ${p.title}\n\n${p.body}`).join("\n\n");
  return {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    pageIds: pages.map((p) => p.id),
    text,
    hash: createHash("sha256").update(text).digest("hex"),
    compiledAt: deps.now(),
  };
}
