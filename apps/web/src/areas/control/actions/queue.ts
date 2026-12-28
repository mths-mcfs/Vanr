import type { AgentAction, Role } from "@vanr/contract";
import { can } from "@vanr/contract";

export const isOpen = (action: AgentAction, now: number) =>
  action.revertibleUntil !== null && Date.parse(action.revertibleUntil) > now;

export type QueueState = {
  sendAt: number;
  failed: string | null;
  queued: boolean;
  sending: boolean;
  canceled: boolean;
};

/** The send queue's view of an action, or null for an action that never went through it. */
export function queueOf(action: AgentAction, now: number): QueueState | null {
  if (action.target.type !== "outbox" || typeof action.params.sendAt !== "string") return null;
  const sendAt = Date.parse(action.params.sendAt);
  const failed = typeof action.params.failed === "string" ? action.params.failed : null;
  const waiting = action.revertedAt === null && failed === null;
  return {
    sendAt,
    failed,
    queued: waiting && sendAt > now,
    sending: waiting && sendAt <= now && action.kind === "message_posted",
    canceled: action.revertedAt !== null,
  };
}

export function mayUndo(
  action: AgentAction,
  me: { userId: string; role: Role },
  agentOwnerId: string | undefined,
): boolean {
  return action.requesterUserId === me.userId || agentOwnerId === me.userId || can(me.role, "manage_agents");
}

export function offer(action: AgentAction, now: number, allowed: boolean): "undo" | "redo" | null {
  if (!allowed || !isOpen(action, now)) return null;
  if (action.revertedAt === null) return "undo";
  return queueOf(action, now) === null ? "redo" : null;
}
