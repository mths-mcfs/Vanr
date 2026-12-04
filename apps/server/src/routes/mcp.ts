// The product's MCP server: personal tokens in the settings and the `/api/mcp` endpoint, which doesn't use the
// browser's session: the token is the only credential.
import { MCP_SCOPES } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { errorBody, param, readBodyText, readJson } from "../http";
import { createMcpToken, handleMcp, listMcpTokens, memberForToken, revokeMcpToken } from "../mcp-server";
import { requireMember, WORKSPACE } from "../workspace-scope";

const MAX_BODY = 64 * 1024;
const createTokenBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    scopes: z.array(z.enum(MCP_SCOPES)).min(1).max(32).optional(),
  })
  .strict();

export function registerMcp(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/mcp-tokens`, async (c) =>
    c.json(await listMcpTokens(c.get("deps"), requireMember(c)), 200, {
      "cache-control": "private, no-store",
    }),
  );
  app.post(`${WORKSPACE}/mcp-tokens`, async (c) => {
    const { name, scopes } = await readJson(c, createTokenBody);
    return c.json(await createMcpToken(c.get("deps"), requireMember(c), name, scopes), 201);
  });
  app.delete(`${WORKSPACE}/mcp-tokens/:tokenId`, async (c) => {
    await revokeMcpToken(c.get("deps"), requireMember(c), param(c, "tokenId"));
    return c.body(null, 204);
  });

  // No SSE session: the MCP HTTP transport's GET and DELETE don't exist here.
  app.on(["GET", "DELETE"], "/api/mcp", (c) => c.json(errorBody("method_not_allowed", "POST only"), 405));
  app.post("/api/mcp", async (c) => {
    const deps = c.get("deps");
    const session = await memberForToken(deps, c.req.header("authorization"));
    if (!session) {
      c.header("WWW-Authenticate", 'Bearer realm="mcp"');
      return c.json(errorBody("unauthorized", "Missing or invalid token"), 401);
    }
    const raw = await readBodyText(c.req.raw, MAX_BODY);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    // Batches are gone from MCP since 2025-06-18.
    if (Array.isArray(body))
      return c.json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Batches are not supported" },
      });
    const out = await handleMcp(deps, session.member, body, session.scopes);
    c.header("cache-control", "private, no-store");
    return out ? c.json(out) : c.body(null, 202);
  });
}
