import type { PluginUiSession } from "@vanr/contract";

export const PLUGIN_BRIDGE_PROTOCOL = "vanr.plugin.bridge.v1";

const PLUGIN_IFRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https:; font-src data:;";

const THEME_VAR_MAP: readonly (readonly [string, string])[] = [
  ["--background", "--vr-bg"],
  ["--card", "--vr-bg-raised"],
  ["--foreground", "--vr-fg"],
  ["--muted-foreground", "--vr-fg-muted"],
  ["--border", "--vr-line"],
  ["--primary", "--vr-accent"],
  ["--primary-foreground", "--vr-accent-fg"],
];

export type PluginBridgeRequest = {
  protocol: typeof PLUGIN_BRIDGE_PROTOCOL;
  id?: string;
  type: string;
  payload?: unknown;
};

const DOCTYPE_PREFIX_RE = /^\uFEFF?\s*(?:<!doctype\s[^>]*>\s*)?/i;

export function injectPluginCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PLUGIN_IFRAME_CSP}" />`;
  const rest = html.replace(DOCTYPE_PREFIX_RE, "");
  return `<!doctype html><head>${meta}</head>${rest}`;
}

export function readThemeVars(root: Element = document.documentElement): Record<string, string> {
  const computed = window.getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const [target, source] of THEME_VAR_MAP) {
    const value = computed.getPropertyValue(source).trim();
    if (value !== "") vars[target] = value;
  }
  return vars;
}

export function parseBridgeMessage(data: unknown): PluginBridgeRequest | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.protocol !== PLUGIN_BRIDGE_PROTOCOL) return null;
  if (typeof record.type !== "string" || record.type.trim() === "") return null;
  const id = typeof record.id === "string" && record.id.length <= 120 ? record.id : undefined;
  return {
    protocol: PLUGIN_BRIDGE_PROTOCOL,
    id,
    type: record.type,
    payload: record.payload,
  };
}

export interface BridgeHandlers {
  getContext: () => Record<string, unknown>;
  listKv: () => Promise<unknown>;
  getKv: (key: string) => Promise<unknown>;
  setKv: (key: string, value: unknown) => Promise<unknown>;
  deleteKv: (key: string) => Promise<unknown>;
  invokeTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  toast: (title: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function dispatchBridgeRequest(
  session: PluginUiSession,
  request: PluginBridgeRequest,
  handlers: BridgeHandlers,
  now: number = Date.now(),
): Promise<unknown> {
  const expiresMs = Date.parse(session.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    throw new Error("Plugin UI session has expired. Reload the plugin screen.");
  }
  const payload = asRecord(request.payload);
  switch (request.type) {
    case "context.get":
      return handlers.getContext();
    case "kv.list":
      if (!session.allowKv) throw new Error("Plugin UI is not permitted to access KV storage.");
      return handlers.listKv();
    case "kv.get": {
      if (!session.allowKv) throw new Error("Plugin UI is not permitted to access KV storage.");
      if (typeof payload.key !== "string" || payload.key.trim() === "") {
        throw new Error("KV key is required.");
      }
      return handlers.getKv(payload.key);
    }
    case "kv.set": {
      if (!session.allowKv || !session.allowKvWrite) {
        throw new Error("Plugin UI is not permitted to write KV storage.");
      }
      if (typeof payload.key !== "string" || payload.key.trim() === "") {
        throw new Error("KV key is required.");
      }
      return handlers.setKv(payload.key, payload.value);
    }
    case "kv.delete": {
      if (!session.allowKv || !session.allowKvWrite) {
        throw new Error("Plugin UI is not permitted to delete KV storage.");
      }
      if (typeof payload.key !== "string" || payload.key.trim() === "") {
        throw new Error("KV key is required.");
      }
      return handlers.deleteKv(payload.key);
    }
    case "tool.invoke": {
      const tool = typeof payload.tool === "string" ? payload.tool.trim() : "";
      if (!tool || !session.allowTools.includes(tool)) {
        throw new Error(`Tool "${tool || "unknown"}" is not permitted for this plugin UI.`);
      }
      const args = asRecord(payload.args);
      return handlers.invokeTool(tool, args);
    }
    case "toast": {
      const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 140) : "";
      if (title !== "") handlers.toast(title);
      return { ok: true };
    }
    default:
      throw new Error(`Unsupported bridge action "${request.type}".`);
  }
}
