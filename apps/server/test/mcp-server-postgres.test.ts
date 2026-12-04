// Real PostgreSQL regression test for /api/mcp (the lastUsedAt throttle UPDATE must bind cleanly on Postgres).
import { describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("MCP route on real Postgres"), () => {
  test(
    "POST /api/mcp returns 200 and updates lastUsedAt across null and stale timestamps",
    async () => {
      const url = await testDatabaseUrl("mcp");
      const server = await startTestServer({ env: { DATABASE_URL: url } });
      try {
        const ana = await signedIn(server, "Ana", "ana@mcp-pg.test");
        const { workspaceId } = await seedWorkspace(server, ana, "McpPg");
        const created = await call(ana, "POST", `${ws(workspaceId)}/mcp-tokens`, { name: "PG client" });
        expect(created.status).toBe(201);
        const { id, token } = created.body as { id: string; token: string };

        const rpc = async (rpcId: number, method: string, params?: unknown) => {
          const res = await fetch(`${server.url}/api/mcp`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
          });
          return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
        };

        const init = await rpc(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "pg-probe", version: "1.0" },
        });
        expect(init.status).toBe(200);
        expect(
          (init.body as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo?.name,
        ).toBeTruthy();

        const [afterInit] = await server.deps.db
          .select({ lastUsedAt: schema.mcpTokens.lastUsedAt })
          .from(schema.mcpTokens)
          .where(eq(schema.mcpTokens.id, id));
        expect(afterInit?.lastUsedAt).toBeInstanceOf(Date);
        const firstUsedAt = afterInit?.lastUsedAt as Date;

        // Within the 60s throttle window, the route still returns 200 and leaves lastUsedAt unchanged.
        const list1 = await rpc(2, "tools/list");
        expect(list1.status).toBe(200);
        const [withinWindow] = await server.deps.db
          .select({ lastUsedAt: schema.mcpTokens.lastUsedAt })
          .from(schema.mcpTokens)
          .where(eq(schema.mcpTokens.id, id));
        expect(withinWindow?.lastUsedAt?.getTime()).toBe(firstUsedAt.getTime());

        // Move lastUsedAt older than 60s so the column-encoded < comparison fires on real Postgres.
        const stale = new Date(firstUsedAt.getTime() - 120_000);
        await server.deps.db
          .update(schema.mcpTokens)
          .set({ lastUsedAt: stale })
          .where(eq(schema.mcpTokens.id, id));

        const list2 = await rpc(3, "tools/list");
        expect(list2.status).toBe(200);
        const [refreshed] = await server.deps.db
          .select({ lastUsedAt: schema.mcpTokens.lastUsedAt })
          .from(schema.mcpTokens)
          .where(eq(schema.mcpTokens.id, id));
        expect(refreshed?.lastUsedAt).toBeInstanceOf(Date);
        expect(refreshed?.lastUsedAt?.getTime()).toBeGreaterThan(stale.getTime());
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});
