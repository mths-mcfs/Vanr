import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SCOPES, MCP_SCOPES, type McpScope } from "@vanr/contract";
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
import { swapPrincipal } from "./principal";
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

const newToken = async (who: Person, w: string, name: string, scopes?: readonly McpScope[]) =>
  (await ok(call(who, "POST", `${w}/mcp-tokens`, scopes ? { name, scopes } : { name }), 201)) as {
    id: string;
    token: string;
    hint: string;
    scopes: McpScope[];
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
    instructions?: string;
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

  test("token scopes: default, deduplicated/normalized, validation errors, and strict scope gating", async () => {
    const t = await team();
    await message(t.workspaceId, t.general, t.ana, "scopecheck chat needle");
    const page = await ok(
      call(t.ana, "POST", `${t.w}/wiki/pages`, { title: "Scopecheck wiki", body: "scopecheck wiki needle" }),
      201,
    );
    const issue = await ok(
      call(t.ana, "POST", `${t.w}/issues`, {
        title: "Scopecheck issue",
        description: "scopecheck issue needle",
      }),
      201,
    );

    // Validation: empty array and unknown scope rejected with 400.
    expect((await call(t.ana, "POST", `${t.w}/mcp-tokens`, { name: "empty", scopes: [] })).status).toBe(400);
    expect(
      (await call(t.ana, "POST", `${t.w}/mcp-tokens`, { name: "bad", scopes: ["chat", "admin"] })).status,
    ).toBe(400);

    // Default scopes when omitted.
    const def = await newToken(t.ana, t.w, "default");
    expect(def.scopes).toEqual([...DEFAULT_MCP_SCOPES]);
    // Out-of-order duplicates are deduplicated and normalized to canonical MCP_SCOPES order.
    const custom = await newToken(t.ana, t.w, "custom", ["calendar", "chat", "calendar"]);
    expect(custom.scopes).toEqual(["chat", "calendar"]);
    const listed = (await ok(call(t.ana, "GET", `${t.w}/mcp-tokens`))) as {
      id: string;
      scopes: McpScope[];
    }[];
    expect(listed.find((x) => x.id === custom.id)?.scopes).toEqual(["chat", "calendar"]);

    // Default token is denied on all opt-in scopes (tools and resources).
    for (const deniedTool of [
      "list_bases",
      "query_base",
      "list_files",
      "read_file",
      "list_memories",
      "read_memory",
      "list_calendar_events",
      "get_calendar_event",
    ]) {
      expect((await rpc(def.token, "tools/call", { name: deniedTool, arguments: {} })).body.error.code).toBe(
        -32602,
      );
    }
    for (const uri of ["vanr://bases/1", "vanr://drive/1", "vanr://memories/1", "vanr://calendar/1"]) {
      expect((await rpc(def.token, "resources/read", { uri })).body.error.code).toBe(-32602);
    }

    // Narrow calendar-only token cannot list or call chat/wiki/issues tools or resources.
    const calOnly = await newToken(t.ana, t.w, "cal-only", ["calendar"]);
    const calInit = (await rpc(calOnly.token, "initialize", { protocolVersion: "2025-11-25" })).body.result;
    expect(calInit.instructions).toContain("calendar");
    expect(calInit.instructions).not.toContain("list_channels");
    expect(calInit.instructions).not.toContain("vanr://wiki");
    const calTools = (await rpc(calOnly.token, "tools/list")).body.result.tools;
    expect(calTools.map((x) => x.name)).toEqual(["list_calendar_events", "get_calendar_event"]);
    expect(calTools.every((x) => x.annotations.readOnlyHint)).toBe(true);
    const calTemplates =
      (await rpc(calOnly.token, "resources/templates/list")).body.result.resourceTemplates ?? [];
    expect(calTemplates.map((x) => x.uriTemplate)).toEqual(["vanr://calendar/{eventId}"]);
    for (const deniedTool of ["search", "fetch", "list_channels"]) {
      expect(
        (await rpc(calOnly.token, "tools/call", { name: deniedTool, arguments: {} })).body.error.code,
      ).toBe(-32602);
    }
    expect(
      (await rpc(calOnly.token, "resources/read", { uri: `vanr://wiki/${page.slug}` })).body.error.code,
    ).toBe(-32602);
    expect(
      (await rpc(calOnly.token, "resources/read", { uri: `vanr://issues/${issue.number}` })).body.error.code,
    ).toBe(-32602);

    // Chat-only token intersects search kinds and denies wiki/issue fetch without leaking.
    const chatOnly = await newToken(t.ana, t.w, "chat-only", ["chat"]);
    const chatSearchAll = await text(chatOnly.token, "search", {
      query: "scopecheck",
      kinds: ["message", "wiki", "issue"],
    });
    expect(chatSearchAll).toContain("chat needle");
    expect(chatSearchAll).not.toContain("wiki needle");
    expect(chatSearchAll).not.toContain("issue needle");
    const chatSearchWikiOnly = await tool(chatOnly.token, "search", {
      query: "scopecheck",
      kinds: ["wiki"],
    });
    expect(chatSearchWikiOnly).toMatchObject({ isError: true, content: [{ text: NOT_VISIBLE }] });
    expect(await tool(chatOnly.token, "fetch", { kind: "wiki", id: page.slug })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(chatOnly.token, "fetch", { kind: "issue", id: String(issue.number) })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(
      (await rpc(chatOnly.token, "resources/templates/list")).body.result.resourceTemplates ?? [],
    ).toEqual([]);
  });

  test("full-scope tokens read bases, drive, memories and calendar while enforcing visibility, workspace isolation and revocation", async () => {
    const a = await team();
    const b = await team();

    // ---- Seed Bases ----
    const secretWikiRaw = await ok(
      call(a.ana, "POST", `${a.w}/wiki/pages`, { title: "Private Base Host", body: "Secret host" }),
      201,
    );
    const secretWiki = await ok(
      call(a.ana, "PUT", `${a.w}/wiki/pages/${secretWikiRaw.slug}/access`, {
        access: { kind: "private", userIds: [a.ana.user.id], agentIds: [] },
      }),
    );
    const baseA = await ok(
      call(a.ana, "POST", `${a.w}/bases`, { title: "Roadmap", pageSlug: secretWiki.slug }),
      201,
    );
    const tableA = baseA.tables[0];
    await ok(
      call(a.ana, "POST", `${a.w}/bases/${baseA.id}/tables/${tableA.id}/rows`, {
        props: { [tableA.titlePropId]: "Launch Q4" },
      }),
      201,
    );
    const baseB = await ok(call(b.ana, "POST", `${b.w}/bases`, { title: "Other WS Base" }), 201);

    // ---- Seed Drive ----
    const docPublic = await ok(
      call(a.ana, "POST", `${a.w}/files`, {
        title: "Public Spec",
        content: { kind: "document", markdown: "Public drive spec body." },
      }),
    );
    const docPrivate = await ok(
      call(a.ana, "POST", `${a.w}/files`, {
        title: "Board Financials",
        channelId: a.board,
        content: { kind: "document", markdown: "SECRET board financials." },
      }),
    );
    const docTrashed = await ok(
      call(a.ana, "POST", `${a.w}/files`, {
        title: "Trashed Draft",
        content: { kind: "document", markdown: "Should not appear" },
      }),
    );
    await ok(call(a.ana, "DELETE", `${a.w}/files/${docTrashed.id}`), 204);
    const docOtherWs = await ok(
      call(b.ana, "POST", `${b.w}/files`, {
        title: "Other WS File",
        content: { kind: "document", markdown: "OTHER WS DRIVE SECRET" },
      }),
    );
    // Binary PNG upload (must return metadata notice, never raw binary bytes).
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const binForm = new FormData();
    binForm.append("file", new File([pngBytes], "logo.png", { type: "image/png" }));
    binForm.append("title", "Company Logo");
    const binUploadRes = await a.ana.browser.fetch(`${a.w}/files/files`, { method: "POST", body: binForm });
    expect(binUploadRes.status).toBe(200);
    const binFile = (await binUploadRes.json()) as { id: string };
    // Uploaded UTF-8 text file (must return text preview).
    const txtForm = new FormData();
    txtForm.append("file", new File(["hello from uploaded readme"], "readme.txt", { type: "text/plain" }));
    txtForm.append("title", "Uploaded Readme");
    const txtUploadRes = await a.ana.browser.fetch(`${a.w}/files/files`, { method: "POST", body: txtForm });
    expect(txtUploadRes.status).toBe(200);
    const txtFile = (await txtUploadRes.json()) as { id: string };

    // ---- Seed Memories ----
    const wsMem = await ok(
      call(a.ana, "POST", `${a.w}/memories`, {
        scope: "workspace",
        path: "guidelines.md",
        text: "Workspace guideline: ship clean code.",
      }),
      201,
    );
    const anaPersonalMem = await ok(
      call(a.ana, "POST", `${a.w}/memories`, {
        scope: "person",
        path: "prefs.md",
        text: "ANA PERSONAL SECRET PREFERENCE",
      }),
      201,
    );
    const caioPersonalMem = await ok(
      call(a.caio, "POST", `${a.w}/memories`, {
        scope: "person",
        path: "prefs.md",
        text: "CAIO PERSONAL NOTE",
      }),
      201,
    );
    const agentId = newId("ag");
    await swapPrincipal(server.deps.db, {
      id: agentId,
      workspaceId: a.workspaceId,
      name: "Helper",
      handle: "helper",
      model: "fake",
      ownerUserId: a.ana.user.id,
      appearance: { color: "blue", eyes: "round", adornment: "none" },
    });
    const confinedMemId = newId("mem");
    const publicAgentMemId = newId("mem");
    await server.deps.db.insert(schema.memories).values([
      {
        id: confinedMemId,
        workspaceId: a.workspaceId,
        agentId,
        scope: "agent",
        channelId: a.board,
        text: "SECRET BOARD LESSON",
        kind: "lesson",
        source: "feedback",
        origin: {
          by: { type: "person", id: a.ana.user.id },
          name: "ana",
          channel: "board",
          at: new Date().toISOString(),
        },
      },
      {
        id: publicAgentMemId,
        workspaceId: a.workspaceId,
        agentId,
        scope: "agent",
        channelId: null,
        text: "Public agent tip",
        kind: "fact",
        source: "conversation",
        origin: {
          by: { type: "person", id: a.ana.user.id },
          name: "ana",
          channel: "board",
          at: new Date().toISOString(),
        },
      },
    ]);
    const otherWsMem = await ok(
      call(b.ana, "POST", `${b.w}/memories`, {
        scope: "workspace",
        path: "other.md",
        text: "OTHER WS MEMORY SECRET",
      }),
      201,
    );

    // ---- Seed Calendar ----
    const now = server.deps.now();
    const in1h = new Date(now.getTime() + 3_600_000).toISOString();
    const in2h = new Date(now.getTime() + 7_200_000).toISOString();
    const publicEvt = await ok(
      call(a.ana, "POST", `${a.w}/calendar/events`, {
        title: "All Hands",
        start: in1h,
        end: in2h,
        description: "Workspace-wide update",
      }),
      201,
    );
    const privateEvt = await ok(
      call(a.ana, "POST", `${a.w}/calendar/events`, {
        title: "Board 1:1",
        start: in1h,
        end: in2h,
        participants: [
          { type: "person", id: a.ana.user.id },
          { type: "person", id: a.beto.user.id },
        ],
        description: "SECRET exec sync",
      }),
      201,
    );
    const otherWsEvt = await ok(
      call(b.ana, "POST", `${b.w}/calendar/events`, {
        title: "Other WS Sync",
        start: in1h,
        end: in2h,
      }),
      201,
    );

    const anaFull = await newToken(a.ana, a.w, "ana-full", [...MCP_SCOPES]);
    const betoFull = await newToken(a.beto, a.w, "beto-full", [...MCP_SCOPES]);
    const caioFull = await newToken(a.caio, a.w, "caio-full", [...MCP_SCOPES]);

    // All tools in full scope are strictly read-only.
    const allTools = (await rpc(anaFull.token, "tools/list")).body.result.tools;
    expect(allTools.map((x) => x.name)).toEqual([
      "search",
      "fetch",
      "list_channels",
      "list_bases",
      "query_base",
      "list_files",
      "read_file",
      "list_memories",
      "read_memory",
      "list_calendar_events",
      "get_calendar_event",
    ]);
    expect(allTools.every((x) => x.annotations.readOnlyHint)).toBe(true);

    // ---- Verify Bases ----
    const anaBases = await text(anaFull.token, "list_bases", {});
    expect(anaBases).toContain("Roadmap");
    expect(anaBases).toContain("Private Base Host");
    expect(anaBases).not.toContain("Other WS Base");
    const caioBases = await text(caioFull.token, "list_bases", {});
    expect(caioBases).toContain("Roadmap");
    expect(caioBases).not.toContain("Private Base Host"); // restricted wiki page link hidden from Caio!
    expect(await text(caioFull.token, "query_base", { baseId: baseA.id })).toContain("Launch Q4");
    expect(await tool(caioFull.token, "query_base", { baseId: baseB.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    const baseRes = await rpc(caioFull.token, "resources/read", { uri: `vanr://bases/${baseA.id}` });
    expect(baseRes.body.result.contents?.[0]?.text).toContain("Launch Q4");
    expect(
      (await rpc(caioFull.token, "resources/read", { uri: `vanr://bases/${baseB.id}` })).body.error.code,
    ).toBe(-32002);

    // ---- Verify Drive ----
    const anaFiles = await text(anaFull.token, "list_files", {});
    expect(anaFiles).toContain("Public Spec");
    expect(anaFiles).toContain("Board Financials");
    expect(anaFiles).not.toContain("Trashed Draft");
    expect(anaFiles).not.toContain("Other WS File");
    const caioFiles = await text(caioFull.token, "list_files", {});
    expect(caioFiles).toContain("Public Spec");
    expect(caioFiles).not.toContain("Board Financials");
    expect(await text(anaFull.token, "read_file", { fileId: docPrivate.id })).toContain(
      "SECRET board financials",
    );
    expect(await tool(caioFull.token, "read_file", { fileId: docPrivate.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(anaFull.token, "read_file", { fileId: docTrashed.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(anaFull.token, "read_file", { fileId: docOtherWs.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    // Binary file returns metadata notice, not raw bytes; text upload returns UTF-8 preview.
    const binRead = await text(anaFull.token, "read_file", { fileId: binFile.id });
    expect(binRead).toContain("Company Logo");
    expect(binRead).toContain("image/png");
    expect(binRead).toContain("raw binary bytes are not returned over MCP");
    expect(binRead).not.toContain("PNG\r\n");
    expect(await text(caioFull.token, "read_file", { fileId: txtFile.id })).toContain(
      "hello from uploaded readme",
    );
    const driveRes = await rpc(caioFull.token, "resources/read", { uri: `vanr://drive/${docPublic.id}` });
    expect(driveRes.body.result.contents?.[0]?.text).toContain("Public drive spec body");
    expect(
      (await rpc(caioFull.token, "resources/read", { uri: `vanr://drive/${docPrivate.id}` })).body.error.code,
    ).toBe(-32002);

    // ---- Verify Memories ----
    const anaMems = await text(anaFull.token, "list_memories", {});
    expect(anaMems).toContain("Workspace guideline");
    expect(anaMems).toContain("ANA PERSONAL SECRET PREFERENCE");
    expect(anaMems).toContain("SECRET BOARD LESSON");
    expect(anaMems).not.toContain("CAIO PERSONAL NOTE");
    expect(anaMems).not.toContain("OTHER WS MEMORY SECRET");

    const caioMems = await text(caioFull.token, "list_memories", {});
    expect(caioMems).toContain("Workspace guideline");
    expect(caioMems).toContain("CAIO PERSONAL NOTE");
    expect(caioMems).toContain("Public agent tip");
    expect(caioMems).not.toContain("ANA PERSONAL SECRET PREFERENCE");
    expect(caioMems).not.toContain("SECRET BOARD LESSON");
    expect(caioMems).not.toContain('"originChannel": "board"'); // private channel origin redacted!

    expect(await tool(caioFull.token, "read_memory", { memoryId: anaPersonalMem.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(caioFull.token, "read_memory", { memoryId: confinedMemId })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(anaFull.token, "read_memory", { memoryId: otherWsMem.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await text(caioFull.token, "read_memory", { memoryId: wsMem.id })).toContain("ship clean code");
    expect(await text(caioFull.token, "read_memory", { memoryId: caioPersonalMem.id })).toContain(
      "CAIO PERSONAL NOTE",
    );
    expect(
      (await rpc(caioFull.token, "resources/read", { uri: `vanr://memories/${anaPersonalMem.id}` })).body
        .error.code,
    ).toBe(-32002);
    expect(
      (await rpc(caioFull.token, "resources/read", { uri: `vanr://memories/${publicAgentMemId}` })).body
        .result.contents?.[0]?.text,
    ).not.toContain("#board");

    // ---- Verify Calendar ----
    const fromIso = new Date(now.getTime() - 3_600_000).toISOString();
    const toIso = new Date(now.getTime() + 86_400_000).toISOString();
    const anaCal = await text(anaFull.token, "list_calendar_events", { from: fromIso, to: toIso });
    expect(anaCal).toContain("All Hands");
    expect(anaCal).toContain("Board 1:1");
    expect(anaCal).not.toContain("Other WS Sync");

    const betoCal = await text(betoFull.token, "list_calendar_events", { from: fromIso, to: toIso });
    expect(betoCal).toContain("All Hands");
    expect(betoCal).toContain("Board 1:1");

    const caioCal = await text(caioFull.token, "list_calendar_events", { from: fromIso, to: toIso });
    expect(caioCal).toContain("All Hands");
    expect(caioCal).not.toContain("Board 1:1");

    expect(await text(betoFull.token, "get_calendar_event", { eventId: privateEvt.id })).toContain(
      "SECRET exec sync",
    );
    expect(await tool(caioFull.token, "get_calendar_event", { eventId: privateEvt.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    expect(await tool(anaFull.token, "get_calendar_event", { eventId: otherWsEvt.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });
    // Bounded date window (max 90 days) enforced.
    const tooFar = new Date(now.getTime() + 100 * 86_400_000).toISOString();
    expect((await tool(anaFull.token, "list_calendar_events", { from: fromIso, to: tooFar })).isError).toBe(
      true,
    );
    const calRes = await rpc(caioFull.token, "resources/read", { uri: `vanr://calendar/${publicEvt.id}` });
    expect(calRes.body.result.contents?.[0]?.text).toContain("All Hands");
    expect(
      (await rpc(caioFull.token, "resources/read", { uri: `vanr://calendar/${privateEvt.id}` })).body.error
        .code,
    ).toBe(-32002);

    // ---- Verify revocation & channel removal ----
    await ok(call(a.ana, "DELETE", `${a.w}/channels/${a.board}/members/people/${a.beto.user.id}`), 204);
    expect(await tool(betoFull.token, "read_file", { fileId: docPrivate.id })).toMatchObject({
      isError: true,
      content: [{ text: NOT_VISIBLE }],
    });

    await ok(call(a.ana, "DELETE", `${a.w}/mcp-tokens/${anaFull.id}`), 204);
    expect((await rpc(anaFull.token, "tools/call", { name: "list_bases", arguments: {} })).status).toBe(401);
    expect(
      (await rpc(anaFull.token, "resources/read", { uri: `vanr://calendar/${publicEvt.id}` })).status,
    ).toBe(401);
  });

  test("query_base packs rows under MAX_TEXT as valid JSON and nextCursor recovers every row without gaps", async () => {
    const t = await team();
    const base = await ok(call(t.ana, "POST", `${t.w}/bases`, { title: "Wide Catalog" }), 201);
    const table = base.tables[0];
    const extraDefs = Array.from({ length: 6 }, (_, i) => ({
      id: `col_${i}`,
      name: `Notes ${i}`,
      type: "text" as const,
    }));
    await ok(
      call(t.ana, "PUT", `${t.w}/bases/${base.id}/tables/${table.id}/schema`, {
        defs: [...table.defs, ...extraDefs],
        parentVersion: table.schemaVersion,
      }),
    );
    const expectedTitles: string[] = [];
    for (let i = 0; i < 10; i++) {
      const rowTitle = `Row ${String(i).padStart(2, "0")}`;
      expectedTitles.push(rowTitle);
      const props: Record<string, string> = { [table.titlePropId]: rowTitle };
      for (let c = 0; c < 6; c++) props[`col_${c}`] = `r${i}-c${c}-${"x".repeat(460)}`;
      await ok(call(t.ana, "POST", `${t.w}/bases/${base.id}/tables/${table.id}/rows`, { props }), 201);
    }

    const token = (await newToken(t.ana, t.w, "bases-wide", ["bases"])).token;
    const seenIds: string[] = [];
    const seenTitles: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const raw = await text(token, "query_base", {
        baseId: base.id,
        limit: 25,
        ...(cursor ? { cursor } : {}),
      });
      expect(raw.length).toBeLessThanOrEqual(20_000);
      const parsed = JSON.parse(raw) as {
        total: number;
        nextCursor: string | null;
        truncated?: boolean;
        rows: { id: string; values: Record<string, string> }[];
      };
      expect(parsed.total).toBe(10);
      expect(parsed.rows.length).toBeGreaterThanOrEqual(1);
      if (pages === 0) {
        expect(parsed.truncated).toBe(true);
        expect(parsed.rows.length).toBeLessThan(10);
        expect(parsed.nextCursor).toBe(String(parsed.rows.length));
      }
      for (const r of parsed.rows) {
        seenIds.push(r.id);
        const titleKey = Object.keys(r.values).find((k) => !k.startsWith("Notes ")) ?? "";
        seenTitles.push(r.values[titleKey] ?? "");
      }
      cursor = parsed.nextCursor;
      pages++;
    } while (cursor !== null && pages < 20);

    expect(pages).toBeGreaterThan(1);
    expect(new Set(seenIds).size).toBe(10);
    expect(seenTitles).toEqual(expectedTitles);
  });

  test("calendar resources/list excludes ended recurring series outside the active window", async () => {
    const t = await team();
    const now = server.deps.now();
    const day = 86_400_000;
    // Series that started 120 days ago and ended after 5 daily occurrences (~115 days ago).
    const endedStart = new Date(now.getTime() - 120 * day);
    const endedEnd = new Date(endedStart.getTime() + 3_600_000);
    const endedSeries = await ok(
      call(t.ana, "POST", `${t.w}/calendar/events`, {
        title: "Old Ended Standup",
        start: endedStart.toISOString(),
        end: endedEnd.toISOString(),
        rule: { freq: "daily", interval: 1, count: 5, timezone: "UTC" },
      }),
      201,
    );
    // Series that started 60 days ago with no end: still active inside [now - 30d, now + 90d].
    const activeSeriesStart = new Date(now.getTime() - 60 * day);
    const activeSeriesEnd = new Date(activeSeriesStart.getTime() + 3_600_000);
    const activeSeries = await ok(
      call(t.ana, "POST", `${t.w}/calendar/events`, {
        title: "Ongoing Weekly Sync",
        start: activeSeriesStart.toISOString(),
        end: activeSeriesEnd.toISOString(),
        rule: { freq: "weekly", interval: 1, timezone: "UTC" },
      }),
      201,
    );
    const upcomingEvt = await ok(
      call(t.ana, "POST", `${t.w}/calendar/events`, {
        title: "Upcoming Review",
        start: new Date(now.getTime() + day).toISOString(),
        end: new Date(now.getTime() + day + 3_600_000).toISOString(),
      }),
      201,
    );

    const token = (await newToken(t.ana, t.w, "cal-res", ["calendar"])).token;
    const uris = ((await rpc(token, "resources/list")).body.result.resources ?? []).map((r) => r.uri);
    expect(uris).not.toContain(`vanr://calendar/${endedSeries.id}`);
    expect(uris).toContain(`vanr://calendar/${activeSeries.id}`);
    expect(uris).toContain(`vanr://calendar/${upcomingEvt.id}`);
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

  test("200-column base with long names budgets columns under MAX_TEXT for 0 rows, 1+ rows, and vanr://bases resource", async () => {
    const t = await team();
    const base = await ok(call(t.ana, "POST", `${t.w}/bases`, { title: "Mega Schema" }), 201);
    const table = base.tables[0];
    const extraDefs = Array.from({ length: 199 }, (_, i) => ({
      id: `wide_col_${String(i).padStart(3, "0")}`,
      name: `Column_${String(i).padStart(3, "0")}_${"n".repeat(88)}`,
      type: "text" as const,
    }));
    await ok(
      call(t.ana, "PUT", `${t.w}/bases/${base.id}/tables/${table.id}/schema`, {
        defs: [...table.defs, ...extraDefs],
        parentVersion: table.schemaVersion,
      }),
    );

    const token = (await newToken(t.ana, t.w, "mega-cols", ["bases"])).token;

    // (a) 0 rows: stays valid JSON <= MAX_TEXT with columnsTruncated & totalColumns.
    const emptyRaw = await text(token, "query_base", { baseId: base.id });
    expect(emptyRaw.length).toBeLessThanOrEqual(20_000);
    const emptyParsed = JSON.parse(emptyRaw) as {
      columns: unknown[];
      columnsTruncated?: boolean;
      totalColumns?: number;
      total: number;
      nextCursor: string | null;
      rows: unknown[];
    };
    expect(emptyParsed.columnsTruncated).toBe(true);
    expect(emptyParsed.totalColumns).toBe(200);
    expect(emptyParsed.columns.length).toBeLessThan(200);
    expect(emptyParsed.total).toBe(0);
    expect(emptyParsed.rows).toEqual([]);
    expect(emptyParsed.nextCursor).toBeNull();

    const emptyRes = await rpc(token, "resources/read", { uri: `vanr://bases/${base.id}` });
    const emptyResText = emptyRes.body.result.contents?.[0]?.text ?? "";
    expect(emptyResText.length).toBeLessThanOrEqual(20_000);
    expect(emptyResText).toContain("Total columns: 200");
    expect(emptyResText).toContain("## Rows");

    // (b) 1+ rows: stays valid JSON <= MAX_TEXT, includes rows, and cursor pagination recovers every row.
    const rowTitles = ["Alpha item", "Beta item", "Gamma item"];
    for (const title of rowTitles) {
      await ok(
        call(t.ana, "POST", `${t.w}/bases/${base.id}/tables/${table.id}/rows`, {
          props: {
            [table.titlePropId]: title,
            wide_col_000: `val-${title}-${"z".repeat(450)}`,
          },
        }),
        201,
      );
    }

    const recovered: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const raw = await text(token, "query_base", {
        baseId: base.id,
        limit: 25,
        ...(cursor ? { cursor } : {}),
      });
      expect(raw.length).toBeLessThanOrEqual(20_000);
      const parsed = JSON.parse(raw) as {
        columnsTruncated?: boolean;
        totalColumns?: number;
        total: number;
        nextCursor: string | null;
        rows: { id: string; values: Record<string, string> }[];
      };
      expect(parsed.columnsTruncated).toBe(true);
      expect(parsed.totalColumns).toBe(200);
      expect(parsed.total).toBe(3);
      expect(parsed.rows.length).toBeGreaterThanOrEqual(1);
      for (const r of parsed.rows) {
        const titleKey = Object.keys(r.values).find((k) => !k.startsWith("Column_")) ?? "";
        recovered.push(r.values[titleKey] ?? "");
      }
      cursor = parsed.nextCursor;
      guard++;
    } while (cursor !== null && guard < 10);

    expect(recovered).toEqual(rowTitles);

    const populatedRes = await rpc(token, "resources/read", { uri: `vanr://bases/${base.id}` });
    const populatedResText = populatedRes.body.result.contents?.[0]?.text ?? "";
    expect(populatedResText.length).toBeLessThanOrEqual(20_000);
    expect(populatedResText).toContain("## Rows");
    expect(populatedResText).toContain("Alpha item");
  });

  test("200-column base with short names and 1 short row keeps all 200 columns intact under MAX_TEXT", async () => {
    const t = await team();
    const base = await ok(call(t.ana, "POST", `${t.w}/bases`, { title: "Compact 200" }), 201);
    const table = base.tables[0];
    const extraDefs = Array.from({ length: 199 }, (_, i) => ({
      id: `c_${String(i + 1).padStart(3, "0")}`,
      name: `Col ${String(i + 1).padStart(3, "0")}`,
      type: "text" as const,
    }));
    await ok(
      call(t.ana, "PUT", `${t.w}/bases/${base.id}/tables/${table.id}/schema`, {
        defs: [...table.defs, ...extraDefs],
        parentVersion: table.schemaVersion,
      }),
    );
    await ok(
      call(t.ana, "POST", `${t.w}/bases/${base.id}/tables/${table.id}/rows`, {
        props: { [table.titlePropId]: "Short row", c_199: "tail value" },
      }),
      201,
    );

    const token = (await newToken(t.ana, t.w, "compact-200", ["bases"])).token;

    const res = await rpc(token, "resources/read", { uri: `vanr://bases/${base.id}` });
    const resText = res.body.result.contents?.[0]?.text ?? "";
    expect(resText.length).toBeLessThanOrEqual(20_000);
    expect(resText).toContain("Total columns: 200");
    expect(resText).toContain("- Col 001 (text)");
    expect(resText).toContain("- Col 199 (text)");
    expect(resText).not.toContain("columns shown");
    expect(resText).toContain("Short row");
    expect(resText).toContain("tail value");

    const raw = await text(token, "query_base", { baseId: base.id });
    expect(raw.length).toBeLessThanOrEqual(20_000);
    const parsed = JSON.parse(raw) as {
      columns: { id: string; name: string }[];
      columnsTruncated?: boolean;
      rows: { id: string; values: Record<string, string> }[];
    };
    expect(parsed.columns).toHaveLength(200);
    expect(parsed.columnsTruncated).toBeUndefined();
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]?.values["Col 199"]).toBe("tail value");
  });

  test("oversized Drive uploads return metadata-only even when extracted text is stored", async () => {
    const t = await team();
    const fileId = newId("file");
    const now = server.deps.now();
    await server.deps.db.insert(schema.files).values({
      id: fileId,
      workspaceId: t.workspaceId,
      title: "Giant Extracted Archive",
      kind: "file",
      version: 1,
      createdBy: { type: "person", id: t.ana.user.id },
      updatedBy: { type: "person", id: t.ana.user.id },
      createdAt: now,
      updatedAt: now,
    });
    await server.deps.db.insert(schema.fileVersions).values({
      fileId,
      version: 1,
      author: { type: "person", id: t.ana.user.id },
      blobKey: `files/${t.workspaceId}/${fileId}/1-oversized`,
      fileName: "huge.txt",
      contentType: "text/plain",
      detectedType: "text/plain",
      size: 3 * 1024 * 1024,
      text: "EXTRACTED_OVERSIZED_SECRET_BODY",
      pages: [{ page: 1, markdown: "EXTRACTED_OVERSIZED_PAGE_BODY" }],
      extractStatus: "ready",
      createdAt: now,
    });

    const token = (await newToken(t.ana, t.w, "drive-oversized", ["drive"])).token;
    const toolOut = await text(token, "read_file", { fileId });
    expect(toolOut).toContain("Giant Extracted Archive");
    expect(toolOut).toContain("Oversized file");
    expect(toolOut).not.toContain("EXTRACTED_OVERSIZED_SECRET_BODY");
    expect(toolOut).not.toContain("EXTRACTED_OVERSIZED_PAGE_BODY");

    const resOut =
      (await rpc(token, "resources/read", { uri: `vanr://drive/${fileId}` })).body.result.contents?.[0]
        ?.text ?? "";
    expect(resOut).toContain("Giant Extracted Archive");
    expect(resOut).toContain("Oversized file");
    expect(resOut).not.toContain("EXTRACTED_OVERSIZED_SECRET_BODY");
    expect(resOut).not.toContain("EXTRACTED_OVERSIZED_PAGE_BODY");
  });
});
