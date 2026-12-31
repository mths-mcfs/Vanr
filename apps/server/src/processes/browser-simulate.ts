import { type GateCall, type GateDecision, gate, type RiskTracker } from "@vanr/core/effects";
import {
  type BindingScope,
  type ProcessSpec,
  type ProcessStep,
  type ResolvedBrowserTaskConfig,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { classifyBrowserTaskEffect } from "./browser-step";
import { appliesToTool, inputSummary, policyVerdict, type ScopedPolicy, type WouldDo } from "./simulate";

export function parseHttpUrl(rawUrl: string): URL {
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

export function buildBrowserGateCall(
  stepTitle: string,
  resolved: ResolvedBrowserTaskConfig,
  normalizedUrl: string,
): GateCall {
  const parsed = parseHttpUrl(normalizedUrl);
  const effect = classifyBrowserTaskEffect({
    action: resolved.action,
    url: parsed.toString(),
    submits: resolved.submits,
    irreversible: resolved.irreversible,
  });
  const tool = `browser.${resolved.action}`;
  const callInput: Record<string, unknown> = {
    profileId: resolved.profileId,
    action: resolved.action,
    url: parsed.toString(),
    ...(resolved.headed !== undefined ? { headed: resolved.headed } : {}),
    ...(resolved.selector !== undefined ? { selector: resolved.selector } : {}),
    ...(resolved.text !== undefined ? { text: resolved.text } : {}),
    ...(resolved.key !== undefined ? { key: resolved.key } : {}),
    ...(resolved.timeoutMs !== undefined ? { timeoutMs: resolved.timeoutMs } : {}),
    ...(resolved.instructions !== undefined ? { instructions: resolved.instructions } : {}),
    ...(resolved.submits ? { submits: true } : {}),
    ...(resolved.irreversible ? { irreversible: true } : {}),
  };
  return {
    tool,
    effect,
    destination: { kind: "external", allowed: true, target: parsed.origin },
    input: callInput,
    preview: {
      title: stepTitle,
      body: `Tool: ${tool}\nDestination: ${parsed.origin}\nInput: ${inputSummary(callInput)}`,
    },
  };
}

export type BrowserToolPolicyOutcome =
  | { kind: "allow" }
  | { kind: "ask" }
  | { kind: "blocked"; message: string };

export function evaluateBrowserToolPolicies(
  call: GateCall,
  ctx: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  toolPolicies: readonly ScopedPolicy[],
  risk: RiskTracker,
  opts: { dry?: boolean } = {},
): BrowserToolPolicyOutcome {
  const scoped = toolPolicies.filter((p) => appliesToTool(p, call.tool));
  if (scoped.length === 0) return { kind: "allow" };
  if (opts.dry) {
    let ask = scoped.some((p) => p.restricted);
    const visible = scoped.filter((p) => !p.restricted);
    if (visible.length > 0) {
      const verdict = policyVerdict({ calls: [call], ctx, policies: visible, risk });
      if (verdict.outcome === "blocked") {
        return {
          kind: "blocked",
          message: `A policy blocks ${call.tool}: ${verdict.findings.map((f) => f.message).join("; ")}`,
        };
      }
      if (verdict.outcome !== "approved") ask = true;
    }
    return ask ? { kind: "ask" } : { kind: "allow" };
  }
  const verdict = policyVerdict({ calls: [call], ctx, policies: scoped, risk });
  if (verdict.outcome === "blocked") {
    return {
      kind: "blocked",
      message: `A policy blocks ${call.tool}: ${verdict.findings.map((f) => f.message).join("; ")}`.slice(
        0,
        1_000,
      ),
    };
  }
  return verdict.outcome === "approved" ? { kind: "allow" } : { kind: "ask" };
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
  let call = buildBrowserGateCall(step.title, resolved, normalizedUrl);
  const policyRes = evaluateBrowserToolPolicies(call, ctx, toolPolicies, risk, { dry: true });
  if (policyRes.kind === "blocked") throw new Error(policyRes.message);
  if (policyRes.kind === "ask") call = { ...call, policy: "ask" };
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
    profileId: resolved.profileId,
    action: resolved.action,
    url: normalizedUrl,
    ...(resolved.headed !== undefined ? { headed: resolved.headed } : {}),
    ...(resolved.selector !== undefined ? { selector: resolved.selector } : {}),
    readExternal: true,
    preview: call.preview,
  };
}
