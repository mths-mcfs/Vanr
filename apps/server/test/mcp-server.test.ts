import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRODUCT } from "@vanr/product";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { createMcpToken, MCP_TOKENS_MAX } from "../src/mcp-server";
import { joinWorkspace, removeMember } from "../src/members";
import { reindex } from "../src/search-index";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Called, call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

// The product's MCP server for outside agents: a personal token, read-only, and the outside agent sees what the
// token's owner sees. The attacks: no token, another person's or workspace's token, revoked, expired, of someone
// who left the workspace; a private channel through search and fetch; a restricted wiki page and an issue of a
// private channel by id; and whoever leaves the private channel stops reading at once.

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@mcp.test`;

async function ok(res: Promise<Called>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Mcp");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  const board = await seedChannel(server, workspaceId, {
    name: "board",
    visibility: "private",
    members: [ana, beto],
  });
  return { w: ws(workspaceId), workspaceId, general, board, ana, beto, caio };
}

const newToken = async (who: Person, w: string, name: string) =>
  (await ok(call(who, "POST", `${w}/mcp-tokens`, { name }), 201)) as {
    id: string;
    token: string;
    hint: string;
  };

async function message(workspaceId: string, channelId: string, who: Person, text: string) {
  const id = newId("msg");
  await server.deps.db.insert(schema.messages).values({
    id,
    workspaceId,
    channelId,
    authorKind: "person",
    authorId: who.user.id,
    body: text,
    meta: {},
  });
  await reindex(server.deps, { kind: "message", id });
  return id;
}

interface RpcReply {
  result: {
    protocolVersion: string;
    capabilities?: { tools?: unknown; resources?: unknown };
    serverInfo: { name: string };
    tools: { name: string; annotations: { readOnlyHint: boolean } }[];
    resources?: { uri: string; name: string; title?: string; mimeType?: string }[];
    resourceTemplates?: { uriTemplate: string; name: string; mimeType?: string }[];
    contents?: { uri: string; mimeType?: string; text?: string }[];
    content: { text: string }[];
    isError: boolean;
  };
  error: { code: number; message: string };
}

let rpcId = 0;
const post = (token: string | null, body: string) =>
  fetch(`${server.url}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
async function rpc(token: string | null, method: string, params?: unknown) {
  const res = await post(token, JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }));
  return { status: res.status, body: (res.status === 200 ? await res.json() : {}) as RpcReply };
}
const tool = async (token: string, name: string, args: unknown) =>
  (await rpc(token, "tools/call", { name, arguments: args })).body.result;
const text = async (token: string, name: string, args: unknown) =>
  (await tool(token, name, args)).content[0]?.text ?? "";

const NOT_VISIBLE = "Not found or not visible to you.";

describe("the product's MCP server", () => {
  test("handshake, read-only tools and a notification without an answer", async () => {
    const t = await team();
    const { token } = await newToken(t.beto, t.w, "Coding assistant");
    const initRes = await post(
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("content-type")).toContain("application/json");
    const init = { status: initRes.status, body: (await initRes.json()) as RpcReply };
    expect(init.body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: PRODUCT.slug },
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
      },
    });
    expect(
      (await rpc(token, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion,
    ).toBe("2025-11-25");
    const tools = (await rpc(token, "tools/list")).body.result.tools;
    expect(tools.map((x) => x.name)).toEqual(["search", "fetch", "list_channels"]);
    expect(tools.every((x) => x.annotations.readOnlyHint)).toBe(true);
    const templates = (await rpc(token, "resources/templates/list")).body.result.resourceTemplates ?? [];
    expect(templates.map((x) => x.uriTemplate)).toEqual(["vanr://wiki/{slug}", "vanr://issues/{number}"]);
    const note = await post(token, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(note.status).toBe(202);
    expect((await rpc(token, "prompts/list")).body.error.code).toBe(-32601);
    expect((await rpc(token, "tools/call", { name: "post_message", arguments: {} })).body.error.code).toBe(
      -32602,
    );
    expect(
      (await fetch(`${server.url}/api/mcp`, { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${server.url}/api/mcp`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(405);
  });

  test("searches and reads what the token's owner reads; another's private channel shows neither by search nor by id", async () => {
    const t = await team();
    await message(t.workspaceId, t.general, t.ana, "quarterly budget approved");
    const secret = await message(t.workspaceId, t.board, t.ana, "secret budget of the board: layoffs");
    await ok(
      call(t.ana, "POST", `${t.w}/wiki/pages`, { title: "Budget handbook", body: "How to ask for budget." }),
      201,
    );

    const beto = (await newToken(t.beto, t.w, "beto")).token;
    const caio = (await newToken(t.caio, t.w, "caio")).token;

    const seenByBeto = await text(beto, "search", { query: "budget" });
    expect(seenByBeto).toContain("layoffs");
    expect(seenByBeto).toContain("quarterly");

    const seenByCaio = await text(caio, "search", { query: "budget" });
    expect(seenByCaio).toContain("quarterly");
    expect(seenByCaio).not.toContain("layoffs");
    // With the id in hand (leaked some other way), fetch denies too, with the same answer as "doesn't exist".
    const denied = await tool(caio, "fetch", { kind: "message", id: secret });
    expect(denied).toMatchObject({ isError: true, content: [{ text: NOT_VISIBLE }] });
    expect((await tool(caio, "fetch", { kind: "message", id: "msg_nope" })).content[0]?.text).toBe(
      NOT_VISIBLE,
    );
    expect(await text(beto, "fetch", { kind: "message", id: secret })).toContain("layoffs");
    expect(await text(caio, "list_channels", {})).not.toContain("board");
    expect(await text(beto, "list_channels", {})).toContain("#board (private)");
    expect(await text(caio, "fetch", { kind: "wiki", id: "budget-handbook" })).toContain("How to ask");

    // Beto leaves the private channel: his token stops reading at once.
    await ok(call(t.ana, "DELETE", `${t.w}/channels/${t.board}/members/people/${t.beto.user.id}`), 204);
    expect(await text(beto, "search", { query: "layoffs" })).not.toContain("layoffs");
    expect((await tool(beto, "fetch", { kind: "message", id: secret })).content[0]?.text).toBe(NOT_VISIBLE);
  });

  test("a restricted wiki page and an issue of a private channel are not found for whoever doesn't read them", async () => {
    const t = await team();
    const page = await ok(
      call(t.ana, "POST", `${t.w}/wiki/pages`, { title: "Salary table", body: "SECRET salaries" }),
      201,
    );
    // Through the route, as the screen does: the search index learns the new audience, and the slug gets a new end.
    const restricted = await ok(
      call(t.ana, "PUT", `${t.w}/wiki/pages/${page.slug}/access`, {
        access: { kind: "private", userIds: [t.ana.user.id], agentIds: [] },
      }),
    );
    const issue = await ok(
      call(t.ana, "POST", `${t.w}/issues`, {
        title: "Board plan",
        description: "SECRET plan",
        channelId: t.board,
      }),
      201,
    );
    const ana = (await newToken(t.ana, t.w, "ana")).token;
    const beto = (await newToken(t.beto, t.w, "beto")).token;
    const caio = (await newToken(t.caio, t.w, "caio")).token;

    expect(await text(ana, "fetch", { kind: "wiki", id: restricted.slug })).toContain("SECRET salaries");
    expect((await tool(caio, "fetch", { kind: "wiki", id: restricted.slug })).content[0]?.text).toBe(
      NOT_VISIBLE,
    );
    expect(await text(beto, "fetch", { kind: "issue", id: `#${issue.number}` })).toContain("SECRET plan");
    expect((await tool(caio, "fetch", { kind: "issue", id: String(issue.number) })).content[0]?.text).toBe(
      NOT_VISIBLE,
    );
    expect((await tool(caio, "fetch", { kind: "issue", id: "99999999999" })).content[0]?.text).toBe(
      NOT_VISIBLE,
    );
    expect(await text(caio, "search", { query: "SECRET" })).toBe("No results.");
  });

  test("tokens: none, invalid, revoked, expired, of someone who left the workspace, and another person's", async () => {
    const t = await team();
    expect((await rpc(null, "tools/list")).status).toBe(401);
    expect((await rpc(`${PRODUCT.slug}mcp_nope`, "tools/list")).status).toBe(401);
    expect((await rpc("Bearer", "tools/list")).status).toBe(401);
    const bare = await post(null, "{}");
    expect(bare.headers.get("www-authenticate")).toBe('Bearer realm="mcp"');

    const created = await newToken(t.beto, t.w, "laptop");
    expect(created.token).toStartWith(`${PRODUCT.slug}mcp_`);
    expect(created.hint).toBe(created.token.slice(-4));
    const [stored] = await server.deps.db
      .select()
      .from(schema.mcpTokens)
      .where(eq(schema.mcpTokens.id, created.id));
    expect(stored?.tokenHash).not.toContain(created.token);
    expect(JSON.stringify(await ok(call(t.beto, "GET", `${t.w}/mcp-tokens`)))).not.toContain(created.token);
    expect((await rpc(created.token, "tools/list")).status).toBe(200);
    const [listed] = await ok(call(t.beto, "GET", `${t.w}/mcp-tokens`));
    expect(listed.lastUsedAt).not.toBeNull();
    const listing = await t.beto.browser.json(`${t.w}/mcp-tokens`, "GET");
    expect(listing.headers.get("cache-control")).toBe("private, no-store");

    // Another person neither sees nor revokes Beto's token.
    expect(await ok(call(t.caio, "GET", `${t.w}/mcp-tokens`))).toEqual([]);
    expect((await call(t.caio, "DELETE", `${t.w}/mcp-tokens/${created.id}`)).status).toBe(404);
    expect((await rpc(created.token, "tools/list")).status).toBe(200);

    await ok(call(t.beto, "DELETE", `${t.w}/mcp-tokens/${created.id}`), 204);
    expect((await rpc(created.token, "tools/list")).status).toBe(401);
    expect((await call(t.beto, "DELETE", `${t.w}/mcp-tokens/${created.id}`)).status).toBe(404);

    const old = await newToken(t.beto, t.w, "old");
    await server.deps.db
      .update(schema.mcpTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.mcpTokens.id, old.id));
    expect((await rpc(old.token, "tools/list")).status).toBe(401);

    const left = await newToken(t.beto, t.w, "left");
    const isBeto = and(
      eq(schema.members.workspaceId, t.workspaceId),
      eq(schema.members.userId, t.beto.user.id),
    );
    const [membership] = await server.deps.db.select().from(schema.members).where(isBeto);
    await ok(call(t.ana, "DELETE", `${t.w}/members/${t.beto.user.id}`), 204);
    expect((await rpc(left.token, "tools/list")).status).toBe(401);
    // Back in the workspace, the old token stays dead.
    if (membership) await server.deps.db.insert(schema.members).values(membership);
    expect((await rpc(left.token, "tools/list")).status).toBe(401);
  });

  test("attack: a token request that passed the membership check before a removal makes no token", async () => {
    const t = await team();
    const isBeto = and(
      eq(schema.members.workspaceId, t.workspaceId),
      eq(schema.members.userId, t.beto.user.id),
    );
    const [row] = await server.deps.db.select().from(schema.members).where(isBeto);
    if (!row) throw new Error("seed missing");
    // What the request read before the removal committed.
    const stale = { workspaceId: t.workspaceId, userId: t.beto.user.id, role: row.role, handle: row.handle };
    await removeMember(server.deps.db, {
      workspaceId: t.workspaceId,
      actorId: t.ana.user.id,
      target: t.beto.user.id,
      at: new Date(),
    });
    const late = await createMcpToken(server.deps, stale, "during removal").catch((e: unknown) => e);
    expect(late instanceof Error && "status" in late ? late.status : late).toBe(404);
    await joinWorkspace(server.deps.db, {
      workspaceId: t.workspaceId,
      userId: t.beto.user.id,
      name: "Beto",
      role: "member",
    });
    const tokens = await server.deps.db
      .select()
      .from(schema.mcpTokens)
      .where(eq(schema.mcpTokens.userId, t.beto.user.id));
    expect(tokens.length).toBe(0);
  });

  test("a token's creation locks the workspace's row before the member's, in a removal's order (no deadlock)", async () => {
    const t = await team();
    const locks: string[] = [];
    // The same database, with the statements written down: PGlite has one connection, so the two transactions
    // can't be run against each other here; the order they take their locks in is what keeps them apart.
    const db = drizzle({
      client: (server.deps.db as unknown as { $client: never }).$client,
      schema,
      logger: {
        logQuery(query) {
          const m = /from "(\w+)"[\s\S]* for (update|share|key share|no key update)$/.exec(query);
          if (m) locks.push(`${m[1]} ${m[2]}`);
        },
      },
    });
    const [row] = await db
      .select()
      .from(schema.members)
      .where(and(eq(schema.members.workspaceId, t.workspaceId), eq(schema.members.userId, t.beto.user.id)));
    if (!row) throw new Error("seed missing");
    const me = { workspaceId: t.workspaceId, userId: t.beto.user.id, role: row.role, handle: row.handle };
    await createMcpToken({ ...server.deps, db }, me, "ordered");
    expect(locks).toEqual(["workspaces key share", "members update"]);
    locks.length = 0;
    await removeMember(db, {
      workspaceId: t.workspaceId,
      actorId: t.ana.user.id,
      target: t.beto.user.id,
      at: new Date(),
    });
    expect(locks[0]).toBe("workspaces update");
  });

  test("one workspace's token doesn't read another; the token cap; invalid bodies", async () => {
    const a = await team();
    const b = await team();
    await message(b.workspaceId, b.general, b.ana, "the other workspace's zebra secret");
    expect(await text((await newToken(b.ana, b.w, "b")).token, "search", { query: "zebra" })).toContain(
      "zebra",
    );
    const token = (await newToken(a.ana, a.w, "a")).token;
    expect(await text(token, "search", { query: "zebra" })).toBe("No results.");
    // Search finds only what fetch opens.
    expect((await tool(token, "search", { query: "zebra", kinds: ["file"] })).isError).toBe(true);

    for (let i = 1; i <= MCP_TOKENS_MAX; i++) await newToken(a.caio, a.w, `t${i}`);
    expect((await call(a.caio, "POST", `${a.w}/mcp-tokens`, { name: "too many" })).status).toBe(409);

    expect(((await (await post(token, "{nope")).json()) as RpcReply).error.code).toBe(-32700);
    const batch = await post(token, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(((await batch.json()) as RpcReply).error.code).toBe(-32600);
    const huge = await post(
      token,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "x".repeat(70_000) } }),
    );
    expect(huge.status).toBe(413);
    expect((await tool(token, "search", { query: "a" })).isError).toBe(true);
    // Preserve base's accepted numeric JSON-RPC request IDs (unsafe integers and fractional numbers).
    for (const numId of [9007199254740992, 1.5]) {
      const res = await post(token, JSON.stringify({ jsonrpc: "2.0", id: numId, method: "ping" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ jsonrpc: "2.0", id: numId, result: {} });
    }
  });

  test("MCP resources (vanr://wiki and vanr://issues) enforce viewer scope, revocation, and workspace isolation", async () => {
    const a = await team();
    const b = await team();

    const pubPage = await ok(
      call(a.ana, "POST", `${a.w}/wiki/pages`, { title: "Team handbook", body: "Public handbook text." }),
      201,
    );
    const secretPageRaw = await ok(
      call(a.ana, "POST", `${a.w}/wiki/pages`, { title: "Exec comp", body: "TOP SECRET COMP" }),
      201,
    );
    const secretPage = await ok(
      call(a.ana, "PUT", `${a.w}/wiki/pages/${secretPageRaw.slug}/access`, {
        access: { kind: "private", userIds: [a.ana.user.id], agentIds: [] },
      }),
    );
    const pubIssue = await ok(
      call(a.ana, "POST", `${a.w}/issues`, { title: "Public bug", description: "Fix login button" }),
      201,
    );
    const boardIssue = await ok(
      call(a.ana, "POST", `${a.w}/issues`, {
        title: "Board secret issue",
        description: "SECRET board merger",
        channelId: a.board,
      }),
      201,
    );
    const otherWsPage = await ok(
      call(b.ana, "POST", `${b.w}/wiki/pages`, { title: "Other ws", body: "OTHER WORKSPACE SECRET" }),
      201,
    );
    const otherWsIssue = await ok(
      call(b.ana, "POST", `${b.w}/issues`, { title: "Other ws issue", description: "OTHER WS ISSUE" }),
      201,
    );

    const anaCreated = await newToken(a.ana, a.w, "ana-res");
    const betoToken = (await newToken(a.beto, a.w, "beto-res")).token;
    const caioToken = (await newToken(a.caio, a.w, "caio-res")).token;

    // resources/list is viewer-scoped: Ana sees all 4 in workspace A, Beto sees 3 (not Exec comp), Caio sees 2.
    const anaUris = ((await rpc(anaCreated.token, "resources/list")).body.result.resources ?? []).map(
      (r) => r.uri,
    );
    expect(anaUris).toContain(`vanr://wiki/${pubPage.slug}`);
    expect(anaUris).toContain(`vanr://wiki/${secretPage.slug}`);
    expect(anaUris).toContain(`vanr://issues/${pubIssue.number}`);
    expect(anaUris).toContain(`vanr://issues/${boardIssue.number}`);
    expect(anaUris).not.toContain(`vanr://wiki/${otherWsPage.slug}`);

    const caioUris = ((await rpc(caioToken, "resources/list")).body.result.resources ?? []).map((r) => r.uri);
    expect(caioUris).toContain(`vanr://wiki/${pubPage.slug}`);
    expect(caioUris).toContain(`vanr://issues/${pubIssue.number}`);
    expect(caioUris).not.toContain(`vanr://wiki/${secretPage.slug}`);
    expect(caioUris).not.toContain(`vanr://issues/${boardIssue.number}`);

    // Allowed reads return Markdown over 200 application/json.
    const wikiRead = await rpc(anaCreated.token, "resources/read", {
      uri: `vanr://wiki/${secretPage.slug}`,
    });
    expect(wikiRead.status).toBe(200);
    expect(wikiRead.body.result.contents?.[0]).toMatchObject({
      uri: `vanr://wiki/${secretPage.slug}`,
      mimeType: "text/markdown",
    });
    expect(wikiRead.body.result.contents?.[0]?.text).toContain("TOP SECRET COMP");

    const issueRead = await rpc(betoToken, "resources/read", {
      uri: `vanr://issues/${boardIssue.number}`,
    });
    expect(issueRead.body.result.contents?.[0]?.text).toContain("SECRET board merger");

    // Denied reads return the exact same -32002 error as missing resources (no existence leak).
    const deniedWiki = await rpc(caioToken, "resources/read", { uri: `vanr://wiki/${secretPage.slug}` });
    const missingWiki = await rpc(caioToken, "resources/read", { uri: "vanr://wiki/does-not-exist" });
    expect(deniedWiki.body.error.code).toBe(-32002);
    expect(deniedWiki.body.error).toEqual(missingWiki.body.error);

    const deniedIssue = await rpc(caioToken, "resources/read", {
      uri: `vanr://issues/${boardIssue.number}`,
    });
    const missingIssue = await rpc(caioToken, "resources/read", { uri: "vanr://issues/99999" });
    expect(deniedIssue.body.error.code).toBe(-32002);
    expect(deniedIssue.body.error).toEqual(missingIssue.body.error);

    // Cross-workspace reads fail identically.
    const crossWsWiki = await rpc(anaCreated.token, "resources/read", {
      uri: `vanr://wiki/${otherWsPage.slug}`,
    });
    expect(crossWsWiki.body.error).toEqual(missingWiki.body.error);
    const crossWsIssue = await rpc(anaCreated.token, "resources/read", {
      uri: `vanr://issues/${otherWsIssue.number}`,
    });
    expect(crossWsIssue.body.result.contents?.[0]?.text).not.toContain("OTHER WS ISSUE");

    // Out-of-scope resource URI schemes are refused (zero permission widening).
    expect((await rpc(anaCreated.token, "resources/read", { uri: "vanr://bases/1" })).body.error.code).toBe(
      -32602,
    );
    expect(
      (await rpc(anaCreated.token, "resources/read", { uri: "file:///etc/passwd" })).body.error.code,
    ).toBe(-32602);

    // Losing private channel membership immediately revokes resource access.
    await ok(call(a.ana, "DELETE", `${a.w}/channels/${a.board}/members/people/${a.beto.user.id}`), 204);
    expect(
      (await rpc(betoToken, "resources/read", { uri: `vanr://issues/${boardIssue.number}` })).body.error.code,
    ).toBe(-32002);

    // Revoking the token immediately returns 401 on resources endpoints.
    await ok(call(a.ana, "DELETE", `${a.w}/mcp-tokens/${anaCreated.id}`), 204);
    expect((await rpc(anaCreated.token, "resources/list")).status).toBe(401);
    expect(
      (await rpc(anaCreated.token, "resources/read", { uri: `vanr://wiki/${pubPage.slug}` })).status,
    ).toBe(401);
  });

  test("wiki resources/list pushes its 200-item limit into SQL while preserving visibility and direct reads", async () => {
    const t = await team();
    const now = new Date();
    const rows = Array.from({ length: 205 }, (_, i) => {
      const idx = String(i + 1).padStart(3, "0");
      return {
        id: newId("page"),
        workspaceId: t.workspaceId,
        slug: `bulk-page-${idx}`,
        title: `Bulk Page ${idx}`,
        folder: "",
        body: `Body for page ${idx}`,
        createdBy: { type: "person" as const, id: t.ana.user.id },
        updatedBy: { type: "person" as const, id: t.ana.user.id },
        createdAt: now,
        updatedAt: now,
      };
    });
    await server.deps.db.insert(schema.knowledgePages).values(rows);
    const { token } = await newToken(t.caio, t.w, "bulk-list");
    const listed = (await rpc(token, "resources/list")).body.result.resources ?? [];
    const wikiResources = listed.filter((r) => r.uri.startsWith("vanr://wiki/"));
    expect(wikiResources).toHaveLength(200);
    expect(wikiResources[0]?.uri).toBe("vanr://wiki/bulk-page-001");
    expect(wikiResources[199]?.uri).toBe("vanr://wiki/bulk-page-200");
    // Direct read remains unbounded past the 200-item listing cap.
    const read205 = await rpc(token, "resources/read", { uri: "vanr://wiki/bulk-page-205" });
    expect(read205.status).toBe(200);
    expect(read205.body.result.contents?.[0]?.text).toContain("Body for page 205");
  });
});
