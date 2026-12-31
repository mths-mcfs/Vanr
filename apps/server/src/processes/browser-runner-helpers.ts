import type { AcquireBrowserSessionLeaseResult } from "../runners/browser-profiles";
import { RunnerCallError } from "../runners/hub";
import type { SectorScopeRefusal } from "../runners/sector-scope";
import type { BrowserTaskOutcome, BrowserTaskRefusalCode } from "./browser-step";

export type Refused = Extract<BrowserTaskOutcome, { kind: "refused" }>;

export const AUTH_MESSAGES: Record<SectorScopeRefusal, string> = {
  not_found: "Sector was not found",
  archived: "Sector is archived",
  paused: "Sector is paused",
  no_runner_grant: "Runner is not granted to this sector",
  runner_gone: "Assigned runner is no longer available",
  no_folder_grant: "Runner folder is not granted to this sector",
  too_many_grants: "Sector has too many runner grants",
};

export const refused = (code: BrowserTaskRefusalCode, message: string): Refused => ({
  kind: "refused",
  code,
  message,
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

export function readableUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

export const validFingerprint = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;
