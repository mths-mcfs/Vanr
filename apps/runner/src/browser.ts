import type { AgentRef, RunnerFrame, RunnerOp } from "@vanr/engine/runner-protocol";

export interface BrowserDriver {
  handle(
    op: RunnerOp,
    agent: AgentRef,
    args: unknown,
    send: (frame: RunnerFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<unknown>;
  close(): Promise<void>;
}
