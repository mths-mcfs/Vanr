// Typed `@ag-ui/core@1.0.5` event adapter for Vanr realtime run events.
// Translates Vanr's internal run stream payloads into schema-validated AG-UI protocol events while
// preserving channel/thread/run identity and sequence metadata in `rawEvent` when needed.
import { type AGUIEvent, EventType } from "@ag-ui/core";
import { EventSchema } from "@ag-ui/core/schemas";
import type { RealtimeEvent } from "./hub";

export interface AgUiAdaptContext {
  channelId?: string;
  seq?: number;
  timestamp?: number;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function threadKeyOf(event: RealtimeEvent, ctx?: AgUiAdaptContext): string {
  return str(event.threadId) ?? str(event.channelId) ?? ctx?.channelId ?? "unknown";
}

function messageIdOf(runId: string, event: RealtimeEvent): string {
  const turn = num(event.turn);
  return turn !== undefined ? `${runId}:turn:${turn}` : runId;
}

/**
 * Adapts a Vanr realtime event into one or more `@ag-ui/core@1.0.5` events.
 * Every emitted event conforms to `@ag-ui/core/schemas`'s `EventSchema`.
 */
export function toAgUiEvents(event: RealtimeEvent, ctx?: AgUiAdaptContext): AGUIEvent[] {
  const timestamp = ctx?.timestamp ?? Date.now();
  const threadId = threadKeyOf(event, ctx);
  const runId = str(event.runId);
  const rawEvent = ctx?.seq !== undefined ? { ...event, channelSeq: ctx.seq } : event;

  switch (event.type) {
    case "run.status_changed": {
      if (!runId) return [];
      if (event.status === "running") {
        return [
          {
            type: EventType.RUN_STARTED,
            threadId,
            runId,
            timestamp,
            rawEvent,
          },
        ];
      }
      return [
        {
          type: EventType.CUSTOM,
          name: "vanr.run.status_changed",
          value: {
            runId,
            agentId: str(event.agentId),
            status: str(event.status) ?? "unknown",
            channelId: str(event.channelId) ?? ctx?.channelId,
          },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.thinking": {
      const turn = num(event.turn);
      return [
        {
          type: EventType.CUSTOM,
          name: "vanr.run.thinking",
          value: {
            ...(runId ? { runId } : {}),
            ...(str(event.agentId) ? { agentId: str(event.agentId) } : {}),
            ...(turn !== undefined ? { turn } : {}),
          },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.text_delta": {
      if (!runId) return [];
      const delta = typeof event.text === "string" ? event.text : "";
      if (delta.length === 0) return [];
      return [
        {
          type: EventType.TEXT_MESSAGE_CHUNK,
          messageId: messageIdOf(runId, event),
          role: "assistant",
          delta,
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.commentary": {
      const text = typeof event.text === "string" ? event.text : "";
      if (!text) return [];
      return [
        {
          type: EventType.CUSTOM,
          name: "vanr.run.commentary",
          value: { runId, text, turn: num(event.turn) },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.tool_call": {
      const toolCallId = str(event.toolUseId);
      if (!toolCallId) return [];
      if (event.tool === null) {
        return [
          {
            type: EventType.TOOL_CALL_END,
            toolCallId,
            timestamp,
            rawEvent,
          },
        ];
      }
      const toolCallName = str(event.tool);
      if (!toolCallName) return [];
      const out: AGUIEvent[] = [
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName,
          ...(runId ? { parentMessageId: messageIdOf(runId, event) } : {}),
          timestamp,
          rawEvent,
        },
      ];
      if (event.input !== undefined) {
        out.push({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: JSON.stringify(event.input),
          timestamp,
        });
      }
      return out;
    }

    case "run.tool_result": {
      const toolCallId = str(event.toolUseId);
      if (!toolCallId) return [];
      return [
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${toolCallId}:result`,
          toolCallId,
          content: typeof event.text === "string" ? event.text : "",
          role: "tool",
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.tool_terminal": {
      return [
        {
          type: EventType.CUSTOM,
          name: "vanr.run.tool_terminal",
          value: {
            runId,
            toolUseId: str(event.toolUseId),
            tool: str(event.tool),
            offset: num(event.offset) ?? 0,
            chunk: typeof event.chunk === "string" ? event.chunk : "",
          },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.completed": {
      if (!runId) return [];
      if (event.status === "failed") {
        return [
          {
            type: EventType.RUN_ERROR,
            message: str(event.errorCode) ?? "Run failed",
            ...(str(event.errorCode) ? { code: str(event.errorCode) } : {}),
            timestamp,
            rawEvent,
          },
        ];
      }
      return [
        {
          type: EventType.RUN_FINISHED,
          threadId,
          runId,
          outcome: { type: "success" },
          ...(str(event.messageId) ? { result: { messageId: str(event.messageId) } } : {}),
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.stopped": {
      if (!runId) return [];
      return [
        {
          type: EventType.RUN_FINISHED,
          threadId,
          runId,
          outcome: { type: "cancelled" },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "run.idle": {
      return [
        {
          type: EventType.CUSTOM,
          name: "vanr.run.idle",
          value: { runId, agentId: str(event.agentId) },
          timestamp,
          rawEvent,
        },
      ];
    }

    case "delegation.started": {
      const subagentRunId = str(event.delegationId) ?? str(event.runId);
      const name = str(event.delegateAgentId);
      if (!subagentRunId || !name) return [];
      return [
        {
          type: EventType.SUBAGENT_STARTED,
          subagentRunId,
          name,
          timestamp,
          rawEvent,
        },
      ];
    }

    case "delegation.completed": {
      const subagentRunId = str(event.delegationId) ?? str(event.runId);
      if (!subagentRunId) return [];
      const status = str(event.status);
      if (status && status !== "answered" && status !== "ok" && status !== "success") {
        return [
          {
            type: EventType.SUBAGENT_ERROR,
            subagentRunId,
            message: status === "expired" ? "Delegation expired" : "Delegation failed",
            code: status,
            timestamp,
            rawEvent,
          },
        ];
      }
      return [
        {
          type: EventType.SUBAGENT_FINISHED,
          subagentRunId,
          outcome: { type: "success" },
          timestamp,
          rawEvent,
        },
      ];
    }

    default:
      return [
        {
          type: EventType.CUSTOM,
          name: `vanr.${event.type}`,
          value: rawEvent,
          timestamp,
        },
      ];
  }
}

/** Validates an event against `@ag-ui/core@1.0.5`'s Zod 4 `EventSchema`. */
export function validateAgUiEvent(event: unknown) {
  return EventSchema.safeParse(event);
}
