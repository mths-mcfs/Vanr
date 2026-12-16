// Business CI evaluator: checks one proposed action against the workspace's official policies in three stages,
// each run only while the stages before it left the action approved.
//
//   1. Deterministic, no model: every involved sector (the owner and each affected one) exists in the workspace
//      and is neither paused nor past its monthly cap, the live Base figures the action names, then
//      `evaluateDeterministicPolicies` (the effect gate plus each policy's `policy_spec_json` rules).
//   2. The blind semantic reviewer (`runtime/reviewer.ts`), cached by a hash of everything it reads. A call it
//      makes (a cache miss) first checks the estimate against every involved sector.
//   3. A headless verification between the sectors involved (`debates.ts`), for a K2 or K3 action or one that
//      touches more than one sector.
//
// A verdict only gets worse from one stage to the next (`combineVerdicts`), and no stage touches the effect
// gate's decision: a K3 action or a rule-of-two "ask" keeps its `authorization` even when all three approve.
// Material a model would read only in part (a policy, a precedent or a payload past its cap) is `gap_evidence`
// before any call: nothing is approved on a cut text.
//
// What it reads stays in the workspace: official policy pages (the workspace's, the owning sector's and the
// affected sectors'), Bases the involved sectors own or were granted, and the owning sector's precedents. Every
// official policy is enforced, restricted ones too; what comes back to a caller who can't read one of them (its
// page id, its rule messages, and any model's words once a model read it) is replaced by a generic line.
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

/** What a review is assumed to cost when the caller gives no estimate: checked against the sector, not reserved. */
export const BUSINESS_CI_ESTIMATE_USD = 0.02;
/** Precedents the reviewer reads at most. */
export const BUSINESS_CI_PRECEDENTS = 10;

/** A figure read live from a Base for the rules' `{ "base": name }` operands. */
export interface BaseFactQuery {
  name: string;
  databaseId: string;
  tableId: string;
  agg: "avg" | "count" | "max" | "min" | "sum";
  /** The number column for every aggregate but `count`. */
  y?: string | null;
  filter?: Parameters<typeof aggregateRows>[2]["filter"];
}

/** One model call of Business CI: the blind review (stage 2) or one sector's position (stage 3). */
export interface BusinessCIModelCall {
  stage: "semantic" | "debate";
  sectorId: string;
  /** Stage 3's speaker for the sector, when the caller named one. */
  agentId: string | null;
  system: string;
  prompt: string;
  what: string;
}

/** An official policy as Business CI enforces it, and whether the check's actor may read its page. */
export interface OfficialPolicy extends ReviewPolicy {
  readable: boolean;
  /** The page has an access list (`knowledge_pages.access`), whoever reads it now. */
  restricted?: boolean;
}

export interface BusinessCIPorts {
  /** The ids among `sectorIds` that are sectors of the workspace. */
  sectorsIn(input: { workspaceId: string; sectorIds: readonly string[] }): Promise<Set<string>>;
  /** Official policy pages of the workspace and of these sectors, each with whether `actor` (and `actingFor`) reads it. */
  policies(input: {
    workspaceId: string;
    sectorIds: readonly string[];
    actor: ActorRef;
    /** Person the agent is acting for; when set on an agent actor, both must read a restricted page. */
    actingFor?: string | null;
  }): Promise<OfficialPolicy[]>;
  /** The figures the queries name, from Bases these sectors may read; one it can't read is left out. */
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
  /** The model `model` answers with, as resolved: part of the review's cache key. */
  modelId?: string | null;
  cache: BusinessCIReviewCache;
  verify(input: HeadlessVerificationInput): Promise<HeadlessVerificationResult>;
}

export interface BusinessCIInput {
  workspaceId: string;
  /** The sector that owns the action. */
  sectorId: string;
  /** Other sectors the action touches (a discount touches Finance too). */
  affectedSectorIds?: readonly string[];
  processId?: string | null;
  run: RunRisk;
  action: BusinessCIAction;
  baseQueries?: readonly BaseFactQuery[];
  /** Who the check runs for: Base filters on "me" read it, and what it may read of restricted policies. */
  actor: ActorRef;
  /** Person the actor is acting for (agent runs on a person's behalf); restricted policies intersect both. */
  actingFor?: string | null;
  at: Date;
  estimateUsd?: number;
  /** Stage 3's speakers by sector id; a sector without one speaks through the product model. */
  speakers?: Readonly<Record<string, string>>;
  /** What the precedent search ranks by; by default the tool and the preview's title. */
  precedentQuery?: string;
}

export interface BusinessCIEvaluation {
  verdict: BusinessCIVerdict;
  /** The last stage that ran. */
  stage: BusinessCiStage;
  /** SHA-256 over what the verdict read (policies, precedents once read, facts, action). */
  policyHash: string;
  strongestObjection: string | null;
  /** Stage 2 reused a cached answer. */
  cached: boolean;
  verification: HeadlessVerificationResult | null;
  modelCalls: number;
  /** Approved, nothing pending and the effect gate allows on its own. */
  runsWithoutPerson: boolean;
  /** A policy it read is restricted: its words go only to whoever reads that page. */
  hasRestrictedPolicy: boolean;
}

const unique = (ids: readonly string[]) => [...new Set(ids)];

/** Adds a stage-one refusal (unknown sector, paused, budget) to the deterministic verdict, as `blocked`. */
function refused(verdict: BusinessCIVerdict, message: string): BusinessCIVerdict {
  return combineVerdicts(verdict, { outcome: "blocked", reason: message, citations: [], malformed: false });
}

/** Whether stage 3 runs on an approved verdict: an outside effect, or more than one sector involved. */
export function needsVerification(action: Pick<BusinessCIAction, "effect">, sectorCount: number): boolean {
  return action.effect === "K2" || action.effect === "K3" || sectorCount > 1;
}

/** Stage 3's material: the same things the reviewer read, as plain text the debate escapes. */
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

/** The action with its facts kept only where they are finite numbers: the rest counts as missing, as in the engine. */
function withFiniteFacts(action: BusinessCIAction): BusinessCIAction {
  if (!action.facts) return action;
  const facts = Object.fromEntries(
    Object.entries(action.facts).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
  );
  return { ...action, facts };
}

/**
 * Unique Base queries from one list: a name defined more than once in the same policy (or in the caller's list)
 * is dropped so its rule fails closed to `gap_evidence` without affecting any other policy.
 */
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

/** What a caller who can't read a restricted policy sees in place of anything that came from it. */
export const RESTRICTED_POLICY_TEXT: Record<BusinessCIOutcome, string> = {
  approved: "Checked against a restricted official policy",
  blocked: "Blocked by a restricted official policy",
  gap_evidence: "Evidence required by a restricted official policy",
  gap_criterion: "A restricted official policy leaves this action undecided",
};

const boundModelIds = new WeakMap<BusinessCIPorts["model"], string>();

/**
 * Resolved model identity for the semantic review cache key: an explicit `ports.modelId` when supplied,
 * otherwise a per-function identity tied to `ports.model` so rebinding a different model on a shared cache
 * never reuses the previous model's verdicts.
 */
function resolvedModelId(ports: Pick<BusinessCIPorts, "model" | "modelId">): string {
  if (ports.modelId != null && ports.modelId !== "") return ports.modelId;
  let id = boundModelIds.get(ports.model);
  if (!id) {
    id = `bound:${crypto.randomUUID()}`;
    boundModelIds.set(ports.model, id);
  }
  return id;
}

/**
 * Runs Business CI on one action. Stage 1 never calls a model; any outcome but `approved` returns there, since a
 * later stage can't make a verdict better. Stage 2 runs on every approved stage 1, and stage 3 on an approved
 * stage 2 when `needsVerification` says so.
 */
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
  // A finding from a restricted policy keeps its outcome and loses its page id, rule and wording.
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
  // A model read every policy: once one is restricted, nothing it wrote goes back.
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
  // Whether each involved sector can take `estimate` now: the first that can't, as a reason.
  const budgetStop = async (estimate: number): Promise<string | null> => {
    for (const sectorId of involved) {
      const budget = await ports.budget.check({ workspaceId, sectorId, estimateUsd: estimate, at });
      if (budget.ok) continue;
      const who = sectorId === input.sectorId ? "The sector" : `Sector ${sectorId}`;
      return budget.reason === "paused" ? `${who} is paused` : `${who} has no budget left this month`;
    }
    return null;
  };

  // ---- Stage 1: deterministic ----
  const missing = involved.find((id) => !known.has(id));
  if (missing)
    return result(refused(deterministicOf(), `Sector ${missing} is not in this workspace`), "deterministic", {
      policyHash: hashOf([]),
    });
  // Paused or already past the cap, any of them: no estimate yet, a cached review may need no call.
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

  // ---- Stage 2: blind semantic review ----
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
  // Both stages' material checked whole before either calls a model.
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

  // ---- Stage 3: headless verification between the sectors ----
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

/**
 * The verification as a caller who can't read a restricted policy sees it: once a seat's model read the
 * material (which holds every policy), each position keeps its outcome and loses its words. A refusal before
 * any call holds no model text and stays as it is.
 */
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

/** The evaluation as the contract shows it (`BusinessCiVerdict`). */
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

// ---- Default ports over the database ----

/** The ids among `sectorIds` that are sectors of the workspace (archived ones too: their pause stops them). */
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

/**
 * Official policy pages of the workspace: the global ones and those of `sectorIds`. Never a draft, an archived
 * page, one in the trash, another sector's or another workspace's. A restricted page is enforced like any other;
 * `readable` says whether `actor` reads it (`canReadPage`, the wiki's own rule).
 */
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

/**
 * Whether the involved sectors may read the Base: one of the workspace whose page (when it sits in one) the whole
 * workspace reads, owned by the workspace or by one of them, or granted to one of them and not revoked.
 */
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

/** The column ids a filter names, at any depth. */
export function filterColumns(filter: Filter | null | undefined): string[] {
  if (!filter) return [];
  if ("and" in filter) return filter.and.flatMap(filterColumns);
  if ("or" in filter) return filter.or.flatMap(filterColumns);
  return [filter.prop];
}

/**
 * Whether the query reads only the table's own columns: every one it names (`y` and the filter's) exists and is
 * neither a relation, a formula nor a rollup, which would bring values from another Base (the same rule as
 * `deskCatalogSearch`).
 */
function ownColumnsOnly(defs: readonly PropDef[], q: BaseFactQuery): boolean {
  const named = [...(q.y ? [q.y] : []), ...filterColumns(q.filter)];
  return named.every((ref) => {
    const def = defs.find((d) => d.id === ref) ?? defs.find((d) => d.name === ref);
    return !!def && !readsOtherBases(def);
  });
}

/** A relation, a formula or a rollup: its values may come from another Base. */
export const readsOtherBases = (def: Pick<PropDef, "type">) =>
  def.type === "relation" || def.type === "formula" || def.type === "rollup";

/**
 * Live Base figures: each query's aggregate, read only from a Base the sectors may read (`baseReadable`), on that
 * Base's own table (never another Base's through a linked view) and its own columns (`ownColumnsOnly`). A query
 * it can't read, that fails, or whose result isn't a finite number is left out, and the rule that needs it
 * becomes a `gap_evidence`.
 */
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
        // Unreadable or malformed query: the fact stays missing.
      }
    }
    return out;
  };
}

/**
 * The ports over `db`, with the caller's model. One cache per call by default; when a caller shares a cache
 * across `businessCIPorts` calls without passing `modelId`, each call gets its own bound identity so rebinding
 * the model never reuses verdicts from another model.
 */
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
