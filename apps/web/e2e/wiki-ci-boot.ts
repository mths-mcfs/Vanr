import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";

type ModelRequest = { system?: string; messages: { content: { type: string; text?: string }[] }[] };
type ModelEvent = { type: string; [key: string]: unknown };
type ModelProvider = { kind: "fake"; stream(req: ModelRequest): AsyncIterable<ModelEvent> };
type Running = { url: string; stop(): Promise<void> };

const server = (path: string) => new URL(`../../server/src/${path}`, import.meta.url).pathname;
const engine = (path: string) => new URL(`../../../packages/engine/src/${path}`, import.meta.url).pathname;
const { startServer } = (await import(server("server.ts"))) as {
  startServer(opts: {
    config: unknown;
    extraOrigins?: string[];
    modelProvider?: ModelProvider;
  }): Promise<Running>;
};
const { loadConfig } = (await import(server("config.ts"))) as {
  loadConfig(env: Record<string, string | undefined>): { trustedOrigins: string[] };
};
const { CHECK_SYSTEM } = (await import(server("wiki-checks.ts"))) as { CHECK_SYSTEM: string };
const { fakeProvider } = (await import(engine("models/fake.ts"))) as { fakeProvider(): ModelProvider };

const PAGE = /<page title="([^"]*)">\n([\s\S]*?)\n<\/page>/g;
const PERCENT = /(\d+(?:[.,]\d+)?)\s*%/g;
const DISCOUNT = /discount|desconto/i;

function judge(question: string): string {
  const pages = [...question.matchAll(PAGE)].map(([, title = "", body = ""]) => ({
    title,
    top: Math.max(-1, ...[...body.matchAll(PERCENT)].map((m) => Number((m[1] ?? "").replace(",", ".")))),
    discount: DISCOUNT.test(`${title} ${body}`),
  }));
  const [a, b] = pages;
  if (!a || !b || !a.discount || !b.discount || a.top < 0 || b.top < 0 || a.top === b.top) return "NONE";
  return `${a.title} allows a discount of up to ${a.top}%; ${b.title} caps it at ${b.top}%.`;
}

const fallback = fakeProvider();
const scripted: ModelProvider = {
  kind: "fake",
  async *stream(req) {
    if (req.system !== CHECK_SYSTEM) {
      yield* fallback.stream(req);
      return;
    }
    const question = req.messages.flatMap((m) => m.content.map((c) => c.text ?? "")).join("\n");
    const text = judge(question);
    yield { type: "text", text };
    yield {
      type: "turn",
      content: [{ type: "text", text }],
      raw: null,
      stop: "end_turn",
      usage: {
        inputTokens: Math.ceil(question.length / 4),
        cachedTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 16,
      },
    };
  },
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")),
      );
    });
  });
}

async function boot(): Promise<Running> {
  const webDist = process.env.WEB_DIST;
  if (!webDist) throw new Error("WEB_DIST is not set: the parent passes the web build");
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
      PUBLIC_URL: url,
      TRUSTED_ORIGINS: url,
      DATA_DIR: "memory",
      WEB_DIST: webDist,
      BETTER_AUTH_SECRET: randomBytes(24).toString("base64url"),
      SIGNUP_OPEN: "true",
      MAIL_PROVIDER: "file",
      MODEL_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "scripted-in-wiki-ci-boot",
      SEARCH_EMBEDDER: "fake",
    });
    try {
      return await startServer({ config, extraOrigins: config.trustedOrigins, modelProvider: scripted });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt === 3 || (code !== "EADDRINUSE" && !String(error).includes("EADDRINUSE"))) throw error;
    }
  }
}

if (import.meta.main) {
  const running = await boot();
  console.log(JSON.stringify({ url: running.url }));
  let leaving = false;
  const leave = async () => {
    if (leaving) return;
    leaving = true;
    await running.stop().catch((error: unknown) => console.error(error));
    const scratchDir = process.env.WIKI_CI_SCRATCH_DIR;
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", leave);
  process.on("SIGINT", leave);
  process.stdin.on("end", leave);
  process.stdin.on("close", leave);
  process.stdin.resume();
}
