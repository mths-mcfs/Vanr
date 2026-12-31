export type ContentTrust = "trusted" | "untrusted";

export const CONTENT_TRUST_LEVELS = ["trusted", "untrusted"] as const satisfies readonly ContentTrust[];

export type TrustOriginKind = "desk" | "email" | "external" | "plugin" | "process" | "web" | "webhook";

export const TRUST_ORIGIN_KINDS = [
  "desk",
  "email",
  "external",
  "plugin",
  "process",
  "web",
  "webhook",
] as const satisfies readonly TrustOriginKind[];

export interface TrustPromotion {
  note?: string | null;
  promotedAt: string;
  promotedByUserId: string;
}

export interface TrustProvenance {
  markedAt?: string | null;
  originKind?: TrustOriginKind | null;
  originRef?: string | null;
  promotion?: TrustPromotion | null;
  reason?: string | null;
  trust: ContentTrust;
}
