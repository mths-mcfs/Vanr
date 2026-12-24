// Dedicated Electrobun 2.x worker entrypoint (referenced by `electrobun.config.ts`).
// Statically imports `electrobun/main` so Hutch bundles the native SDK directly, and starts the
// desktop shell unconditionally because Electrobun 2.0.8 runs the Bun entry inside a worker where
// `import.meta.main === false`.
import Electrobun, {
  BrowserView,
  BrowserWindow,
  GlobalShortcut,
  PATHS,
  Session,
  Tray,
  Utils,
} from "electrobun/main";
import { createElectrobunRuntimeFromModule } from "./electrobun-adapter.ts";
import { bootstrapDesktopApp } from "./index.ts";
import { sanitizeLogLine } from "./log-buffer.ts";
import { syncAutostart } from "./os-lifecycle.ts";

const runtime = createElectrobunRuntimeFromModule({
  BrowserWindow,
  BrowserView,
  Tray,
  GlobalShortcut,
  Utils,
  Session,
  PATHS,
  events: Electrobun.events,
});

void bootstrapDesktopApp({
  runtime,
  registerSignals: true,
  syncAutostart: (enabled) => syncAutostart({ enabled, execPath: process.execPath }),
  onExit: (code) => {
    if (!runtime.quit()) {
      process.exit(code);
    }
  },
}).catch((err) => {
  const message = sanitizeLogLine(err instanceof Error ? err.message : String(err), {
    maxLineLength: 400,
  }).text;
  console.error(`[vanr-desktop] failed to start: ${message}`);
  process.exit(1);
});
