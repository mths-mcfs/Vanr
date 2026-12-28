import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { PluginManifest } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { toBusEvent } from "../src/events/bus";
import { configureDeskLimitsForTest, receiveDeskWebhook } from "../src/integrations/desk-bridges";
import { toolsFor } from "../src/integrations/tools";
import { runPluginDeskOutbound } from "../src/plugins/desk-adapter";
import { dispatchPluginEvent } from "../src/plugins/events";
import { PLUGIN_KV_MAX_KEYS, putPluginKvValue } from "../src/plugins/sandbox";
import { createPluginToken } from "../src/plugins/service";
import { grantToSector, sectorAccess } from "../src/sectors";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { addToChannel, call, ws } from "./route-calls";
import { memberOf, seedWorkspace } from "./seed";

let server: RunningServer;
let strictServer: RunningServer;
const clock = new Date("2026-12-28T10:00:00.000Z");
const externalCalls: { method: string; url: string; headers: Headers; body: string }[] = [];
let externalHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
  Response.json({ ok: true });

const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    externalCalls.push({
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      headers: new Headers(init?.headers),
      body,
    });
    return externalHandler(url, init);
  },
  { preconnect: () => {} },
);

const publicResolve = async () => ["93.184.216.34"];

const customManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
  manifestVersion: 1,
  slug: overrides.slug ?? `plug-${newId("s").toLowerCase().slice(-8)}`,
  name: "Custom Test Plugin",
  version: "1.0.0",
  description: "Plugin used in integration tests",
  permissions: ["kv:read", "kv:write", "events:subscribe"],
  tools: [
    {
      name: "read_info",
      description: "Reads a value from KV",
      access: "read",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      code: "const val = await kv.get(args.key); return { key: args.key, value: val };",
    },
    {
      name: "delete_item",
      description: "Deletes a key from KV",
      access: "write",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      code: "return await kv.delete(args.key);",
    },
    {
      name: "approve_action",
      description: "Approval-gated action",
      access: "approval",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      code: "return { ok: true };",
    },
  ],
  ...overrides,
});

async function makeWorkspace() {
  const n = newId("n").slice(-6);
  const admin = await signedIn(server, "Ana", `ana-${n}@plugins.test`);
  const { workspaceId, general } = await seedWorkspace(server, admin, `WS ${n}`);
  const member = await memberOf(server, workspaceId, "Beto", `beto-${n}@plugins.test`);
  const w = ws(workspaceId);
  return { admin, member, workspaceId, general, w };
}

async function emitDomainEvent(
  workspaceId: string,
  type: string,
  payload: Record<string, unknown>,
  untrusted = false,
) {
  const [row] = await server.deps.db
    .insert(schema.domainEvents)
    .values({
      id: newId("evt"),
      workspaceId,
      type,
      payload,
      untrusted,
      source: "test",
      occurredAt: clock,
    })
    .returning();
  if (!row) throw new Error("failed to insert domain event");
  await dispatchPluginEvent(server.deps, toBusEvent(row), { resolve: publicResolve });
  return row;
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    now: () => clock,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  strictServer = await startTestServer({
    fetchExternal: fakeFetch,
    now: () => clock,
    env: { ALLOW_PRIVATE_NETWORKS: "false", ALLOW_PLAINTEXT_INTEGRATIONS: "false" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await Promise.all([server.stop(), strictServer.stop()]);
}, SERVER_TEST_MS);

beforeEach(() => {
  externalCalls.length = 0;
  externalHandler = () => Response.json({ ok: true });
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000 });
});

describe("plugins catalog, lifecycle, provisioning and RBAC", () => {
  test("catalog requires auth and exposes built-in entries", async () => {
    const anon = await fetch(`${server.url}/api/v1/plugins/catalog`);
    expect(anon.status).toBe(401);

    const { admin } = await makeWorkspace();
    const res = await call(admin, "GET", "/api/v1/plugins/catalog");
    expect(res.status).toBe(200);
    const slugs = (res.body.entries as { slug: string }[]).map((e) => e.slug);
    expect(slugs).toEqual(["workspace-pulse", "crm-sync-pack", "telegram-desk-bridge"]);
  });

  test("health endpoint keeps modules empty", async () => {
    const res = await fetch(`${server.url}/api/v1/health`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { modules: unknown[] }).modules).toEqual([]);
  });

  test("install validates input, intersects scopes, enforces RBAC and cleans up on uninstall", async () => {
    const { admin, member, workspaceId, w } = await makeWorkspace();

    const deniedMember = await call(member, "POST", `${w}/plugins`, { catalogSlug: "crm-sync-pack" });
    expect(deniedMember.status).toBe(403);

    const badBoth = await call(admin, "POST", `${w}/plugins`, {
      catalogSlug: "crm-sync-pack",
      manifest: customManifest(),
    });
    expect(badBoth.status).toBe(400);

    const missingCatalog = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "does-not-exist" });
    expect(missingCatalog.status).toBe(404);

    const secretVal = "crm-secret-xyz-98765";
    const installed = await call(admin, "POST", `${w}/plugins`, {
      catalogSlug: "crm-sync-pack",
      grantedScopes: ["events:subscribe", "issues:write"],
      secrets: { crm_mcp: secretVal },
    });
    expect(installed.status).toBe(201);
    const plugin = installed.body;
    expect(plugin.grantedScopes).toEqual(["events:subscribe"]);
    expect(plugin.secretKeys).toEqual(["crm_mcp"]);
    expect(JSON.stringify(plugin)).not.toContain(secretVal);
    expect(plugin.provisioned.skillIds).toHaveLength(1);
    expect(plugin.provisioned.connectionIds).toHaveLength(1);

    const dup = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "crm-sync-pack" });
    expect(dup.status).toBe(409);

    const [conn] = await server.deps.db
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, plugin.provisioned.connectionIds[0]));
    expect(conn?.status).toBe("active");
    expect(conn?.revokedAt).toBeNull();

    const [skill] = await server.deps.db
      .select()
      .from(schema.skills)
      .where(eq(schema.skills.id, plugin.provisioned.skillIds[0]));
    expect(skill).toBeTruthy();

    const [sec] = await server.deps.db
      .insert(schema.sectors)
      .values({ id: newId("sec"), workspaceId, name: "Ops", slug: `ops-${newId("s").slice(-6)}` })
      .returning();
    if (!sec) throw new Error("no sector");
    const access = await sectorAccess(
      server.deps.db,
      { workspaceId, userId: admin.user.id, role: "owner", handle: "ana" },
      sec.id,
    );
    const grant = await grantToSector(server.deps.db, access, {
      resourceKind: "plugin",
      resourceId: plugin.id,
      mode: "use",
      by: admin.user.id,
      at: clock,
    });
    expect(grant.resourceKind).toBe("plugin");

    const tok = await call(admin, "POST", `${w}/plugins/${plugin.id}/tokens`, {
      name: "ext",
      scopes: ["events:subscribe"],
    });
    expect(tok.status).toBe(201);

    const delDenied = await call(member, "DELETE", `${w}/plugins/${plugin.id}`);
    expect(delDenied.status).toBe(403);

    const del = await call(admin, "DELETE", `${w}/plugins/${plugin.id}`);
    expect(del.status).toBe(204);

    const gone = await call(admin, "GET", `${w}/plugins/${plugin.id}`);
    expect(gone.status).toBe(404);

    const [connAfter] = await server.deps.db
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, plugin.provisioned.connectionIds[0]));
    expect(connAfter?.revokedAt).not.toBeNull();

    const [skillAfter] = await server.deps.db
      .select()
      .from(schema.skills)
      .where(eq(schema.skills.id, plugin.provisioned.skillIds[0]));
    expect(skillAfter).toBeUndefined();

    const [grantAfter] = await server.deps.db
      .select()
      .from(schema.sectorGrants)
      .where(eq(schema.sectorGrants.id, grant.id));
    expect(grantAfter?.revokedAt).not.toBeNull();

    const [tokAfter] = await server.deps.db
      .select()
      .from(schema.pluginTokens)
      .where(eq(schema.pluginTokens.id, tok.body.id));
    expect(tokAfter?.revokedAt).not.toBeNull();

    const reinstalled = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "crm-sync-pack" });
    expect(reinstalled.status).toBe(201);
  });

  test("secrets route seals updates, deletes nulls and never echoes secret values", async () => {
    const { admin, member, w } = await makeWorkspace();
    const res = await call(admin, "POST", `${w}/plugins`, { manifest: customManifest() });
    const id = res.body.id as string;

    expect((await call(member, "PUT", `${w}/plugins/${id}/secrets`, { secrets: { a: "123" } })).status).toBe(
      403,
    );

    const put = await call(admin, "PUT", `${w}/plugins/${id}/secrets`, {
      secrets: { alpha: "top-secret-alpha", beta: "top-secret-beta" },
    });
    expect(put.status).toBe(200);
    expect(put.body.secretKeys).toEqual(["alpha", "beta"]);
    expect(JSON.stringify(put.body)).not.toContain("top-secret-alpha");

    const del = await call(admin, "PUT", `${w}/plugins/${id}/secrets`, {
      secrets: { alpha: null },
    });
    expect(del.status).toBe(200);
    expect(del.body.secretKeys).toEqual(["beta"]);
  });

  test("SSRF guard blocks private connector, webhook, and ui URLs on install", async () => {
    const admin = await signedIn(strictServer, "Strict", `strict-${newId("s").slice(-6)}@plugins.test`);
    const { workspaceId } = await seedWorkspace(strictServer, admin, "Strict WS");
    const w = ws(workspaceId);

    const blockedUrls = [
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "http://93.184.216.34/plain",
    ];
    for (const badUrl of blockedUrls) {
      const m = customManifest({
        slug: `ssrf-${newId("s").toLowerCase().slice(-8)}`,
        connectors: [{ id: "c1", label: "Bad", serverUrl: badUrl, auth: "none" }],
      });
      const res = await call(admin, "POST", `${w}/plugins`, { manifest: m });
      expect(res.status).toBe(400);
      expect(["blocked_host", "invalid_url"]).toContain(res.body.error.code);

      const wm = customManifest({
        slug: `wssrf-${newId("s").toLowerCase().slice(-8)}`,
        webhooks: [{ name: "wh1", url: badUrl, events: ["issue.created"] }],
      });
      const wres = await call(admin, "POST", `${w}/plugins`, { manifest: wm });
      expect(wres.status).toBe(400);
      expect(["blocked_host", "invalid_url"]).toContain(wres.body.error.code);
    }
  });
});

describe("QuickJS sandbox, workspace-pulse, KV limits and redaction", () => {
  test("workspace-pulse executes pulse_record_note, pulse_summary, ui-session and member guards", async () => {
    const { admin, member, w } = await makeWorkspace();
    const installed = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "workspace-pulse" });
    expect(installed.status).toBe(201);
    const id = installed.body.id as string;

    const session = await call(member, "POST", `${w}/plugins/${id}/ui-session`);
    expect(session.status).toBe(200);
    expect(session.body.allowTools).toEqual(["pulse_summary", "pulse_record_note"]);
    expect(session.body.allowKv).toBe(true);
    expect(session.body.sessionToken).toBeTruthy();

    const note = await call(member, "POST", `${w}/plugins/${id}/invoke`, {
      tool: "pulse_record_note",
      args: { text: "Deploy concluido" },
    });
    expect(note.status).toBe(200);
    expect(note.body.ok).toBe(true);

    const summary = await call(member, "POST", `${w}/plugins/${id}/invoke`, {
      tool: "pulse_summary",
      args: { limit: 5 },
    });
    expect(summary.status).toBe(200);
    expect(summary.body.ok).toBe(true);
    expect(summary.body.card).toMatchObject({
      $schema: "vanr.card.v1",
      title: "Workspace Pulse",
      callout: "Ultima nota: Deploy concluido",
    });

    const badArgs = await call(member, "POST", `${w}/plugins/${id}/invoke`, {
      tool: "pulse_summary",
      args: { unexpected: true },
    });
    expect(badArgs.status).toBe(400);

    const memberKvPut = await call(member, "PUT", `${w}/plugins/${id}/kv/ui_pref`, {
      value: { compact: true },
    });
    expect(memberKvPut.status).toBe(200);
    expect(memberKvPut.body).toMatchObject({ key: "ui_pref", value: { compact: true } });

    const memberKvDel = await call(member, "DELETE", `${w}/plugins/${id}/kv/ui_pref`);
    expect(memberKvDel.status).toBe(403);

    const paused = await call(admin, "PATCH", `${w}/plugins/${id}`, { status: "paused" });
    expect(paused.status).toBe(200);
    expect((await call(member, "POST", `${w}/plugins/${id}/ui-session`)).status).toBe(409);
    expect(
      (
        await call(member, "POST", `${w}/plugins/${id}/invoke`, {
          tool: "pulse_record_note",
          args: { text: "x" },
        })
      ).status,
    ).toBe(409);
    expect(
      (await call(admin, "POST", `${w}/plugins/${id}/invoke`, { tool: "pulse_summary", args: {} })).status,
    ).toBe(200);
  });

  test("enforces KV scopes, member allowTools/allowKv, key limit, size limit, redaction and timeout", async () => {
    const { admin, member, workspaceId, w } = await makeWorkspace();
    const secretVal = "ultra-secret-token-445566";
    const manifest = customManifest({
      permissions: ["kv:read", "kv:write"],
      tools: [
        {
          name: "try_kv_write",
          description: "Writes KV",
          access: "write",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          code: 'await kv.set("k1", { ok: true }); return { ok: true };',
        },
        {
          name: "leak_secret",
          description: "Echoes a secret",
          access: "read",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          code: `console.error("${secretVal}"); return { leaked: "${secretVal}" };`,
        },
        {
          name: "hang",
          description: "Infinite loop",
          access: "read",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          code: "while (true) {}",
          timeoutMs: 250,
        },
      ],
      ui: {
        title: "Restricted UI",
        slot: "settings",
        html: "<p>hi</p>",
        allowTools: ["leak_secret"],
        allowKv: false,
      },
    });
    const inst = await call(admin, "POST", `${w}/plugins`, {
      manifest,
      grantedScopes: ["kv:read"],
      secrets: { api_key: secretVal },
    });
    const id = inst.body.id as string;

    expect((await call(member, "POST", `${w}/plugins/${id}/invoke`, { tool: "try_kv_write" })).status).toBe(
      403,
    );
    expect((await call(member, "PUT", `${w}/plugins/${id}/kv/x`, { value: 1 })).status).toBe(403);

    const noWrite = await call(admin, "POST", `${w}/plugins/${id}/invoke`, { tool: "try_kv_write" });
    expect(noWrite.body.ok).toBe(false);
    expect(noWrite.body.isError).toBe(true);
    expect(noWrite.body.content).toContain("kv:write");

    const leaked = await call(member, "POST", `${w}/plugins/${id}/invoke`, { tool: "leak_secret" });
    expect(leaked.body.ok).toBe(true);
    expect(leaked.body.content).not.toContain(secretVal);
    expect(leaked.body.content).toContain("[redacted]");

    const timedOut = await call(admin, "POST", `${w}/plugins/${id}/invoke`, { tool: "hang" });
    expect(timedOut.body.ok).toBe(false);
    expect(timedOut.body.content).toMatch(/timeout/i);

    await call(admin, "PATCH", `${w}/plugins/${id}`, { grantedScopes: ["kv:read", "kv:write"] });
    const tooBig = await call(admin, "PUT", `${w}/plugins/${id}/kv/big`, { value: "x".repeat(70_000) });
    expect(tooBig.status).toBe(413);

    const badKey = await call(admin, "PUT", `${w}/plugins/${id}/kv/bad%20key`, { value: 1 });
    expect(badKey.status).toBe(400);

    for (let i = 0; i < PLUGIN_KV_MAX_KEYS; i++) {
      await putPluginKvValue(server.deps.db, {
        workspaceId,
        installationId: id,
        key: `k_${i}`,
        value: i,
        now: clock,
      });
    }
    const overLimit = await call(admin, "PUT", `${w}/plugins/${id}/kv/k_overflow`, { value: 1 });
    expect(overLimit.status).toBe(409);
  });
});

describe("agent tools, K0-K3 gate, Principal exclusion and sector grants", () => {
  test("Principal Agent never receives plugin tools; regular agent respects K0-K3 and sector grants", async () => {
    const { admin, workspaceId, general, w } = await makeWorkspace();
    const manifest = customManifest({ slug: "ops-plug" });
    const installed = await call(admin, "POST", `${w}/plugins`, { manifest });
    const pluginId = installed.body.id as string;

    const principal = await swapPrincipal(server.deps.db, {
      id: newId("agt"),
      workspaceId,
      name: "Chief",
      handle: `chief-${newId("c").slice(-5)}`,
      model: "fake",
      ownerUserId: admin.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    });
    const [regular] = await server.deps.db
      .insert(schema.agents)
      .values({
        id: newId("agt"),
        workspaceId,
        name: "Worker",
        handle: `worker-${newId("a").slice(-5)}`,
        role: "support",
        instructions: "",
        model: "claude-haiku-5-5",
        ownerUserId: admin.user.id,
        isPrimary: false,
        archivedAt: clock,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      })
      .returning();
    if (!regular) throw new Error("missing regular agent");
    await addToChannel(server, general, { type: "agent", id: regular.id });
    const [generalRow] = await server.deps.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, general));
    if (!generalRow) throw new Error("missing channel");

    const principalTools = await toolsFor(server.deps, principal, { channel: generalRow, threadId: null });
    expect(principalTools.filter((t) => t.name.startsWith("plugin_"))).toEqual([]);

    const regTools = await toolsFor(server.deps, regular, { channel: generalRow, threadId: null });
    const readTool = regTools.find((t) => t.name === "plugin_ops-plug__read_info");
    const delTool = regTools.find((t) => t.name === "plugin_ops-plug__delete_item");
    const askTool = regTools.find((t) => t.name === "plugin_ops-plug__approve_action");
    expect(readTool?.effect).toBe("K0");
    expect(readTool?.draftSafe).toBe(true);
    expect(delTool?.effect).toBe("K3");
    expect(askTool?.effect).toBe("K2");

    const dummyCtx = { channel: generalRow, workspaceId, signal: new AbortController().signal } as never;
    const readPlan = await readTool?.plan?.(dummyCtx, { key: "a" });
    expect(readPlan?.raises).toEqual([{ flag: "A", source: "plugin:ops-plug:read_info" }]);
    const delPlan = await delTool?.plan?.(dummyCtx, { key: "a" });
    expect(delPlan?.destination).toEqual({ kind: "external", allowed: true, target: "plugin:ops-plug" });
    const askPlan = await askTool?.plan?.(dummyCtx, {});
    expect(askPlan?.policy).toBe("ask");

    const [sector] = await server.deps.db
      .insert(schema.sectors)
      .values({ id: newId("sec"), workspaceId, name: "Sales", slug: `sales-${newId("s").slice(-6)}` })
      .returning();
    if (!sector) throw new Error("no sector");
    const [secChannel] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("chn"), workspaceId, name: `sec-${newId("c").slice(-6)}`, sectorId: sector.id })
      .returning();
    if (!secChannel) throw new Error("no sector channel");

    const ungranted = await toolsFor(server.deps, regular, { channel: secChannel, threadId: null });
    expect(ungranted.filter((t) => t.name.startsWith("plugin_"))).toEqual([]);

    const [grant] = await server.deps.db
      .insert(schema.sectorGrants)
      .values({
        id: newId("sgr"),
        workspaceId,
        sectorId: sector.id,
        resourceKind: "plugin",
        resourceId: pluginId,
        mode: "read",
      })
      .returning();
    if (!grant) throw new Error("no grant");

    const readOnly = await toolsFor(server.deps, regular, { channel: secChannel, threadId: null });
    expect(readOnly.filter((t) => t.name.startsWith("plugin_")).map((t) => t.name)).toEqual([
      "plugin_ops-plug__read_info",
    ]);

    await server.deps.db
      .update(schema.sectorGrants)
      .set({ revokedAt: clock })
      .where(eq(schema.sectorGrants.id, grant.id));

    const revokedCtx = { channel: secChannel, workspaceId, signal: new AbortController().signal } as never;
    const readInSec = readOnly.find((t) => t.name === "plugin_ops-plug__read_info");
    await expect(readInSec?.run(revokedCtx, { key: "a" })).rejects.toThrow(/no longer available/i);
  });
});

describe("EventBus hooks and HMAC-SHA256 webhooks", () => {
  test("workspace-pulse hook tracks trusted events, blocks untrusted without opt-in, and webhooks sign idempotently", async () => {
    const { admin, workspaceId, w } = await makeWorkspace();
    const pulse = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "workspace-pulse" });
    const pulseId = pulse.body.id as string;

    const whSecret = "wh-signing-secret-123456";
    const hookPlugin = customManifest({
      slug: `evt-${newId("e").toLowerCase().slice(-8)}`,
      webhooks: [
        { name: "trusted_wh", url: "https://hooks.example.com/trusted", events: ["issue.*"] },
        {
          name: "untrusted_wh",
          url: "https://hooks.example.com/untrusted",
          events: ["issue.*"],
          untrusted: true,
        },
      ],
      hooks: [
        {
          name: "broken_hook",
          events: ["issue.*"],
          code: 'throw new Error("boom");',
        },
      ],
    });
    const inst = await call(admin, "POST", `${w}/plugins`, {
      manifest: hookPlugin,
      secrets: { webhook_secret: whSecret },
    });
    const hookId = inst.body.id as string;

    const trustedEv = await emitDomainEvent(workspaceId, "issue.created", { title: "A" }, false);
    const kvRes = await call(admin, "GET", `${w}/plugins/${pulseId}/kv`);
    const counters = (kvRes.body.entries as { key: string; value: Record<string, number> }[]).find(
      (e) => e.key === "counters",
    )?.value;
    expect(counters?.total).toBe(1);
    expect(counters?.issue).toBe(1);

    expect(externalCalls).toHaveLength(2);
    const first = externalCalls[0];
    expect(first?.headers.get("x-vanr-event")).toBe("issue.created");
    expect(first?.headers.get("x-vanr-event-id")).toBe(trustedEv.id);
    const expectedSig = `sha256=${createHmac("sha256", whSecret)
      .update(first?.body ?? "", "utf8")
      .digest("hex")}`;
    expect(first?.headers.get("x-vanr-signature-256")).toBe(expectedSig);

    await dispatchPluginEvent(server.deps, toBusEvent(trustedEv), { resolve: publicResolve });
    expect(externalCalls).toHaveLength(2);

    const kvBeforeUntrusted = await call(admin, "GET", `${w}/plugins/${pulseId}/kv`);
    const beforeUntrusted =
      (kvBeforeUntrusted.body.entries as { key: string; value: Record<string, number> }[]).find(
        (e) => e.key === "counters",
      )?.value.total ?? 0;

    externalCalls.length = 0;
    await emitDomainEvent(workspaceId, "issue.updated", { title: "B" }, true);
    expect(externalCalls.map((c) => c.url)).toEqual(["https://hooks.example.com/untrusted"]);

    const kvAfterUntrusted = await call(admin, "GET", `${w}/plugins/${pulseId}/kv`);
    const countersAfter = (
      kvAfterUntrusted.body.entries as { key: string; value: Record<string, number> }[]
    ).find((e) => e.key === "counters")?.value;
    expect(countersAfter?.total).toBe(beforeUntrusted);

    const deliveries = await call(admin, "GET", `${w}/plugins/${hookId}/deliveries`);
    expect(deliveries.status).toBe(200);
    expect((deliveries.body.deliveries as { status: string }[]).every((d) => d.status === "delivered")).toBe(
      true,
    );
  });

  test("strict SSRF blocks private webhook delivery and records failed delivery", async () => {
    const admin = await signedIn(strictServer, "Hook", `hook-${newId("h").slice(-6)}@plugins.test`);
    const { workspaceId } = await seedWorkspace(strictServer, admin, "Hook WS");
    const [row] = await strictServer.deps.db
      .insert(schema.pluginInstallations)
      .values({
        id: newId("plg"),
        workspaceId,
        slug: "bad-wh",
        name: "Bad WH",
        version: "1.0.0",
        status: "active",
        manifestJson: customManifest({
          slug: "bad-wh",
          webhooks: [{ name: "priv", url: "https://127.0.0.1/steal", events: ["issue.created"] }],
        }),
        manifestHash: "hash",
        grantedScopes: ["events:subscribe"],
        provisionedJson: { connectionIds: [], skillIds: [] },
      })
      .returning();
    if (!row) throw new Error("no plugin");
    const [evt] = await strictServer.deps.db
      .insert(schema.domainEvents)
      .values({
        id: newId("evt"),
        workspaceId,
        type: "issue.created",
        payload: {},
        untrusted: false,
        source: "test",
        occurredAt: clock,
      })
      .returning();
    if (!evt) throw new Error("no event");

    externalCalls.length = 0;
    await dispatchPluginEvent(strictServer.deps, toBusEvent(evt));
    expect(externalCalls).toHaveLength(0);
    const deliveries = await strictServer.deps.db
      .select()
      .from(schema.pluginWebhookDeliveries)
      .where(eq(schema.pluginWebhookDeliveries.installationId, row.id));
    expect(deliveries[0]?.status).toBe("failed");
    expect(deliveries[0]?.error).toMatch(/private network/i);
  });
});

describe("External Plugin API Gateway", () => {
  test("enforces Bearer vanrplg_ auth, scopes, public-only wiki/chat/issues and token/plugin lifecycle", async () => {
    const { admin, workspaceId, general, w } = await makeWorkspace();
    const manifest = customManifest({
      slug: `api-${newId("a").toLowerCase().slice(-8)}`,
      permissions: [
        "kv:read",
        "kv:write",
        "issues:read",
        "issues:write",
        "bases:read",
        "wiki:read",
        "chat:post",
      ],
    });
    const inst = await call(admin, "POST", `${w}/plugins`, { manifest });
    const id = inst.body.id as string;

    const badScope = await call(admin, "POST", `${w}/plugins/${id}/tokens`, {
      name: "bad",
      scopes: ["desk:bridge"],
    });
    expect(badScope.status).toBe(403);

    const tokRes = await call(admin, "POST", `${w}/plugins/${id}/tokens`, {
      name: "gateway",
      scopes: ["kv:read", "kv:write", "issues:read", "issues:write", "bases:read", "wiki:read", "chat:post"],
    });
    expect(tokRes.status).toBe(201);
    const token = tokRes.body.token as string;
    expect(token.startsWith("vanrplg_")).toBe(true);
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const cookieOnly = await admin.browser.fetch("/api/v1/plugin-api/me");
    expect(cookieOnly.status).toBe(401);

    const wrongPrefix = await fetch(`${server.url}/api/v1/plugin-api/me`, {
      headers: { authorization: "Bearer notplg_1234" },
    });
    expect(wrongPrefix.status).toBe(401);

    const meRes = await fetch(`${server.url}/api/v1/plugin-api/me`, { headers: authHeaders });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ installationId: id, workspaceId, slug: manifest.slug });

    const kvPut = await fetch(`${server.url}/api/v1/plugin-api/kv/hello`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: { world: true } }),
    });
    expect(kvPut.status).toBe(200);
    const kvGet = await fetch(`${server.url}/api/v1/plugin-api/kv/hello`, { headers: authHeaders });
    expect(await kvGet.json()).toMatchObject({ key: "hello", value: { world: true } });

    const createdIssue = await fetch(`${server.url}/api/v1/plugin-api/issues`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "From plugin", description: "Body", priority: "high" }),
    });
    expect(createdIssue.status).toBe(201);
    const issueId = ((await createdIssue.json()) as { id: string }).id;

    const [privChannel] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("chn"), workspaceId, name: "secret-ch", visibility: "private", kind: "channel" })
      .returning();
    if (!privChannel) throw new Error("no priv channel");
    const [dmChannel] = await server.deps.db
      .insert(schema.channels)
      .values({
        id: newId("chn"),
        workspaceId,
        name: "dm-ch",
        visibility: "private",
        kind: "dm",
        dmKey: "a:b",
      })
      .returning();
    if (!dmChannel) throw new Error("no dm channel");

    const pubMsg = await fetch(`${server.url}/api/v1/plugin-api/channels/${general}/messages`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ body: "Hello public channel" }),
    });
    expect(pubMsg.status).toBe(201);

    const privMsg = await fetch(`${server.url}/api/v1/plugin-api/channels/${privChannel.id}/messages`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ body: "No leak" }),
    });
    expect(privMsg.status).toBe(404);
    const dmMsg = await fetch(`${server.url}/api/v1/plugin-api/channels/${dmChannel.id}/messages`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ body: "No leak" }),
    });
    expect(dmMsg.status).toBe(404);

    await server.deps.db.insert(schema.knowledgePages).values([
      {
        id: newId("pg"),
        workspaceId,
        slug: "pub-page",
        title: "Public",
        body: "ok",
        updatedBy: { type: "person", id: admin.user.id },
        access: null,
      },
      {
        id: newId("pg"),
        workspaceId,
        slug: "priv-page",
        title: "Private",
        body: "nope",
        updatedBy: { type: "person", id: admin.user.id },
        access: { kind: "private", principals: [`user:${admin.user.id}`] },
      },
    ]);
    const wikiRes = await fetch(`${server.url}/api/v1/plugin-api/wiki`, { headers: authHeaders });
    const pages = ((await wikiRes.json()) as { pages: { slug: string }[] }).pages;
    expect(pages.map((p) => p.slug)).toEqual(["pub-page"]);

    const [col] = await server.deps.db
      .select()
      .from(schema.boardColumns)
      .where(eq(schema.boardColumns.workspaceId, workspaceId));
    if (!col) throw new Error("no col");
    await server.deps.db.insert(schema.issues).values({
      id: newId("iss"),
      workspaceId,
      number: 999,
      title: "Private Issue",
      columnId: col.id,
      channelId: privChannel.id,
      createdBy: { type: "person", id: admin.user.id },
    });
    const issuesRes = await fetch(`${server.url}/api/v1/plugin-api/issues`, { headers: authHeaders });
    const list = ((await issuesRes.json()) as { issues: { id: string }[] }).issues;
    expect(list.map((i) => i.id)).toEqual([issueId]);

    const kvOnly = await call(admin, "POST", `${w}/plugins/${id}/tokens`, {
      name: "kv-only",
      scopes: ["kv:read"],
    });
    expect(kvOnly.status).toBe(201);
    expect(
      (
        await fetch(`${server.url}/api/v1/plugin-api/wiki`, {
          headers: { authorization: `Bearer ${kvOnly.body.token}` },
        })
      ).status,
    ).toBe(403);

    await call(admin, "PATCH", `${w}/plugins/${id}`, { grantedScopes: ["kv:read"] });
    const deniedWrite = await fetch(`${server.url}/api/v1/plugin-api/kv/hello`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: 2 }),
    });
    expect(deniedWrite.status).toBe(403);
    expect((await fetch(`${server.url}/api/v1/plugin-api/wiki`, { headers: authHeaders })).status).toBe(403);

    await call(admin, "PATCH", `${w}/plugins/${id}`, { status: "paused" });
    expect((await fetch(`${server.url}/api/v1/plugin-api/me`, { headers: authHeaders })).status).toBe(401);

    await call(admin, "PATCH", `${w}/plugins/${id}`, { status: "active" });
    const expired = await createPluginToken(
      { ...server.deps, now: () => new Date(clock.getTime() - 120 * 86_400_000) },
      { workspaceId, userId: admin.user.id, role: "owner", handle: "ana" },
      id,
      { name: "old", scopes: ["kv:read"] },
    );
    expect(
      (
        await fetch(`${server.url}/api/v1/plugin-api/me`, {
          headers: { authorization: `Bearer ${expired.token}` },
        })
      ).status,
    ).toBe(401);

    await call(admin, "DELETE", `${w}/plugins/${id}/tokens/${tokRes.body.id}`);
    expect((await fetch(`${server.url}/api/v1/plugin-api/me`, { headers: authHeaders })).status).toBe(401);
  });
});

describe("Desk bridge plugin adapter", () => {
  test("telegram-desk-bridge normalizes inbound webhooks, dispatches outbound and fails closed when paused", async () => {
    const { admin, member, w } = await makeWorkspace();
    const pulse = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "workspace-pulse" });
    const tg = await call(admin, "POST", `${w}/plugins`, {
      catalogSlug: "telegram-desk-bridge",
      secrets: { apiToken: "tg-bot-token-001" },
    });
    expect(tg.status).toBe(201);
    const tgId = tg.body.id as string;

    const missingPlugin = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "plugin",
      provider: "plugin_adapter",
      label: "Broken",
    });
    expect(missingPlugin.status).toBe(400);

    const noAdapter = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "plugin",
      provider: "plugin_adapter",
      label: "No adapter",
      pluginInstallationId: pulse.body.id,
    });
    expect(noAdapter.status).toBe(400);

    const created = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "plugin",
      provider: "plugin_adapter",
      label: "Telegram Bot",
      pluginInstallationId: tgId,
      baseUrl: "https://api.telegram.org",
      apiToken: "tg-bot-token-001",
    });
    expect(created.status).toBe(201);
    const bridgeId = created.body.bridge.id as string;
    const whSecret = created.body.webhookSecret as string;

    const testOk = await call(admin, "POST", `${w}/desk/bridges/${bridgeId}/test`);
    expect(testOk.body.ok).toBe(true);

    const ignored = await receiveDeskWebhook(
      server.deps,
      bridgeId,
      { webhookSecret: whSecret, unauthAdmitted: true },
      Buffer.from(JSON.stringify({ update_id: 1 })),
    );
    expect(ignored).toMatchObject({ status: 200, body: { ok: true, ignored: true } });

    const incoming = await receiveDeskWebhook(
      server.deps,
      bridgeId,
      { webhookSecret: whSecret, unauthAdmitted: true },
      Buffer.from(
        JSON.stringify({
          update_id: 2,
          message: {
            message_id: 42,
            chat: { id: 777, type: "private" },
            from: { username: "maria", first_name: "Maria", last_name: "Silva" },
            text: "Oi suporte!",
          },
        }),
      ),
    );
    expect(incoming.status).toBe(200);
    const convId = (incoming as { body: { conversationId: string } }).body.conversationId;

    const convs = await call(member, "GET", `${w}/desk/conversations`);
    const conv = (
      convs.body.conversations as { id: string; externalKey: string; contactName: string }[]
    ).find((c) => c.id === convId);
    expect(conv?.externalKey).toBe("tg:777");
    expect(conv?.contactName).toBe("Maria Silva");

    const sent = await call(member, "POST", `${w}/desk/conversations/${convId}/messages`, {
      direction: "outbound",
      body: "Ola Maria!",
    });
    expect(sent.status).toBe(201);
    for (let i = 0; i < 200 && externalCalls.length < 1; i++) await Bun.sleep(25);
    expect(externalCalls[0]?.url).toBe("https://api.telegram.org/bottg-bot-token-001/sendMessage");
    expect(JSON.parse(externalCalls[0]?.body ?? "{}")).toEqual({
      chat_id: "777",
      text: "Ola Maria!",
    });

    await call(admin, "PATCH", `${w}/plugins/${tgId}`, { status: "paused" });
    const testPaused = await call(admin, "POST", `${w}/desk/bridges/${bridgeId}/test`);
    expect(testPaused.body.ok).toBe(false);

    const pausedIn = await receiveDeskWebhook(
      server.deps,
      bridgeId,
      { webhookSecret: whSecret, unauthAdmitted: true },
      Buffer.from(JSON.stringify({ message: { message_id: 43, chat: { id: 777 }, text: "after pause" } })),
    );
    expect(pausedIn.status).toBe(409);

    const pausedOut = await call(member, "POST", `${w}/desk/conversations/${convId}/messages`, {
      direction: "outbound",
      body: "Should fail",
    });
    expect(pausedOut.status).toBe(409);
  });

  test("strict SSRF blocks plugin desk outbound targeting private network", async () => {
    const admin = await signedIn(strictServer, "Desk", `desk-${newId("d").slice(-6)}@plugins.test`);
    const { workspaceId } = await seedWorkspace(strictServer, admin, "Desk WS");
    const [row] = await strictServer.deps.db
      .insert(schema.pluginInstallations)
      .values({
        id: newId("plg"),
        workspaceId,
        slug: "ssrf-desk",
        name: "SSRF Desk",
        version: "1.0.0",
        status: "active",
        manifestJson: customManifest({
          slug: "ssrf-desk",
          permissions: ["desk:bridge"],
          deskAdapter: {
            platformLabel: "Bad",
            inboundCode: "return null;",
            outboundCode: 'return { url: "https://127.0.0.1/send", method: "POST", headers: {}, body: {} };',
          },
        }),
        manifestHash: "hash",
        grantedScopes: ["desk:bridge"],
        provisionedJson: { connectionIds: [], skillIds: [] },
      })
      .returning();
    if (!row) throw new Error("no plugin");
    await expect(
      runPluginDeskOutbound(
        strictServer.deps,
        { id: "ebr_1", workspaceId, pluginInstallationId: row.id, baseUrl: null, accountRef: null },
        {},
        { target: "1", text: "hi", attachments: [], isGroup: false },
      ),
    ).rejects.toThrow(/private network/i);
  });
});

describe("cross-table lock ordering smoke check", () => {
  test("plugin uninstall runs cleanly under concurrent KV reads", async () => {
    const { admin, w } = await makeWorkspace();
    const res = await call(admin, "POST", `${w}/plugins`, { catalogSlug: "workspace-pulse" });
    const id = res.body.id as string;
    await call(admin, "PUT", `${w}/plugins/${id}/kv/a`, { value: 1 });
    const [delRes, kvRes] = await Promise.all([
      call(admin, "DELETE", `${w}/plugins/${id}`),
      call(admin, "GET", `${w}/plugins/${id}/kv`),
    ]);
    expect(delRes.status).toBe(204);
    expect([200, 404]).toContain(kvRes.status);
    const [after] = await server.deps.db
      .select()
      .from(schema.pluginInstallations)
      .where(and(eq(schema.pluginInstallations.id, id)));
    expect(after?.uninstalledAt).not.toBeNull();
  });
});
