import type {
  BrowserInterventionDecisionPayload,
  BrowserProfile,
  BrowserSessionLease,
  EffectClass,
  SectorPolicy,
} from "@vanr/contract";
import {
  actionAllowed,
  type BrowserDriver,
  type BrowserPolicy,
  sensitiveCategory,
  siteAccess,
} from "@vanr/core/browser-policy";
import { BROWSER_TASK_ACTIONS, type BrowserTaskAction } from "@vanr/core/process-spec";
import { BROWSER_HEADED_FEATURE, SECTOR_BROWSER_FEATURE } from "@vanr/core/runner-protocol";
import type { StepContext, StepResult } from "./motor-ports";

export { BROWSER_TASK_ACTIONS, type BrowserTaskAction };

export const DEFAULT_SECTOR_PROCESS_BROWSER_LEVEL = "strict" as const;

export type BrowserTaskRefusalCode =
  | "profile_missing"
  | "profile_wrong_sector"
  | "profile_inactive"
  | "runner_offline"
  | "runner_mismatch"
  | "missing_browser_feature"
  | "missing_headed_feature"
  | "invalid_url"
  | "scheme_blocked"
  | "private_network_blocked"
  | "site_not_allowed"
  | "read_only"
  | "no_slot"
  | "profile_busy"
  | "runner_error";

export interface BrowserTaskInput {
  ctx: StepContext;
  profileId: string;
  action: BrowserTaskAction;
  url: string;
  headed?: boolean;
  selector?: string;
  text?: string;
  key?: string;
  timeoutMs?: number;
  instructions?: string;
  submits?: boolean;
  irreversible?: boolean;
  requireApproval?: boolean;
  idempotencyKey: string;
  onBeforeAct?: () => Promise<void>;
  onBeforeSend?: () => Promise<void>;
}

export interface ApprovedBrowserTaskInput extends BrowserTaskInput {
  lease: BrowserSessionLease;
  profile: BrowserProfile;
  expectedFingerprint: string | null;
  allowSensitive?: boolean;
  approvedUrl?: string;
  approvedEffectClass?: EffectClass;
  onEscalatedEffect?: (
    effect: EffectClass,
    targetUrl: string,
    consequence: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
}

export type BrowserTaskOutcome =
  | {
      kind: "completed";
      result: StepResult & { risk: { readExternal: true; sources: string[] } };
      url: string;
      pageFingerprint: string | null;
    }
  | {
      kind: "intervention_required";
      payload: BrowserInterventionDecisionPayload;
      effectClass: EffectClass;
      dispatched?: boolean;
    }
  | {
      kind: "refused";
      code: BrowserTaskRefusalCode;
      message: string;
      dispatched?: boolean;
    };

export interface BrowserResumeVerificationInput {
  lease: BrowserSessionLease | null;
  payload: BrowserInterventionDecisionPayload;
  expectedSectorId: string;
  currentUrl: string | null;
  currentPageFingerprint: string | null;
  now?: number;
}

export type BrowserResumeVerificationResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "lease_missing"
        | "lease_mismatch"
        | "stale_generation"
        | "lease_inactive"
        | "lease_expired"
        | "page_changed";
      requireReapproval: boolean;
      message: string;
    };

export interface SectorBrowserPort {
  executeTask(input: BrowserTaskInput): Promise<BrowserTaskOutcome>;
  executeApprovedTask?(input: ApprovedBrowserTaskInput): Promise<BrowserTaskOutcome>;
  verifyResume(input: BrowserResumeVerificationInput): Promise<BrowserResumeVerificationResult>;
}

export interface BrowserTaskPreconditionsInput {
  sectorId: string;
  sectorPolicy?: SectorPolicy | null;
  profile: BrowserProfile | null;
  runner: { id: string; connected: boolean; features: readonly string[] } | null;
  action: BrowserTaskAction;
  url: string;
  headed?: boolean;
}

export type BrowserTaskPreconditionsResult =
  | {
      ok: true;
      policy: BrowserPolicy;
      effectClass: EffectClass;
      headed: boolean;
      normalizedUrl: string;
    }
  | {
      ok: false;
      outcome: "intervention_required";
      reason: "sensitive_site";
      category: string;
      effectClass: EffectClass;
      normalizedUrl: string;
      message: string;
    }
  | {
      ok: false;
      outcome: "refused";
      code: BrowserTaskRefusalCode;
      message: string;
    };

const READ_ONLY_ACTIONS = new Set<BrowserTaskAction>(["read", "screenshot", "scroll", "wait", "navigate"]);

function parseHttpUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: "invalid_url" | "scheme_blocked" } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "scheme_blocked" };
  }
  return { ok: true, url: parsed };
}

function refuse(
  code: BrowserTaskRefusalCode,
  message: string,
): { ok: false; outcome: "refused"; code: BrowserTaskRefusalCode; message: string } {
  return { ok: false, outcome: "refused", code, message };
}

function failResume(
  reason: Extract<BrowserResumeVerificationResult, { ok: false }>["reason"],
  message: string,
): Extract<BrowserResumeVerificationResult, { ok: false }> {
  return { ok: false, reason, requireReapproval: true, message };
}

export function resolveSectorProcessBrowserPolicy(
  sectorPolicy?: SectorPolicy | null,
  driver: BrowserDriver = "agent",
): BrowserPolicy {
  const configured = sectorPolicy?.browser;
  if (!configured) {
    return {
      driver,
      level: DEFAULT_SECTOR_PROCESS_BROWSER_LEVEL,
      sites: [],
      privateRanges: [],
    };
  }
  return {
    driver,
    level: configured.level,
    sites: configured.sites.map((rule) => ({ pattern: rule.pattern, access: rule.access })),
    privateRanges: [],
  };
}

export function classifyBrowserTaskEffect(input: {
  action: BrowserTaskAction;
  url: string;
  sensitive?: boolean;
  submits?: boolean;
  irreversible?: boolean;
}): EffectClass {
  const parsed = parseHttpUrl(input.url);
  const hostSensitive = parsed.ok ? sensitiveCategory(parsed.url.hostname) : null;
  if (
    input.sensitive === true ||
    hostSensitive !== null ||
    input.action === "upload" ||
    input.submits === true ||
    input.irreversible === true
  ) {
    return "K3";
  }
  return READ_ONLY_ACTIONS.has(input.action) ? "K0" : "K2";
}

export function validateBrowserTaskPreconditions(
  input: BrowserTaskPreconditionsInput,
): BrowserTaskPreconditionsResult {
  if (!input.profile) {
    return refuse("profile_missing", "Browser profile was not found");
  }
  if (input.profile.sectorId !== input.sectorId) {
    return refuse("profile_wrong_sector", "Browser profile does not belong to this sector");
  }
  if (input.profile.status !== "active") {
    return refuse("profile_inactive", `Browser profile is not active (${input.profile.status})`);
  }
  if (!input.runner?.connected) {
    return refuse("runner_offline", "Assigned runner is offline");
  }
  if (input.runner.id !== input.profile.runnerId) {
    return refuse("runner_mismatch", "Connected runner does not match the browser profile");
  }
  if (!input.runner.features.includes(SECTOR_BROWSER_FEATURE)) {
    return refuse("missing_browser_feature", `Runner lacks ${SECTOR_BROWSER_FEATURE}`);
  }
  const needsHeaded = input.headed === true || input.profile.headed;
  if (needsHeaded && !input.runner.features.includes(BROWSER_HEADED_FEATURE)) {
    return refuse("missing_headed_feature", `Runner lacks ${BROWSER_HEADED_FEATURE}`);
  }
  const parsed = parseHttpUrl(input.url);
  if (!parsed.ok) {
    return refuse(
      parsed.reason,
      parsed.reason === "invalid_url"
        ? "URL is not valid"
        : "Only http and https URLs are allowed for process browser steps",
    );
  }
  const normalizedUrl = parsed.url.toString();
  const policy = resolveSectorProcessBrowserPolicy(input.sectorPolicy, "agent");
  const site = siteAccess(policy, normalizedUrl);
  const verdict = actionAllowed(site, input.action === "navigate" ? "read" : input.action);
  if (!verdict.ok) {
    if (verdict.reason === "sensitive") {
      const category = verdict.category ?? "sensitive";
      return {
        ok: false,
        outcome: "intervention_required",
        reason: "sensitive_site",
        category,
        effectClass: "K3",
        normalizedUrl,
        message: `Sensitive site (${category}) requires human intervention`,
      };
    }
    switch (verdict.reason) {
      case "private_network":
        return refuse(
          "private_network_blocked",
          "Private network addresses are blocked for process browser steps",
        );
      case "scheme":
        return refuse("scheme_blocked", "Only http and https URLs are allowed for process browser steps");
      case "not_allowed":
        return refuse("site_not_allowed", "Site is not allowed by the sector browser policy");
      case "read_only":
        return refuse("read_only", "Site is read-only under the sector browser policy");
    }
  }
  return {
    ok: true,
    policy,
    effectClass: classifyBrowserTaskEffect({ action: input.action, url: normalizedUrl }),
    headed: needsHeaded,
    normalizedUrl,
  };
}

export function verifyBrowserResumeState(
  input: BrowserResumeVerificationInput,
): BrowserResumeVerificationResult {
  const { lease, payload, expectedSectorId, currentUrl, currentPageFingerprint } = input;
  if (!lease) {
    return failResume("lease_missing", "Browser session lease is missing");
  }
  if (
    lease.id !== payload.leaseId ||
    lease.profileId !== payload.profileId ||
    lease.runnerId !== payload.runnerId ||
    lease.sectorId !== expectedSectorId ||
    lease.holderRunId !== payload.processRunId ||
    lease.pageFingerprint !== payload.pageFingerprint
  ) {
    return failResume("lease_mismatch", "Browser session lease does not match the intervention payload");
  }
  if (!Number.isInteger(lease.generation) || lease.generation !== payload.generation) {
    return failResume("stale_generation", "Browser session lease generation does not match");
  }
  if ((lease.state !== "active" && lease.state !== "waiting_human") || lease.releasedAt !== null) {
    return failResume("lease_inactive", `Browser session lease is not active (${lease.state})`);
  }
  const expiresAtMs = Date.parse(lease.expiresAt);
  const nowMs = input.now ?? Date.now();
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs) || nowMs >= expiresAtMs) {
    return failResume("lease_expired", "Browser session lease has expired");
  }
  if (lease.state === "waiting_human") {
    const humanWaitMs = lease.humanWaitUntil === null ? Number.NaN : Date.parse(lease.humanWaitUntil);
    if (!Number.isFinite(humanWaitMs) || nowMs >= humanWaitMs) {
      return failResume("lease_expired", "Browser session human wait deadline has expired");
    }
  }
  if (payload.pageFingerprint !== null) {
    if (
      currentPageFingerprint === null ||
      currentPageFingerprint.length === 0 ||
      currentPageFingerprint !== payload.pageFingerprint
    ) {
      return failResume("page_changed", "Browser page fingerprint changed since intervention");
    }
  }
  if (payload.url !== null) {
    const expected = parseHttpUrl(payload.url);
    const current = currentUrl === null ? null : parseHttpUrl(currentUrl);
    if (
      !expected.ok ||
      !current?.ok ||
      expected.url.origin === "null" ||
      current.url.origin !== expected.url.origin
    ) {
      return failResume("page_changed", "Browser page origin changed since intervention");
    }
  }
  return { ok: true };
}
