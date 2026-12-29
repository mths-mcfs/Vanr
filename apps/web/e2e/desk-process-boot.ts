import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";

type Content =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string };
type Request = { system: string; messages: { role: string; content: Content[] }[] };
type Usage = {
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
};
type Turn = { type: "turn"; content: Content[]; raw: null; stop: "end_turn" | "tool_use"; usage: Usage };
type Provider = { kind: "anthropic"; keySource: "workspace"; stream(req: Request): AsyncIterable<Turn> };
type Running = { url: string; stop(): Promise<void> };
type Start = (opts: {
  config: unknown;
  memoryMail: boolean;
  extraOrigins: string[];
  fetchExternal: typeof fetch;
  modelProvider: Provider;
}) => Promise<Running>;

const serverSource = new URL("../../server/src/server.ts", import.meta.url).pathname;
const configSource = new URL("../../server/src/config.ts", import.meta.url).pathname;
const { startServer } = (await import(serverSource)) as { startServer: Start };
const { loadConfig } = (await import(configSource)) as {
  loadConfig: (env: Record<string, string | undefined>) => unknown;
};

const DESK_REPLY = "Registrei seu pedido e nossa equipe vai dar retorno por aqui.";
const UNVERIFIED_MODEL_TEXT = "Thanks! Your 25% discount is confirmed right now.";
const FOLLOWUP_REPLY =
  "Updated policy confirmed: annual contracts can get up to 25% off with Finance approval.";
const FINANCE_OBJECTION = "Discounts above 10% need Finance approval: 25% breaks the discount policy.";
const COMMERCIAL_APPROVAL = "Commercial wants to close the deal.";

const asked = { desk: [] as string[], deskSystems: [] as string[], debate: [] as string[], other: 0 };
const outbound: { url: string; body: unknown }[] = [];

const usage: Usage = {
  inputTokens: 120,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 30,
};
const turn = (content: Content[]): Turn => ({
  type: "turn",
  content,
  raw: null,
  stop: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn",
  usage,
});
const textOf = (req: Request) =>
  req.messages
    .flatMap((m) => m.content)
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");

let toolUses = 0;
const modelProvider: Provider = {
  kind: "anthropic",
  keySource: "workspace",
  async *stream(req) {
    const text = textOf(req);
    const customer = /<customer_messages>\n([\s\S]*?)\n<\/customer_messages>/.exec(text)?.[1];
    if (customer !== undefined) {
      asked.desk.push(customer);
      asked.deskSystems.push(req.system);
      if (asked.desk.length === 1) {
        toolUses += 1;
        yield turn([
          { type: "text", text: UNVERIFIED_MODEL_TEXT },
          {
            type: "tool_use",
            id: `tu_${toolUses}`,
            name: "trigger_sector_process",
            input: {
              process: "intake",
              summary: "The customer asks for a 25% discount, above the 10% policy.",
              fields: { discount: "25%" },
            },
          },
        ]);
        return;
      }
      yield turn([{ type: "text", text: FOLLOWUP_REPLY }]);
      return;
    }
    const seat = /You speak for the sector "([^"]+)"/.exec(text)?.[1];
    if (seat !== undefined) {
      asked.debate.push(seat);
      const verdict =
        seat === "Finance"
          ? { outcome: "blocked", reason: FINANCE_OBJECTION, citations: [] }
          : { outcome: "approved", reason: COMMERCIAL_APPROVAL, citations: [] };
      yield turn([{ type: "text", text: JSON.stringify(verdict) }]);
      return;
    }
    asked.other += 1;
    yield turn([{ type: "text", text: "OK." }]);
  },
};

const fetchExternal = Object.assign(
  async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = init?.body ?? (input instanceof Request ? await input.text() : null);
    if (new URL(url).pathname.endsWith("/messages") && typeof body === "string") {
      outbound.push({ url, body: JSON.parse(body) as unknown });
      return Response.json({
        messaging_product: "whatsapp",
        messages: [{ id: `wamid.journey${outbound.length}` }],
      });
    }
    return Response.json({ error: { message: "no network in this journey" } }, { status: 502 });
  },
  { preconnect: () => {} },
) as typeof fetch;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address !== null && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

async function boot(): Promise<Running> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      PORT: String(port),
      PUBLIC_URL: url,
      TRUSTED_ORIGINS: url,
      DATA_DIR: "memory",
      WEB_DIST: process.env.WEB_DIST,
      BETTER_AUTH_SECRET: randomBytes(24).toString("base64url"),
      SIGNUP_OPEN: "true",
      MODEL_PROVIDER: "fake",
      SEARCH_EMBEDDER: "off",
      ALLOW_PRIVATE_NETWORKS: "true",
      ALLOW_PLAINTEXT_INTEGRATIONS: "true",
    });
    try {
      return await startServer({
        config,
        memoryMail: true,
        extraOrigins: [url],
        fetchExternal,
        modelProvider,
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt === 3 || (code !== "EADDRINUSE" && !String(error).includes("EADDRINUSE"))) throw error;
    }
  }
}

const server = await boot();
const control = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/outbound") return Response.json({ outbound });
    if (path === "/model") return Response.json(asked);
    return new Response("not found", { status: 404 });
  },
});
console.log(
  `DESK_PROCESS_BOOT ${JSON.stringify({
    url: server.url,
    control: control.url.origin,
    reply: DESK_REPLY,
    followupReply: FOLLOWUP_REPLY,
    financeObjection: FINANCE_OBJECTION,
    commercialApproval: COMMERCIAL_APPROVAL,
  })}`,
);

let leaving = false;
const leave = async () => {
  if (leaving) return;
  leaving = true;
  control.stop(true);
  await server.stop().catch(() => {});
  const scratchDir = process.env.DESK_BOOT_SCRATCH_DIR;
  if (scratchDir) await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", leave);
process.stdin.on("end", leave);
process.stdin.on("close", leave);
process.stdin.resume();
