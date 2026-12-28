// Pre-gate sector Business CI: can only tighten gate (block/gap); non-sector channels skip it.
import type { GateCall } from "@vanr/engine/effects";
import { utilityModelFor } from "@vanr/engine/models/catalog";
import { businessCIPorts, evaluateBusinessCI } from "../ci/evaluator";
import { fromKnowledgeGap } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { log } from "../logger";
import { BusinessCIReviewCache, REVIEWER_MODEL } from "./reviewer";
import type { ToolContext } from "./tools";

const cache = new BusinessCIReviewCache();

const FACT_NAME = /^[a-z][a-z0-9_.]{0,63}$/;
const FACT_DEPTH = 4;

const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/** Finite numeric facts only; ignores dotted keys so flat keys can't shadow nested ones. */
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

const RESTRICTED_GAP = "A restricted official policy could not decide this action.";

export type CiGate = { kind: "pass" } | { kind: "blocked"; text: string } | { kind: "ask"; text: string };

async function reviewerModelId(ctx: ToolContext): Promise<string | null> {
  const provider = await ctx.deps.runtime.providerForWorkspace(ctx.workspaceId);
  if ("error" in provider) return null;
  return `${provider.kind}:${utilityModelFor(provider, REVIEWER_MODEL)}`;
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
        // Prompt quotes the action: keep review run scoped to this channel.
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
