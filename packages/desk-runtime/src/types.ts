// What the desk runtime takes from its caller and gives back. Customer text is outside data from end to
// end: it reaches the model only inside the tagged transcript, never in the system prompt.
import type { Usage } from "@vanr/engine/models/types";

/** One inbound customer message, already deduplicated by the bridge that received it. */
export interface DeskInbound {
  id: string;
  text: string;
  at: Date;
}

/** A message already in the conversation before this batch. */
export interface DeskHistoryEntry {
  from: "customer" | "support";
  text: string;
}

export const FUNNEL_STAGES = ["greeting", "discovery", "offer", "scheduling", "closing", "handoff"] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

export const HANDOFF_REASONS = ["out_of_scope", "knowledge_gap", "customer_request", "sensitive"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

/** Why the runtime itself stopped and handed the turn to a person. */
export type RuntimeHandoffReason = "budget" | "max_steps" | "refusal" | "empty_reply";

/**
 * How a turn ended. Nothing here was persisted or sent: the caller fences the batch on its generation
 * (`DebounceQueue.fence`) and only then saves the reply, the handoff or the process event.
 */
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
  /** Lead fields the model asked to save in this turn, held until the caller's fence passes. */
  leadFields: Record<string, string>;
  stage: FunnelStage;
  /** Model calls made. */
  steps: number;
  usage: Usage;
}
