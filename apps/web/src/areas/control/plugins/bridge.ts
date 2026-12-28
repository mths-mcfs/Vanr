import type { PluginUiSession } from "@vanr/contract";

export const PLUGIN_BRIDGE_PROTOCOL = "vanr.plugin.bridge.v1";

const PLUGIN_IFRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';";

const THEME_VAR_MAP: readonly (readonly [string, string])[] = [
  ["--background", "--vr-bg-canvas"],
  ["--card", "--vr-bg-raised"],
  ["--foreground", "--vr-fg"],
  ["--muted-foreground", "--vr-fg-muted"],
  ["--border", "--vr-line"],
  ["--primary", "--vr-accent"],
  ["--primary-foreground", "--vr-on-accent"],
];

const DOCTYPE_PREFIX_RE = /^\uFEFF?\s*(?:<!doctype\s[^>]*>\s*)?/i;
const BRIDGE_NONCE_RE = /^[a-f0-9]{16,128}$/i;
const PLUGIN_KV_KEY_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const FORBIDDEN_KV_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type PluginBridgeRequest = {
  protocol: typeof PLUGIN_BRIDGE_PROTOCOL;
  id?: string;
  type: string;
  nonce?: string;
  payload?: unknown;
};

export function createBridgeNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildBootstrapScript(nonce: string): string {
  if (!BRIDGE_NONCE_RE.test(nonce)) {
    throw new Error("Invalid plugin bridge nonce.");
  }
  const proto = JSON.stringify(PLUGIN_BRIDGE_PROTOCOL);
  const token = JSON.stringify(nonce);
  return `<script>(function(){var P=${proto},N=${token},s=window.parent,h=false,a=false;function hi(){if(h)return;h=true;try{s.postMessage({protocol:P,type:"bridge.hello",nonce:N},"*");}catch(_){}}window.addEventListener("message",function(e){if(e.source!==s)return;var m=e.data;if(!m||m.protocol!==P||m.type!=="bridge.init"||!e.ports||!e.ports[0]||a)return;a=true;try{e.ports[0].postMessage({protocol:P,type:"bridge.ready",nonce:N});}catch(_){}});if(document.readyState==="complete")hi();else window.addEventListener("load",hi,{once:true});})();</script>`;
}

export function injectPluginCsp(html: string, initNonce?: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PLUGIN_IFRAME_CSP}" />`;
  const bootstrap = initNonce === undefined ? "" : buildBootstrapScript(initNonce);
  const rest = html.replace(DOCTYPE_PREFIX_RE, "");
  return `<!doctype html><head>${meta}${bootstrap}</head>${rest}`;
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

export function parseBridgeHello(data: unknown): { nonce: string } | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.protocol !== PLUGIN_BRIDGE_PROTOCOL || record.type !== "bridge.hello") return null;
  if (typeof record.nonce !== "string" || !BRIDGE_NONCE_RE.test(record.nonce)) return null;
  return { nonce: record.nonce };
}

export function parseBridgeMessage(data: unknown): PluginBridgeRequest | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.protocol !== PLUGIN_BRIDGE_PROTOCOL) return null;
  if (typeof record.type !== "string" || record.type.trim() === "") return null;
  const id = typeof record.id === "string" && record.id.length <= 120 ? record.id : undefined;
  const nonce =
    typeof record.nonce === "string" && BRIDGE_NONCE_RE.test(record.nonce) ? record.nonce : undefined;
  return {
    protocol: PLUGIN_BRIDGE_PROTOCOL,
    id,
    type: record.type,
    ...(nonce !== undefined ? { nonce } : {}),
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readKvKey(payload: Record<string, unknown>): string {
  const key = payload.key;
  if (typeof key !== "string" || !PLUGIN_KV_KEY_RE.test(key) || FORBIDDEN_KV_KEYS.has(key)) {
    throw new Error("KV key must match ^[a-zA-Z0-9._:-]{1,120}$.");
  }
  return key;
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
  if (request.payload !== undefined && !isPlainObject(request.payload)) {
    throw new Error("Bridge payload must be a JSON object.");
  }
  const payload = request.payload ?? {};
  switch (request.type) {
    case "context.get":
      return handlers.getContext();
    case "kv.list":
      if (!session.allowKv) throw new Error("Plugin UI is not permitted to access KV storage.");
      return handlers.listKv();
    case "kv.get": {
      if (!session.allowKv) throw new Error("Plugin UI is not permitted to access KV storage.");
      return handlers.getKv(readKvKey(payload));
    }
    case "kv.set": {
      if (!session.allowKv || !session.allowKvWrite) {
        throw new Error("Plugin UI is not permitted to write KV storage.");
      }
      const key = readKvKey(payload);
      if (!Object.hasOwn(payload, "value") || payload.value === undefined) {
        throw new Error("KV value is required.");
      }
      return handlers.setKv(key, payload.value);
    }
    case "kv.delete": {
      if (!session.allowKv || !session.allowKvWrite) {
        throw new Error("Plugin UI is not permitted to delete KV storage.");
      }
      return handlers.deleteKv(readKvKey(payload));
    }
    case "tool.invoke": {
      const tool = typeof payload.tool === "string" ? payload.tool.trim() : "";
      if (!tool || !session.allowTools.includes(tool)) {
        throw new Error(`Tool "${tool || "unknown"}" is not permitted for this plugin UI.`);
      }
      if (payload.args !== undefined && !isPlainObject(payload.args)) {
        throw new Error("Tool arguments must be a JSON object.");
      }
      return handlers.invokeTool(tool, payload.args ?? {});
    }
    case "toast": {
      if (payload.title !== undefined && typeof payload.title !== "string") {
        throw new Error("Toast title must be a string.");
      }
      const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 140) : "";
      if (title !== "") handlers.toast(title);
      return { ok: true };
    }
    default:
      throw new Error(`Unsupported bridge action "${request.type}".`);
  }
}
