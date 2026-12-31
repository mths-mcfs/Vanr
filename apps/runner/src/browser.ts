import type { RunnerFrame, RunnerOp } from "@vanr/core/runner-protocol";
import type { Principal } from "./access";
import type { DisplayDetectDeps, DisplayStatus } from "./browser-display";

export interface BrowserCapabilities {
  headed: boolean;
  display: DisplayStatus;
  maxConcurrentBrowsers: number;
}

export interface BrowserTestOptions {
  resolve?: (host: string) => Promise<string[]>;
  insecureTls?: boolean;
  displayDeps?: DisplayDetectDeps;
  maxConcurrentBrowsers?: number;
  humanWaitTimeoutMs?: number;
}

export interface BrowserDriver {
  handle(
    op: RunnerOp,
    agent: Principal,
    args: unknown,
    send: (frame: RunnerFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<unknown>;
  capabilities?(): BrowserCapabilities;
  close(): Promise<void>;
}
