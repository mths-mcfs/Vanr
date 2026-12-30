import { assertLoopbackUrl, type LocalRerankProtocol } from "@vanr/core/embeddings";
import { publicKeyFor } from "@vanr/engine/runner-update";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1")
  .optional();

const EnvSchema = z.object({
  PORT: z.coerce.number().int().nonnegative().default(4400),
  PUBLIC_URL: z.string().url().optional(),
  /** Public domain Railway sets; outside production it becomes PUBLIC_URL when that is missing. */
  RAILWAY_PUBLIC_DOMAIN: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().default(".data"),
  BETTER_AUTH_SECRET: z.string().min(16).optional(),
  SIGNUP_OPEN: bool,
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** The https address Google calls for the calendar's push; without it, PUBLIC_URL when it is https. */
  GOOGLE_PUSH_URL: z
    .string()
    .url()
    .refine((v) => v.startsWith("https://"), "GOOGLE_PUSH_URL must be https")
    .optional(),
  /** Required in production (`file` writes to DATA_DIR/mail: a deliberate choice). Outside it, defaults to `file`. */
  MAIL_PROVIDER: z.enum(["file", "resend"]).optional(),
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().default("no-reply@localhost"),
  ANTHROPIC_API_KEY: z.string().optional(),
  MODEL_PROVIDER: z.enum(["fake", "anthropic"]).optional(),
  /**
   * On-demand tool loading (`defer_loading` + the API's search): `auto` defers when the
   * definitions go over the limit; `off` always sends all of them (back to the old behaviour).
   */
  TOOL_SEARCH: z.enum(["auto", "off"]).default("auto"),
  /** How long a connector's long task is followed inside the call before it becomes a durable task. */
  CONNECTOR_TASK_INLINE_MS: z.coerce.number().int().min(0).max(120_000).default(15_000),
  /**
   * The agent's own mailbox: `agentmail` (the default when there is a key) or `memory` (tests and journeys, no
   * network). With neither, the feature is off.
   */
  AGENT_INBOX: z.enum(["agentmail", "memory"]).optional(),
  AGENTMAIL_API_KEY: z.string().optional(),
  /** AgentMail's webhook secret, `whsec_…` (a Svix signature). */
  AGENTMAIL_WEBHOOK_SECRET: z.string().optional(),
  AGENTMAIL_API_URL: z.string().url().default("https://api.agentmail.to/v0"),
  /** A domain of your own registered at AgentMail; without it, the provider's default. */
  AGENTMAIL_DOMAIN: z.string().optional(),
  /** Pause between chunks of the fake provider, so the stream shows in dev. */
  FAKE_MODEL_DELAY_MS: z.coerce.number().int().min(0).max(5000).default(40),
  /** Undo window of the agent's email and post; 0 sends at once. */
  UNDO_SEND_SECONDS: z.coerce.number().int().min(0).max(60).default(30),
  WEB_DIST: z.string().optional(),
  /** Extra accepted origins (comma separated). Required in production; outside it, defaults to Vite (localhost:5173). */
  TRUSTED_ORIGINS: z.string().optional(),
  /** Reverse proxy peer IPs (comma separated) allowed to supply X-Forwarded-For / X-Real-IP headers. Empty = trust socket peer IP only. */
  TRUSTED_PROXIES: z.string().optional(),
  EDITION: z.enum(["selfhost", "cloud"]).default("selfhost"),
  NODE_ENV: z.string().optional(),
  /** Integrations may talk to local network addresses (default: only in the selfhost edition). */
  ALLOW_PRIVATE_NETWORKS: bool,
  /** Integrations may connect without TLS (http://, IMAP/SMTP in plain text). Default: only outside production. */
  ALLOW_PLAINTEXT_INTEGRATIONS: bool,
  /** Better Auth's rate limits on sign-in, sign-up, password reset and verification. Default: in production. */
  AUTH_RATE_LIMIT: bool,
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  /** PEM of the GitHub App key; a literal `\n` becomes a line break. */
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  /** The App's OAuth client: the install callback proves the person controls the installation with it. */
  GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().min(1).optional(),
  GITHUB_API_URL: z.string().url().default("https://api.github.com"),
  GITHUB_WEB_URL: z.string().url().default("https://github.com"),
  /** Search embeddings: `voyage` (with VOYAGE_API_KEY), `local` (loopback LOCAL_EMBEDDING_URL + LOCAL_EMBEDDING_MODEL), `fake` (tests and dev) or `off`. Default: local with URL, else voyage with key, else off. */
  SEARCH_EMBEDDER: z.enum(["voyage", "local", "fake", "off"]).optional(),
  VOYAGE_API_KEY: z.string().optional(),
  /** Loopback-only OpenAI-compatible embeddings endpoint (127.0.0.1, ::1, localhost). */
  LOCAL_EMBEDDING_URL: z.string().url().optional(),
  /** Model name sent to LOCAL_EMBEDDING_URL and recorded in `search_chunks.embedding_model`. */
  LOCAL_EMBEDDING_MODEL: z.string().trim().min(1).optional(),
  /** Optional loopback-only reranker endpoint (127.0.0.1, ::1, localhost). */
  LOCAL_RERANK_URL: z.string().url().optional(),
  /** Optional model name sent to LOCAL_RERANK_URL. */
  LOCAL_RERANK_MODEL: z.string().trim().min(1).optional(),
  /** Local reranker wire protocol: `cohere` (`/v1/rerank`, `{ query, documents }`) or `tei` (`/rerank`, `{ query, texts }`). */
  LOCAL_RERANK_PROTOCOL: z.enum(["cohere", "tei"]).default("cohere"),
  /** The cloud machine: with the key, agents can work on an E2B machine. Without it, only paired runners. */
  E2B_API_KEY: z.string().min(1).optional(),
  /** The machine's template: `desktop` has a screen, for screen control. */
  E2B_TEMPLATE: z.string().min(1).default("desktop"),
  GOTENBERG_URL: z.string().url().optional(),
  WHISPER_URL: z.string().url().optional(),
  DESK_TRANSCRIPTION_URL: z
    .string()
    .url()
    .refine(isHttpUrl, "DESK_TRANSCRIPTION_URL must use http or https")
    .optional(),
  DESK_TRANSCRIPTION_API_KEY: z.string().optional(),
  DESK_TRANSCRIPTION_MODEL: z.string().trim().min(1).max(120).default("whisper-1"),
  DESK_CREDENTIAL_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
  DESK_CREDENTIAL_AUTH_COOLDOWN_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  DESK_CREDENTIAL_PROVIDER_COOLDOWN_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(30_000),
  DESK_CREDENTIAL_PROBE_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  COMPOSIO_API_KEY: z.string().optional(),
  COMPOSIO_API_URL: z.string().url().default("https://backend.composio.dev"),
  COMPOSIO_GMAIL_AUTH_CONFIG: z.string().optional(),
  COMPOSIO_OUTLOOK_AUTH_CONFIG: z.string().optional(),
  /** Web Push VAPID keys (base64url). Without them, the server generates a pair and keeps it in DATA_DIR. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  /** VAPID contact (`mailto:` or https). Default: MAIL_FROM. */
  VAPID_SUBJECT: z.string().optional(),
  /** Version of the assignments in DBOS. Fixed: changing it leaves the open assignments to the fork at boot. */
  DURABLE_VERSION: z.string().trim().min(1).max(64).default("1"),
  /** DBOS connections (the Drizzle pool is another one). */
  DURABLE_POOL: z.coerce.number().int().min(2).max(20).default(4),
  /**
   * Ed25519 seed (32 bytes in base64) that signs the runner updates. Without it, the server does not
   * offer updates. The public key it derives is pinned in the runner.
   */
  RUNNER_SIGNING_KEY: z.string().optional(),
  /** Default debate mode: `debate` (round 0 + 1 challenge on disagreement) or `vote`. */
  DEBATE_DEFAULT_MODE: z.enum(["debate", "vote"]).default("debate"),
  DEBATE_CAP_PCT: z.coerce.number().min(0.1).max(100).default(5),
  METRICS_TOKEN: z.string().optional(),
  INSTANCE_LOCK_WAIT_MS: z.coerce.number().int().min(0).max(300_000).default(0),
  DRAIN_GRACE_MS: z.coerce.number().int().min(0).max(60_000).default(0),
  INSTANCE_MODE: z.enum(["single", "cluster"]).default("single"),
  INSTANCE_ID: z.string().optional(),
  DBOS__VMID: z.string().optional(),
  REALTIME_BROKER: z.enum(["memory", "postgres"]).default("memory"),
});

export interface Config {
  port: number;
  publicUrl: string;
  db: { kind: "postgres"; url: string } | { kind: "pglite"; dataDir: string | null };
  dataDir: string;
  authSecret: string;
  authRateLimit: boolean;
  signupOpen: boolean;
  social: {
    github: { clientId: string; clientSecret: string } | null;
    google: { clientId: string; clientSecret: string } | null;
  };
  googlePushUrl: string | null;
  mail:
    | { provider: "file"; dir: string; from: string }
    | { provider: "resend"; apiKey: string; from: string };
  /**
   * `fake` only outside production; `forced`: explicit MODEL_PROVIDER=fake, then not even a credential key
   * calls the API (dev and E2E). `workspace_only`: production without a platform key, only the workspace's
   * credential answers (without it, the run fails with `no_credential`).
   */
  model:
    | { provider: "fake"; delayMs: number; forced: boolean }
    | { provider: "anthropic"; apiKey: string }
    | { provider: "workspace_only" };
  toolSearch: "auto" | "off";
  connectorTaskInlineMs: number;
  webDist: string;
  trustedOrigins: string[];
  trustedProxies: string[];
  push: { vapid: { publicKey: string; privateKey: string } | null; subject: string };
  debate: { defaultMode: "debate" | "vote"; spendCapPercent: number };
  undoSendMs: number;
  edition: "selfhost" | "cloud";
  version: string;
  metricsToken: string | null;
  cluster: {
    mode: "single" | "cluster";
    instanceId: string | null;
    instanceLockWaitMs: number;
    drainGraceMs: number;
    realtimeBroker: "memory" | "postgres";
  };
  durable: { version: string; poolSize: number };
  search: {
    embedder:
      | { kind: "voyage"; apiKey: string }
      | { kind: "local"; url: string; model: string }
      | { kind: "fake" }
      | { kind: "off" };
    reranker: { kind: "local"; url: string; model: string | null; protocol: LocalRerankProtocol } | null;
  };
  drive: { gotenbergUrl: string | null; whisperUrl: string | null };
  desk: {
    transcription: { url: string; apiKey: string | null; model: string } | null;
    credentialHealth: {
      failureThreshold: number;
      authCooldownMs: number;
      providerCooldownMs: number;
      probeLeaseMs: number;
    };
  };
  cloud: { provider: "e2b"; apiKey: string; template: string } | null;
  runnerSigning: { seed: string; publicKey: string } | null;
  integrations: {
    allowPrivateNetworks: boolean;
    allowPlaintext: boolean;
    githubApp: {
      appId: string;
      slug: string;
      privateKey: string;
      apiUrl: string;
      webUrl: string;
      oauthClient: { clientId: string; clientSecret: string } | null;
    } | null;
    composio: { apiKey: string; apiUrl: string; authConfigs: { gmail?: string; outlook?: string } } | null;
    agentInbox:
      | {
          provider: "agentmail";
          apiKey: string;
          webhookSecret: string;
          apiUrl: string;
          domain: string | null;
        }
      | { provider: "memory"; webhookSecret: string }
      | null;
  };
}

export const VERSION = "0.1.0";
const DEV_SECRET = "dev-secret-only-for-local-use-change-me";
/** The webhook secret of the in-memory mailbox provider (tests and journeys sign with it). */
export const MEMORY_INBOX_SECRET = `whsec_${Buffer.from("memory-inbox-secret-for-tests!").toString("base64")}`;
const DEV_ORIGIN = "http://localhost:5173";

function isHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeHttpUrl(raw: string): string {
  const u = new URL(raw);
  const trimmedPath = u.pathname.replace(/\/+$/, "");
  u.pathname = trimmedPath || "/";
  return trimmedPath === "" && !u.search && !u.hash ? u.toString().replace(/\/$/, "") : u.toString();
}

function parseOrigins(raw: string | undefined): string[] {
  const items = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.map((item) => {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new Error(`TRUSTED_ORIGINS has an invalid origin: ${item}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(`TRUSTED_ORIGINS has an invalid origin: ${item}`);
    return url.origin;
  });
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const e = EnvSchema.parse(env);
  const inbox = e.AGENT_INBOX ?? (e.AGENTMAIL_API_KEY ? "agentmail" : null);
  if (inbox === "agentmail" && (!e.AGENTMAIL_API_KEY || !e.AGENTMAIL_WEBHOOK_SECRET))
    throw new Error("AGENT_INBOX=agentmail needs AGENTMAIL_API_KEY and AGENTMAIL_WEBHOOK_SECRET");
  const port = e.PORT;
  const dataDir = e.DATA_DIR;
  const production = e.NODE_ENV === "production";
  if (production && !e.BETTER_AUTH_SECRET) throw new Error("BETTER_AUTH_SECRET is required in production");
  // The session cookie is only `Secure` on an https base URL: production needs PUBLIC_URL, and https.
  if (production && !e.PUBLIC_URL)
    throw new Error("PUBLIC_URL is required in production (the https:// address people open)");
  if (production && new URL(e.PUBLIC_URL ?? "").protocol !== "https:")
    throw new Error("PUBLIC_URL must be an https:// address in production");
  const pair = (id?: string, secret?: string) =>
    id && secret ? { clientId: id, clientSecret: secret } : null;
  let mail: Config["mail"];
  if (production && !e.MAIL_PROVIDER)
    throw new Error("MAIL_PROVIDER is required in production (resend, or file to write the emails to disk)");
  if (e.MAIL_PROVIDER === "resend") {
    if (!e.RESEND_API_KEY) throw new Error("MAIL_PROVIDER=resend requires RESEND_API_KEY");
    mail = { provider: "resend", apiKey: e.RESEND_API_KEY, from: e.MAIL_FROM };
  } else {
    mail = { provider: "file", dir: `${dataDir === "memory" ? ".data" : dataDir}/mail`, from: e.MAIL_FROM };
  }
  if (production && e.MODEL_PROVIDER === "fake")
    throw new Error(
      "MODEL_PROVIDER=fake is not accepted in production (the fake provider answers in place of the model)",
    );
  const wantsAnthropic = e.MODEL_PROVIDER === "anthropic" || (!e.MODEL_PROVIDER && e.ANTHROPIC_API_KEY);
  let model: Config["model"] = production
    ? { provider: "workspace_only" }
    : { provider: "fake", delayMs: e.FAKE_MODEL_DELAY_MS, forced: e.MODEL_PROVIDER === "fake" };
  if (wantsAnthropic) {
    if (!e.ANTHROPIC_API_KEY) throw new Error("MODEL_PROVIDER=anthropic requires ANTHROPIC_API_KEY");
    model = { provider: "anthropic", apiKey: e.ANTHROPIC_API_KEY };
  }
  // The memory mailbox signs its webhook with a secret anyone can read in this code.
  if (production && inbox === "memory")
    throw new Error("AGENT_INBOX=memory is not accepted in production (use agentmail, or leave it off)");
  if (production && e.SEARCH_EMBEDDER === "fake")
    throw new Error("SEARCH_EMBEDDER=fake is not accepted in production (use voyage, local or off)");
  const embedderKind =
    e.SEARCH_EMBEDDER ?? (e.LOCAL_EMBEDDING_URL ? "local" : e.VOYAGE_API_KEY ? "voyage" : "off");
  let embedder: Config["search"]["embedder"];
  if (embedderKind === "voyage") {
    if (!e.VOYAGE_API_KEY) throw new Error("SEARCH_EMBEDDER=voyage requires VOYAGE_API_KEY");
    embedder = { kind: "voyage", apiKey: e.VOYAGE_API_KEY };
  } else if (embedderKind === "local") {
    if (!e.LOCAL_EMBEDDING_URL) throw new Error("SEARCH_EMBEDDER=local requires LOCAL_EMBEDDING_URL");
    if (!e.LOCAL_EMBEDDING_MODEL) throw new Error("SEARCH_EMBEDDER=local requires LOCAL_EMBEDDING_MODEL");
    assertLoopbackUrl(e.LOCAL_EMBEDDING_URL, "LOCAL_EMBEDDING_URL");
    embedder = { kind: "local", url: e.LOCAL_EMBEDDING_URL, model: e.LOCAL_EMBEDDING_MODEL };
  } else embedder = { kind: embedderKind };
  let reranker: Config["search"]["reranker"] = null;
  if (e.LOCAL_RERANK_URL) {
    assertLoopbackUrl(e.LOCAL_RERANK_URL, "LOCAL_RERANK_URL");
    reranker = {
      kind: "local",
      url: e.LOCAL_RERANK_URL,
      model: e.LOCAL_RERANK_MODEL ?? null,
      protocol: e.LOCAL_RERANK_PROTOCOL,
    };
  }
  const trustedOrigins = parseOrigins(e.TRUSTED_ORIGINS);
  if (production && !trustedOrigins.length)
    throw new Error("TRUSTED_ORIGINS is required in production (comma-separated origins)");
  const rawInstanceId = e.INSTANCE_ID?.trim() || e.DBOS__VMID?.trim() || null;
  if (rawInstanceId && !/^[A-Za-z0-9._-]{1,64}$/.test(rawInstanceId)) {
    throw new Error("INSTANCE_ID must be 1..64 characters of [A-Za-z0-9._-]");
  }
  if (e.INSTANCE_MODE === "cluster" && !e.DATABASE_URL)
    throw new Error("INSTANCE_MODE=cluster requires DATABASE_URL (Postgres)");
  if (e.INSTANCE_MODE === "cluster" && (!rawInstanceId || rawInstanceId === "local"))
    throw new Error(
      "INSTANCE_MODE=cluster requires a stable non-'local' INSTANCE_ID (or DBOS__VMID) per replica",
    );
  if (e.REALTIME_BROKER === "postgres" && !e.DATABASE_URL)
    throw new Error("REALTIME_BROKER=postgres requires DATABASE_URL (Postgres)");
  return {
    port,
    publicUrl:
      e.PUBLIC_URL ??
      (e.RAILWAY_PUBLIC_DOMAIN ? `https://${e.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${port}`),
    db: e.DATABASE_URL
      ? { kind: "postgres", url: e.DATABASE_URL }
      : { kind: "pglite", dataDir: dataDir === "memory" ? null : `${dataDir}/db` },
    dataDir,
    authSecret: e.BETTER_AUTH_SECRET ?? DEV_SECRET,
    authRateLimit: e.AUTH_RATE_LIMIT ?? production,
    signupOpen: e.SIGNUP_OPEN ?? false,
    social: {
      github: pair(e.GITHUB_CLIENT_ID, e.GITHUB_CLIENT_SECRET),
      google: pair(e.GOOGLE_CLIENT_ID, e.GOOGLE_CLIENT_SECRET),
    },
    googlePushUrl: e.GOOGLE_PUSH_URL ?? null,
    mail,
    model,
    toolSearch: e.TOOL_SEARCH,
    connectorTaskInlineMs: e.CONNECTOR_TASK_INLINE_MS,
    webDist: e.WEB_DIST ?? new URL("../../web/dist", import.meta.url).pathname,
    trustedOrigins: trustedOrigins.length ? trustedOrigins : [DEV_ORIGIN],
    trustedProxies: (e.TRUSTED_PROXIES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    push: {
      vapid:
        e.VAPID_PUBLIC_KEY && e.VAPID_PRIVATE_KEY
          ? { publicKey: e.VAPID_PUBLIC_KEY, privateKey: e.VAPID_PRIVATE_KEY }
          : null,
      subject: e.VAPID_SUBJECT ?? `mailto:${e.MAIL_FROM}`,
    },
    debate: { defaultMode: e.DEBATE_DEFAULT_MODE, spendCapPercent: e.DEBATE_CAP_PCT },
    undoSendMs: e.UNDO_SEND_SECONDS * 1000,
    edition: e.EDITION,
    version: VERSION,
    metricsToken: e.METRICS_TOKEN?.trim() || null,
    cluster: {
      mode: e.INSTANCE_MODE,
      instanceId: rawInstanceId,
      instanceLockWaitMs: e.INSTANCE_LOCK_WAIT_MS,
      drainGraceMs: e.DRAIN_GRACE_MS,
      realtimeBroker: e.REALTIME_BROKER,
    },
    durable: { version: e.DURABLE_VERSION, poolSize: e.DURABLE_POOL },
    search: { embedder, reranker },
    drive: {
      gotenbergUrl: e.GOTENBERG_URL?.replace(/\/$/, "") ?? null,
      whisperUrl: e.WHISPER_URL?.replace(/\/$/, "") ?? null,
    },
    desk: {
      transcription: e.DESK_TRANSCRIPTION_URL
        ? {
            url: normalizeHttpUrl(e.DESK_TRANSCRIPTION_URL),
            apiKey: e.DESK_TRANSCRIPTION_API_KEY?.trim() || null,
            model: e.DESK_TRANSCRIPTION_MODEL,
          }
        : null,
      credentialHealth: {
        failureThreshold: e.DESK_CREDENTIAL_FAILURE_THRESHOLD,
        authCooldownMs: e.DESK_CREDENTIAL_AUTH_COOLDOWN_MS,
        providerCooldownMs: e.DESK_CREDENTIAL_PROVIDER_COOLDOWN_MS,
        probeLeaseMs: e.DESK_CREDENTIAL_PROBE_LEASE_MS,
      },
    },
    cloud: e.E2B_API_KEY ? { provider: "e2b", apiKey: e.E2B_API_KEY, template: e.E2B_TEMPLATE } : null,
    runnerSigning: e.RUNNER_SIGNING_KEY
      ? { seed: e.RUNNER_SIGNING_KEY.trim(), publicKey: publicKeyFor(e.RUNNER_SIGNING_KEY) }
      : null,
    integrations: {
      allowPrivateNetworks: e.ALLOW_PRIVATE_NETWORKS ?? e.EDITION === "selfhost",
      allowPlaintext: e.ALLOW_PLAINTEXT_INTEGRATIONS ?? !production,
      githubApp:
        e.GITHUB_APP_ID && e.GITHUB_APP_SLUG && e.GITHUB_APP_PRIVATE_KEY
          ? {
              appId: e.GITHUB_APP_ID,
              slug: e.GITHUB_APP_SLUG,
              privateKey: e.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"),
              apiUrl: e.GITHUB_API_URL.replace(/\/$/, ""),
              webUrl: e.GITHUB_WEB_URL.replace(/\/$/, ""),
              oauthClient: pair(e.GITHUB_APP_CLIENT_ID, e.GITHUB_APP_CLIENT_SECRET),
            }
          : null,
      composio: e.COMPOSIO_API_KEY
        ? {
            apiKey: e.COMPOSIO_API_KEY,
            apiUrl: e.COMPOSIO_API_URL.replace(/\/$/, ""),
            authConfigs: {
              ...(e.COMPOSIO_GMAIL_AUTH_CONFIG ? { gmail: e.COMPOSIO_GMAIL_AUTH_CONFIG } : {}),
              ...(e.COMPOSIO_OUTLOOK_AUTH_CONFIG ? { outlook: e.COMPOSIO_OUTLOOK_AUTH_CONFIG } : {}),
            },
          }
        : null,
      agentInbox:
        inbox === "agentmail"
          ? {
              provider: "agentmail",
              apiKey: e.AGENTMAIL_API_KEY ?? "",
              webhookSecret: e.AGENTMAIL_WEBHOOK_SECRET ?? "",
              apiUrl: e.AGENTMAIL_API_URL.replace(/\/$/, ""),
              domain: e.AGENTMAIL_DOMAIN ?? null,
            }
          : inbox === "memory"
            ? { provider: "memory", webhookSecret: e.AGENTMAIL_WEBHOOK_SECRET ?? MEMORY_INBOX_SECRET }
            : null,
    },
  };
}
