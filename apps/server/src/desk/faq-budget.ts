import type * as T from "@vanr/contract";
import {
  compilePrefix,
  MAX_PREFIX_TOKENS,
  PrefixTooLargeError,
  prefixTokenLimitForModel,
} from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { contextWindowOf, DEFAULT_MODEL, utilityModel } from "@vanr/engine/models/catalog";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { HttpError } from "../http";
import { faqEntries, personaText } from "../integrations/desk-turn-helpers";
import { log } from "../logger";
import type { WikiRow } from "../wiki/wiki";

const { credentials, externalBridges, knowledgePages, pageRevisions, sectorGrants, sectors, workspaces } =
  schema;

export const FAQ_BUDGET_WARN_RATIO = 0.85;

export function isPublishablePolicySpec(spec: unknown): boolean {
  return (
    typeof spec === "object" &&
    spec !== null &&
    !Array.isArray(spec) &&
    (spec as Record<string, unknown>).publishable === true
  );
}

export function formatPolicyEntry(page: { title: string; body: string }): string {
  const title = page.title.trim();
  const body = page.body.trim();
  if (!title) return body;
  return body ? `${title}: ${body}` : title;
}

export interface ExternalFaqBudgetPage {
  id: string;
  slug: string;
  title: string;
  body: string;
  sectorId: string | null;
  docKind?: T.WikiDocKind;
}

export interface ExternalFaqBudgetSector {
  id: string;
  name: string;
  executionProfile?: { model?: string; fastModel?: string };
}

export interface ExternalFaqBudgetBridge {
  sectorId: string | null;
  outboundPersona: T.DeskOutboundPersona | null;
  deskConfig: Pick<T.DeskConfig, "prefixTokenLimit">;
  model: string;
  contextWindow?: number;
}

export interface ExternalFaqBudgetStatus {
  tokens: number;
  limit: number;
  warning: boolean;
  overBudget: boolean;
  overflowSectorIds: string[];
}

export function faqBudgetFingerprint(budget: ExternalFaqBudgetStatus) {
  return {
    tokens: budget.tokens,
    limit: budget.limit,
    overBudget: budget.overBudget,
    overflowSectorIds: [...budget.overflowSectorIds].sort(),
  };
}

export function sameFaqBudget(
  a: ExternalFaqBudgetStatus | null | undefined,
  b: ExternalFaqBudgetStatus | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return JSON.stringify(faqBudgetFingerprint(a)) === JSON.stringify(faqBudgetFingerprint(b));
}

export async function lockWorkspaceWikiPromotions(
  tx: Pick<Db, "execute">,
  workspaceId: string,
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`wiki-promote:${workspaceId}`}, 0))`);
}

function measureCompiledFaqTokens(
  pages: readonly ExternalFaqBudgetPage[],
  opts: { business: string; persona: string; limit: number },
): number {
  const faqText = pages
    .filter((p) => (p.docKind ?? "faq_external") === "faq_external")
    .map((p) => `## ${p.title}\n\n${p.body.trim()}`)
    .join("\n\n");
  const policies = pages.filter((p) => p.docKind === "policy").map(formatPolicyEntry);
  try {
    return compilePrefix(
      { business: opts.business, persona: opts.persona, faq: faqEntries(faqText), policies },
      opts.limit,
    ).tokens;
  } catch (err) {
    if (err instanceof PrefixTooLargeError) return err.tokens;
    throw err;
  }
}

export function evaluateExternalFaqBudget(input: {
  pages: readonly ExternalFaqBudgetPage[];
  candidate: ExternalFaqBudgetPage;
  limit?: number;
  workspaceName?: string;
  sectors?: readonly ExternalFaqBudgetSector[];
  bridges?: readonly ExternalFaqBudgetBridge[];
}): ExternalFaqBudgetStatus {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const merged = [...input.pages.filter((p) => p.id !== input.candidate.id), input.candidate].sort(
    (a, b) => Number(!!a.sectorId) - Number(!!b.sectorId) || cmp(a.slug, b.slug) || cmp(a.id, b.id),
  );
  const globalPages = merged.filter((p) => p.sectorId === null);
  const sectorsById = new Map((input.sectors ?? []).map((s) => [s.id, s]));
  const scopes: { sectorId: string | null; pages: ExternalFaqBudgetPage[] }[] = [];
  if (input.candidate.sectorId !== null) {
    const sid = input.candidate.sectorId;
    scopes.push({ sectorId: sid, pages: [...globalPages, ...merged.filter((p) => p.sectorId === sid)] });
  } else {
    scopes.push({ sectorId: null, pages: globalPages });
    const sectorIds = [
      ...new Set(
        [
          ...merged.map((p) => p.sectorId),
          ...(input.sectors ?? []).map((s) => s.id),
          ...(input.bridges ?? []).map((b) => b.sectorId),
        ].filter((s): s is string => s !== null),
      ),
    ].sort();
    for (const sid of sectorIds) {
      scopes.push({ sectorId: sid, pages: [...globalPages, ...merged.filter((p) => p.sectorId === sid)] });
    }
  }
  const wsName = input.workspaceName ?? "workspace";
  let bestTokens = 0;
  let bestLimit = input.limit ?? MAX_PREFIX_TOKENS;
  let bestOver = false;
  let bestRatio = -1;
  let anyWarning = false;
  const overflowSet = new Set<string>();
  for (const scope of scopes) {
    const sector = scope.sectorId ? sectorsById.get(scope.sectorId) : undefined;
    const business = sector ? `${wsName} (${sector.name})` : "workspace (sector)";
    const boundBridges =
      scope.sectorId === null ? [] : (input.bridges ?? []).filter((b) => b.sectorId === scope.sectorId);
    const checks =
      boundBridges.length > 0
        ? [
            ...boundBridges.map((bridge) => {
              const bridgeLimit = prefixTokenLimitForModel(
                bridge.contextWindow ?? contextWindowOf(bridge.model),
                bridge.deskConfig.prefixTokenLimit,
              );
              return {
                persona: personaText(bridge.outboundPersona),
                limit: input.limit !== undefined ? Math.min(input.limit, bridgeLimit) : bridgeLimit,
              };
            }),
            ...(input.limit !== undefined ? [{ persona: "", limit: input.limit }] : []),
          ]
        : [{ persona: "", limit: input.limit ?? MAX_PREFIX_TOKENS }];
    for (const check of checks) {
      const tokens = measureCompiledFaqTokens(scope.pages, {
        business,
        persona: check.persona,
        limit: check.limit,
      });
      const over = tokens > check.limit;
      const ratio = tokens / check.limit;
      if (tokens >= Math.floor(check.limit * FAQ_BUDGET_WARN_RATIO)) anyWarning = true;
      if (over && scope.sectorId !== null) overflowSet.add(scope.sectorId);
      const better =
        bestRatio < 0 ||
        (over && !bestOver) ||
        (over === bestOver && (ratio > bestRatio || (ratio === bestRatio && tokens > bestTokens)));
      if (better) {
        bestTokens = tokens;
        bestLimit = check.limit;
        bestOver = over;
        bestRatio = ratio;
      }
    }
  }
  return {
    tokens: bestTokens,
    limit: bestLimit,
    warning: anyWarning,
    overBudget: bestOver,
    overflowSectorIds: [...overflowSet].sort(),
  };
}

export async function checkExternalFaqBudgetForPage(
  db: Pick<Db, "select">,
  page: Pick<WikiRow, "id" | "workspaceId" | "slug" | "title" | "body" | "sectorId" | "docKind"> & {
    access?: WikiRow["access"];
    policySpec?: WikiRow["policySpec"];
  },
  limit?: number,
): Promise<ExternalFaqBudgetStatus | null> {
  const isFaq = page.docKind === "faq_external";
  const isPublishablePolicy = page.docKind === "policy" && isPublishablePolicySpec(page.policySpec);
  if ((!isFaq && !isPublishablePolicy) || (page.access !== undefined && page.access !== null)) return null;
  const officialRev = alias(pageRevisions, "official_rev");
  const officialVer = sql<number>`coalesce(${knowledgePages.officialVersion}, ${knowledgePages.version})`;
  const officialJoin = and(eq(officialRev.pageId, knowledgePages.id), eq(officialRev.version, officialVer));
  const activeOfficial = or(
    eq(knowledgePages.docStatus, "official"),
    and(
      eq(knowledgePages.docStatus, "draft"),
      isNotNull(knowledgePages.officialVersion),
      isNotNull(officialRev.pageId),
    ),
  );
  const effTitle = sql<string>`case when ${officialRev.pageId} is not null then ${officialRev.title} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.title} else null end`;
  const effBody = sql<string>`case when ${officialRev.pageId} is not null then ${officialRev.body} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.body} else null end`;
  const effDocKind = sql<T.WikiDocKind>`case when ${officialRev.docKind} is not null then ${officialRev.docKind} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.docKind} else null end`;
  const effSectorId = sql<
    string | null
  >`case when ${officialRev.docKind} is not null then ${officialRev.sectorId} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.sectorId} else null end`;
  const effPolicySpec = sql<T.WikiPolicySpec | null>`case when ${officialRev.docKind} is not null then ${officialRev.policySpec} when ${knowledgePages.docStatus} = 'official' then ${knowledgePages.policySpec} else null end`;

  const [rows, wsRows, sectorRows, bridgeRows] = await Promise.all([
    db
      .select({
        id: knowledgePages.id,
        slug: knowledgePages.slug,
        title: effTitle,
        body: effBody,
        sectorId: effSectorId,
        docKind: effDocKind,
      })
      .from(knowledgePages)
      .leftJoin(officialRev, officialJoin)
      .where(
        and(
          eq(knowledgePages.workspaceId, page.workspaceId),
          isNull(knowledgePages.deletedAt),
          isNull(knowledgePages.access),
          activeOfficial,
          or(
            eq(effDocKind, "faq_external"),
            and(eq(effDocKind, "policy"), sql`${effPolicySpec}->'publishable' = 'true'::jsonb`),
          ),
        ),
      ),
    db
      .select({ name: workspaces.name, primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, page.workspaceId)),
    db
      .select({
        id: sectors.id,
        name: sectors.name,
        executionProfile: sectors.executionProfile,
      })
      .from(sectors)
      .where(
        and(
          eq(sectors.workspaceId, page.workspaceId),
          isNull(sectors.archivedAt),
          page.sectorId !== null ? eq(sectors.id, page.sectorId) : undefined,
        ),
      ),
    db
      .select({
        sectorId: externalBridges.sectorId,
        outboundPersona: externalBridges.outboundPersona,
        deskConfig: externalBridges.deskConfig,
      })
      .from(externalBridges)
      .where(
        and(
          eq(externalBridges.workspaceId, page.workspaceId),
          eq(externalBridges.enabled, true),
          page.sectorId !== null
            ? eq(externalBridges.sectorId, page.sectorId)
            : isNotNull(externalBridges.sectorId),
        ),
      ),
  ]);
  const primaryCredentialId = wsRows[0]?.primaryCredentialId ?? null;
  const credIds = [
    ...new Set(
      [primaryCredentialId, ...sectorRows.map((s) => s.executionProfile.credentialId ?? null)].filter(
        (id): id is string => id !== null,
      ),
    ),
  ];
  const [credRows, grantRows] = credIds.length
    ? await Promise.all([
        db
          .select({
            id: credentials.id,
            provider: credentials.provider,
            extra: credentials.extra,
            revokedAt: credentials.revokedAt,
          })
          .from(credentials)
          .where(and(eq(credentials.workspaceId, page.workspaceId), inArray(credentials.id, credIds))),
        db
          .select({ sectorId: sectorGrants.sectorId, resourceId: sectorGrants.resourceId })
          .from(sectorGrants)
          .where(
            and(
              eq(sectorGrants.workspaceId, page.workspaceId),
              eq(sectorGrants.resourceKind, "credential"),
              inArray(sectorGrants.resourceId, credIds),
              inArray(sectorGrants.mode, ["use", "write"]),
              isNull(sectorGrants.revokedAt),
            ),
          ),
      ])
    : [[], []];
  const credsById = new Map(credRows.filter((c) => c.revokedAt === null).map((c) => [c.id, c]));
  const grantedCreds = new Set(grantRows.map((g) => `${g.sectorId}:${g.resourceId}`));
  const sectorsById = new Map(sectorRows.map((s) => [s.id, s]));
  const bridges: ExternalFaqBudgetBridge[] = [];
  for (const b of bridgeRows) {
    if (!b.sectorId) continue;
    const sector = sectorsById.get(b.sectorId);
    if (!sector) continue;
    const pinnedCredId = sector.executionProfile.credentialId ?? null;
    const effectiveCredId =
      pinnedCredId !== null
        ? grantedCreds.has(`${sector.id}:${pinnedCredId}`)
          ? pinnedCredId
          : null
        : primaryCredentialId;
    const cred = effectiveCredId ? credsById.get(effectiveCredId) : undefined;
    const requestedModel =
      b.deskConfig.model ?? sector.executionProfile.fastModel ?? sector.executionProfile.model ?? null;
    let model: string;
    let contextWindow: number;
    if (cred?.provider === "custom") {
      const customModels = cred.extra.customModels ?? [];
      model =
        requestedModel ?? customModels.find((m) => m.utility)?.id ?? customModels[0]?.id ?? DEFAULT_MODEL;
      contextWindow = customModels.find((m) => m.id === model)?.contextWindow ?? contextWindowOf(model);
    } else if (cred) {
      model = requestedModel ?? utilityModel(cred.provider, DEFAULT_MODEL);
      contextWindow = contextWindowOf(model);
    } else {
      model = requestedModel ?? DEFAULT_MODEL;
      contextWindow = contextWindowOf(model);
    }
    bridges.push({
      sectorId: b.sectorId,
      outboundPersona: b.outboundPersona ?? null,
      deskConfig: b.deskConfig,
      model,
      contextWindow,
    });
  }
  return evaluateExternalFaqBudget({
    pages: rows,
    candidate: page,
    limit,
    workspaceName: wsRows[0]?.name,
    sectors: sectorRows,
    bridges,
  });
}

export function warnExternalFaqBudget(
  page: Pick<WikiRow, "id" | "workspaceId" | "sectorId">,
  budget: ExternalFaqBudgetStatus | null,
): void {
  if (!budget?.warning) return;
  log.warn(budget.overBudget ? "wiki.faq_external_over_budget" : "wiki.faq_external_near_budget", {
    workspaceId: page.workspaceId,
    sectorId: page.sectorId,
    pageId: page.id,
    estimatedSize: budget.tokens,
    limit: budget.limit,
    overflowSectorIds: budget.overflowSectorIds,
  });
}

export async function enforceExternalFaqBudget(
  db: Pick<Db, "select">,
  page: Pick<WikiRow, "id" | "workspaceId" | "slug" | "title" | "body" | "sectorId" | "docKind"> & {
    access?: WikiRow["access"];
    policySpec?: WikiRow["policySpec"];
  },
  limit?: number,
): Promise<ExternalFaqBudgetStatus | null> {
  const budget = await checkExternalFaqBudgetForPage(db, page, limit);
  if (budget?.overBudget) {
    throw new HttpError(
      400,
      "wiki.faq_external.over_budget",
      `The external FAQ and publishable policies package (${budget.tokens} tokens) exceeds the desk prefix limit (${budget.limit} tokens)`,
      { tokens: budget.tokens, limit: budget.limit, overflowSectorIds: budget.overflowSectorIds },
    );
  }
  warnExternalFaqBudget(page, budget);
  return budget;
}

export async function enforceEffectiveOfficialFaqBudget(
  tx: Pick<Db, "select">,
  page: Pick<
    WikiRow,
    | "id"
    | "workspaceId"
    | "slug"
    | "title"
    | "body"
    | "docKind"
    | "docStatus"
    | "sectorId"
    | "version"
    | "officialVersion"
  > & { policySpec?: WikiRow["policySpec"] },
  limit?: number,
): Promise<ExternalFaqBudgetStatus | null> {
  const activeOfficial =
    page.docStatus === "official" || (page.docStatus === "draft" && page.officialVersion !== null);
  if (!activeOfficial) return null;
  let candidate = {
    id: page.id,
    workspaceId: page.workspaceId,
    slug: page.slug,
    title: page.title,
    body: page.body,
    docKind: page.docKind,
    sectorId: page.sectorId,
    policySpec: page.policySpec ?? null,
    access: null as WikiRow["access"],
  };
  if (
    page.docStatus !== "official" &&
    page.officialVersion !== null &&
    page.officialVersion !== page.version
  ) {
    const [rev] = await tx
      .select({
        title: pageRevisions.title,
        body: pageRevisions.body,
        docKind: pageRevisions.docKind,
        sectorId: pageRevisions.sectorId,
        policySpec: pageRevisions.policySpec,
      })
      .from(pageRevisions)
      .where(and(eq(pageRevisions.pageId, page.id), eq(pageRevisions.version, page.officialVersion)));
    if (!rev || rev.docKind === null) return null;
    candidate = {
      ...candidate,
      title: rev.title,
      body: rev.body,
      docKind: rev.docKind,
      sectorId: rev.sectorId,
      policySpec: rev.policySpec,
    };
  }
  if (
    candidate.docKind !== "faq_external" &&
    !(candidate.docKind === "policy" && isPublishablePolicySpec(candidate.policySpec))
  )
    return null;
  return enforceExternalFaqBudget(tx, candidate, limit);
}
