import type { ActiveRun, Message } from "@vanr/contract";
import type { RuntimePort } from "../src/context";

export interface ChatRuntime {
  routed: string[];
  live: (ActiveRun & { workspaceId: string })[];
  before?: (message: Message) => Promise<void>;
  port(base: RuntimePort): RuntimePort;
}

export function chatRuntime(): ChatRuntime {
  const runtime: ChatRuntime = {
    routed: [],
    live: [],
    port(base) {
      return {
        ...base,
        activeRuns: (filter) => [
          ...base.activeRuns(filter),
          ...runtime.live
            .filter(
              (r) =>
                r.workspaceId === filter.workspaceId &&
                (!filter.channelId || r.channelId === filter.channelId),
            )
            .map(({ workspaceId: _, ...run }) => run),
        ],
        async onPersonMessage(input) {
          runtime.routed.push(input.message.id);
          await runtime.before?.(input.message);
          return base.onPersonMessage(input);
        },
      };
    },
  };
  return runtime;
}
