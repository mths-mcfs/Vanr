// Where the conversation is in the sales funnel. Stages only move forward; `handoff` is the last one and
// sticks until the caller resets the conversation.
import { FUNNEL_STAGES, type FunnelStage } from "./types";

export type FunnelEvent = "reply" | "lead_field" | "catalog" | "calendar" | "process" | "handoff";

const TARGET: Record<FunnelEvent, FunnelStage> = {
  reply: "discovery",
  lead_field: "discovery",
  catalog: "offer",
  calendar: "scheduling",
  process: "closing",
  handoff: "handoff",
};

const GUIDANCE: Record<FunnelStage, string> = {
  greeting: "First contact: greet briefly and find out what the customer needs.",
  discovery: "Understand the need and collect the lead fields the business asks for.",
  offer: "The customer is choosing: compare the options from the catalog.",
  scheduling: "The customer wants a time: offer only slots from calendar_check.",
  closing: "A process was started for this customer: confirm the next steps.",
  handoff: "A person is taking over: tell the customer, and promise nothing else.",
};

export function advance(stage: FunnelStage, event: FunnelEvent): FunnelStage {
  const target = TARGET[event];
  return FUNNEL_STAGES.indexOf(target) > FUNNEL_STAGES.indexOf(stage) ? target : stage;
}

export const stageGuidance = (stage: FunnelStage) => GUIDANCE[stage];
