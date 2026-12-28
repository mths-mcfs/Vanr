// Customer text enters only inside the tagged transcript, never the system prompt.
import type { Usage } from "@vanr/engine/models/types";

export interface DeskInbound {
  id: string;
  text: string;
  at: Date;
}

export interface DeskHistoryEntry {
  from: "customer" | "support";
  text: string;
}

export const FUNNEL_STAGES = ["greeting", "discovery", "offer", "scheduling", "closing", "handoff"] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

export const HANDOFF_REASONS = ["out_of_scope", "knowledge_gap", "customer_request", "sensitive"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export type RuntimeHandoffReason = "budget" | "max_steps" | "refusal" | "empty_reply";

export type DeskTurnOutcome =
  | { kind: "replied"; text: string }
  | { kind: "handoff"; reason: HandoffReason | RuntimeHandoffReason; summary: string; text: string | null }
  | { kind: "gap"; question: string; summary: string; text: string | null }
  | {
      kind: "triggered_process";
      process: string;
      summary: string;
      fields: Record<string, string>;
      text: string | null;
    };

export interface DeskTurnResult {
  outcome: DeskTurnOutcome;
  leadFields: Record<string, string>;
  stage: FunnelStage;
  steps: number;
  usage: Usage;
}
