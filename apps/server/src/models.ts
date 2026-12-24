// Which provider runs an agent: the agent's credential, else the workspace's primary one, else the
// platform key (ANTHROPIC_API_KEY), else the fake provider (dev and tests without a key). In production
// there is no fake provider (`config.model` is never `fake` there): no credential and no key, `no_credential`.
// A credential only runs its own provider's models: an agent on another one's model is `unsupported_provider`.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type CredentialProvider, type CustomModelSpec, PERMISSIONS } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { anthropicProvider } from "@vanr/engine/models/anthropic";
import {
  DEFAULT_MODEL,
  findModel,
  type NativeCredentialProvider,
  utilityModel,
} from "@vanr/engine/models/catalog";
import { fakeProvider } from "@vanr/engine/models/fake";
import { customProvider, type PiProviderKind, piProvider } from "@vanr/engine/models/pi-provider";
import type { ModelProvider } from "@vanr/engine/models/types";
import { addressKind, parseIp } from "@vanr/engine/net-address";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AgentRow } from "./agents";
import type { Config } from "./config";
import type { AppDeps } from "./context";
import { HttpError } from "./http";
import { isPrivateAddress, parseServerUrl, type Resolver, raceSignal } from "./integrations/net";
import type { ProviderLookup } from "./runtime/runtime";

const { credentials, members, workspaces } = schema;

type Payer = Pick<AgentRow, "workspaceId" | "credentialId">;
type NetRules = Pick<Config["integrations"], "allowPrivateNetworks" | "allowPlaintext">;

const systemDnsResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata"]);
const AWS_IPV6_IMDS = parseIp("fd00:ec2::254");
const MAX_CUSTOM_REDIRECTS = 5;
const CROSS_ORIGIN_HEADERS = new Set(["accept", "content-type", "user-agent"]);
const CONNECT_ERRORS = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "FailedToOpenSocket",
]);
const isConnectError = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  (("code" in err && CONNECT_ERRORS.has(String(err.code))) || ("cause" in err && isConnectError(err.cause)));

function isMetadataHost(host: string): boolean {
  const bare = host
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "");
  if (METADATA_HOSTS.has(bare)) return true;
  return bare.endsWith(".metadata.google.internal") || bare.endsWith(".metadata.goog");
}

function isMetadataIp(ip: string): boolean {
  if (addressKind(ip) === "link_local") return true;
  if (AWS_IPV6_IMDS) {
    const parsed = parseIp(ip);
    if (
      parsed?.v === 6 &&
      parsed.bytes.length === AWS_IPV6_IMDS.bytes.length &&
      parsed.bytes.every((b, i) => b === AWS_IPV6_IMDS.bytes[i])
    ) {
      return true;
    }
  }
  return false;
}

async function resolveCustomTarget(
  url: URL,
  policy: NetRules,
  resolve: Resolver = systemDnsResolver,
): Promise<string[]> {
  if (isMetadataHost(url.hostname)) {
    throw new HttpError(400, "blocked_host", "Cloud metadata endpoints are not allowed", {
      field: "baseUrl",
      host: url.hostname,
    });
  }
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  let ips: string[];
  if (isIP(bare)) {
    ips = [bare];
  } else {
    try {
      ips = await resolve(bare);
    } catch {
      throw new HttpError(400, "unreachable", "That host does not resolve", {
        field: "baseUrl",
        host: url.hostname,
      });
    }
  }
  ips = [...new Set(ips)];
  if (!ips[0]) {
    throw new HttpError(400, "unreachable", "That host does not resolve", {
      field: "baseUrl",
      host: url.hostname,
    });
  }
  if (ips.some(isMetadataIp)) {
    throw new HttpError(400, "blocked_host", "Cloud metadata endpoints are not allowed", {
      field: "baseUrl",
      host: url.hostname,
    });
  }
  if (!policy.allowPrivateNetworks && ips.some(isPrivateAddress)) {
    throw new HttpError(400, "blocked_host", "That address is on a private network", {
      field: "baseUrl",
      host: url.hostname,
    });
  }
  return ips;
}

function pinUrl(url: URL, ip: string, init: RequestInit): [string, RequestInit] {
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (bare === ip) return [url.toString(), init];
  const target = new URL(url);
  target.hostname = isIP(ip) === 6 ? `[${ip}]` : ip;
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  const tls = url.protocol === "https:" ? { tls: { serverName: bare } } : {};
  return [target.toString(), { ...init, headers, ...tls } as RequestInit];
}

/**
 * Validates and normalizes a custom provider base URL against SSRF rules.
 * Always blocks cloud metadata / link-local endpoints even in selfhost mode.
 */
export async function validateCustomBaseUrl(
  raw: string,
  policy: NetRules,
  resolve: Resolver = systemDnsResolver,
): Promise<string> {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "invalid_url", "That is not a valid address", { field: "baseUrl" });
  }
  if (parsed.search || parsed.hash) {
    throw new HttpError(400, "invalid_url", "Base URL cannot include query parameters or fragments", {
      field: "baseUrl",
    });
  }
  let checked: URL;
  try {
    checked = parseServerUrl(trimmed, policy.allowPrivateNetworks, policy.allowPlaintext);
  } catch (err) {
    if (err instanceof HttpError) {
      throw new HttpError(err.status, err.code, err.message, { field: "baseUrl", ...err.params });
    }
    throw err;
  }
  await resolveCustomTarget(checked, policy, resolve);
  return checked.toString().replace(/\/+$/, "");
}

/**
 * Runtime HTTP guard for custom OpenAI-compatible providers: re-checks DNS, metadata/link-local,
 * private-network policy, and redirects on every request to prevent DNS rebinding and redirect SSRF.
 */
export function guardedCustomFetch(
  fetchFn: typeof fetch,
  getPolicy: () => NetRules,
  resolve: Resolver = systemDnsResolver,
): typeof fetch {
  const guarded = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    let url = input instanceof Request ? input.url : String(input);
    let req: RequestInit =
      input instanceof Request
        ? { method: input.method, headers: input.headers, body: input.body, ...init }
        : init;
    for (let hop = 0; hop <= MAX_CUSTOM_REDIRECTS; hop++) {
      const policy = getPolicy();
      const checked = parseServerUrl(url, policy.allowPrivateNetworks, policy.allowPlaintext);
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      const ips = await raceSignal(resolveCustomTarget(checked, policy, resolve), req.signal);
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      let res: Response | undefined;
      for (const [i, ip] of ips.entries()) {
        const [target, sent] = pinUrl(checked, ip, { ...req, redirect: "manual" });
        try {
          res = await fetchFn(target, sent);
          break;
        } catch (err) {
          if (
            req.signal?.aborted ||
            i === ips.length - 1 ||
            req.body instanceof ReadableStream ||
            !isConnectError(err)
          )
            throw err;
        }
      }
      if (!res) throw new HttpError(400, "unreachable", "That host could not be reached");
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location || init.redirect === "manual") return res;
      const next = new URL(location, checked);
      const method = (req.method ?? "GET").toUpperCase();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        req = { ...req, method: "GET", body: undefined };
      }
      if (next.origin !== checked.origin) {
        const headers = new Headers();
        for (const [name, value] of new Headers(req.headers)) {
          if (CROSS_ORIGIN_HEADERS.has(name.toLowerCase())) headers.set(name, value);
        }
        req = { ...req, headers };
      }
      url = next.toString();
    }
    throw new HttpError(400, "unreachable", "Too many redirects");
  };
  return Object.assign(guarded, { preconnect: () => {} }) as typeof fetch;
}

/** The agent's credential, else the workspace's primary one; a revoked one comes back revoked. */
export async function credentialOf(db: Db, payer: Payer) {
  let id = payer.credentialId;
  if (!id) {
    const [workspace] = await db
      .select({ id: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, payer.workspaceId));
    id = workspace?.id ?? null;
  }
  if (!id) return undefined;
  const [credential] = await db
    .select()
    .from(credentials)
    .where(and(eq(credentials.id, id), eq(credentials.workspaceId, payer.workspaceId)));
  return credential;
}

/**
 * Who pays for the product's own calls about an agent, without its chat model: the workspace's primary credential.
 * With no primary one, the agent's own comes before the platform key.
 */
export async function utilityPayer(
  db: Db,
  { workspaceId, credentialId, harnessKind }: AgentRow,
): Promise<Payer & Pick<AgentRow, "harnessKind">> {
  const [workspace] = await db
    .select({ id: workspaces.primaryCredentialId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return { workspaceId, credentialId: workspace?.id ?? credentialId, harnessKind };
}

/** Max credential-backed provider clients kept in memory (LRU eviction beyond this cap). */
export const CREDENTIAL_CACHE_MAX = 256;

export type CachedProviderLookup = ProviderLookup & {
  evict: (credentialId: string) => void;
};

/** `baseUrls`: tests only, a local server in place of a provider's API. */
export function createProviderLookup(
  deps: Pick<AppDeps, "config" | "db" | "sealer"> & Partial<Pick<AppDeps, "fetchExternal">>,
  opts: {
    forceFake?: boolean;
    baseUrls?: Partial<Record<PiProviderKind, string>>;
    maxEntries?: number;
  },
): CachedProviderLookup {
  const { config } = deps;
  const fake = fakeProvider({ chunkDelayMs: config.model.provider === "fake" ? config.model.delayMs : 0 });
  const platform = config.model.provider === "anthropic" ? anthropicProvider(config.model.apiKey) : null;
  const customFetch = guardedCustomFetch(deps.fetchExternal ?? fetch, () => deps.config.integrations);
  // Keyed by credential id with a secret/extra fingerprint so rotations replace and evictions delete in O(1).
  const byCredential = new Map<string, { fingerprint: string; provider: ModelProvider }>();
  // Incremented on every eviction so an in-flight DB read cannot re-cache a stale secret after evict().
  let evictGen = 0;
  const evictEntry = (id: string) => {
    evictGen++;
    byCredential.delete(id);
  };
  const maxEntries = opts.maxEntries ?? CREDENTIAL_CACHE_MAX;
  const cachedProvider = (
    id: string,
    fingerprint: string,
    startGen: number,
    build: () => ModelProvider | null,
  ) => {
    const stale = startGen !== evictGen;
    if (!stale) {
      const existing = byCredential.get(id);
      if (existing?.fingerprint === fingerprint) {
        byCredential.delete(id);
        byCredential.set(id, existing);
        return existing.provider;
      }
      byCredential.delete(id);
    }
    const provider = build();
    if (!provider) return null;
    if (!stale) {
      byCredential.set(id, { fingerprint, provider });
      while (byCredential.size > maxEntries) {
        const oldest = byCredential.keys().next().value;
        if (oldest === undefined) break;
        byCredential.delete(oldest);
      }
    }
    return provider;
  };

  const lookup: ProviderLookup = async (agent) => {
    if (opts.forceFake || (config.model.provider === "fake" && config.model.forced)) return fake;
    const runsNative = (kind: NativeCredentialProvider) =>
      agent.model === undefined || findModel(agent.model)?.provider === kind;
    const startGen = evictGen;
    const cred = await credentialOf(deps.db, agent);
    // A revoked credential stops the run: falling back to the platform key would spend the installation's
    // money on a workspace that turned its own key off.
    if (cred?.revokedAt) {
      if (startGen === evictGen) evictEntry(cred.id);
      return { error: "no_credential" };
    }
    // A key named but gone (purged) stops it the same way.
    if (agent.credentialId && !cred) {
      if (startGen === evictGen) evictEntry(agent.credentialId);
      return { error: "no_credential" };
    }
    if (cred) {
      if (cred.provider === "custom") {
        const baseUrl = cred.extra.baseUrl?.trim();
        const customModels = cred.extra.customModels ?? [];
        if (!baseUrl || customModels.length === 0) {
          if (startGen === evictGen) evictEntry(cred.id);
          return { error: "no_credential" };
        }
        if (agent.model !== undefined && !customModels.some((m) => m.id === agent.model)) {
          return { error: "unsupported_provider" };
        }
        const provider = cachedProvider(
          cred.id,
          `${cred.secret}:${JSON.stringify(cred.extra)}`,
          startGen,
          () =>
            customProvider({
              baseUrl,
              apiKey: deps.sealer.open(cred.secret),
              models: customModels,
              fetch: customFetch,
            }),
        );
        if (!provider) return { error: "no_credential" };
        return { ...provider, keySource: "workspace" };
      }
      const nativeKind = cred.provider;
      if (!runsNative(nativeKind)) return { error: "unsupported_provider" };
      const provider = cachedProvider(cred.id, cred.secret, startGen, () => {
        const key = deps.sealer.open(cred.secret);
        if (!key.trim()) return null;
        return nativeKind === "anthropic"
          ? anthropicProvider(key)
          : piProvider(nativeKind, key, { baseUrl: opts.baseUrls?.[nativeKind] });
      });
      if (!provider) return { error: "no_credential" };
      return { ...provider, keySource: "workspace" };
    }
    if (platform) return runsNative("anthropic") ? platform : { error: "unsupported_provider" };
    if (config.model.provider === "fake") return fake;
    return { error: "no_credential" };
  };

  return Object.assign(lookup, {
    evict(credentialId: string) {
      evictEntry(credentialId);
    },
  });
}

export const platformKeyAvailable = (deps: AppDeps) => deps.config.model.provider === "anthropic";

export type TestModelCheck = Awaited<ReturnType<AppDeps["testModelFor"]>>;

/** The test model's checks that read the keys (dev's unforced test model): a later read of the keys decides again. */
const readsKeys = new WeakSet<TestModelCheck>();

export type AnsweringTarget =
  | { kind: "any" }
  | { kind: "none" }
  | { kind: "native"; provider: NativeCredentialProvider }
  | { kind: "custom"; credential: typeof credentials.$inferSelect; models: CustomModelSpec[] };

/**
 * Resolved provider target for an agent's model selection: native provider, custom credential with its models,
 * `any` when the test model answers, or `none` when no key answers.
 */
export async function answeringTarget(
  deps: AppDeps,
  payer: Payer,
  held?: { tx: Db; testModel: TestModelCheck },
): Promise<AnsweringTarget> {
  const testModel = held?.testModel ?? (await deps.testModelFor(payer.workspaceId));
  const cred = await credentialOf(held?.tx ?? deps.db, payer);
  // The check came before the keys were held: where it read them, the key read here decides (the same rule).
  const answers = readsKeys.has(testModel)
    ? !cred || cred.revokedAt !== null
    : testModel({ credentialId: payer.credentialId, harnessKind: "model" });
  if (answers) return { kind: "any" };
  if (cred) {
    if (cred.revokedAt) return { kind: "none" };
    if (cred.provider === "custom") {
      return { kind: "custom", credential: cred, models: cred.extra.customModels ?? [] };
    }
    return { kind: "native", provider: cred.provider };
  }
  return platformKeyAvailable(deps) ? { kind: "native", provider: "anthropic" } : { kind: "none" };
}

/**
 * Who answers the agent's model: a provider, `any` when the test model does (it runs any model), null when nothing
 * does. Inside a transaction, `held` gives it and the test model's check, read before it opened.
 */
export async function answeringProvider(
  deps: AppDeps,
  payer: Payer,
  held?: { tx: Db; testModel: TestModelCheck },
): Promise<CredentialProvider | "any" | null> {
  const target = await answeringTarget(deps, payer, held);
  if (target.kind === "any") return "any";
  if (target.kind === "none") return null;
  return target.kind === "custom" ? "custom" : target.provider;
}

/** Whose models the agent can run on its credential. Null when none answers, or the test model does (it runs any). */
export async function modelProviderOf(deps: AppDeps, payer: Payer): Promise<CredentialProvider | null> {
  const provider = await answeringProvider(deps, payer);
  return provider === "any" ? null : provider;
}

/**
 * Holds the workspace's keys still: the first statement of a transaction that checks an agent's key and model and
 * then writes the agent (`share`), or that revokes a key (`no key update`). The two modes conflict, so a revocation
 * lands wholly before the checks or wholly after the write: no agent is saved on a key that was just revoked, nor on
 * a model whose provider just lost its last key. Saves don't wait for one another.
 */
export async function holdWorkspaceKeys(tx: Db, workspaceId: string, mode: "share" | "no key update") {
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for(mode);
}

/** The person's memberships that let them set up agents or keys: a plain member doesn't learn which keys exist. */
const setsUpAgents = (userId: string) =>
  and(
    eq(members.userId, userId),
    inArray(members.role, [...PERMISSIONS.manage_agents, ...PERMISSIONS.manage_credentials]),
  );

/** The model a new agent starts on where the person sets agents up; empty when the workspaces differ. */
export async function defaultModelOf(db: Db, userId: string): Promise<string> {
  const rows = await db
    .select({
      provider: credentials.provider,
      extra: credentials.extra,
      revokedAt: credentials.revokedAt,
    })
    .from(members)
    .innerJoin(workspaces, eq(workspaces.id, members.workspaceId))
    .leftJoin(credentials, eq(credentials.id, workspaces.primaryCredentialId))
    .where(setsUpAgents(userId));
  const defaults = new Set(
    rows.map((r) => {
      if (!r.provider || r.revokedAt) return DEFAULT_MODEL;
      if (r.provider === "custom") return r.extra?.customModels?.[0]?.id ?? "";
      return utilityModel(r.provider, DEFAULT_MODEL);
    }),
  );
  if (defaults.size === 0) return DEFAULT_MODEL;
  if (defaults.size > 1) return "";
  return [...defaults][0] ?? "";
}

/** Providers with a live credential in some workspace where the person sets agents up. */
export async function credentialProvidersOf(db: Db, userId: string): Promise<Set<CredentialProvider>> {
  const rows = await db
    .selectDistinct({ provider: credentials.provider })
    .from(credentials)
    .innerJoin(members, eq(members.workspaceId, credentials.workspaceId))
    .where(and(setsUpAgents(userId), isNull(credentials.revokedAt)));
  return new Set(rows.map((r) => r.provider));
}

/**
 * For the UI: for each agent of the workspace, whether the test model would answer now. Same rule as the
 * lookup above, in two queries for the whole workspace. An agent whose harness runs on a runner does not use the lookup.
 */
export async function testModelCheck(
  deps: AppDeps,
  workspaceId: string,
  forceFake: boolean,
): Promise<(agent: Pick<AgentRow, "credentialId" | "harnessKind">) => boolean> {
  const { config, db } = deps;
  const viaApi = (agent: Pick<AgentRow, "harnessKind">) => agent.harnessKind === "model";
  if (forceFake || (config.model.provider === "fake" && config.model.forced)) return viaApi;
  // With the platform key, or in production (no fake provider), nobody answers through the test model.
  if (config.model.provider !== "fake") return () => false;
  const [workspace] = await db
    .select({ id: workspaces.primaryCredentialId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const live = new Set(
    (
      await db
        .select({ id: credentials.id })
        .from(credentials)
        .where(and(eq(credentials.workspaceId, workspaceId), isNull(credentials.revokedAt)))
    ).map((r) => r.id),
  );
  const check = (agent: Pick<AgentRow, "credentialId" | "harnessKind">) => {
    const id = agent.credentialId ?? workspace?.id ?? null;
    return viaApi(agent) && !(id && live.has(id));
  };
  readsKeys.add(check);
  return check;
}
