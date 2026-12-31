import { type GateCall, type GateDecision, gate, type RiskTracker } from "@vanr/core/effects";
import {
  type BindingScope,
  type ProcessSpec,
  type ProcessStep,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { classifyBrowserTaskEffect } from "./browser-step";
import { appliesToTool, inputSummary, policyVerdict, type ScopedPolicy, type WouldDo } from "./simulate";

function parseHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("URL is not valid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed for process browser steps");
  }
  return parsed;
}

export function raiseBrowserTaskRisk(
  risk: RiskTracker,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  call?: GateCall,
) {
  risk.raise({ flag: "A", source: `browser_task ${step.id}` });
  const effect =
    call?.effect ??
    classifyBrowserTaskEffect({
      action: step.config.action,
      url: typeof step.config.url === "string" ? step.config.url : "https://placeholder.invalid",
      submits: step.config.submits,
      irreversible: step.config.irreversible,
    });
  if (effect !== "K0") risk.raise({ flag: "C", source: call?.tool ?? `browser.${step.config.action}` });
}

export function simulateBrowserTask(
  spec: Pick<ProcessSpec, "version">,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  ctx: BindingScope,
  risk: RiskTracker,
  toolPolicies: readonly ScopedPolicy[],
  wouldDo: WouldDo[],
): Record<string, unknown> {
  const resolved = resolveBrowserTaskConfig(step.config, ctx, specUsesBindings(spec));
  const parsed = parseHttpUrl(resolved.url);
  const normalizedUrl = parsed.toString();
  const effect = classifyBrowserTaskEffect({
    action: resolved.action,
    url: normalizedUrl,
    submits: resolved.submits,
    irreversible: resolved.irreversible,
  });
  const tool = `browser.${resolved.action}`;
  const callInput: Record<string, unknown> = {
    profileId: resolved.profileId,
    action: resolved.action,
    url: normalizedUrl,
    ...(resolved.headed !== undefined ? { headed: resolved.headed } : {}),
    ...(resolved.selector !== undefined ? { selector: resolved.selector } : {}),
    ...(resolved.text !== undefined ? { text: resolved.text } : {}),
    ...(resolved.key !== undefined ? { key: resolved.key } : {}),
    ...(resolved.timeoutMs !== undefined ? { timeoutMs: resolved.timeoutMs } : {}),
    ...(resolved.instructions !== undefined ? { instructions: resolved.instructions } : {}),
    ...(resolved.submits ? { submits: true } : {}),
    ...(resolved.irreversible ? { irreversible: true } : {}),
  };
  let call: GateCall = {
    tool,
    effect,
    destination: { kind: "external", allowed: true, target: parsed.origin },
    input: callInput,
    preview: {
      title: step.title,
      body: `Tool: ${tool}\nDestination: ${parsed.origin}\nInput: ${inputSummary(callInput)}`,
    },
  };
  const scoped = toolPolicies.filter((p) => appliesToTool(p, call.tool));
  let ask = scoped.some((p) => p.restricted);
  const visible = scoped.filter((p) => !p.restricted);
  if (visible.length > 0) {
    const verdict = policyVerdict({ calls: [call], ctx, policies: visible, risk });
    if (verdict.outcome === "blocked") {
      throw new Error(`A policy blocks ${call.tool}: ${verdict.findings.map((f) => f.message).join("; ")}`);
    }
    if (verdict.outcome !== "approved") ask = true;
  }
  if (ask) call = { ...call, policy: "ask" };
  const decision: GateDecision = gate(risk, call);
  wouldDo.push({ tool: call.tool, title: step.title, effect: call.effect, decision: decision.kind });
  if (decision.kind === "deny") {
    throw new Error(`The effect gate denies ${call.tool}: ${decision.reason}`);
  }
  risk.raise({ flag: "A", source: `browser_task ${step.id}` });
  if (call.effect !== "K0") risk.raise({ flag: "C", source: call.tool });
  return {
    simulated: true,
    decision: decision.kind,
    effect: call.effect,
    outcome: "done",
    profileId: resolved.profileId,
    action: resolved.action,
    url: normalizedUrl,
    ...(resolved.headed !== undefined ? { headed: resolved.headed } : {}),
    ...(resolved.selector !== undefined ? { selector: resolved.selector } : {}),
    readExternal: true,
    preview: call.preview,
  };
}
