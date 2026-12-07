// Business CI on an agent's call in a sector's channel (`channels.sector_id`): the sector's official policies, its
// precedents, its budget and the Bases it reads judge a write before the effect gate does. It only makes the gate
// stricter (P11): a blocked verdict refuses the call, a knowledge gap queues a `knowledge_gap` decision and turns
// the call into a person's approval, and an approved verdict leaves the gate to decide as always (a K3 still asks).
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

export type CiGate = { kind: "pass" } | { kind: "blocked"; text: string } | { kind: "ask"; text: string };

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
    action: call,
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
        detail: why,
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
