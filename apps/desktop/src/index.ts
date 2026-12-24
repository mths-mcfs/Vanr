// Public library exports and programmatic bootstrap for @vanr/desktop.
// Packaged Electrobun builds execute `src/electrobun-entry.ts` (which statically imports
// `electrobun/main` and runs unconditionally inside Electrobun's worker).
import { DesktopApp, type DesktopAppOptions } from "./desktop-app.ts";
import { type DesktopRuntime, loadElectrobunRuntime } from "./electrobun-adapter.ts";

export * from "./at-work-tray.ts";
export * from "./config.ts";
export * from "./desktop-app.ts";
export * from "./electrobun-adapter.ts";
export * from "./hotkeys.ts";
export * from "./log-buffer.ts";
export * from "./notifications.ts";
export * from "./os-lifecycle.ts";
export * from "./runner-supervisor.ts";
export * from "./setup-rpc.ts";
export * from "./shell-bridge.ts";

export interface BootstrapDesktopOptions extends Omit<DesktopAppOptions, "runtime"> {
  readonly runtime?: DesktopRuntime;
  readonly registerSignals?: boolean;
  readonly onExit?: (code: number) => void;
}

export interface BootstrappedDesktopApp {
  readonly app: DesktopApp;
  shutdown(): Promise<void>;
}

/**
 * Boots the Vanr desktop shell with either an injected runtime or dynamically loaded Electrobun
 * runtime, wiring SIGINT/SIGTERM to clean shutdown and full runner process-tree reap.
 */
export async function bootstrapDesktopApp(
  options: BootstrapDesktopOptions = {},
): Promise<BootstrappedDesktopApp> {
  const runtime = options.runtime ?? (await loadElectrobunRuntime());
  const app = new DesktopApp({ ...options, runtime });
  const registerSignals = options.registerSignals ?? true;
  const onExit = options.onExit ?? ((code: number) => process.exit(code));

  let signalCleanup: (() => void) | null = null;
  let handlingSignal = false;

  if (registerSignals) {
    const handleSignal = () => {
      if (handlingSignal) return;
      handlingSignal = true;
      void shutdown().finally(() => {
        onExit(0);
      });
    };
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
    signalCleanup = () => {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    };
  }

  const shutdown = async (): Promise<void> => {
    signalCleanup?.();
    signalCleanup = null;
    await app.shutdown();
  };

  try {
    await app.start();
  } catch (err) {
    await shutdown();
    throw err;
  }

  return { app, shutdown };
}
