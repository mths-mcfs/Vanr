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
