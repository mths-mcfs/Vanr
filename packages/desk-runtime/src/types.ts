import type { Usage } from "@vanr/core/usage";
import type { ImageMediaType } from "@vanr/engine/models/types";

export const MAX_DESK_TURN_IMAGES = 4;
export const MAX_DESK_ATTACHMENT_TEXT_CHARS = 12_000;

export interface DeskInboundImage {
  mediaType: ImageMediaType;
  data: string;
  name?: string;
}

export interface DeskInboundAttachment {
  kind: string;
  name?: string;
  status?: "pending" | "ready" | "failed" | "unsupported";
  extractedText?: string;
  error?: string;
}

export interface DeskReplyToContext {
  from: "customer" | "support";
  excerpt: string;
}

export interface DeskInbound {
  id: string;
  text: string;
  at: Date;
  images?: readonly DeskInboundImage[];
  attachments?: readonly DeskInboundAttachment[];
  replyTo?: DeskReplyToContext;
  untrustedNotice?: string;
  injectionSignals?: readonly string[];
}

export interface DeskHistoryEntry {
  from: "customer" | "support";
  text: string;
  replyTo?: DeskReplyToContext;
  untrustedNotice?: string;
  injectionSignals?: readonly string[];
}

export interface DeskTurnBusinessHours {
  days: readonly string[];
  start: string;
  end: string;
}

export interface DeskTurnContext {
  nowIso: string;
  localDateTime: string;
  weekday: string;
  timezone: string;
  businessHours?: DeskTurnBusinessHours | null;
  isWithinBusinessHours?: boolean;
}

export const FUNNEL_STAGES = ["greeting", "discovery", "offer", "scheduling", "closing", "handoff"] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

export const HANDOFF_REASONS = ["out_of_scope", "knowledge_gap", "customer_request", "sensitive"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const NO_REPLY_REASONS = [
  "acknowledgment_only",
  "conversation_closed",
  "duplicate_followup",
  "waiting_customer_info",
  "spam_or_noise",
] as const;
export type NoReplyReason = (typeof NO_REPLY_REASONS)[number];

export interface DeskConsultRequest {
  question: string;
  summary: string;
}

export type RuntimeHandoffReason = "budget" | "max_steps" | "max_tokens" | "refusal" | "empty_reply";

export type DeskConfigErrorCode = "prefix_too_large";

export type DeskTurnOutcome =
  | { kind: "replied"; text: string }
  | { kind: "no_reply"; reason: NoReplyReason; summary: string; text: null }
  | { kind: "handoff"; reason: HandoffReason | RuntimeHandoffReason; summary: string; text: string | null }
  | { kind: "gap"; question: string; summary: string; text: string | null }
  | {
      kind: "triggered_process";
      process: string;
      summary: string;
      fields: Record<string, string>;
      text: string | null;
    }
  | {
      kind: "configuration_error";
      state: "waiting_config";
      code: DeskConfigErrorCode;
      summary: string;
      tokens?: number;
      limit?: number;
      text: null;
    };

export interface DeskToolCallSummary {
  tool: string;
  ok: boolean;
  errorCode?: string;
}

export interface DeskTurnRepeatedQuestionInfo {
  detected: boolean;
  retried: boolean;
  resolved: boolean;
  matchedKeys: string[];
  reasons: string[];
}

export interface DeskReplyRepetitionCheck {
  repeated: boolean;
  matchedKeys: string[];
  reasons: string[];
  guidance?: string | null;
}

export interface DeskTurnResult {
  outcome: DeskTurnOutcome;
  leadFields: Record<string, string>;
  stage: FunnelStage;
  steps: number;
  usage: Usage;
  stopReason?: string | null;
  toolCalls?: readonly DeskToolCallSummary[];
  consult?: DeskConsultRequest | null;
  repeatedQuestion?: DeskTurnRepeatedQuestionInfo;
  rewriteError?: unknown;
}
