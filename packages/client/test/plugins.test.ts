import { describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { endpoints } from "../src/api/index.ts";
import { createClient } from "../src/client.ts";
import * as C from "../src/contract-schemas.ts";
import { ApiError } from "../src/errors.ts";
import * as s from "../src/schema.ts";

const manifest: T.PluginManifest = {
  manifestVersion: 1,
  slug: "tide",
  name: "Tide",
  version: "1.2.0",
  description: "Tide sensor tools",
  permissions: ["issues:read", "kv:read", "kv:write"],
  tools: [
    {
      name: "forecast",
      description: "Read the tide forecast",
      access: "read",
      inputSchema: { type: "object" },
      code: "export default () => ({})",
    },
  ],
  ui: { title: "Tide panel", slot: "app", html: "<p>hi</p>", allowTools: ["forecast"], allowKv: true },
};

const installation: T.PluginInstallation = {
  id: "plg_1",
  slug: "tide",
  name: "Tide",
  version: "1.2.0",
  description: "Tide sensor tools",
  status: "active",
  manifest,
  manifestHash: "sha256:abc",
  grantedScopes: ["issues:read", "kv:read", "kv:write"],
  secretKeys: ["API_KEY"],
  provisioned: { connectionIds: [], skillIds: [] },
  hasUi: true,
  hasDeskAdapter: false,
  toolCount: 1,
  hookCount: 0,
  webhookCount: 0,
  installedBy: "user_ada",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const catalogEntry: T.PluginCatalogEntry = {
  slug: "tide",
  name: "Tide",
  version: "1.2.0",
  description: "Tide sensor tools",
  category: "ops",
  tiers: [2],
  accentColor: "#0af",
  manifest,
};

const token: T.PluginToken = {
  id: "plt_1",
  installationId: "plg_1",
  name: "sync",
  hint: "abcd",
  scopes: ["kv:read"],
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z",
  lastUsedAt: null,
};

const tokenCreated: T.PluginTokenCreated = { ...token, token: "vpt_secret" };

const kvEntry: T.PluginKvEntry = {
  key: "latest",
  value: { height: 1.2 },
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const delivery: T.PluginWebhookDelivery = {
  id: "pwd_1",
  installationId: "plg_1",
  kind: "webhook",
  webhookName: "incoming",
  eventId: "evt_1",
  eventType: "issue.created",
  status: "delivered",
  attempts: 1,
  httpStatus: 200,
  error: null,
  deliveredAt: "2026-12-01T00:00:00.000Z",
};

const card: T.PluginCard = {
  $schema: "vanr.card.v1",
  title: "Tide",
  tone: "info",
  metrics: [{ label: "Height", value: "1.2 m", delta: "+0.1", tone: "success" }],
  fields: [{ label: "Station", value: "Pier 4" }],
  table: { columns: ["Time", "Height"], rows: [["09:00", "1.1 m"]] },
  links: [{ label: "Chart", href: "https://tide.example/chart" }],
  callout: "High tide at noon",
};

const uiSession: T.PluginUiSession = {
  installationId: "plg_1",
  pluginSlug: "tide",
  pluginName: "Tide",
  title: "Tide panel",
  description: null,
  slot: "app",
  html: "<p>hi</p>",
  url: null,
  allowTools: ["forecast"],
  allowKv: true,
  allowKvWrite: true,
  sessionToken: "vpt_ui",
  expiresAt: "2026-12-01T01:00:00.000Z",
};

const invokeResult: T.PluginToolInvokeResult = {
  ok: true,
  content: "High tide at 12:10",
  isError: false,
  card,
  durationMs: 42,
};

function clientAnswering(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = createClient({
    baseUrl: "http://vanr.test",
    fetch: async (url, init) => {
      calls.push({ url, init });
      return answer(url, init);
    },
  });
  return { client, calls };
}

interface EndpointCase {
  name: keyof typeof endpoints;
  verb: string;
  path: string;
  args: Record<string, unknown>;
  body?: unknown;
  reply?: unknown;
  expected: unknown;
}

const cases: EndpointCase[] = [
  {
    name: "getPluginCatalog",
    verb: "GET",
    path: "/api/v1/plugins/catalog",
    args: {},
    reply: { entries: [catalogEntry] },
    expected: [catalogEntry],
  },
  {
    name: "listPlugins",
    verb: "GET",
    path: "/api/v1/workspaces/ws_1/plugins",
    args: { workspaceId: "ws_1" },
    reply: { plugins: [installation] },
    expected: [installation],
  },
  {
    name: "getPlugin",
    verb: "GET",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    reply: installation,
    expected: installation,
  },
  {
    name: "installPlugin",
    verb: "POST",
    path: "/api/v1/workspaces/ws_1/plugins",
    args: {
      workspaceId: "ws_1",
      body: { catalogSlug: "tide", grantedScopes: ["issues:read"], secrets: { API_KEY: "s3cr3t" } },
    },
    body: { catalogSlug: "tide", grantedScopes: ["issues:read"], secrets: { API_KEY: "s3cr3t" } },
    reply: installation,
    expected: installation,
  },
  {
    name: "updatePlugin",
    verb: "PATCH",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1",
    args: { workspaceId: "ws_1", pluginId: "plg_1", body: { status: "paused" } },
    body: { status: "paused" },
    reply: installation,
    expected: installation,
  },
  {
    name: "uninstallPlugin",
    verb: "DELETE",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    expected: undefined,
  },
  {
    name: "setPluginSecrets",
    verb: "PUT",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/secrets",
    args: { workspaceId: "ws_1", pluginId: "plg_1", body: { secrets: { API_KEY: "s3cr3t" } } },
    body: { secrets: { API_KEY: "s3cr3t" } },
    reply: installation,
    expected: installation,
  },
  {
    name: "listPluginTokens",
    verb: "GET",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/tokens",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    reply: { tokens: [token] },
    expected: [token],
  },
  {
    name: "createPluginToken",
    verb: "POST",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/tokens",
    args: {
      workspaceId: "ws_1",
      pluginId: "plg_1",
      body: { name: "sync", scopes: ["kv:read"] },
    },
    body: { name: "sync", scopes: ["kv:read"] },
    reply: tokenCreated,
    expected: tokenCreated,
  },
  {
    name: "revokePluginToken",
    verb: "DELETE",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/tokens/plt_1",
    args: { workspaceId: "ws_1", pluginId: "plg_1", tokenId: "plt_1" },
    expected: undefined,
  },
  {
    name: "listPluginKv",
    verb: "GET",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/kv",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    reply: { entries: [kvEntry] },
    expected: [kvEntry],
  },
  {
    name: "putPluginKv",
    verb: "PUT",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/kv/latest",
    args: { workspaceId: "ws_1", pluginId: "plg_1", kvKey: "latest", body: { value: { height: 1.2 } } },
    body: { value: { height: 1.2 } },
    reply: kvEntry,
    expected: kvEntry,
  },
  {
    name: "deletePluginKv",
    verb: "DELETE",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/kv/latest",
    args: { workspaceId: "ws_1", pluginId: "plg_1", kvKey: "latest" },
    expected: undefined,
  },
  {
    name: "listPluginWebhookDeliveries",
    verb: "GET",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/deliveries",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    reply: { deliveries: [delivery] },
    expected: [delivery],
  },
  {
    name: "createPluginUiSession",
    verb: "POST",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/ui-session",
    args: { workspaceId: "ws_1", pluginId: "plg_1" },
    reply: uiSession,
    expected: uiSession,
  },
  {
    name: "invokePluginTool",
    verb: "POST",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/invoke",
    args: {
      workspaceId: "ws_1",
      pluginId: "plg_1",
      body: { tool: "forecast", args: { station: "pier-4" } },
    },
    body: { tool: "forecast", args: { station: "pier-4" } },
    reply: invokeResult,
    expected: invokeResult,
  },
  {
    name: "applyPluginProcessTemplate",
    verb: "POST",
    path: "/api/v1/workspaces/ws_1/plugins/plg_1/templates/0/apply",
    args: {
      workspaceId: "ws_1",
      pluginId: "plg_1",
      templateIndex: "0",
      body: { sectorId: "sec_1", name: "Lead Flow" },
    },
    body: { sectorId: "sec_1", name: "Lead Flow" },
    reply: { processId: "prc_1", sectorId: "sec_1", name: "Lead Flow", version: 1 },
    expected: { processId: "prc_1", sectorId: "sec_1", name: "Lead Flow", version: 1 },
  },
];

describe("plugin endpoints", () => {
  for (const c of cases) {
    test(`${c.name} sends ${c.verb} ${c.path} and decodes its reply`, async () => {
      const { client, calls } = clientAnswering(() =>
        c.reply === undefined ? new Response(null, { status: 204 }) : Response.json(c.reply),
      );
      const result = await client.call(c.name, c.args as never);
      expect(result).toEqual(c.expected as never);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.method).toBe(c.verb);
      expect(calls[0]?.url).toBe(`http://vanr.test${c.path}`);
      if (c.body !== undefined) {
        expect(calls[0]?.init.body).toBe(JSON.stringify(c.body));
        expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
      } else if (c.verb === "POST") {
        expect(calls[0]?.init.body).toBe("{}");
      } else {
        expect(calls[0]?.init.body).toBeUndefined();
      }
    });
  }

  test("all 17 plugin endpoints are registered", () => {
    expect(cases).toHaveLength(17);
    for (const c of cases) expect(endpoints[c.name]).toBeDefined();
  });
});

describe("plugin schemas", () => {
  test("complete payloads decode to their contract types", () => {
    expect(s.parse(C.PluginInstallation, installation)).toEqual(installation);
    expect(s.parse(C.PluginCatalogEntry, catalogEntry)).toEqual(catalogEntry);
    expect(s.parse(C.PluginCard, card)).toEqual(card);
    expect(s.parse(C.PluginUiSession, uiSession)).toEqual(uiSession);
    expect(s.parse(C.PluginToolInvokeResult, invokeResult)).toEqual(invokeResult);
    expect(s.parse(C.PluginToken, token)).toEqual(token);
    expect(s.parse(C.PluginTokenCreated, tokenCreated)).toEqual(tokenCreated);
    expect(s.parse(C.PluginKvEntry, kvEntry)).toEqual(kvEntry);
    expect(s.parse(C.PluginWebhookDelivery, delivery)).toEqual(delivery);
    expect(s.parse(C.PluginManifest, manifest)).toEqual(manifest);
  });

  test("invalid installation payloads are rejected", () => {
    const { manifestHash: _hash, ...missingHash } = installation;
    expect(C.PluginInstallation.check(missingHash, "$")).toEqual({
      ok: false,
      issue: { path: "$.manifestHash", expected: "string" },
    });
    expect(C.PluginInstallation.check({ ...installation, status: "broken" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.status", expected: '"active" | "paused" | "error"' },
    });
    expect(
      C.PluginInstallation.check({ ...installation, manifest: { ...manifest, permissions: ["admin"] } }, "$"),
    ).toEqual({
      ok: false,
      issue: {
        path: "$.manifest.permissions[0]",
        expected:
          '"issues:read" | "issues:write" | "bases:read" | "bases:write" | "wiki:read" | "chat:post" | "kv:read" | "kv:write" | "events:subscribe" | "desk:bridge"',
      },
    });
    expect(C.PluginInstallation.check({ ...installation, provisioned: { connectionIds: [] } }, "$")).toEqual({
      ok: false,
      issue: { path: "$.provisioned.skillIds", expected: "array" },
    });
  });

  test("invalid card payloads are rejected", () => {
    expect(C.PluginCard.check({ ...card, $schema: "vanr.card.v2" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.$schema", expected: '"vanr.card.v1"' },
    });
    expect(C.PluginCard.check({ ...card, tone: "loud" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.tone", expected: '"neutral" | "info" | "success" | "warning" | "danger"' },
    });
    expect(C.PluginCard.check({ ...card, metrics: [{ value: "1.2 m" }] }, "$")).toEqual({
      ok: false,
      issue: { path: "$.metrics[0].label", expected: "string" },
    });
    expect(C.PluginCard.check({ ...card, table: { columns: ["Time"], rows: "nope" } }, "$")).toEqual({
      ok: false,
      issue: { path: "$.table.rows", expected: "array" },
    });
  });

  test("invalid UI session and tool invoke payloads are rejected", () => {
    const { sessionToken: _sessionToken, ...missingToken } = uiSession;
    expect(C.PluginUiSession.check(missingToken, "$")).toEqual({
      ok: false,
      issue: { path: "$.sessionToken", expected: "string" },
    });
    expect(C.PluginUiSession.check({ ...uiSession, slot: "modal" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.slot", expected: '"app" | "settings"' },
    });
    expect(C.PluginToolInvokeResult.check({ ...invokeResult, durationMs: "42" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.durationMs", expected: "number" },
    });
    expect(C.PluginToolInvokeResult.check({ ...invokeResult, card: { ...card, tone: "loud" } }, "$")).toEqual(
      {
        ok: false,
        issue: { path: "$.card.tone", expected: '"neutral" | "info" | "success" | "warning" | "danger"' },
      },
    );
    expect(C.PluginToolInvokeResult.check({ ...invokeResult, ok: "yes" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.ok", expected: "boolean" },
    });
  });

  test("invalid token, webhook delivery and input payloads are rejected", () => {
    expect(C.PluginToken.check({ ...token, scopes: ["admin"] }, "$")).toEqual({
      ok: false,
      issue: {
        path: "$.scopes[0]",
        expected:
          '"issues:read" | "issues:write" | "bases:read" | "bases:write" | "wiki:read" | "chat:post" | "kv:read" | "kv:write" | "events:subscribe" | "desk:bridge"',
      },
    });
    expect(C.PluginWebhookDelivery.check({ ...delivery, status: "queued" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.status", expected: '"pending" | "delivered" | "failed"' },
    });
    expect(C.PluginInstallInput.check({ catalogSlug: 42 }, "$")).toEqual({
      ok: false,
      issue: { path: "$.catalogSlug", expected: "string" },
    });
    expect(C.PluginPatchInput.check({ status: "error" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.status", expected: '"active" | "paused"' },
    });
    expect(C.PluginSecretsInput.check({ secrets: { API_KEY: 1 } }, "$")).toEqual({
      ok: false,
      issue: { path: "$.secrets.API_KEY", expected: "string" },
    });
    expect(C.PluginKvPutInput.check(null, "$")).toEqual({
      ok: false,
      issue: { path: "$", expected: "object" },
    });
    expect(C.PluginKvPutInput.check({}, "$")).toEqual({
      ok: false,
      issue: { path: "$.value", expected: "any value" },
    });
    expect(C.PluginKvPutInput.check({ value: undefined }, "$")).toEqual({
      ok: false,
      issue: { path: "$.value", expected: "any value" },
    });
    expect(s.parse(C.PluginKvPutInput, { value: null })).toEqual({ value: null });
    expect(C.PluginKvEntry.check({ key: "k", updatedAt: "2026-12-01T00:00:00.000Z" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.value", expected: "any value" },
    });
    expect(
      s.parse(C.PluginKvEntry, { key: "k", value: null, updatedAt: "2026-12-01T00:00:00.000Z" }),
    ).toEqual({
      key: "k",
      value: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(C.PluginToolInvokeInput.check({ tool: "forecast", args: [] }, "$")).toEqual({
      ok: false,
      issue: { path: "$.args", expected: "object" },
    });
  });
});

describe("plugin client response validation", () => {
  test("an invalid installation response is rejected with the failing path", async () => {
    const { manifestHash: _hash, ...missingHash } = installation;
    const { client } = clientAnswering(() => Response.json(missingHash));
    const err = await client.api
      .getPlugin({ workspaceId: "ws_1", pluginId: "plg_1" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "invalid_response",
      params: { path: "$.manifestHash", expected: "string" },
    });
  });

  test("callOptions.headers forwards per-call headers case-insensitively and preserves transport content-type", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = createClient({
      baseUrl: "http://vanr.test",
      headers: () => ({
        "X-Vanr-Plugin-Session": "uisess_default",
        "Content-Type": "text/plain",
      }),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return Response.json(invokeResult);
      },
    });
    await client.api.invokePluginTool(
      { workspaceId: "ws_1", pluginId: "plg_1", body: { tool: "forecast" } },
      { headers: { "x-vanr-plugin-session": "uisess_override", "CONTENT-TYPE": "text/csv" } },
    );
    const sent = new Headers(calls[0]?.init.headers);
    expect(sent.get("x-vanr-plugin-session")).toBe("uisess_override");
    expect(sent.get("content-type")).toBe("application/json");
    expect(calls[0]?.init.headers).toMatchObject({ "x-vanr-plugin-session": "uisess_override" });
  });

  test("an invalid tool card response fails at the nested card field", async () => {
    const { client } = clientAnswering(() =>
      Response.json({ ...invokeResult, card: { ...card, tone: "loud" } }),
    );
    const err = await client.api
      .invokePluginTool({
        workspaceId: "ws_1",
        pluginId: "plg_1",
        body: { tool: "forecast" },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "invalid_response",
      params: {
        path: "$.card.tone",
        expected: '"neutral" | "info" | "success" | "warning" | "danger"',
      },
    });
  });

  test("putPluginKv rejects missing or undefined values before fetch and preserves explicit null", async () => {
    const { client, calls } = clientAnswering(() => Response.json({ ...kvEntry, value: null }));
    await expect(
      client.api.putPluginKv({
        workspaceId: "ws_1",
        pluginId: "plg_1",
        kvKey: "latest",
        body: { value: undefined },
      }),
    ).rejects.toThrow("$.value");
    await expect(
      client.api.putPluginKv({
        workspaceId: "ws_1",
        pluginId: "plg_1",
        kvKey: "latest",
        body: {} as T.PluginKvPutInput,
      }),
    ).rejects.toThrow("$.value");
    expect(calls).toHaveLength(0);

    const saved = await client.api.putPluginKv({
      workspaceId: "ws_1",
      pluginId: "plg_1",
      kvKey: "latest",
      body: { value: null },
    });
    expect(saved.value).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.body).toBe('{"value":null}');
  });

  test("a catalog response with an invalid tier item is rejected", async () => {
    const { client } = clientAnswering(() =>
      Response.json({ entries: [{ ...catalogEntry, tiers: ["two"] }] }),
    );
    const err = await client.api.getPluginCatalog().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "invalid_response",
      params: { path: "$.entries[0].tiers[0]", expected: "number" },
    });
  });
});
