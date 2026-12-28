// 3-stage Business CI: (1) deterministic rules, (2) cached blind semantic review, (3) headless cross-sector verification. Verdicts only worsen across stages.
import type {
  ActorRef,
  BusinessCiStage,
  BusinessCiVerdict,
  PrecedentPort,
  SectorBudgetPort,
} from "@vanr/contract";
import type { Filter } from "@vanr/engine/bases/view";
import {
  type BusinessCIAction,
  type BusinessCIOutcome,
  type BusinessCIVerdict,
  combineVerdicts,
  evaluateDeterministicPolicies,
  policySpecSchema,
  runsWithoutPerson,
  type SemanticVerdict,
} from "@vanr/engine/business-ci";
import { type Db, schema } from "@vanr/engine/db";
import { canonicalJson, type RunRisk } from "@vanr/engine/effects";
import type { PropDef } from "@vanr/engine/props";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { precedentPort } from "../agent-memory";
import { tableIn } from "../bases/core";
import { aggregateRows } from "../bases/query";
import {
  type HeadlessVerificationInput,
  type HeadlessVerificationResult,
  runHeadlessVerificationDebate,
  verificationMaterialFits,
} from "../debates";
import {
  BUSINESS_CI_TOO_LONG,
  type BusinessCIModelAnswer,
  BusinessCIReviewCache,
  type BusinessCIReviewInput,
  businessCIReviewFits,
  businessCIReviewKey,
  type ReviewPolicy,
  runBusinessCISemanticReview,
} from "../runtime/reviewer";
import { sectorBudget } from "../sectors";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorIn,
  parsePolicySpec,
} from "../wiki";
import { canReadPage, viewerOfActor } from "../wiki-access";

const { knowledgePages, sectors, dbDatabases, sectorGrants } = schema;

export const BUSINESS_CI_ESTIMATE_USD = 0.02;
export const BUSINESS_CI_PRECEDENTS = 10;

export interface BaseFactQuery {
  name: string;
  databaseId: string;
  tableId: string;
  agg: "avg" | "count" | "max" | "min" | "sum";
  y?: string | null;
  filter?: Parameters<typeof aggregateRows>[2]["filter"];
}

export interface BusinessCIModelCall {
  stage: "semantic" | "debate";
  sectorId: string;
  agentId: string | null;
  system: string;
  prompt: string;
  what: string;
}

export interface OfficialPolicy extends ReviewPolicy {
  readable: boolean;
  restricted?: boolean;
}

export interface BusinessCIPorts {
  sectorsIn(input: { workspaceId: string; sectorIds: readonly string[] }): Promise<Set<string>>;
  policies(input: {
    workspaceId: string;
    sectorIds: readonly string[];
    actor: ActorRef;
    actingFor?: string | null;
  }): Promise<OfficialPolicy[]>;
  baseFacts(input: {
    workspaceId: string;
    sectorIds: readonly string[];
    actor: ActorRef;
    at: Date;
    queries: readonly BaseFactQuery[];
  }): Promise<Record<string, number>>;
  budget: SectorBudgetPort;
  precedents: PrecedentPort;
  model(call: BusinessCIModelCall): Promise<BusinessCIModelAnswer>;
  modelId?: string | null;
  cache: BusinessCIReviewCache;
  verify(input: HeadlessVerificationInput): Promise<HeadlessVerificationResult>;
}

export interface BusinessCIInput {
  workspaceId: string;
  sectorId: string;
  affectedSectorIds?: readonly string[];
  processId?: string | null;
  run: RunRisk;
  action: BusinessCIAction;
  baseQueries?: readonly BaseFactQuery[];
  actor: ActorRef;
  actingFor?: string | null;
  at: Date;
  estimateUsd?: number;
  speakers?: Readonly<Record<string, string>>;
  precedentQuery?: string;
}

export interface BusinessCIEvaluation {
  verdict: BusinessCIVerdict;
  stage: BusinessCiStage;
  policyHash: string;
  strongestObjection: string | null;
  cached: boolean;
  verification: HeadlessVerificationResult | null;
  modelCalls: number;
  runsWithoutPerson: boolean;
  hasRestrictedPolicy: boolean;
}

const unique = (ids: readonly string[]) => [...new Set(ids)];

function refused(verdict: BusinessCIVerdict, message: string): BusinessCIVerdict {
  return combineVerdicts(verdict, { outcome: "blocked", reason: message, citations: [], malformed: false });
}

export function needsVerification(action: Pick<BusinessCIAction, "effect">, sectorCount: number): boolean {
  return action.effect === "K2" || action.effect === "K3" || sectorCount > 1;
}

function verificationMaterial(
  policies: readonly ReviewPolicy[],
  precedents: readonly { id: string; text: string }[],
  baseFacts: Readonly<Record<string, number>>,
  action: BusinessCIAction,
): HeadlessVerificationInput["material"] {
  const p = action.preview;
  const json = (v: unknown) => {
    try {
      return canonicalJson(v);
    } catch {
      return "[unreadable]";
    }
  };
  return [
    ...policies.map((x) => ({
      label: `policy ${x.id} (${x.sectorId ? `sector ${x.sectorId}` : "workspace"})`,
      text: `${x.title}\n${x.body}${x.spec == null ? "" : `\nRules: ${json(x.spec)}`}`,
    })),
    ...precedents.map((x) => ({ label: `precedent ${x.id}`, text: x.text })),
    {
      label: "facts",
      text:
        [
          ...Object.entries({ ...action.facts }).map(([k, v]) => `${k} = ${v} (action)`),
          ...Object.entries(baseFacts).map(([k, v]) => `${k} = ${v} (base)`),
        ].join("\n") || "(none)",
    },
    {
      label: "action",
      text: [
        `Tool: ${action.tool}`,
        `Effect: ${action.effect}`,
        `Destination: ${json(action.destination)}`,
        `Title: ${p.title}`,
        ...(p.recipients?.length ? [`Recipients: ${p.recipients.join(", ")}`] : []),
        ...(p.links?.length ? [`Links: ${p.links.join(", ")}`] : []),
        ...(p.body ? [`Content: ${p.body}`] : []),
        ...(p.diff ? [`Change: ${p.diff}`] : []),
        `Payload: ${json(action.input)}`,
      ].join("\n"),
    },
  ];
}

function withFiniteFacts(action: BusinessCIAction): BusinessCIAction {
  if (!action.facts) return action;
  const facts = Object.fromEntries(
    Object.entries(action.facts).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
  );
  return { ...action, facts };
}

/** Drops duplicate query names within one policy/caller list so those rules fail closed to `gap_evidence`. */
function uniqueBaseQueries(queries: readonly BaseFactQuery[]): {
  queries: BaseFactQuery[];
  declared: string[];
} {
  const byName = new Map<string, BaseFactQuery | null>();
  for (const q of queries) {
    if (!byName.has(q.name)) byName.set(q.name, q);
    else byName.set(q.name, null);
  }
  return {
    queries: [...byName.values()].filter((q): q is BaseFactQuery => q !== null),
    declared: [...byName.keys()],
  };
}

export const RESTRICTED_POLICY_TEXT: Record<BusinessCIOutcome, string> = {
  approved: "Checked against a restricted official policy",
  blocked: "Blocked by a restricted official policy",
  gap_evidence: "Evidence required by a restricted official policy",
  gap_criterion: "A restricted official policy leaves this action undecided",
};

const boundModelIds = new WeakMap<BusinessCIPorts["model"], string>();

/** Uses explicit `modelId`, or a per-function identity tied to `ports.model` to prevent cross-model cache hits. */
function resolvedModelId(ports: Pick<BusinessCIPorts, "model" | "modelId">): string {
  if (ports.modelId != null && ports.modelId !== "") return ports.modelId;
  let id = boundModelIds.get(ports.model);
  if (!id) {
    id = `bound:${crypto.randomUUID()}`;
    boundModelIds.set(ports.model, id);
  }
  return id;
}

export async function evaluateBusinessCI(
  ports: BusinessCIPorts,
  input: BusinessCIInput,
): Promise<BusinessCIEvaluation> {
  const { workspaceId, at } = input;
  const action = withFiniteFacts(input.action);
  const involved = unique([input.sectorId, ...(input.affectedSectorIds ?? [])]);
  const affectedSectorIds = involved.slice(1);
  const estimateUsd = input.estimateUsd ?? BUSINESS_CI_ESTIMATE_USD;
  const known = await ports.sectorsIn({ workspaceId, sectorIds: involved });
  const policies = await ports.policies({
    workspaceId,
    sectorIds: involved.filter((id) => known.has(id)),
    actor: input.actor,
    actingFor: input.actingFor ?? null,
  });
  const restricted = new Set(policies.filter((p) => !p.readable).map((p) => p.id));
  const shown = policies.map((p) => ({ id: p.id, spec: p.spec }));
  const modelId = resolvedModelId(ports);
  const review = (
    precedents: BusinessCIReviewInput["precedents"],
    baseFacts = {},
  ): BusinessCIReviewInput => ({
    workspaceId,
    sectorId: input.sectorId,
    affectedSectorIds,
    modelId,
    policies,
    precedents,
    baseFacts,
    action,
  });
  const hashOf = (precedents: BusinessCIReviewInput["precedents"], baseFacts = {}) =>
    businessCIReviewKey(review(precedents, baseFacts));
  const shield = (verdict: BusinessCIVerdict): BusinessCIVerdict =>
    restricted.size === 0
      ? verdict
      : {
          ...verdict,
          findings: verdict.findings.map((f) =>
            f.policyId && restricted.has(f.policyId)
              ? { ...f, policyId: null, ruleId: null, message: RESTRICTED_POLICY_TEXT[f.outcome] }
              : f,
          ),
        };
  const fromModel = (v: SemanticVerdict): SemanticVerdict =>
    restricted.size === 0
      ? v
      : {
          ...v,
          reason: RESTRICTED_POLICY_TEXT[v.outcome],
          citations: v.citations.filter((id) => !restricted.has(id)),
        };
  const result = (
    verdict: BusinessCIVerdict,
    stage: BusinessCiStage,
    rest: Partial<BusinessCIEvaluation> & { policyHash: string },
  ): BusinessCIEvaluation => ({
    verdict,
    stage,
    strongestObjection: null,
    cached: false,
    verification: null,
    modelCalls: 0,
    ...rest,
    runsWithoutPerson: runsWithoutPerson(verdict),
    hasRestrictedPolicy: policies.some((p) => p.restricted || !p.readable),
  });
  const deterministicOf = (
    baseFacts?: Record<string, number>,
    policyFacts?: Map<string, Record<string, number | undefined>>,
  ) =>
    shield(
      evaluateDeterministicPolicies({
        run: input.run,
        action,
        policies: shown.map((p) => {
          const own = policyFacts?.get(p.id);
          return own ? { ...p, baseFacts: own } : p;
        }),
        baseFacts,
      }),
    );
  const budgetStop = async (estimate: number): Promise<string | null> => {
    for (const sectorId of involved) {
      const budget = await ports.budget.check({ workspaceId, sectorId, estimateUsd: estimate, at });
      if (budget.ok) continue;
      const who = sectorId === input.sectorId ? "The sector" : `Sector ${sectorId}`;
      return budget.reason === "paused" ? `${who} is paused` : `${who} has no budget left this month`;
    }
    return null;
  };

  const missing = involved.find((id) => !known.has(id));
  if (missing)
    return result(refused(deterministicOf(), `Sector ${missing} is not in this workspace`), "deterministic", {
      policyHash: hashOf([]),
    });
  const stopped = await budgetStop(0);
  if (stopped)
    return result(refused(deterministicOf(), stopped), "deterministic", { policyHash: hashOf([]) });
  const explicit = uniqueBaseQueries(input.baseQueries ?? []);
  const explicitFacts = explicit.queries.length
    ? await ports.baseFacts({
        workspaceId,
        sectorIds: involved,
        actor: input.actor,
        at,
        queries: explicit.queries,
      })
    : {};
  const policyFacts = new Map<string, Record<string, number | undefined>>();
  const reviewBaseFacts: Record<string, number> = { ...explicitFacts };
  for (const p of policies) {
    const parsed = policySpecSchema.safeParse(p.spec);
    if (!parsed.success) continue;
    const spec = parsed.data;
    if (spec.appliesTo && !spec.appliesTo.tools.includes(action.tool)) continue;
    if (!spec.baseQueries?.length) continue;
    const { queries, declared } = uniqueBaseQueries(spec.baseQueries);
    const loaded = queries.length
      ? await ports.baseFacts({ workspaceId, sectorIds: involved, actor: input.actor, at, queries })
      : {};
    const own: Record<string, number | undefined> = {};
    for (const name of declared) {
      const value = loaded[name];
      own[name] = value;
      if (typeof value === "number" && Number.isFinite(value)) reviewBaseFacts[`${p.id}:${name}`] = value;
    }
    policyFacts.set(p.id, own);
  }
  const deterministic = deterministicOf(explicitFacts, policyFacts);
  if (deterministic.outcome !== "approved")
    return result(deterministic, "deterministic", { policyHash: hashOf([], reviewBaseFacts) });

  const precedents = await ports.precedents.find({
    workspaceId,
    sectorId: input.sectorId,
    processId: input.processId ?? null,
    query: input.precedentQuery ?? `${action.tool} ${action.preview.title}`,
    at,
    limit: BUSINESS_CI_PRECEDENTS,
  });
  const reviewInput = review(precedents, reviewBaseFacts);
  const verifies = needsVerification(action, involved.length);
  const material = verifies ? verificationMaterial(policies, precedents, reviewBaseFacts, action) : [];
  if (!businessCIReviewFits(reviewInput) || !verificationMaterialFits(material)) {
    const gap: SemanticVerdict = {
      outcome: "gap_evidence",
      reason: BUSINESS_CI_TOO_LONG,
      citations: [],
      malformed: false,
    };
    return result(combineVerdicts(deterministic, gap), "semantic", {
      policyHash: businessCIReviewKey(reviewInput),
      strongestObjection: BUSINESS_CI_TOO_LONG,
    });
  }
  const reviewed = await runBusinessCISemanticReview({
    ...reviewInput,
    cache: ports.cache,
    now: at.getTime(),
    preflight: () => budgetStop(estimateUsd),
    ask: (call) => ports.model({ ...call, stage: "semantic", sectorId: input.sectorId, agentId: null }),
  });
  const reviewVerdict =
    reviewed.modelCalls > 0 || reviewed.cached ? fromModel(reviewed.verdict) : reviewed.verdict;
  const semantic = combineVerdicts(deterministic, reviewVerdict);
  const reviewedRest = { policyHash: reviewed.key, cached: reviewed.cached, modelCalls: reviewed.modelCalls };
  if (semantic.outcome !== "approved" || !verifies)
    return result(semantic, "semantic", {
      ...reviewedRest,
      strongestObjection: semantic.outcome === "approved" ? null : reviewVerdict.reason,
    });

  const raw = await ports.verify({
    workspaceId,
    seats: involved.map((sectorId) => ({ sectorId, agentId: input.speakers?.[sectorId] ?? null })),
    material,
    policyIds: policies.map((p) => p.id),
    at,
    estimateUsd,
    budget: ports.budget,
    ask: (call) =>
      ports.model({
        stage: "debate",
        sectorId: call.sectorId,
        agentId: call.agentId,
        system: call.system,
        prompt: call.prompt,
        what: call.what,
      }),
  });
  const verification = shieldVerification(raw, restricted.size > 0);
  const debated: SemanticVerdict = {
    outcome: verification.outcome,
    reason: verification.strongestObjection ?? verification.synthesis,
    citations: [],
    malformed: false,
  };
  return result(combineVerdicts(semantic, debated), "debate", {
    ...reviewedRest,
    modelCalls: reviewed.modelCalls + verification.modelCalls,
    strongestObjection: verification.strongestObjection,
    verification,
  });
}

/** Redacts model words from verification positions when any input policy is restricted; keeps pre-call refusals. */
function shieldVerification(v: HeadlessVerificationResult, restricted: boolean): HeadlessVerificationResult {
  if (!restricted || v.modelCalls === 0) return v;
  const positions = v.positions.map((p) => ({ ...p, reason: RESTRICTED_POLICY_TEXT[p.outcome] }));
  return {
    ...v,
    positions,
    synthesis: positions.length
      ? positions.map((p) => `${p.sectorName}: ${p.outcome}. ${p.reason}`).join("\n")
      : RESTRICTED_POLICY_TEXT[v.outcome],
    strongestObjection: v.outcome === "approved" ? null : RESTRICTED_POLICY_TEXT[v.outcome],
  };
}

export function toContractVerdict(e: BusinessCIEvaluation): BusinessCiVerdict {
  return {
    findings: e.verdict.findings.map((f) => ({
      source: f.policyId ? (f.ruleId ? `${f.policyId}#${f.ruleId}` : f.policyId) : null,
      text: f.message,
    })),
    outcome: e.verdict.outcome,
    policyHash: e.policyHash,
    stage: e.stage,
    strongestObjection: e.strongestObjection,
  };
}

export function sectorsIn(db: Db): BusinessCIPorts["sectorsIn"] {
  return async ({ workspaceId, sectorIds }) => {
    if (sectorIds.length === 0) return new Set();
    const rows = await db
      .select({ id: sectors.id })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, workspaceId), inArray(sectors.id, [...sectorIds])));
    return new Set(rows.map((r) => r.id));
  };
}

/** Enforces all active official policies (including restricted ones); `readable` controls redaction. */
export function officialPolicies(db: Db): BusinessCIPorts["policies"] {
  return async ({ workspaceId, sectorIds, actor, actingFor }) => {
    const scope = officialSectorIn(sectorIds);
    const rows = await db
      .select({
        id: knowledgePages.id,
        sectorId: officialColumns.sectorId,
        title: officialColumns.title,
        body: officialColumns.body,
        spec: officialColumns.policySpec,
        access: knowledgePages.access,
      })
      .from(knowledgePages)
      .leftJoin(officialRev, officialRevisionJoinOn())
      .where(
        and(
          eq(knowledgePages.workspaceId, workspaceId),
          hasActiveOfficialSql(),
          officialDocKindIs("policy"),
          isNull(knowledgePages.deletedAt),
          scope,
        ),
      )
      .orderBy(asc(knowledgePages.id));
    const viewer =
      actor.type === "agent" && actingFor
        ? { workspaceId, agentId: actor.id, userId: actingFor }
        : viewerOfActor(workspaceId, actor);
    const out: OfficialPolicy[] = [];
    for (const { access, ...r } of rows)
      out.push({
        ...r,
        spec: parsePolicySpec(r.spec),
        readable: await canReadPage(db, viewer, { workspaceId, access }),
        restricted: access !== null,
      });
    return out;
  };
}

/** Checks whether involved sectors may read a Base (public host page, owned, or actively granted). */
export async function baseReadable(
  db: Db,
  workspaceId: string,
  sectorIds: readonly string[],
  databaseId: string,
): Promise<boolean> {
  const [base] = await db
    .select({ sectorId: dbDatabases.sectorId, pageId: dbDatabases.pageId })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.id, databaseId)));
  if (!base) return false;
  if (base.pageId) {
    const [page] = await db
      .select({ access: knowledgePages.access, deletedAt: knowledgePages.deletedAt })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.id, base.pageId)));
    if (!page || page.deletedAt || page.access !== null) return false;
  }
  if (base.sectorId === null || sectorIds.includes(base.sectorId)) return true;
  if (sectorIds.length === 0) return false;
  const [grant] = await db
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, workspaceId),
        eq(sectorGrants.resourceKind, "database"),
        eq(sectorGrants.resourceId, databaseId),
        inArray(sectorGrants.sectorId, [...sectorIds]),
        isNull(sectorGrants.revokedAt),
      ),
    )
    .limit(1);
  return !!grant;
}

export function filterColumns(filter: Filter | null | undefined): string[] {
  if (!filter) return [];
  if ("and" in filter) return filter.and.flatMap(filterColumns);
  if ("or" in filter) return filter.or.flatMap(filterColumns);
  return [filter.prop];
}

/** Rejects relation/formula/rollup columns so queries cannot pull values from unreadable Bases. */
function ownColumnsOnly(defs: readonly PropDef[], q: BaseFactQuery): boolean {
  const named = [...(q.y ? [q.y] : []), ...filterColumns(q.filter)];
  return named.every((ref) => {
    const def = defs.find((d) => d.id === ref) ?? defs.find((d) => d.name === ref);
    return !!def && !readsOtherBases(def);
  });
}

export const readsOtherBases = (def: Pick<PropDef, "type">) =>
  def.type === "relation" || def.type === "formula" || def.type === "rollup";

/** Reads finite numeric aggregates from authorized own tables/columns only; failures omit the fact (`gap_evidence`). */
export function liveBaseFacts(db: Db): BusinessCIPorts["baseFacts"] {
  return async ({ workspaceId, sectorIds, actor, at, queries }) => {
    const out: Record<string, number> = {};
    for (const q of queries) {
      if (Object.hasOwn(out, q.name)) continue;
      try {
        if (!(await baseReadable(db, workspaceId, sectorIds, q.databaseId))) continue;
        const table = await tableIn(db, workspaceId, q.databaseId, q.tableId);
        if (table.databaseId !== q.databaseId || !ownColumnsOnly(table.defs, q)) continue;
        const res = await aggregateRows(
          db,
          table,
          { agg: q.agg, y: q.y ?? null, filter: q.filter ?? null },
          { now: at.getTime(), me: actor },
        );
        const value = res.groups[0]?.value;
        if (typeof value === "number" && Number.isFinite(value)) out[q.name] = value;
      } catch {
      }
    }
    return out;
  };
}

/** Builds DB-backed ports; assigns a distinct model identity per call when sharing a cache without `modelId`. */
export function businessCIPorts(
  db: Db,
  model: BusinessCIPorts["model"],
  opts: { cache?: BusinessCIReviewCache; modelId?: string | null } = {},
): BusinessCIPorts {
  const modelId = opts.modelId != null && opts.modelId !== "" ? opts.modelId : `bound:${crypto.randomUUID()}`;
  return {
    modelId,
    sectorsIn: sectorsIn(db),
    policies: officialPolicies(db),
    baseFacts: liveBaseFacts(db),
    budget: sectorBudget(db),
    precedents: precedentPort(db),
    model,
    cache: opts.cache ?? new BusinessCIReviewCache(),
    verify: (input) => runHeadlessVerificationDebate(db, input),
  };
}
