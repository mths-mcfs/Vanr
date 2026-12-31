import type { AgentRef, RunnerFrame, RunnerOp } from "@vanr/core/runner-protocol";
import type { DisplayStatus } from "./browser-display";

export interface BrowserCapabilities {
  headed: boolean;
  display: DisplayStatus;
  maxConcurrentBrowsers: number;
}

export interface BrowserDriver {
  handle(
    op: RunnerOp,
    agent: AgentRef,
    args: unknown,
    send: (frame: RunnerFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<unknown>;
  capabilities?(): BrowserCapabilities;
  close(): Promise<void>;
}
