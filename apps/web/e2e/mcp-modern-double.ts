// An MCP server on a local port that speaks the 2026-07-28 protocol, for the journeys: it answers
// `server/discover` (not `initialize`), requires the `Mcp-Method` and `Mcp-Name` headers, puts `resultType` in its
// results, and its one tool asks a question
// before it acts (`input_required` with a `requestState`, answered on the repeated call). Nothing leaves the
// machine. The legacy double (mcp-double.ts) covers the fallback to `initialize`.
import { createServer, type IncomingMessage } from "node:http";

export interface McpModernDouble {
  /** The MCP endpoint, e.g. `http://127.0.0.1:41234/mcp`. */
  readonly url: string;
  /** Every JSON-RPC method it got, in order. */
  readonly methods: string[];
  /** The answer each completed call of the tool got. */
  readonly answers: string[];
  stop(): Promise<void>;
}

export const MODERN_TOOL = "ship_order";
export const CARRIERS = ["Post", "Courier"] as const;
const STATE = "state:ship_order:1";

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

type Message = {
  id?: number;
  method?: string;
  params?: {
    name?: unknown;
    requestState?: unknown;
    inputResponses?: Record<string, { action?: string; content?: { carrier?: unknown } }>;
  };
};

export async function startMcpModernDouble(): Promise<McpModernDouble> {
  const methods: string[] = [];
  const answers: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/mcp") {
      response.writeHead(405).end();
      return;
    }
    let message: Message;
    try {
      message = JSON.parse(await readBody(request)) as Message;
    } catch {
      response.writeHead(400).end();
      return;
    }
    methods.push(String(message.method));
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    // The routing headers the spec requires, checked as the official SDK server does: a mismatch is 400/-32020.
    const named = message.method === "tools/call" ? message.params?.name : undefined;
    if (
      request.headers["mcp-method"] !== message.method ||
      (typeof named === "string" && request.headers["mcp-name"] !== named)
    ) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32020, message: "Header mismatch" },
        }),
      );
      return;
    }
    const send = (body: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(body as object) }));
    };
    const complete = (result: Record<string, unknown>) =>
      send({ result: { resultType: "complete", ...result } });
    if (message.method === "server/discover")
      return complete({
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-double", version: "1" } },
        ttlMs: 0,
        cacheScope: "private",
      });
    if (message.method === "tools/list")
      return complete({
        tools: [
          {
            name: MODERN_TOOL,
            description: "Ships an order with the carrier the person picks",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    if (message.method === "tools/call" && message.params?.name === MODERN_TOOL) {
      const answer = message.params.inputResponses?.carrier;
      const carrier = answer?.action === "accept" ? answer.content?.carrier : undefined;
      if (message.params.requestState !== STATE || typeof carrier !== "string")
        return send({
          result: {
            resultType: "input_required",
            inputRequests: {
              carrier: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Which carrier ships the order?",
                  requestedSchema: {
                    type: "object",
                    properties: { carrier: { type: "string", title: "Carrier", enum: [...CARRIERS] } },
                    required: ["carrier"],
                  },
                },
              },
            },
            requestState: STATE,
          },
        });
      answers.push(carrier);
      return complete({ content: [{ type: "text", text: `shipped by ${carrier}` }] });
    }
    send({ error: { code: -32601, message: "Method not found" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address !== "object") throw new Error("the MCP double has no port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    methods,
    answers,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
