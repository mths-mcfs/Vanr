import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import * as s from "../schema.ts";

const W = "/api/v1/workspaces/:workspaceId/plugins" as const;
const P = `${W}/:pluginId` as const;

export const plugins = {
  getPluginCatalog: e("GET", "/api/v1/plugins/catalog", s.field("entries", s.array(C.PluginCatalogEntry))),
  listPlugins: e("GET", W, s.field("plugins", s.array(C.PluginInstallation))),
  getPlugin: e("GET", P, C.PluginInstallation),
  installPlugin: e("POST", W, C.PluginInstallation).body<T.PluginInstallInput>(),
  updatePlugin: e("PATCH", P, C.PluginInstallation).body<T.PluginPatchInput>(),
  uninstallPlugin: e("DELETE", P, NOTHING),
  setPluginSecrets: e("PUT", `${P}/secrets`, C.PluginInstallation).body<T.PluginSecretsInput>(),
  listPluginTokens: e("GET", `${P}/tokens`, s.field("tokens", s.array(C.PluginToken))),
  createPluginToken: e("POST", `${P}/tokens`, C.PluginTokenCreated).body<T.PluginTokenInput>(),
  revokePluginToken: e("DELETE", `${P}/tokens/:tokenId`, NOTHING),
  listPluginKv: e("GET", `${P}/kv`, s.field("entries", s.array(C.PluginKvEntry))),
  putPluginKv: e("PUT", `${P}/kv/:kvKey`, C.PluginKvEntry).body<T.PluginKvPutInput>((body) => {
    s.parse(C.PluginKvPutInput, body);
  }),
  deletePluginKv: e("DELETE", `${P}/kv/:kvKey`, NOTHING),
  listPluginWebhookDeliveries: e(
    "GET",
    `${P}/deliveries`,
    s.field("deliveries", s.array(C.PluginWebhookDelivery)),
  ),
  createPluginUiSession: e("POST", `${P}/ui-session`, C.PluginUiSession),
  invokePluginTool: e("POST", `${P}/invoke`, C.PluginToolInvokeResult).body<T.PluginToolInvokeInput>(),
  applyPluginProcessTemplate: e(
    "POST",
    `${P}/templates/:templateIndex/apply`,
    C.PluginProcessTemplateApplyResult,
  ).body<T.PluginProcessTemplateApplyInput>(),
};
