import { createHash } from "node:crypto";

export interface FakeMcp {
  url: string;
  origin: string;
  issuer: string;
  apiKey: string;
  calls: { method: string; auth: string | null; session: string | null; meta?: unknown }[];
  toolCalls: { name: string; args: unknown }[];
  tokenRequests: URLSearchParams[];
  authorizeRequests: URLSearchParams[];
  registrations: Record<string, unknown>[];
  cimdFetches: string[];
  tasks: Map<string, FakeTask>;
  retries: { name: string; requestState: unknown; inputResponses: unknown }[];
  authorize(
    consentUrl: string,
  ): Promise<{ code: string; state: string; redirectUri: string; iss: string | null }>;
  stop(): void;
}

export interface FakeTask {
  status: "working" | "input_required" | "completed" | "cancelled" | "failed";
  pending: number;
  ask: boolean;
  answer: unknown;
  gets: number;
  key: string;
  stale: number;
}

export interface FakeMcpOptions {
  open?: boolean;
  keyOnly?: boolean;
  iss?: "send" | "omit" | "omit_promised" | "wrong";
  issuerPath?: string;
  issuerMismatch?: boolean;
  toolScopes?: Record<string, string>;
  scopesSupported?: string[];
  challengeScope?: string;
  resourceMetadataUrl?: string;
  modern?: boolean;
  modernOnly?: boolean;
  taskPolls?: number;
  taskGetDelayMs?: number;
  updateReplyLost?: boolean;
  emptyQuestion?: boolean;
  staleGets?: number;
  cimd?: boolean;
  noDcr?: boolean;
  expiresIn?: number;
  rotateRefresh?: boolean;
  mcpPaths?: string[];
}

const STOCK_TOOLS = [
  {
    name: "list_items",
    description: "Lists the stock items",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_item",
    description: "Creates an item in the stock",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
];

export function startFakeMcp(opts: FakeMcpOptions = {}): FakeMcp {
  const calls: FakeMcp["calls"] = [];
  const toolCalls: FakeMcp["toolCalls"] = [];
  const tokenRequests: URLSearchParams[] = [];
  const authorizeRequests: URLSearchParams[] = [];
  const registrations: Record<string, unknown>[] = [];
  const cimdFetches: string[] = [];
  const apiKey = "mcp-key-123";
  const issued = new Map<string, string>();
  const codes = new Map<
    string,
    { challenge: string; clientId: string; redirectUri: string; scope: string; resource: string | null }
  >();
  const refreshes = new Map<string, string>();
  const tasks = new Map<string, FakeTask>();
  const retries: FakeMcp["retries"] = [];
  let clients = 0;
  const issMode = opts.iss ?? "send";
  const expiresIn = opts.expiresIn ?? 3600;
  const mcpPaths = opts.mcpPaths ?? ["/mcp"];
  const mcpPath = mcpPaths[0] ?? "/mcp";
  const path = opts.issuerPath ?? "";

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = url.origin;
      const issuer = `${origin}${path}`;
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource") && !opts.keyOnly) {
        return Response.json({
          resource: `${origin}${url.pathname.replace("/.well-known/oauth-protected-resource", "")}`,
          authorization_servers: [issuer],
          ...(opts.scopesSupported ? { scopes_supported: opts.scopesSupported } : {}),
        });
      }
      if (url.pathname === `/.well-known/oauth-authorization-server${path}` && !opts.keyOnly) {
        return Response.json({
          issuer: opts.issuerMismatch ? "https://evil.example" : issuer,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          ...(opts.noDcr ? {} : { registration_endpoint: `${origin}/register` }),
          ...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          ...(issMode === "send" || issMode === "omit_promised" || issMode === "wrong"
            ? { authorization_response_iss_parameter_supported: true }
            : {}),
        });
      }
      if (url.pathname === "/register" && req.method === "POST") {
        const body = (await req.json()) as { redirect_uris: string[] } & Record<string, unknown>;
        registrations.push(body);
        clients++;
        return Response.json(
          { client_id: `client-${clients}`, redirect_uris: body.redirect_uris },
          { status: 201 },
        );
      }
      if (url.pathname === "/authorize") {
        authorizeRequests.push(url.searchParams);
        const clientId = url.searchParams.get("client_id") ?? "";
        if (opts.cimd && /^https?:\/\//.test(clientId)) {
          cimdFetches.push(clientId);
          const doc = (await fetch(clientId)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)) as { client_id?: unknown; redirect_uris?: unknown } | null;
          const redirect = url.searchParams.get("redirect_uri");
          if (
            doc?.client_id !== clientId ||
            !Array.isArray(doc.redirect_uris) ||
            !doc.redirect_uris.includes(redirect)
          )
            return Response.json({ error: "invalid_client" }, { status: 400 });
        }
        const code = `code-${codes.size + 1}-${Math.random().toString(36).slice(2, 8)}`;
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        codes.set(code, {
          challenge: url.searchParams.get("code_challenge") ?? "",
          clientId: url.searchParams.get("client_id") ?? "",
          redirectUri,
          scope: url.searchParams.get("scope") ?? "",
          resource: url.searchParams.get("resource"),
        });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        if (issMode === "send") back.searchParams.set("iss", issuer);
        if (issMode === "wrong") back.searchParams.set("iss", "https://evil.example");
        return new Response(null, { status: 302, headers: { location: back.toString() } });
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        tokenRequests.push(form);
        if (form.get("grant_type") === "refresh_token") {
          const used = form.get("refresh_token") ?? "";
          const scope = refreshes.get(used);
          if (scope === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 });
          const token = `token-${issued.size + 1}`;
          issued.set(token, scope);
          if (!opts.rotateRefresh)
            return Response.json({ access_token: token, token_type: "Bearer", expires_in: expiresIn, scope });
          refreshes.delete(used);
          const next = `r-${token}`;
          refreshes.set(next, scope);
          return Response.json({
            access_token: token,
            token_type: "Bearer",
            expires_in: expiresIn,
            refresh_token: next,
            scope,
          });
        }
        const grant = codes.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!grant || grant.challenge !== challenge || grant.clientId !== form.get("client_id")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        codes.delete(form.get("code") ?? "");
        const token = `token-${issued.size + 1}`;
        issued.set(token, grant.scope);
        const refresh = `r-${token}`;
        refreshes.set(refresh, grant.scope);
        return Response.json({
          access_token: token,
          token_type: "Bearer",
          expires_in: expiresIn,
          refresh_token: refresh,
          ...(grant.scope ? { scope: grant.scope } : {}),
        });
      }
      if (!mcpPaths.includes(url.pathname) || req.method !== "POST")
        return new Response("not found", { status: 404 });

      const auth = req.headers.get("authorization");
      const bearer = auth?.replace(/^Bearer /, "") ?? "";
      const body = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
      calls.push({
        method: body.method,
        auth,
        session: req.headers.get("mcp-session-id"),
        meta: body.params?._meta,
      });
      if (!opts.open && bearer !== apiKey && !issued.has(bearer)) {
        const metadata =
          opts.resourceMetadataUrl ?? `${origin}/.well-known/oauth-protected-resource${url.pathname}`;
        const scope = opts.challengeScope ? `, scope="${opts.challengeScope}"` : "";
        const header = opts.keyOnly ? 'Bearer realm="mcp"' : `Bearer resource_metadata="${metadata}"${scope}`;
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": header } });
      }
      if (body.id === undefined) return new Response(null, { status: 202 });
      const modern = opts.modern || opts.modernOnly;
      const meta = body.params?._meta as Record<string, unknown> | undefined;
      if (
        opts.modernOnly &&
        (body.method === "initialize" || !meta?.["io.modelcontextprotocol/protocolVersion"])
      )
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            error: {
              code: -32022,
              message: "Unsupported protocol version",
              data: { supported: ["2026-07-28"] },
            },
          },
          { status: 400 },
        );
      if (modern && meta?.["io.modelcontextprotocol/protocolVersion"]) {
        const field = {
          "tools/call": "name",
          "tasks/get": "taskId",
          "tasks/update": "taskId",
          "tasks/cancel": "taskId",
        }[body.method];
        const named = field ? body.params?.[field] : undefined;
        const decode = (raw: string | null) => {
          const sentinel = raw && /^=\?base64\?(.*)\?=$/.exec(raw);
          return sentinel ? Buffer.from(sentinel[1] ?? "", "base64").toString("utf8") : raw;
        };
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        const params =
          body.method === "tools/call" && body.params?.name === "find_item"
            ? [
                ["mcp-param-sku", args.sku],
                ["mcp-param-region", (args.place as { region?: unknown } | undefined)?.region],
              ]
            : [];
        if (
          req.headers.get("mcp-method") !== body.method ||
          (typeof named === "string" && decode(req.headers.get("mcp-name")) !== named) ||
          params.some(
            ([header, value]) =>
              value !== undefined && decode(req.headers.get(String(header))) !== String(value),
          )
        )
          return Response.json(
            { jsonrpc: "2.0", id: body.id, error: { code: -32020, message: "Header mismatch" } },
            { status: 400 },
          );
      }
      const result = (r: Record<string, unknown>) => (modern ? { resultType: "complete", ...r } : r);
      const reply = (r: Record<string, unknown>, headers: Record<string, string> = {}) =>
        Response.json({ jsonrpc: "2.0", id: body.id, result: result(r) }, { headers });
      if (body.method === "server/discover") {
        if (!modern)
          return Response.json(
            { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } },
            { status: 404 },
          );
        return reply({
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake", version: "1" } },
          ttlMs: 0,
          cacheScope: "private",
        });
      }
      if (body.method === "initialize") {
        return reply(
          {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          },
          { "mcp-session-id": "sess-1" },
        );
      }
      if (body.method === "tools/list") {
        const list = result({
          tools: STOCK_TOOLS,
          ...(modern
            ? {
                tools: [
                  ...STOCK_TOOLS,
                  {
                    name: "archive_item",
                    description: "Archives an item (asks for a confirmation)",
                    inputSchema: {
                      type: "object",
                      properties: { name: { type: "string" } },
                      required: ["name"],
                    },
                  },
                  {
                    name: "count_stock",
                    description: "Counts the whole stock (slow)",
                    inputSchema: { type: "object", properties: { ask: { type: "boolean" } } },
                  },
                  {
                    name: "find_item",
                    description: "Finds an item by its code (routed by header)",
                    inputSchema: {
                      type: "object",
                      properties: {
                        sku: { type: "string", "x-mcp-header": "Sku" },
                        place: {
                          type: "object",
                          properties: { region: { type: "integer", "x-mcp-header": "Region" } },
                        },
                      },
                      required: ["sku"],
                    },
                  },
                ],
                ttlMs: 0,
                cacheScope: "private",
              }
            : {}),
        });
        const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: list })}\n\n`;
        return new Response(`: ping\n\n${event}`, { headers: { "content-type": "text/event-stream" } });
      }
      if (body.method === "tools/call") {
        const name = String(body.params?.name ?? "");
        const needs = opts.toolScopes?.[name];
        const granted = (issued.get(bearer) ?? "").split(" ");
        if (needs && bearer !== apiKey && !granted.includes(needs)) {
          const header = `Bearer error="insufficient_scope", scope="${needs}", resource_metadata="${origin}/.well-known/oauth-protected-resource${url.pathname}", error_description="needs ${needs}"`;
          return new Response("forbidden", { status: 403, headers: { "www-authenticate": header } });
        }
        toolCalls.push({ name, args: body.params?.arguments });
        if (name === "list_items") return reply({ content: [{ type: "text", text: "bolt, nut" }] });
        if (name === "create_item") {
          const args = body.params?.arguments as { name?: string } | undefined;
          return reply({ content: [{ type: "text", text: `created: ${args?.name ?? "?"}` }] });
        }
        const caps = (meta?.["io.modelcontextprotocol/clientCapabilities"] ?? {}) as {
          elicitation?: unknown;
          extensions?: Record<string, unknown>;
        };
        if (modern && name === "archive_item") {
          const target = String((body.params?.arguments as { name?: unknown })?.name ?? "");
          const state = body.params?.requestState;
          if (state !== undefined || body.params?.inputResponses !== undefined)
            retries.push({ name, requestState: state, inputResponses: body.params?.inputResponses });
          const expected = `sig:${createHash("sha256").update(`delete:${target}`).digest("hex").slice(0, 16)}`;
          const answer = (
            body.params?.inputResponses as Record<
              string,
              { action?: string; content?: { confirm?: unknown } }
            >
          )?.confirm;
          if (target === "__sampling__")
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                resultType: "input_required",
                inputRequests: {
                  llm: {
                    method: "sampling/createMessage",
                    params: {
                      messages: [{ role: "user", content: { type: "text", text: "hi" } }],
                      maxTokens: 9,
                    },
                  },
                },
              },
            });
          if (state === undefined || !answer || target === "__loop__") {
            if (!caps.elicitation)
              return reply({ content: [{ type: "text", text: "needs a confirmation" }], isError: true });
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                resultType: "input_required",
                inputRequests: {
                  confirm: {
                    method: "elicitation/create",
                    params: {
                      mode: "form",
                      message: `Archive ${target}?`,
                      requestedSchema: {
                        type: "object",
                        properties: { confirm: { type: "boolean", title: "Confirm" } },
                        required: ["confirm"],
                      },
                    },
                  },
                },
                requestState: expected,
              },
            });
          }
          if (state !== expected)
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32602, message: "bad request state" },
            });
          if (answer.action !== "accept" || answer.content?.confirm !== true)
            return reply({ content: [{ type: "text", text: `did not archive ${target}` }] });
          return reply({ content: [{ type: "text", text: `archived: ${target}` }] });
        }
        if (modern && name === "find_item")
          return reply({
            content: [
              { type: "text", text: `found: ${String((body.params?.arguments as { sku?: unknown })?.sku)}` },
            ],
          });
        if (modern && name === "count_stock") {
          if (!caps.extensions?.["io.modelcontextprotocol/tasks"])
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32021, message: "Missing required client capability" },
            });
          const taskId = `task-${tasks.size + 1}`;
          const args = body.params?.arguments as { ask?: unknown; done?: unknown } | undefined;
          const ask = args?.ask === true;
          const status = args?.done === true ? "completed" : "working";
          tasks.set(taskId, {
            status,
            pending: opts.taskPolls ?? 1,
            ask,
            answer: null,
            gets: 0,
            key: "batch",
            stale: 0,
          });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { resultType: "task", ...taskView(taskId) },
          });
        }
        return reply({ content: [{ type: "text", text: "unknown tool" }], isError: true });
      }
      if (modern && body.method.startsWith("tasks/")) {
        const taskId = String(body.params?.taskId ?? "");
        const task = tasks.get(taskId);
        if (!task)
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32602, message: "Unknown task" },
          });
        if (body.method === "tasks/get") {
          if (opts.taskGetDelayMs) await Bun.sleep(opts.taskGetDelayMs);
          task.gets++;
          if (task.stale > 0) {
            task.stale--;
            return reply(taskView(taskId, "input_required"));
          }
          if (task.status === "working" && --task.pending < 0)
            task.status = task.ask && task.answer === null ? "input_required" : "completed";
          return reply(taskView(taskId));
        }
        if (body.method === "tasks/update") {
          const r = (
            body.params?.inputResponses as Record<string, { action?: string; content?: { batch?: unknown } }>
          )?.[task.key];
          if (
            task.status === "input_required" &&
            r &&
            (r.action !== "accept" || r.content?.batch === "again")
          ) {
            task.key = `batch-${task.gets}`;
            return reply({});
          }
          if (task.status === "input_required" && r?.action === "accept") {
            task.answer = r.content?.batch ?? null;
            task.status = "working";
            task.pending = 0;
            task.stale = opts.staleGets ?? 0;
          }
          if (opts.updateReplyLost) return new Response("Bad Gateway", { status: 502 });
          return reply({});
        }
        if (body.method === "tasks/cancel") {
          if (task.status === "working" || task.status === "input_required") task.status = "cancelled";
          return reply(taskView(taskId));
        }
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "Method not found" },
      });
    },
  });
  function taskView(taskId: string, shown?: FakeTask["status"]): Record<string, unknown> {
    const t = tasks.get(taskId);
    if (!t) return {};
    const status = shown ?? t.status;
    return {
      taskId,
      status,
      createdAt: "2026-10-22T10:00:00Z",
      lastUpdatedAt: "2026-10-22T10:00:00Z",
      ttlMs: 3_600_000,
      pollIntervalMs: 10,
      ...(status === "input_required"
        ? {
            inputRequests: {
              [t.key]: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Which batch should be counted?",
                  requestedSchema: opts.emptyQuestion
                    ? { type: "object", properties: {} }
                    : {
                        type: "object",
                        properties: { batch: { type: "string", title: "Batch" } },
                        required: ["batch"],
                      },
                },
              },
            },
          }
        : {}),
      ...(status === "completed"
        ? {
            result: {
              content: [
                { type: "text", text: `count: 42${t.answer ? ` in batch ${String(t.answer)}` : ""}` },
              ],
              isError: false,
            },
          }
        : {}),
    };
  }
  const origin = `http://localhost:${server.port}`;
  return {
    url: `${origin}${mcpPath}`,
    origin,
    issuer: `${origin}${path}`,
    apiKey,
    calls,
    toolCalls,
    tokenRequests,
    authorizeRequests,
    registrations,
    tasks,
    retries,
    cimdFetches,
    async authorize(consentUrl) {
      const res = await fetch(consentUrl, { redirect: "manual" });
      const location = new URL(res.headers.get("location") ?? "");
      return {
        code: location.searchParams.get("code") ?? "",
        state: location.searchParams.get("state") ?? "",
        redirectUri: `${location.origin}${location.pathname}`,
        iss: location.searchParams.get("iss"),
      };
    },
    stop: () => server.stop(true),
  };
}
