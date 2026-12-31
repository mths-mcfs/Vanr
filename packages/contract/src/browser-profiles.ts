import type { EffectClass } from "./approvals.ts";

export type BrowserProfileStatus = "active" | "archived" | "disabled";

export type BrowserSessionLeaseState = "active" | "expired" | "released" | "waiting_human";

export type BrowserInterventionKind = "captcha" | "confirm" | "intervention" | "login" | "other";

export interface BrowserProfile {
  id: string;
  createdAt: string;
  createdBy: string | null;
  headed: boolean;
  label: string;
  lastUsedAt: string | null;
  portalDomains: string[];
  profileKey: string;
  runnerId: string;
  sectorId: string;
  status: BrowserProfileStatus;
  updatedAt: string;
}

export interface BrowserSessionLease {
  id: string;
  acquiredAt: string;
  expiresAt: string;
  generation: number;
  headed: boolean;
  holderRunId: string | null;
  humanWaitUntil: string | null;
  pageFingerprint: string | null;
  profileId: string;
  releasedAt: string | null;
  runnerId: string;
  sectorId: string;
  state: BrowserSessionLeaseState;
}

export interface BrowserInterventionDecisionPayload {
  actionLabel?: string | null;
  effectClass?: EffectClass | null;
  generation: number;
  instructions: string;
  interventionId: string;
  kind: BrowserInterventionKind;
  leaseId: string;
  pageFingerprint: string | null;
  processRunId: string | null;
  profileId: string;
  runnerId: string;
  stepId: string | null;
  url: string | null;
}
