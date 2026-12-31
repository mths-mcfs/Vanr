import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { RunnerError } from "./access";

export type DisplayKind = "wayland" | "x11" | "macos" | "windows" | "none";

export interface DisplayStatus {
  available: boolean;
  kind: DisplayKind;
  display: string | null;
  headlessOnly: boolean;
  reason: string | null;
}

export interface DisplayDetectDeps {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  isSocket?: (path: string) => boolean;
}

const defaultIsSocket = (path: string): boolean => {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
};

const LOCAL_X11_RE = /^(?:unix)?:(\d+)(?:\.\d+)?$/;
const REMOTE_X11_RE = /^(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d+)(?:\.\d+)?$/;

const available = (kind: DisplayKind, display: string): DisplayStatus => ({
  available: true,
  kind,
  display,
  headlessOnly: false,
  reason: null,
});

function detectWayland(
  env: Record<string, string | undefined>,
  isSocket: (path: string) => boolean,
): { status: DisplayStatus | null; reason: string | null } {
  const wayland = env.WAYLAND_DISPLAY?.trim();
  if (!wayland) return { status: null, reason: null };
  if (wayland.includes("..") || wayland.includes("\0")) {
    return { status: null, reason: `Invalid WAYLAND_DISPLAY value "${wayland}"` };
  }
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!isAbsolute(wayland) && !runtimeDir) {
    return { status: null, reason: `WAYLAND_DISPLAY=${wayland} is set without XDG_RUNTIME_DIR` };
  }
  const socketPath = isAbsolute(wayland) ? wayland : join(runtimeDir as string, wayland);
  if (isSocket(socketPath)) return { status: available("wayland", wayland), reason: null };
  return { status: null, reason: `Wayland display "${wayland}" socket not found at ${socketPath}` };
}

function detectX11(
  env: Record<string, string | undefined>,
  isSocket: (path: string) => boolean,
): { status: DisplayStatus | null; reason: string | null } {
  const x11 = env.DISPLAY?.trim();
  if (!x11) return { status: null, reason: null };
  if (x11.includes("\0")) return { status: null, reason: `Invalid DISPLAY value "${x11}"` };
  const local = LOCAL_X11_RE.exec(x11);
  if (local?.[1]) {
    const socketPath = `/tmp/.X11-unix/X${local[1]}`;
    if (isSocket(socketPath)) return { status: available("x11", x11), reason: null };
    return { status: null, reason: `X11 display "${x11}" socket not found at ${socketPath}` };
  }
  if (x11.startsWith("/")) {
    if (isSocket(x11)) return { status: available("x11", x11), reason: null };
    return { status: null, reason: `X11 display socket not found at ${x11}` };
  }
  if (REMOTE_X11_RE.test(x11)) return { status: available("x11", x11), reason: null };
  return { status: null, reason: `Invalid DISPLAY value "${x11}"` };
}

export function detectDisplay(deps: DisplayDetectDeps = {}): DisplayStatus {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const isSocket = deps.isSocket ?? defaultIsSocket;

  if (platform === "darwin") return available("macos", "quartz");
  if (platform === "win32") return available("windows", "win32");

  const reasons: string[] = [];
  const wayland = detectWayland(env, isSocket);
  if (wayland.status) return wayland.status;
  if (wayland.reason) reasons.push(wayland.reason);

  const x11 = detectX11(env, isSocket);
  if (x11.status) return x11.status;
  if (x11.reason) reasons.push(x11.reason);

  return {
    available: false,
    kind: "none",
    display: null,
    headlessOnly: true,
    reason:
      reasons.length > 0
        ? reasons.join("; ")
        : "No graphical display detected (WAYLAND_DISPLAY and DISPLAY are unset)",
  };
}

export function assertHeadedDisplay(deps?: DisplayDetectDeps): DisplayStatus {
  const status = detectDisplay(deps);
  if (!status.available) {
    throw new RunnerError(
      "unsupported",
      `Headed browser mode requires an active graphical display: ${status.reason ?? "headless environment"}`,
    );
  }
  return status;
}
