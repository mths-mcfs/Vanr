// Business CI on an agent's call in a sector's channel (`channels.sector_id`): the sector's official policies, its
// precedents, its budget and the Bases it reads judge a write before the effect gate does. It only makes the gate
// stricter (P11): a blocked verdict refuses the call, a knowledge gap queues a `knowledge_gap` decision and turns
// the call into a person's approval, and an approved verdict leaves the gate to decide as always (a K3 still asks).
// A fact a rule needs and the call didn't carry (`gap_evidence`) first refuses the call with what to look up, once
// per tool and run (`MAX_EVIDENCE_RETRIES`); only a gap still open after that goes to a person.
// A conversation outside any sector runs no Business CI.
//
// The checks read as the agent and, when it acts for a person, as that person too (`actingFor`): a restricted
// policy shows only to whoever both may read. The model is the reviewer's, named in the cache key (`modelId`), so a
// workspace that changes provider never reuses another model's verdicts.
import type { GateCall } from "@vanr/engine/effects";
import { utilityModel } from "@vanr/engine/models/catalog";
import { businessCIPorts, evaluateBusinessCI } from "../ci/evaluator";
import { fromKnowledgeGap } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { log } from "../logger";
import { BusinessCIReviewCache, REVIEWER_MODEL } from "./reviewer";
import type { ToolContext } from "./tools";

/** Verdicts by policy hash, shared by every run of this server: a key names the model, the policies and the action. */
const cache = new BusinessCIReviewCache();

const FACT_NAME = /^[a-z][a-z0-9_.]{0,63}$/;
const FACT_DEPTH = 4;

const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * The call's own numbers, as the facts its policies' rules read: from the payload the approval's hash pins, nested
 * objects joined with `.`. Only finite numbers count; a numeric string stays a string, and its rule a gap. Keys
 * with dots are ignored so a flat key never overwrites a nested path.
 */
export function factsOf(input: unknown, prefix = "", depth = 1, out: Record<string, number> = {}) {
  if (!plain(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    if (!k || k.includes(".")) continue;
    const name = `${prefix}${k}`;
    if (typeof v === "number" && Number.isFinite(v) && FACT_NAME.test(name)) out[name] = v;
    else if (plain(v) && depth < FACT_DEPTH) factsOf(v, `${name}.`, depth + 1, out);
  }
  return out;
}

/** What the queue shows of a gap a restricted policy left: nothing from the policy or a model that read it. */
const RESTRICTED_GAP = "A restricted official policy could not decide this action.";

/** `blocked` refuses the call with `text`: a block, or the evidence the agent must look up before calling again. */
export type CiGate = { kind: "pass" } | { kind: "blocked"; text: string } | { kind: "ask"; text: string };

/** Evidence lookups a step or a tool gets per run before a missing fact goes to a person. */
export const MAX_EVIDENCE_RETRIES = 1;

const isFinding = (f: unknown): f is { outcome: unknown; ruleId: unknown; message: unknown } =>
  typeof f === "object" && f !== null;

/**
 * What a `gap_evidence` verdict misses that a lookup can find: the messages of rules whose fact was missing. A gap
 * with no rule (material past its cap, a restricted policy's generic line) has nothing to look up.
 */
export function missingEvidence(findings: readonly unknown[]): string[] {
  const out = findings.flatMap((f) =>
    isFinding(f) &&
    f.outcome === "gap_evidence" &&
    typeof f.ruleId === "string" &&
    typeof f.message === "string"
      ? [f.message]
      : [],
  );
  return [...new Set(out)];
}

/** Lookups taken per run (its risk tracker, one per run) and tool. */
const evidenceLookups = new WeakMap<object, Map<string, number>>();

/** Takes the run's next evidence lookup for `tool`: its number, or null once `MAX_EVIDENCE_RETRIES` are used. */
export function takeEvidenceLookup(run: object, tool: string): number | null {
  const used = evidenceLookups.get(run) ?? new Map<string, number>();
  evidenceLookups.set(run, used);
  const n = (used.get(tool) ?? 0) + 1;
  if (n > MAX_EVIDENCE_RETRIES) return null;
  used.set(tool, n);
  return n;
}

/** The refusal that tells the agent which facts to find and to call again with them in the input. */
export function evidenceDirective(tool: string, missing: readonly string[], lookup: number): string {
  return [
    `Not done yet: Business CI needs evidence before ${tool}: ${missing.join("; ")}.`,
    `Find these figures in the sector's Bases or official pages, then call ${tool} again with them in its input`,
    `(evidence lookup ${lookup} of ${MAX_EVIDENCE_RETRIES}; after that a person decides).`,
  ].join(" ");
}

/** The resolved model of the reviewer's calls, as `runtime.complete` will pick it (the workspace's provider). */
async function reviewerModelId(ctx: ToolContext): Promise<string | null> {
  const provider = await ctx.deps.runtime.providerForWorkspace(ctx.workspaceId);
  if ("error" in provider) return null;
  return `${provider.kind}:${utilityModel(provider.kind, REVIEWER_MODEL)}`;
}

export async function businessCiGate(ctx: ToolContext, call: GateCall): Promise<CiGate> {
  const sectorId = ctx.channel.sectorId;
  if (!sectorId) return { kind: "pass" };
  const { deps } = ctx;
  const ports = businessCIPorts(
    deps.db,
    async (m) => {
      const res = await deps.runtime.complete({
        agent: ctx.agent,
        initiatedBy: ctx.personId ?? null,
        system: m.system,
        prompt: m.prompt,
        what: m.what,
        source: "review",
        model: REVIEWER_MODEL,
        channelId: ctx.channel.id,
        // The prompt quotes the action: whoever doesn't read the channel doesn't see the review run.
        sourceChannelId: ctx.channel.id,
        sectorId: m.sectorId,
      });
      return res.ok ? { ok: true, text: res.text } : { ok: false, error: res.error };
    },
    { cache, modelId: await reviewerModelId(ctx) },
  );
  const evaluation = await evaluateBusinessCI(ports, {
    workspaceId: ctx.workspaceId,
    sectorId,
    run: ctx.risk,
    action: { ...call, facts: factsOf(call.input) },
    actor: { type: "agent", id: ctx.agent.id },
    actingFor: ctx.personId ?? null,
    at: deps.now(),
  });
  const { verdict } = evaluation;
  const why =
    evaluation.strongestObjection ?? (verdict.findings.map((f) => f.message).join("; ") || verdict.outcome);
  if (verdict.outcome === "approved") return { kind: "pass" };
  if (verdict.outcome === "blocked")
    return { kind: "blocked", text: `Not done: Business CI blocked ${call.tool}. ${why}`.trim() };
  // A missing fact the agent can find: it looks it up and calls again, a bounded number of times.
  if (verdict.outcome === "gap_evidence" && !evaluation.hasRestrictedPolicy) {
    const missing = missingEvidence(verdict.findings);
    const lookup = missing.length > 0 ? takeEvidenceLookup(ctx.risk, call.tool) : null;
    if (lookup !== null) return { kind: "blocked", text: evidenceDirective(call.tool, missing, lookup) };
  }
  // A gap: the official knowledge can't decide. A person decides this call, and the gap waits in the queue for
  // whoever writes the missing rule or fact.
  try {
    await enqueueDecision(
      deps.db,
      fromKnowledgeGap({
        workspaceId: ctx.workspaceId,
        sectorId,
        gap: verdict.outcome,
        question: `${call.preview.title || call.tool}: ${verdict.outcome === "gap_evidence" ? "a fact is missing" : "no policy decides this"}`,
        detail: evaluation.hasRestrictedPolicy ? RESTRICTED_GAP : why,
        channelId: ctx.channel.id,
        subjectKind: "agent_call",
        subjectId: `${ctx.runId}:${evaluation.policyHash.slice(0, 32)}`,
        createdBy: { type: "agent", id: ctx.agent.id },
      }),
    );
  } catch (err) {
    log.error("business_ci.gap_enqueue_failed", { runId: ctx.runId, err });
  }
  return { kind: "ask", text: why };
}
