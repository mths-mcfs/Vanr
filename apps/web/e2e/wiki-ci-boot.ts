// The child behind the wiki CI journey (wiki-ci-watchers.e2e.ts): a real Vanr server, as e2e/server.ts boots
// it (in-memory PGlite, the web build, open sign-up, mail to files), with two stand-ins so the promotion check
// runs the same way on every machine and without a key:
//
// - The search embeds with the deterministic offline embedder (`SEARCH_EMBEDDER=fake`, word trigrams), so the
//   check's search finds the official pages near the draft by its words and, where the database has pgvector,
//   by its vector. The vector-only proof on a real Postgres is apps/server/test/wiki-pgvector.test.ts.
// - Every model call goes to a scripted provider. The wiki check's question (two pages, `CHECK_SYSTEM`) gets a
//   contradiction when both pages speak of a discount and their highest percentages differ, and NONE
//   otherwise; anything else is answered by the fake provider the other journeys use. The platform key is
//   set (and never sent) so the check asks a model about every pair: with the test model it only asks the
//   pairs whose text carries [[reply:...]].
//
// It runs under Bun with the server's code, imported by a computed path (typed with the server's settings,
// not the web's), in the working folder the parent made for it. It prints `{"url": ...}` as one line once the
// server answers, logs to stderr, and stops the server on SIGTERM or when its parent goes away (stdin closes).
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

/** The wiki check's answer for the two pages of its question. */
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

/** A port nothing listened on a moment ago. */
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
  // The port is free when picked but not held until the server binds it: one taken in between is tried again.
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
