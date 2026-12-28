// Sectors: the parts of a workspace that own budgets, grants, local policies and processes.

import type { BrowserLevel, SiteRule } from "./browser.ts";
import type { CommandApprovalMode, CommandRule } from "./runners.ts";

export type SectorStatus = "active" | "paused";

export type SectorMemberRole = "lead" | "member";

/**
 * What a sector may be granted: a connector, a credential, a base, an external data source, a mailbox, a runner or
 * one of its folders.
 */
export type SectorGrantKind =
  | "connection"
  | "credential"
  | "data_source"
  | "database"
  | "mail_connection"
  | "plugin"
  | "runner"
  | "runner_folder";

export type SectorGrantMode = "read" | "use" | "write";

/** Which sites the sector's browser executions may read or act on. */
export interface SectorBrowserPolicy {
  /** Outside the list: strict blocks, balanced allows reading, free allows acting. */
  level: BrowserLevel;
  sites: SiteRule[];
}

/** When the sector's runner commands and file writes wait for a person. */
export interface SectorCommandPolicy {
  mode: CommandApprovalMode;
  rules: CommandRule[];
}

/** The sector's local rules. */
export interface SectorPolicy {
  /** Browser rules of the sector's runner executions; missing means the runner's defaults. */
  browser?: SectorBrowserPolicy;
  /** Command approval of the sector's runner executions; missing means the runner's defaults. */
  commands?: SectorCommandPolicy;
  /** Every runner execution of the sector runs sandboxed. */
  requireSandbox?: boolean;
  /** Secrets the sector's runner executions may read; missing means none. */
  secretAllowlist?: string[];
}

/**
 * How the sector's own model calls run: model, effort, token cap, concurrency limit, and the credential and runner
 * they use (each one must be granted to the sector). Missing fields fall back to the workspace's defaults.
 */
export interface SectorExecutionProfile {
  credentialId?: string | null;
  effort?: "high" | "low" | "medium";
  fastModel?: string;
  /** Maximum active steps or subagents this sector runs concurrently (1..50; null clears back to default). */
  maxConcurrency?: number | null;
  maxTokens?: number;
  model?: string;
  runnerId?: string | null;
}

export interface Sector {
  id: string;
  archivedAt: string | null;
  /** Monthly cap on the sector's model spend; null = none. */
  budgetPerMonthUsd: number | null;
  createdAt: string;
  description: string;
  executionProfile: SectorExecutionProfile;
  name: string;
  pausedAt: string | null;
  pausedReason: string | null;
  policy: SectorPolicy;
  slug: string;
  status: SectorStatus;
  updatedAt: string;
}

export interface SectorMember {
  createdAt: string;
  role: SectorMemberRole;
  sectorId: string;
  userId: string;
}

export interface SectorGrant {
  id: string;
  createdAt: string;
  createdBy: string | null;
  mode: SectorGrantMode;
  /** Limits on how the sector uses the resource (quotas, allowed operations). */
  policy?: Record<string, unknown>;
  resourceId: string;
  resourceKind: SectorGrantKind;
  revokedAt: string | null;
  sectorId: string;
}

export interface SectorInput {
  budgetPerMonthUsd?: number | null;
  description?: string;
  executionProfile?: SectorExecutionProfile;
  name: string;
  policy?: SectorPolicy;
  slug?: string;
}

export interface SectorPatch {
  budgetPerMonthUsd?: number | null;
  description?: string;
  executionProfile?: SectorExecutionProfile;
  name?: string;
  policy?: SectorPolicy;
}
