import type { ActorRef, BlockedReason } from "@vanr/contract";

export type PropValue =
  | string
  | number
  | boolean
  | string[]
  | { start: string; end?: string }
  | ActorRef
  | ActorRef[]
  | null;

/** Stored values by property id. A property without a value is absent, not `null`. */
export type Props = Record<string, PropValue>;

export interface CredentialRef {
  kind: "connection" | "mailbox" | "database" | "environment_plan";
  id: string;
  owner: "agent" | "workspace" | "requester";
  label: string;
}

export interface BlockedLoad {
  url: string;
  reason: BlockedReason;
  detail?: string;
  /** Blocked between the previous response and this action (timer or background request), not by it. */
  before?: boolean;
}
