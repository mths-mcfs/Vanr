// Official wiki lifecycle: workspace promotions serialize under lock against the official snapshot the check saw.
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
import { applyEdits, editFailureMessage } from "@vanr/core/wiki-edit";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { type DecisionRow, fromWikiPromoteConflict } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import {
  checkExternalFaqBudgetForPage,
  enforceExternalFaqBudget,
  lockWorkspaceWikiPromotions,
  sameFaqBudget,
  warnExternalFaqBudget,
} from "../desk/faq-budget";
import { forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import { canReadPage, readablePagesSql, viewerOfActor } from "./access";
import { MAX_HUNKS } from "./annotations";
import { logChange } from "./changes";
import {
  blocksPromotion,
  brokenLinksHash,
  brokenLinksOf,
  checkWikiPromotion,
  officialSnapshot,
  type PromotionReport,
} from "./checks";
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
  requireAgentEditsManager,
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

const { sectors, agents, knowledgePages, pageAnnotations, decisionItems } = schema;

export const MAX_POLICY_SPEC_BYTES = 32 * 1024;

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

export async function requireGovernorOf(deps: AppDeps, row: WikiRow, me: WorkspaceMember) {
  await writeTx(deps.db, (tx) => requirePageGovernor(tx, row, { type: "person", id: me.userId }));
}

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

/** Drafts are free; official/archived changes require governor. Agents act only via `requesterUserId`. */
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
  const explicitOfficial = doc.docStatus === "official";
  const touched =
    (doc.docKind !== undefined && doc.docKind !== page?.docKind) ||
    (doc.policySpec !== undefined && page !== null) ||
    after.sectorId !== before.sectorId ||
    after.status !== before.status ||
    removingOfficial ||
    explicitOfficial;
  if (!touched) return;
  const authority = who.type === "agent" ? requesterOf(requesterUserId) : who;
  if (who.type === "agent") await requireWriter(tx, workspaceId, authority);
  if (after.sectorId !== before.sectorId) {
    if (after.sectorId) await requireSector(tx, workspaceId, after.sectorId);
    for (const id of [before.sectorId, after.sectorId])
      if (id) await requireInSector(tx, workspaceId, authority, id);
  } else if (after.sectorId && who.type === "agent") {
    await requireInSector(tx, workspaceId, authority, after.sectorId);
  }
  const beforeGoverned = page !== null && isGovernedStatus(page);
  if (beforeGoverned) await requirePageGovernor(tx, page, authority);
  const afterGoverned =
    after.status !== "draft" || (doc.docStatus === undefined && page !== null && hasActiveOfficial(page));
  if (afterGoverned) await requireGovernor(tx, workspaceId, authority, after.sectorId);
}

function requesterOf(requesterUserId: string | null): ActorRef {
  if (requesterUserId === null)
    throw new HttpError(
      403,
      "wiki.requester",
      "An agent writes a page, or changes its kind, sector or status, only for the person who asked it",
    );
  return { type: "person", id: requesterUserId };
}

export const checkNewDoc = (tx: Tx, workspaceId: string, doc: DocFields, who: ActorRef) =>
  checkDocChange(tx, workspaceId, null, doc, who);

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
    await requireWriter(tx, page.workspaceId, who);
    await requireReader(tx, page, who);
    // Check `agentEdits` ACL on the original locked row BEFORE any `sectorId` change or version bump.
    if (input.agentEdits !== undefined) {
      await requireAgentEditsManager(tx, page, me.userId);
    }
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

export interface ConflictProposal {
  slug: string;
  targetVersion?: number;
  note: string;
  edits: { oldStr: string; newStr: string }[];
}

const promotionChanged = () =>
  new HttpError(409, "wiki.official.changed", "The check found something else than what was approved", {
    retry: true,
  });

export interface PromotionExpectation {
  reportHash: string;
}

export type PromotionOutcome =
  | { outcome: "cancelled" }
  | { outcome: "conflicts"; report: PromotionReport }
  | { outcome: "promoted"; report: PromotionReport; exception: boolean; page: WikiRow }
  | { outcome: "proposed"; report: PromotionReport; proposals: { slug: string; id: string }[] };

/** Promotes at `parentVersion`; `expect` binds approval to the exact checked snapshot/links/conflicts. */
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
  const who: ActorRef = { type: "person", id: me.userId };
  if (isTipOfficial(row)) throw new HttpError(409, "wiki.official.already", "The page is already official");
  await requireGovernorOf(deps, row, me);
  if (input.parentVersion !== row.version)
    throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
      currentVersion: row.version,
    });
  if (input.resolution === "cancel") return { outcome: "cancelled" };
  const report = await checkWikiPromotion(deps, row, viewerOf(me), {
    model: () => deps.runtime.providerForWorkspace(row.workspaceId),
  });
  if (expect && report.reportHash !== expect.reportHash) throw promotionChanged();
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
    // Serialize promotions per workspace so compared official pages remain current.
    await lockWorkspaceWikiPromotions(tx, row.workspaceId);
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
    if (
      expect &&
      brokenLinksHash(await brokenLinksOf(tx, locked, viewerOf(me))) !== brokenLinksHash(report.brokenLinks)
    )
      throw promotionChanged();
    const liveFaqBudget = await checkExternalFaqBudgetForPage(tx, locked);
    if (liveFaqBudget?.overBudget && !sameFaqBudget(liveFaqBudget, report.faqBudget))
      throw promotionChanged();
    if (expect && !sameFaqBudget(liveFaqBudget, report.faqBudget)) throw promotionChanged();
    warnExternalFaqBudget(locked, liveFaqBudget);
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

/** Queues `wiki_promote_conflict` under promotions lock only if page is unchanged since check. */
async function queueConflicts(deps: AppDeps, row: WikiRow, me: WorkspaceMember, report: PromotionReport) {
  if (!report.contradictions.length) return;
  const who: ActorRef = { type: "person", id: me.userId };
  const queued = await writeTx(deps.db, async (tx) => {
    await lockWorkspaceWikiPromotions(tx, row.workspaceId);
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
    if (err instanceof HttpError && err.code === "decision.changed") return null;
    throw err;
  });
  if (queued?.queued) await signalDecision(deps, queued.row);
}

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

/** Locks target pages in ascending id order to avoid deadlocks; atomic across batch. */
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
    for (const { page, p } of targets) {
      const locked = rows.get(page.id) as WikiRow;
      await requireReader(tx, locked, author);
      if (locked.locked) throw pageLocked();
      if (p.targetVersion !== undefined && locked.version !== p.targetVersion) throw promotionChanged();
    }
    const out: { slug: string; id: string }[] = [];
    for (const { page, p } of targets) {
      const locked = rows.get(page.id) as WikiRow;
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

async function requireRequester(tx: Tx, workspaceId: string, requesterUserId: string | null | undefined) {
  const requester = requesterOf(requesterUserId ?? null);
  await requireWriter(tx, workspaceId, requester);
  return requester;
}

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
      if (input.docStatus === "official" && (input.docKind === "faq_external" || input.pageId !== null)) {
        await lockWorkspaceWikiPromotions(tx, input.workspaceId);
      }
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
        // Check agent and requester read access before locking or bumping version.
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
      if (written.docKind === "faq_external" && isTipOfficial(written))
        await enforceExternalFaqBudget(tx, written);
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

export function faqCompiler(deps: AppDeps): FaqCompilerPort {
  return { compileExternalFaqPackage: (input) => compileExternalFaqPackage(deps, input) };
}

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

export async function publishablePolicyPages(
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
        officialDocKindIs("policy"),
        input.sectorId ? officialSectorScope(input.sectorId) : officialSectorIsNull(),
        sql`(${officialColumns.policySpec}->>'publishable' = 'true' or ${officialColumns.policySpec}->>'audience' = 'external')`,
      ),
    );
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rows
    .sort((a, b) => Number(!!a.sectorId) - Number(!!b.sectorId) || cmp(a.slug, b.slug) || cmp(a.id, b.id))
    .map((p) => ({ id: p.id, title: p.title, body: p.body.trim() }));
}

export { checkExternalFaqBudgetForPage };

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
