// Shared typed RPC contract between the bundled local `views://setup/index.html` setup/pairing
// window and the desktop main process. Zero runner tokens or session cookies cross this boundary.
import type { DesktopConfig } from "./config.ts";
import type { WindowRpcConfig } from "./electrobun-adapter.ts";
import type { PairPromptInfo, RunnerStatus } from "./runner-supervisor.ts";

export type SetupPairingStatus = "idle" | "pairing" | "paired" | "cancelled" | "error";

export interface SetupViewState {
  readonly serverUrl: string | null;
  readonly workspaceId: string | null;
  readonly runner: RunnerStatus;
  readonly pairingStatus: SetupPairingStatus;
  readonly pairingPrompt: PairPromptInfo | null;
  readonly pairingInProgress: boolean;
  readonly pairingError: string | null;
}

export interface SaveConnectionParams {
  readonly serverUrl: string;
  readonly workspaceId?: string | null;
}

export interface StartPairingParams {
  readonly serverUrl?: string;
  readonly name?: string;
  readonly workDir?: string;
  readonly exec?: boolean;
  readonly fresh?: boolean;
}

export interface SetupActionResult {
  readonly ok: boolean;
  readonly started?: boolean;
  readonly error?: string;
  readonly state: SetupViewState;
}

export interface SetupHostController {
  getState(): SetupViewState;
  saveConnection(params: SaveConnectionParams): Promise<SetupActionResult>;
  startPairing(params?: StartPairingParams): SetupActionResult | Promise<SetupActionResult>;
  cancelPairing?: () => Promise<SetupActionResult>;
  openVerificationUrl(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openWorkspace(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  startRunner(): Promise<SetupActionResult>;
  stopRunner(): Promise<SetupActionResult>;
  pauseRunner(): Promise<SetupActionResult>;
  resumeRunner(): Promise<SetupActionResult>;
}

/** Formats non-secret desktop + runner state for the local setup/pairing view. */
export function buildSetupViewState(input: {
  readonly config: DesktopConfig;
  readonly runner: RunnerStatus;
  readonly pairingStatus: SetupPairingStatus;
  readonly pairingPrompt: PairPromptInfo | null;
  readonly pairingInProgress: boolean;
  readonly pairingError: string | null;
}): SetupViewState {
  return {
    serverUrl: input.config.serverUrl,
    workspaceId: input.config.workspaceId,
    runner: input.runner,
    pairingStatus: input.pairingStatus,
    pairingPrompt: input.pairingPrompt,
    pairingInProgress: input.pairingInProgress,
    pairingError: input.pairingError,
  };
}

/** Converts a `SetupHostController` into Electrobun `WindowRpcConfig` request handlers. */
export function createSetupRpcHandlers(controller: SetupHostController): WindowRpcConfig {
  return {
    requests: {
      getState: () => controller.getState(),
      saveConnection: (params) => {
        const obj = (params ?? {}) as Partial<SaveConnectionParams>;
        return controller.saveConnection({
          serverUrl: typeof obj.serverUrl === "string" ? obj.serverUrl : "",
          workspaceId:
            typeof obj.workspaceId === "string" || obj.workspaceId === null ? obj.workspaceId : undefined,
        });
      },
      startPairing: (params) => {
        const obj = (params ?? {}) as Partial<StartPairingParams>;
        return controller.startPairing({
          ...(typeof obj.serverUrl === "string" && obj.serverUrl.trim() ? { serverUrl: obj.serverUrl } : {}),
          ...(typeof obj.name === "string" && obj.name.trim() ? { name: obj.name } : {}),
          ...(typeof obj.workDir === "string" && obj.workDir.trim() ? { workDir: obj.workDir } : {}),
          ...(typeof obj.exec === "boolean" ? { exec: obj.exec } : {}),
          ...(typeof obj.fresh === "boolean" ? { fresh: obj.fresh } : {}),
        });
      },
      ...(controller.cancelPairing ? { cancelPairing: () => controller.cancelPairing?.() } : {}),
      openVerificationUrl: () => controller.openVerificationUrl(),
      openWorkspace: () => controller.openWorkspace(),
      startRunner: () => controller.startRunner(),
      stopRunner: () => controller.stopRunner(),
      pauseRunner: () => controller.pauseRunner(),
      resumeRunner: () => controller.resumeRunner(),
    },
    messages: {},
  };
}
