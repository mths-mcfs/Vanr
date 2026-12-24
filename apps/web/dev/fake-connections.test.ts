// Verifies FakeConnections matches server access semantics for tools and scopes (#167).
import { describe, expect, test } from "bun:test";
import { ApiError } from "@vanr/client";
import { newServer, newTestRuntime } from "../test/app.tsx";

const WS = "workspace_birchwood";
const AGENT = "agt_scout";

describe("fake-connections setAgentAccess (#167)", () => {
  test("persists tools deny, advances version, and rejects stale scopes update with 409", async () => {
    const server = newServer();
    const { runtime } = newTestRuntime({
      path: `/workspace/${WS}`,
      signedInAs: "usr_jonas",
      server,
    });
    const client = runtime.api.client.api;

    const initial = await client.getAgentAccess({ workspaceId: WS, agentId: AGENT });
    const denied = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: { tools: { allow: [], deny: ["browser_fill"] }, version: initial.version },
    });
    expect(denied.tools).toEqual({ allow: [], deny: ["browser_fill"] });
    expect(denied.version).not.toBe(initial.version);

    let caught: unknown;
    try {
      await client.setAgentAccess({
        workspaceId: WS,
        agentId: AGENT,
        body: { scopes: [], version: initial.version },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(409);

    const afterConflict = await client.getAgentAccess({ workspaceId: WS, agentId: AGENT });
    expect(afterConflict.tools).toEqual({ allow: [], deny: ["browser_fill"] });
    expect(afterConflict.version).toBe(denied.version);
  });

  test("replaces non-special scopes while preserving special tool grants", async () => {
    const server = newServer();
    const { runtime } = newTestRuntime({
      path: `/workspace/${WS}`,
      signedInAs: "usr_jonas",
      server,
    });
    const client = runtime.api.client.api;

    const initial = await client.getAgentAccess({ workspaceId: WS, agentId: AGENT });
    const withTool = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: { tools: { allow: ["search"], deny: ["browser_fill"] }, version: initial.version },
    });
    const withScope = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: {
        scopes: [{ connectionId: "", scope: "wiki:read" }],
        version: withTool.version,
      },
    });
    expect(withScope.tools).toEqual({ allow: ["search"], deny: ["browser_fill"] });
    expect(withScope.builtins.find((b) => b.scope === "wiki:read")?.enabled).toBe(true);
    expect(withScope.version).not.toBe(withTool.version);

    const clearedScopes = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: { scopes: [], version: withScope.version },
    });
    expect(clearedScopes.tools).toEqual({ allow: ["search"], deny: ["browser_fill"] });
    expect(clearedScopes.builtins.find((b) => b.scope === "wiki:read")?.enabled).toBe(false);
    expect(clearedScopes.version).toBe(withTool.version);
  });

  test("preserves explicit scopes when connectors enables a connection, advances version, and rejects stale writes with 409", async () => {
    const server = newServer();
    const { runtime } = newTestRuntime({
      path: `/workspace/${WS}`,
      signedInAs: "usr_jonas",
      server,
    });
    const client = runtime.api.client.api;

    const enabled = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: { connectors: { con_github: true } },
    });
    expect(enabled.connectors.find((c) => c.connectionId === "con_github")?.state).toBe("write");
    expect(enabled.connectors.find((c) => c.connectionId === "con_github")?.scopes).toEqual([]);

    const updated = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: {
        scopes: [{ connectionId: "con_github", scope: "linear:read" }],
        connectors: { con_github: true },
        version: enabled.version,
      },
    });
    expect(updated.connectors.find((c) => c.connectionId === "con_github")?.state).toBe("write");
    expect(updated.connectors.find((c) => c.connectionId === "con_github")?.scopes).toEqual(["linear:read"]);
    expect(updated.version).not.toBe(enabled.version);

    let caught: unknown;
    try {
      await client.setAgentAccess({
        workspaceId: WS,
        agentId: AGENT,
        body: { scopes: [], version: enabled.version },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(409);

    const afterConflict = await client.getAgentAccess({ workspaceId: WS, agentId: AGENT });
    expect(afterConflict.connectors.find((c) => c.connectionId === "con_github")?.scopes).toEqual([
      "linear:read",
    ]);
    expect(afterConflict.version).toBe(updated.version);

    const disabled = await client.setAgentAccess({
      workspaceId: WS,
      agentId: AGENT,
      body: { connectors: { con_github: false } },
    });
    expect(disabled.connectors.find((c) => c.connectionId === "con_github")?.state).toBe("none");
    expect(disabled.connectors.find((c) => c.connectionId === "con_github")?.scopes).toEqual([]);
  });
});
