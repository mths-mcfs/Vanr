// Business CI evaluator: checks one proposed action against the workspace's official policies in three stages,
// each run only while the stages before it left the action approved.
//
//   1. Deterministic, no model: the sectors exist in the workspace, the owning sector is neither paused nor out of
//      budget, the live Base figures the action names, then `evaluateDeterministicPolicies` (the effect gate plus
//      each policy's `policy_spec_json` rules).
//   2. The blind semantic reviewer (`runtime/reviewer.ts`), cached by a hash of everything it reads.
//   3. A headless verification between the sectors involved (`debates.ts`), for a K2 or K3 action or one that
//      touches more than one sector.
//
// A verdict only gets worse from one stage to the next (`combineVerdicts`), and no stage touches the effect
// gate's decision: a K3 action or a rule-of-two "ask" keeps its `authorization` even when all three approve.
//
// What it reads stays in the workspace: official policy pages (the workspace's, the owning sector's and the
// affected sectors'), Bases the involved sectors own or were granted, and the owning sector's precedents.
import type {
  ActorRef,
  BusinessCiStage,
  BusinessCiVerdict,
  PrecedentPort,
  SectorBudgetPort,
} from "@vanr/contract";
import {
  type BusinessCIAction,
  type BusinessCIVerdict,
  combineVerdicts,
  evaluateDeterministicPolicies,
  runsWithoutPerson,
  type SemanticVerdict,
} from "@vanr/engine/business-ci";
import { type Db, schema } from "@vanr/engine/db";
import { canonicalJson, type RunRisk } from "@vanr/engine/effects";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { precedentPort } from "../agent-memory";
import { tableIn } from "../bases/core";
import { aggregateRows } from "../bases/query";
import {
  type HeadlessVerificationInput,
  type HeadlessVerificationResult,
  runHeadlessVerificationDebate,
} from "../debates";
import {
  type BusinessCIModelAnswer,
  BusinessCIReviewCache,
  businessCIReviewKey,
  type ReviewPolicy,
  runBusinessCISemanticReview,
} from "../runtime/reviewer";
import { sectorBudget } from "../sectors";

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

export interface BusinessCIPorts {
  /** The ids among `sectorIds` that are sectors of the workspace. */
  sectorsIn(input: { workspaceId: string; sectorIds: readonly string[] }): Promise<Set<string>>;
  /** Official policy pages of the workspace and of these sectors. */
  policies(input: { workspaceId: string; sectorIds: readonly string[] }): Promise<ReviewPolicy[]>;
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
  /** Who the check runs for: Base filters on "me" read it. */
  actor: ActorRef;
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
        ...(p.body ? [`Content: ${p.body}`] : []),
        ...(p.diff ? [`Change: ${p.diff}`] : []),
        `Payload: ${json(action.input)}`,
      ].join("\n"),
    },
  ];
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
  const { workspaceId, action, at } = input;
  const involved = unique([input.sectorId, ...(input.affectedSectorIds ?? [])]);
  const known = await ports.sectorsIn({ workspaceId, sectorIds: involved });
  const policies = await ports.policies({ workspaceId, sectorIds: involved.filter((id) => known.has(id)) });
  const shown = policies.map((p) => ({ id: p.id, spec: p.spec }));
  const hashOf = (precedents: Parameters<typeof businessCIReviewKey>[0]["precedents"], baseFacts = {}) =>
    businessCIReviewKey({ workspaceId, policies, precedents, baseFacts, action });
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
  });

  // ---- Stage 1: deterministic ----
  const missing = involved.find((id) => !known.has(id));
  if (missing) {
    const verdict = evaluateDeterministicPolicies({ run: input.run, action, policies: shown });
    return result(refused(verdict, `Sector ${missing} is not in this workspace`), "deterministic", {
      policyHash: hashOf([]),
    });
  }
  const budget = await ports.budget.check({
    workspaceId,
    sectorId: input.sectorId,
    estimateUsd: input.estimateUsd ?? BUSINESS_CI_ESTIMATE_USD,
    at,
  });
  if (!budget.ok) {
    const verdict = evaluateDeterministicPolicies({ run: input.run, action, policies: shown });
    const why =
      budget.reason === "paused" ? "The sector is paused" : "The sector has no budget left this month";
    return result(refused(verdict, why), "deterministic", { policyHash: hashOf([]) });
  }
  const baseFacts = input.baseQueries?.length
    ? await ports.baseFacts({
        workspaceId,
        sectorIds: involved,
        actor: input.actor,
        at,
        queries: input.baseQueries,
      })
    : {};
  const deterministic = evaluateDeterministicPolicies({ run: input.run, action, policies: shown, baseFacts });
  if (deterministic.outcome !== "approved")
    return result(deterministic, "deterministic", { policyHash: hashOf([], baseFacts) });

  // ---- Stage 2: blind semantic review ----
  const precedents = await ports.precedents.find({
    workspaceId,
    sectorId: input.sectorId,
    processId: input.processId ?? null,
    query: input.precedentQuery ?? `${action.tool} ${action.preview.title}`,
    at,
    limit: BUSINESS_CI_PRECEDENTS,
  });
  const review = await runBusinessCISemanticReview({
    workspaceId,
    policies,
    precedents,
    baseFacts,
    action,
    cache: ports.cache,
    now: at.getTime(),
    ask: (call) => ports.model({ ...call, stage: "semantic", sectorId: input.sectorId, agentId: null }),
  });
  const semantic = combineVerdicts(deterministic, review.verdict);
  const reviewed = { policyHash: review.key, cached: review.cached, modelCalls: review.modelCalls };
  if (semantic.outcome !== "approved" || !needsVerification(action, involved.length))
    return result(semantic, "semantic", {
      ...reviewed,
      strongestObjection: semantic.outcome === "approved" ? null : review.verdict.reason,
    });

  // ---- Stage 3: headless verification between the sectors ----
  const verification = await ports.verify({
    workspaceId,
    seats: involved.map((sectorId) => ({ sectorId, agentId: input.speakers?.[sectorId] ?? null })),
    material: verificationMaterial(policies, precedents, baseFacts, action),
    policyIds: policies.map((p) => p.id),
    at,
    estimateUsd: input.estimateUsd ?? BUSINESS_CI_ESTIMATE_USD,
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
  const debated: SemanticVerdict = {
    outcome: verification.outcome,
    reason: verification.strongestObjection ?? verification.synthesis,
    citations: [],
    malformed: false,
  };
  return result(combineVerdicts(semantic, debated), "debate", {
    ...reviewed,
    modelCalls: review.modelCalls + verification.modelCalls,
    strongestObjection: verification.strongestObjection,
    verification,
  });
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
 * page, one in the trash, another sector's or another workspace's.
 */
export function officialPolicies(db: Db): BusinessCIPorts["policies"] {
  return async ({ workspaceId, sectorIds }) => {
    const scope = sectorIds.length
      ? or(isNull(knowledgePages.sectorId), inArray(knowledgePages.sectorId, [...sectorIds]))
      : isNull(knowledgePages.sectorId);
    const rows = await db
      .select({
        id: knowledgePages.id,
        sectorId: knowledgePages.sectorId,
        title: knowledgePages.title,
        body: knowledgePages.body,
        spec: knowledgePages.policySpec,
      })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, workspaceId),
          eq(knowledgePages.docKind, "policy"),
          eq(knowledgePages.docStatus, "official"),
          isNull(knowledgePages.deletedAt),
          scope,
        ),
      )
      .orderBy(asc(knowledgePages.id));
    return rows.map((r) => ({ ...r, spec: r.spec ?? null }));
  };
}

/**
 * Whether the involved sectors may read the Base: one of the workspace whose page (when it sits in one) the whole
 * workspace reads, owned by the workspace or by one of them, or granted to one of them and not revoked.
 */
async function baseReadable(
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

/**
 * Live Base figures: each query's aggregate, read only from a Base the sectors may read (`baseReadable`). A query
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

/** The ports over `db`, with the caller's model. One cache per call of this: keep the ports to keep the cache. */
export function businessCIPorts(
  db: Db,
  model: BusinessCIPorts["model"],
  opts: { cache?: BusinessCIReviewCache } = {},
): BusinessCIPorts {
  return {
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
