import type { EffectClass, InjectionSignal } from "@vanr/contract";
import { type AimedAction, sensitiveCategory } from "@vanr/core/browser-policy";
import { type GateCall, RiskTracker } from "@vanr/core/effects";
import { pageSignals } from "@vanr/core/injection";
import type { BrowserActResult } from "@vanr/core/runner-protocol";
import type { AcquireBrowserSessionLeaseResult } from "../runners/browser-profiles";
import { RunnerCallError } from "../runners/hub";
import type { SectorScopeRefusal } from "../runners/sector-scope";
import type {
  BrowserTaskAction,
  BrowserTaskInput,
  BrowserTaskOutcome,
  BrowserTaskRefusalCode,
} from "./browser-step";

export type Refused = Extract<BrowserTaskOutcome, { kind: "refused" }>;
export type InspectAction = AimedAction | "fill";
export type PageResult = BrowserActResult & { fingerprint?: unknown; pageFingerprint?: unknown };

export const AUTH_MESSAGES: Record<SectorScopeRefusal, string> = {
  not_found: "Sector was not found",
  archived: "Sector is archived",
  paused: "Sector is paused",
  no_runner_grant: "Runner is not granted to this sector",
  runner_gone: "Assigned runner is no longer available",
  no_folder_grant: "Runner folder is not granted to this sector",
  too_many_grants: "Sector has too many runner grants",
};

const DISAMBIGUATE_DISPATCH: ReadonlySet<BrowserTaskRefusalCode> = new Set([
  "runner_offline",
  "no_slot",
  "profile_busy",
]);

export const refused = (code: BrowserTaskRefusalCode, message: string, dispatched?: boolean): Refused => ({
  kind: "refused",
  code,
  message,
  ...(dispatched && DISAMBIGUATE_DISPATCH.has(code) ? { dispatched: true } : {}),
});

export const SITE_REFUSALS = {
  private_network: refused("private_network_blocked", "Private network addresses are blocked"),
  scheme: refused("scheme_blocked", "Only http and https URLs are allowed"),
  not_allowed: refused("site_not_allowed", "Site is not allowed by the sector browser policy"),
  read_only: refused("read_only", "Site is read-only under the sector browser policy"),
};

export function acquireRefusal(result: Extract<AcquireBrowserSessionLeaseResult, { ok: false }>): Refused {
  switch (result.reason) {
    case "no_slot":
      return refused(
        "no_slot",
        `Browser concurrency limit reached (${result.activeCount}/${result.maxConcurrentBrowsers})`,
      );
    case "profile_busy":
      return refused("profile_busy", "Browser profile is in use by another session");
    case "profile_not_found":
      return refused("profile_missing", "Browser profile was not found");
    case "profile_inactive":
      return refused("profile_inactive", `Browser profile is not active (${result.status})`);
    case "runner_unavailable":
      return refused("runner_offline", "Assigned runner is unavailable");
    case "sector_unavailable":
      return refused("runner_error", "Sector is unavailable");
    case "no_runner_grant":
      return refused("runner_error", AUTH_MESSAGES.no_runner_grant);
  }
}

export function mapRunnerError(err: unknown): BrowserTaskRefusalCode {
  if (!(err instanceof RunnerCallError)) return "runner_error";
  switch (err.code) {
    case "offline":
      return "runner_offline";
    case "no_slot":
      return "no_slot";
    case "not_allowed":
      return "site_not_allowed";
    case "unsupported":
      return "missing_browser_feature";
    default:
      return "runner_error";
  }
}

export function httpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function sameHttpOrigin(a: string, b: string): boolean {
  const parsedA = httpUrl(a);
  const parsedB = httpUrl(b);
  return (
    parsedA !== null && parsedB !== null && parsedA.origin !== "null" && parsedA.origin === parsedB.origin
  );
}

export function readableUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

export const validFingerprint = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

export function isAimed(action: BrowserTaskAction): action is AimedAction {
  switch (action) {
    case "click":
    case "press":
    case "upload":
    case "check":
    case "select":
      return true;
    default:
      return false;
  }
}

export const inspectActionOf = (action: BrowserTaskAction): InspectAction =>
  isAimed(action) || action === "fill" ? action : "click";

export function consequenceDetailOf(input: BrowserTaskInput): string | undefined {
  if (input.action === "press") return input.key;
  return input.action === "select" ? input.text : undefined;
}

export function sensitiveHit(res: PageResult): string | null {
  const landed = httpUrl(res.url);
  const category = landed ? sensitiveCategory(landed.hostname) : null;
  if (category) return category;
  const hit = res.blocked?.find((load) => load.reason === "sensitive" && !load.before);
  return hit ? (hit.detail ?? "sensitive") : null;
}

export const fingerprintOf = (res: PageResult): string | null =>
  validFingerprint(res.fingerprint) ?? validFingerprint(res.pageFingerprint);

export const signalsOf = (res: PageResult): InjectionSignal[] =>
  pageSignals(
    readableUrl(res.url),
    res.title,
    res.text,
    ...(res.dialogs ?? []).map((dialog) => dialog.message),
    ...(res.tabs ?? []).flatMap((tab) => [tab.title, readableUrl(tab.url)]),
  );

export function actionDetails(input: BrowserTaskInput, url: string): Record<string, unknown> {
  return {
    action: input.action,
    url,
    ...(input.selector ? { selector: input.selector } : {}),
    ...(input.text ? { text: input.text } : {}),
    ...(input.key ? { key: input.key } : {}),
  };
}

export const describeAction = (input: BrowserTaskInput, url: string) =>
  Object.entries(actionDetails(input, url))
    .map(([name, value]) => `${name}: ${String(value)}`)
    .join("\n");

export function riskOf(ctx: BrowserTaskInput["ctx"]): RiskTracker {
  const tracker = new RiskTracker(ctx.risk.reasons);
  for (const flag of ctx.risk.flags) {
    if (!tracker.flags.has(flag)) tracker.raise({ flag, source: "process.risk" });
  }
  if (ctx.untrusted) tracker.raise({ flag: "A", source: "process.untrusted" });
  return tracker;
}

export function gateCallOf(input: BrowserTaskInput, url: string, effect: EffectClass): GateCall {
  const target = new URL(url).origin;
  return {
    tool: `browser.${input.action}`,
    effect,
    destination: { kind: "external", allowed: true, target },
    input: {
      ...actionDetails(input, url),
      profileId: input.profileId,
      ...(input.submits ? { submits: true } : {}),
      ...(input.irreversible ? { irreversible: true } : {}),
    },
    preview: { title: `Browser ${input.action} on ${target}`, body: describeAction(input, url) },
    ...(input.requireApproval ? { policy: "ask" as const } : {}),
  };
}
