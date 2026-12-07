// Sectors: the parts of a workspace that own budgets, grants, local policies and processes.

export type SectorStatus = "active" | "paused";

export type SectorMemberRole = "lead" | "member";

/** What a sector may be granted: a connector, a credential, a base, a mailbox, a runner or one of its folders, an agent. */
export type SectorGrantKind =
  | "agent"
  | "connection"
  | "credential"
  | "database"
  | "mail_connection"
  | "runner"
  | "runner_folder";

export type SectorGrantMode = "read" | "use" | "write";

/** The sector's local rules. */
export interface SectorPolicy {
  /** Every runner execution of the sector runs sandboxed. */
  requireSandbox?: boolean;
  /** Secrets the sector's runner executions may read; missing means none. */
  secretAllowlist?: string[];
}

export interface Sector {
  id: string;
  archivedAt: string | null;
  /** Monthly cap on the sector's model spend; null = none. */
  budgetPerMonthUsd: number | null;
  createdAt: string;
  description: string;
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
  resourceId: string;
  resourceKind: SectorGrantKind;
  revokedAt: string | null;
  sectorId: string;
}

export interface SectorInput {
  budgetPerMonthUsd?: number | null;
  description?: string;
  name: string;
  policy?: SectorPolicy;
  slug?: string;
}

export interface SectorPatch {
  budgetPerMonthUsd?: number | null;
  description?: string;
  name?: string;
  policy?: SectorPolicy;
}
