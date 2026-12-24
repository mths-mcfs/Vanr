// The catalog connectors (key and OAuth), the own MCP server and the agent's repositories, end to end through the
// connector routes: the server talks to a real fake MCP server (local HTTP). The catalog's addresses answer from
// the fake, rewritten to the catalog's origin both ways. The Principal Agent calls no MCP tool (S8, #287).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { asc, eq } from "drizzle-orm";
import { integrationSealer, mcpFor, secretsSentBy } from "../src/integrations/connectors";
import { argsValidator, connectionTools } from "../src/integrations/tools";
import type { RunningServer } from "../src/server";
import { startFakeMcp } from "./fake-mcp";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { type Called, call, principalAgent, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const { connections, runEvents, runs } = schema;

const mcp = startFakeMcp();
const keyOnly = startFakeMcp({ keyOnly: true });
/** An MCP server that answers a tool call with an error quoting the Authorization and the query string it got. */
const QUOTED = "quoted-credential-value";
const echoInitFails = false;
const echo = Bun.serve({
  port: 0,
  async fetch(req) {
    const auth = req.headers.get("authorization") ?? "";
    const body = (await req.json()) as { id?: number; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    // An older server: it doesn't know the 2026-07-28 probe.
    if (body.method === "server/discover")
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "Method not found" },
      });
    if (body.method === "initialize" && echoInitFails)
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32000, message: `no session for ${auth}` },
      });
    if (body.method === "initialize")
      return Response.json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "echo", version: "1" },
          },
        },
        { headers: { "mcp-session-id": "s1" } },
      );
    if (body.method === "tools/list")
      return reply({
        tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
      });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      error: { code: -32000, message: `call rejected for ${auth} at ${new URL(req.url).search}` },
    });
  },
});
/**
 * An MCP server whose failure quotes the address it was called at, by `quote`: on `initialize` with `quoteInit`,
 * otherwise on `tools/list`. Without `quote` it answers normally.
 */
let quote: ((url: URL) => string) | null = null;
let quoteInit = false;
const quoting = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { id?: number; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    const fail = (message: string) =>
      Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message } });
    if (body.method === "initialize") {
      if (quote && quoteInit) return fail(quote(new URL(req.url)));
      return Response.json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "quoting", version: "1" },
          },
        },
        { headers: { "mcp-session-id": "s1" } },
      );
    }
    if (body.method === "tools/list" && quote && !quoteInit) return fail(quote(new URL(req.url)));
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
      },
    });
  },
});
/** Runs `work` with the quoting server failing as `how` says. */
async function quoted<T>(how: (url: URL) => string, work: () => Promise<T>, onInit = false): Promise<T> {
  quote = how;
  quoteInit = onInit;
  try {
    return await work();
  } finally {
    quote = null;
    quoteInit = false;
  }
}

const CATALOG_HOSTS = ["mcp.linear.app", "mcp.notion.com", "api.githubcopilot.com"];

/** Each catalog origin answers from the fake MCP server, which speaks of itself by its own origin. */
const external: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!CATALOG_HOSTS.includes(url.hostname)) return fetch(url, init);
    const toCatalog = (s: string) => s.replaceAll(mcp.origin, url.origin);
    const target = new URL(`${url.pathname.replace(/\/$/, "")}${url.search}`, mcp.origin);
    const res = await fetch(target, init);
    const headers = new Headers(res.headers);
    const challenge = headers.get("www-authenticate");
    if (challenge) headers.set("www-authenticate", toCatalog(challenge));
    headers.delete("content-length");
    return new Response(toCatalog(await res.text()), { status: res.status, headers });
  },
  { preconnect: () => {} },
);
const toFake = (s: string) => CATALOG_HOSTS.reduce((v, h) => v.replaceAll(`https://${h}`, mcp.origin), s);

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ env: { ALLOW_PRIVATE_NETWORKS: "true" }, fetchExternal: external });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
  mcp.stop();
  keyOnly.stop();
  echo.stop(true);
  quoting.stop(true);
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@connectors.test`;

async function ok(res: Promise<Called>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}
const code = async (res: Promise<Called>) => (await res).body?.error?.code;
const status = async (res: Promise<Called>) => (await res).status;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const w = ws(workspaceId);
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await principalAgent(ana, workspaceId, { name: "Lia", channelIds: [general] });
  let seq = 0;
  /** Someone (Beto by default) asks Lia for a tool and waits for the run: what the tool gave back. */
  const ask = async (tool: string, input: unknown, opts: { wait?: boolean; who?: Person } = {}) => {
    const body = `@${lia.handle} [[tool:${tool} ${JSON.stringify(input)}]]`;
    const who = opts.who ?? beto;
    const sent = await ok(
      call(who, "POST", `${w}/channels/${general}/messages`, { body, clientId: `c${++seq}` }),
      201,
    );
    if (opts.wait === false) return null;
    await settle(server);
    const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, sent.id));
    if (!run) return null;
    const results = (
      await server.deps.db
        .select()
        .from(runEvents)
        .where(eq(runEvents.runId, run.id))
        .orderBy(asc(runEvents.seq))
    )
      .filter((e) => e.kind === "tool_result")
      .map((e) => e.data as { content: unknown; isError: boolean });
    return {
      result: results.map((r) => String(r.content)).join("\n"),
      failed: results.some((r) => r.isError),
    };
  };
  return { workspaceId, w, general, ana, beto, lia, ask };
}
type Team = Awaited<ReturnType<typeof team>>;

/** Follows the OAuth return as the person's browser (with their cookie), with the `iss` the server sent. */
async function completeOAuth(who: Person, consentUrl: string, fake = mcp) {
  const local = toFake(consentUrl);
  const { code: authCode, state, redirectUri, iss } = await fake.authorize(local);
  expect(redirectUri).toBe(`${server.url}/api/v1/connectors/oauth/callback`);
  const issuer =
    iss === null ? null : consentUrl === local ? iss : iss.replace(mcp.origin, new URL(consentUrl).origin);
  const issParam = issuer === null ? "" : `&iss=${encodeURIComponent(issuer)}`;
  const res = await who.browser.fetch(
    `/api/v1/connectors/oauth/callback?code=${authCode}&state=${state}${issParam}`,
  );
  expect(res.status).toBe(302);
  return { location: res.headers.get("location") ?? "", state };
}

const list = async (t: Team, who: Person = t.ana) =>
  (await ok(call(who, "GET", `${t.w}/connectors`))).connections as {
    id: string;
    connector: string;
    status: string;
  }[];
const servers = async (t: Team, who: Person = t.ana) =>
  (await ok(call(who, "GET", `${t.w}/connectors/custom`))).servers as {
    id: string;
    label: string;
    serverUrl: string;
    queryHidden: boolean;
    tools: { name: string }[];
  }[];
const connectKey = (t: Team, who: Person, input: unknown) => call(who, "POST", `${t.w}/connectors`, input);
const connectCustom = (t: Team, who: Person, input: unknown) =>
  call(who, "POST", `${t.w}/connectors/custom`, input);
const saveTools = (t: Team, id: string, input: unknown) =>
  call(t.ana, "PUT", `${t.w}/connectors/custom/${id}/tools`, input);

/** An own MCP server on the fake with the key, its two tools decided as given. */
async function stock(t: Team, label: string, createAccess: "approval" | "write" = "approval") {
  const started = await ok(
    connectCustom(t, t.ana, { serverUrl: mcp.url, apiKey: mcp.apiKey, label, nextPath: "/" }),
  );
  if (started.status !== "server") throw new Error(`expected server, got ${started.status}`);
  const id: string = started.server.id;
  await ok(
    saveTools(t, id, {
      label,
      tools: [
        { name: "list_items", access: "read", label: "" },
        { name: "create_item", access: createAccess, label: "" },
      ],
    }),
  );
  return id;
}

describe("catalog connectors", () => {
  test(
    "catalog, connect with a key, list, a wrong key, permission and disconnect",
    async () => {
      const t = await team();
      const catalog = await ok(call(t.ana, "GET", "/api/v1/connectors/catalog"));
      expect(catalog.connectors.find((c: { id: string }) => c.id === "linear")).toMatchObject({
        authMethods: ["oauth", "api_key"],
        available: true,
        kind: "hosted_mcp",
      });
      expect(catalog.nativeScopes.map((s: { id: string }) => s.id)).toContain("drive:write");

      const conn = await ok(connectKey(t, t.ana, { connector: "linear", apiKey: mcp.apiKey }), 201);
      expect(conn).toMatchObject({ connector: "linear", label: "Linear", status: "active", revokedAt: null });
      expect((await list(t)).map((c) => c.connector)).toEqual(["linear"]);

      expect(await code(connectKey(t, t.ana, { connector: "linear", apiKey: "wrong-key" }))).toBe(
        "connector.invalid_key",
      );
      expect(await code(connectKey(t, t.ana, { connector: "notion", apiKey: "anything-at-all" }))).toBe(
        "connector.key_unsupported",
      );
      expect(await code(connectKey(t, t.ana, { connector: "none", apiKey: "anything-at-all" }))).toBe(
        "connector.unknown",
      );
      expect(await status(connectKey(t, t.beto, { connector: "linear", apiKey: mcp.apiKey }))).toBe(403);

      expect(await status(call(t.ana, "DELETE", `${t.w}/connectors/${conn.id}`))).toBe(204);
      expect(await list(t)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "OAuth: out, back with the state of who started, and the connection only shows after",
    async () => {
      const t = await team();
      const start = (nextPath: string) =>
        ok(call(t.ana, "POST", `${t.w}/connectors/notion/oauth/start`, { nextPath }));
      const { consentUrl } = await start("https://outside.example/steal");
      expect(consentUrl.startsWith("https://mcp.notion.com/authorize?")).toBe(true);
      expect(new URL(consentUrl).searchParams.get("code_challenge_method")).toBe("S256");
      expect(await list(t)).toEqual([]);

      // Another person with the same state (and the issuer's own iss) completes nobody's connection.
      expect((await completeOAuth(t.beto, consentUrl)).location).toContain("connector_error=state");
      expect(await list(t)).toEqual([]);

      // A nextPath from outside becomes the connectors screen; one from inside is kept.
      const outside = await start("https://outside.example/steal");
      expect((await completeOAuth(t.ana, outside.consentUrl)).location).toBe(
        `/workspace/${t.workspaceId}/settings/connectors?connected=notion`,
      );
      const inside = await start(`/workspace/${t.workspaceId}/agents`);
      expect((await completeOAuth(t.ana, inside.consentUrl)).location).toBe(
        `/workspace/${t.workspaceId}/agents?connected=notion`,
      );
      expect((await list(t)).map((c) => c.connector)).toEqual(["notion", "notion"]);
    },
    SERVER_TEST_MS,
  );
});

describe("own MCP server", () => {
  test(
    "with a key: tools to review, decisions saved, refresh and disconnect",
    async () => {
      const t = await team();
      const started = await ok(
        connectCustom(t, t.ana, { serverUrl: mcp.url, apiKey: mcp.apiKey, label: "Stock", nextPath: "/" }),
      );
      if (started.status !== "server") throw new Error(`expected server, got ${started.status}`);
      expect(
        started.server.tools.map((x: { name: string; proposedAccess: string; confirmed: boolean }) => [
          x.name,
          x.proposedAccess,
          x.confirmed,
        ]),
      ).toEqual([
        ["list_items", "read", false],
        ["create_item", "approval", false],
      ]);
      const id = started.server.id;
      expect((await servers(t, t.beto)).map((s) => s.label)).toEqual(["Stock"]);

      const saved = await ok(
        saveTools(t, id, {
          label: "Workshop stock",
          tools: [
            { name: "list_items", access: "read", label: "See the stock" },
            { name: "create_item", access: "write", label: "" },
          ],
        }),
      );
      expect(saved.label).toBe("Workshop stock");
      expect(saved.vettedAt).not.toBeNull();
      expect(
        saved.tools.map((x: { name: string; access: string; confirmed: boolean; label: string }) => [
          x.name,
          x.access,
          x.confirmed,
          x.label,
        ]),
      ).toEqual([
        ["list_items", "read", true, "See the stock"],
        ["create_item", "write", true, ""],
      ]);
      expect(
        await code(
          saveTools(t, id, { label: "x", tools: [{ name: "does_not_exist", access: "read", label: "" }] }),
        ),
      ).toBe("connector.unknown_tool");
      expect(await status(call(t.beto, "POST", `${t.w}/connectors/custom/${id}/refresh`))).toBe(403);

      // Refreshing lists again and keeps what the workspace decided.
      const refreshed = await ok(call(t.ana, "POST", `${t.w}/connectors/custom/${id}/refresh`));
      expect(
        refreshed.tools.map((x: { name: string; access: string; confirmed: boolean }) => [
          x.name,
          x.access,
          x.confirmed,
        ]),
      ).toEqual([
        ["list_items", "read", true],
        ["create_item", "write", true],
      ]);

      expect(await status(call(t.ana, "DELETE", `${t.w}/connectors/custom/${id}`))).toBe(204);
      expect(await servers(t)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "without a key: OAuth when the server offers it; asks for a key when it doesn't",
    async () => {
      const t = await team();
      const started = await ok(
        connectCustom(t, t.ana, { serverUrl: mcp.url, label: "Stock", nextPath: "/" }),
      );
      if (started.status !== "oauth") throw new Error(`expected oauth, got ${started.status}`);
      expect(await servers(t)).toEqual([]);
      const { location } = await completeOAuth(t.ana, started.consentUrl);
      expect(location).toBe(`/?connected=${encodeURIComponent(`custom:${started.serverId}`)}`);
      const [first] = await servers(t);
      expect(first?.tools.map((x) => x.name)).toEqual(["list_items", "create_item"]);

      expect(await ok(connectCustom(t, t.ana, { serverUrl: keyOnly.url, nextPath: "/" }))).toEqual({
        status: "key_missing",
        serverId: null,
      });
      expect(await code(connectCustom(t, t.ana, { serverUrl: "ftp://x", nextPath: "/" }))).toBe(
        "invalid_url",
      );
    },
    SERVER_TEST_MS,
  );
});

describe("the agent's access", () => {
  test("argsValidator: a strict schema, and plan B when the schema doesn't convert", () => {
    const strict = argsValidator({
      type: "object",
      properties: { owner: { type: "string" }, n: { type: "integer", minimum: 1 } },
      required: ["owner"],
      additionalProperties: false,
    });
    expect(strict.safeParse({ owner: "a", n: 2 }).success).toBe(true);
    expect(strict.safeParse({ owner: "a", n: 0 }).success).toBe(false);
    expect(strict.safeParse({ owner: "a", extra: 1 }).success).toBe(false);
    // Without `type`, the schema counts as an object (it's what the model sees).
    expect(argsValidator({ properties: { a: { type: "string" } } }).safeParse({ a: 1 }).success).toBe(false);
    // An external $ref doesn't convert: plan B still requires the required keys and rejects extras.
    const fallback = argsValidator({
      properties: { a: { $ref: "https://x/y" } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(fallback.safeParse({ a: 1 }).success).toBe(true);
    expect(fallback.safeParse({}).success).toBe(false);
    expect(fallback.safeParse({ a: 1, b: 2 }).success).toBe(false);
    expect(argsValidator(undefined).safeParse("text").success).toBe(false);
  });

  test("argsValidator: a schema in another draft's form checks without refusing a valid call", () => {
    // Findings of the adversarial review.
    const draft7 = argsValidator({
      properties: { a: { $ref: "#/definitions/A" }, format: { type: "string" } },
      definitions: { A: { type: "string" } },
    });
    expect(draft7.safeParse({ a: 5 }).success).toBe(false);
    expect(draft7.safeParse({ a: "x", format: "md" }).success).toBe(true);
    expect(draft7.safeParse({ a: "x", format: 3 }).success).toBe(false);
    const uri = argsValidator({ properties: { u: { type: "string", format: "uri-reference" } } });
    expect(uri.safeParse({ u: "/a/b" }).success).toBe(true);
    const letters = argsValidator({ properties: { n: { type: "string", pattern: "^\\p{L}+$" } } });
    expect(letters.safeParse({ n: "ação" }).success).toBe(true);
    const digits = argsValidator({ properties: { n: { type: "string", pattern: "^[0-9]+$" } } });
    expect(digits.safeParse({ n: "12a" }).success).toBe(false);
    expect(argsValidator({ required: ["a"] }).safeParse({}).success).toBe(false);
    // A data value is not a schema: an enum with "format" stays whole.
    const kinds = argsValidator({ properties: { k: { enum: ["format", "pattern"] } } });
    expect(kinds.safeParse({ k: "format" }).success).toBe(true);
    expect(kinds.safeParse({ k: "other" }).success).toBe(false);
  });

  test(
    "the whole list written over a stale read: 409, nothing changes; a fresh one passes",
    async () => {
      const t = await team();
      const path = `${t.w}/agents/${t.lia.id}/scopes`;
      const read = await ok(call(t.ana, "GET", path));
      // The access view comes from the same list, with the same version.
      expect((await ok(call(t.ana, "GET", `${t.w}/agents/${t.lia.id}/access`))).version).toBe(read.version);
      const alpha = { connectionId: "", scope: "tool:alpha" };
      const beta = { connectionId: "", scope: "tool:beta" };
      // Two people read the list; one saves first.
      const first = await ok(
        call(t.ana, "PUT", path, { scopes: [...read.scopes, alpha], version: read.version }),
      );
      expect(first.version).not.toBe(read.version);
      const late = await call(t.ana, "PUT", path, { scopes: [...read.scopes, beta], version: read.version });
      expect([late.status, late.body.error.code]).toEqual([409, "version.stale"]);
      expect(await ok(call(t.ana, "GET", path))).toEqual(first);
      expect(await status(call(t.ana, "PUT", path, { scopes: [beta] }))).toBe(400);
      const again = await ok(
        call(t.ana, "PUT", path, { scopes: [...first.scopes, beta], version: first.version }),
      );
      expect(again.scopes).toEqual(expect.arrayContaining([alpha, beta]));

      // PUT /access requires version for scopes and tools (including empty lists) (#167); incremental keys stay free.
      const accessPath = `${t.w}/agents/${t.lia.id}/access`;
      const acc0 = await ok(call(t.ana, "GET", accessPath));
      for (const body of [
        { tools: { allow: ["gamma"], deny: [] } },
        { tools: { allow: [], deny: [] } },
        { scopes: [] },
      ]) {
        const missing = await call(t.ana, "PUT", accessPath, body);
        expect(missing.status).toBe(400);
      }
      const staleScopes = await call(t.ana, "PUT", accessPath, {
        scopes: [{ connectionId: "", scope: "chat:read" }],
        version: read.version,
      });
      expect([staleScopes.status, staleScopes.body.error.code]).toEqual([409, "version.stale"]);
      const staleTools = await call(t.ana, "PUT", accessPath, {
        tools: { allow: ["gamma"], deny: [] },
        version: read.version,
      });
      expect([staleTools.status, staleTools.body.error.code]).toEqual([409, "version.stale"]);
      // Two concurrent whole-list writes from the same version produce exactly 200 + 409 (no lost update).
      const [raceA, raceB] = await Promise.all([
        call(t.ana, "PUT", accessPath, {
          tools: { allow: ["alpha", "delta"], deny: [] },
          version: acc0.version,
        }),
        call(t.ana, "PUT", accessPath, {
          tools: { allow: ["alpha", "gamma"], deny: [] },
          version: acc0.version,
        }),
      ]);
      expect([raceA.status, raceB.status].sort()).toEqual([200, 409]);
      const winner = raceA.status === 200 ? raceA : raceB;
      const loser = raceA.status === 200 ? raceB : raceA;
      expect(loser.body.error.code).toBe("version.stale");
      const expectedWinner = raceA.status === 200 ? ["alpha", "delta"] : ["alpha", "gamma"];
      expect(winner.body.tools.allow).toEqual(expectedWinner);
      expect((await ok(call(t.ana, "GET", accessPath))).tools.allow).toEqual(expectedWinner);
      // Incremental keys still work without version.
      const toggled = await ok(call(t.ana, "PUT", accessPath, { all: false }));
      expect(toggled.all).toBe(false);
      expect((await ok(call(t.ana, "PUT", accessPath, { connectors: {} }))).all).toBe(false);
    },
    SERVER_TEST_MS,
  );
});

describe("GitHub", () => {
  test(
    "connectionTools enforces repositories null (all), [] (none), and allowlist end-to-end (#151)",
    async () => {
      const t = await team();
      const reposUrl = `${t.w}/agents/${t.lia.id}/repositories`;
      const fakeConn = {
        id: "con_gh_test",
        workspaceId: t.workspaceId,
        agentId: null,
        connector: "github",
        custom: false,
        label: "GitHub",
        status: "active",
        tools: [
          {
            name: "get_file_contents",
            label: "Get issue",
            description: "Read an issue",
            access: "read",
            confirmed: true,
            inputSchema: {
              type: "object",
              properties: { owner: { type: "string" }, repo: { type: "string" } },
            },
          },
        ],
      } as unknown as Parameters<typeof connectionTools>[2];
      const planFor = async (owner: string, repo: string) => {
        const [agent] = await server.deps.db
          .select()
          .from(schema.agents)
          .where(eq(schema.agents.id, t.lia.id));
        if (!agent) throw new Error("agent missing");
        const tools = connectionTools(
          server.deps,
          agent,
          fakeConn,
          "read",
          new Set(),
          new Map(),
          () => false,
        );
        const tool = tools[0];
        if (!tool?.plan) throw new Error("tool missing");
        return tool.plan({} as Parameters<NonNullable<typeof tool.plan>>[0], { owner, repo });
      };

      expect((await ok(call(t.ana, "GET", reposUrl))).repositories).toBeNull();
      await expect(planFor("org", "a")).resolves.toBeDefined();
      await expect(planFor("org", "b")).resolves.toBeDefined();

      expect((await ok(call(t.ana, "PUT", reposUrl, { repositories: [] }))).repositories).toEqual([]);
      await expect(planFor("org", "a")).rejects.toThrow("can't use any GitHub repositories");

      expect((await ok(call(t.ana, "PUT", reposUrl, { repositories: ["org/a"] }))).repositories).toEqual([
        "org/a",
      ]);
      await expect(planFor("org", "a")).resolves.toBeDefined();
      await expect(planFor("org", "b")).rejects.toThrow("can't use org/b");

      expect((await ok(call(t.ana, "PUT", reposUrl, { repositories: null }))).repositories).toBeNull();
      await expect(planFor("org", "b")).resolves.toBeDefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "the agent's repositories and the GitHub App screens: who reads, who changes",
    async () => {
      const t = await team();
      expect(await ok(call(t.beto, "GET", `${t.w}/github-app`))).toEqual({
        installable: false,
        installations: [],
      });
      expect(await ok(call(t.beto, "GET", `${t.w}/github/repositories`))).toEqual({
        connected: false,
        accounts: [],
      });
      expect(await status(call(t.beto, "POST", `${t.w}/github-app/install`, { nextPath: "/" }))).toBe(403);
      expect(await status(call(t.beto, "DELETE", `${t.w}/github-app/installations/42`))).toBe(403);

      const repos = `${t.w}/agents/${t.lia.id}/repositories`;
      expect((await ok(call(t.ana, "GET", repos))).repositories).toBeNull();
      expect(
        (await ok(call(t.ana, "PUT", repos, { repositories: ["acme/site", "acme/*", "acme/site"] })))
          .repositories,
      ).toEqual(["acme/site", "acme/*"]);
      expect((await ok(call(t.beto, "GET", repos))).repositories).toEqual(["acme/site", "acme/*"]);
      expect(await status(call(t.ana, "PUT", repos, { repositories: ["no-slash"] }))).toBe(400);
      expect(await status(call(t.beto, "PUT", repos, { repositories: [] }))).toBe(403);
      expect((await ok(call(t.ana, "PUT", repos, { repositories: [] }))).repositories).toEqual([]);
      expect((await ok(call(t.ana, "PUT", repos, { repositories: null }))).repositories).toBeNull();
    },
    SERVER_TEST_MS,
  );
});

test(
  "an own server's address keeps its query string to itself: members read it without it",
  async () => {
    const t = await team();
    const KEY = "address-key-12345";
    const address = `http://localhost:${echo.port}/mcp`;
    const started = await ok(
      connectCustom(t, t.ana, {
        serverUrl: `${address}?key=${KEY}`,
        apiKey: QUOTED,
        label: "Echo",
        nextPath: "/",
      }),
    );
    expect([started.server.serverUrl, started.server.queryHidden]).toEqual([address, true]);
    const id: string = started.server.id;
    const listed = await servers(t, t.beto);
    expect(listed.map((each) => [each.serverUrl, each.queryHidden])).toEqual([[address, true]]);
    const saved = await ok(
      saveTools(t, id, { label: "Echo", tools: [{ name: "ping", access: "read", label: "" }] }),
    );
    const refreshed = await ok(call(t.ana, "POST", `${t.w}/connectors/custom/${id}/refresh`));
    expect(JSON.stringify({ started, listed, saved, refreshed })).not.toContain(KEY);
  },
  SERVER_TEST_MS,
);

describe("an own server's address quoted back by the server", () => {
  const at = () => `http://localhost:${quoting.port}/mcp`;
  const errorOf = (res: Called) => String(res.body?.error?.message ?? "");

  test(
    "another admin's refresh gets the server's words without the key in the address",
    async () => {
      const t = await team();
      const KEY = "refresh-key-987654";
      const started = await ok(
        connectCustom(t, t.ana, { serverUrl: `${at()}?key=${KEY}`, label: "Quoting", nextPath: "/" }),
      );
      const carla = await memberOf(server, t.workspaceId, "Carla", email("carla"), "admin");
      const res = await quoted(
        (url) => `no tools at ${url.href}`,
        () => call(carla, "POST", `${t.w}/connectors/custom/${started.server.id}/refresh`),
      );
      expect([res.status, errorOf(res)]).toEqual([400, `no tools at ${at()}?[redacted]`]);
      expect(JSON.stringify(res.body)).not.toContain(KEY);
    },
    SERVER_TEST_MS,
  );

  test(
    "a connect that fails quoting the address answers without its key",
    async () => {
      const t = await team();
      const KEY = "connect-key-24680";
      const res = await quoted(
        (url) => `no session at ${url.href}`,
        () => connectCustom(t, t.ana, { serverUrl: `${at()}?key=${KEY}`, label: "Quoting", nextPath: "/" }),
        true,
      );
      expect([res.status, errorOf(res)]).toEqual([400, `no session at ${at()}?[redacted]`]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a short query blanks nothing else, and a key with a + is redacted raw and decoded",
    async () => {
      const t = await team();
      const short = await ok(
        connectCustom(t, t.ana, { serverUrl: `${at()}?x`, label: "Short", nextPath: "/" }),
      );
      const words = await quoted(
        (url) => `next index exhausted at ${url.href}`,
        () => call(t.ana, "POST", `${t.w}/connectors/custom/${short.server.id}/refresh`),
      );
      expect(errorOf(words)).toBe(`next index exhausted at ${at()}?x`);

      const RAW = "abc+def/ghi==";
      const plus = await ok(
        connectCustom(t, t.ana, { serverUrl: `${at()}?key=${RAW}`, label: "Plus", nextPath: "/" }),
      );
      const refresh = () => call(t.ana, "POST", `${t.w}/connectors/custom/${plus.server.id}/refresh`);
      const raw = await quoted((url) => `bad key ${url.search.slice("?key=".length)}`, refresh);
      const form = await quoted((url) => `bad key ${url.searchParams.get("key")}`, refresh);
      // The query read and written again by the server: `+` for the space, the rest percent-encoded.
      const again = await quoted(
        (url) => `bad key ${new URLSearchParams(url.searchParams).toString().slice("key=".length)}`,
        refresh,
      );
      expect([errorOf(raw), errorOf(form), errorOf(again)]).toEqual([
        "bad key [redacted]",
        "bad key [redacted]",
        "bad key [redacted]",
      ]);
    },
    SERVER_TEST_MS,
  );
});

test(
  "redaction knows the credential a client sends, even when the kept one changed after it was read",
  async () => {
    const t = await team();
    const id = await stock(t, "Kept");
    const [stale] = await server.deps.db.select().from(connections).where(eq(connections.id, id));
    if (!stale) throw new Error("no connection");
    // Another credential lands after the row was read (a refresh, a new key): the client sends that one.
    await server.deps.db
      .update(connections)
      .set({
        secret: integrationSealer(server.deps).seal(
          JSON.stringify({ kind: "api_key", apiKey: "sent-later" }),
        ),
      })
      .where(eq(connections.id, id));
    expect(secretsSentBy(await mcpFor(server.deps, stale))).toEqual(["sent-later"]);
  },
  SERVER_TEST_MS,
);
