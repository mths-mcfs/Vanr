import {
  type Connection,
  type CustomConnectStart,
  type CustomServer,
  can,
  type MessageMeta,
  type SaveToolsInput,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId, randomId } from "@vanr/engine/ids";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { PRODUCT } from "@vanr/product";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "../context";
import { isUniqueViolation } from "../db-errors";
import { HttpError, notFound } from "../http";
import { log } from "../logger";
import type { ConnectionRow } from "./access";
import { catalogEntry, SENSITIVE_TOOL } from "./catalog";
import { McpAuthRequired, McpClient, McpError, type McpTool } from "./mcp";
import { checkServerUrl, netPolicy } from "./net";
import {
  type AuthServer,
  checkIssuer,
  consentUrl,
  discoverAuthServer,
  exchangeCode,
  freshTokens,
  needsRefresh,
  type OAuthTokens,
  pkcePair,
  registerClient,
  scopeUnion,
  widens,
} from "./oauth";
import { outsideText } from "./outside-text";

const {
  agentChannelAccess,
  agentGrants,
  agents,
  connections,
  oauthStates,
  messages,
  members,
  pluginInstallations,
} = schema;
type StoredTool = schema.StoredTool;
type ToolAccessLevel = schema.ToolAccessLevel;
type StateRow = typeof oauthStates.$inferSelect;
const STATE_TTL_MS = 10 * 60_000;

const oauthTokens = z.object({
  accessToken: z.string(),
  refreshToken: z.string().nullable(),
  expiresAt: z.string().datetime().nullable(),
  tokenEndpoint: z.string(),
  clientId: z.string(),
  clientSecret: z.string().nullable(),
  issuer: z.string().nullable().optional(),
  scope: z.string().nullable().optional(),
  resource: z.string().nullable().optional(),
}) satisfies z.ZodType<OAuthTokens>;

const connSecret = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("api_key"), apiKey: z.string() }),
  z.object({
    kind: z.literal("oauth"),
    tokens: oauthTokens,
    /** Consent identity survives token refresh; absent on credentials written before it was tracked. */
    authorizationId: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("none") }),
]);
type ConnSecret = z.infer<typeof connSecret>;

/** Every state is bound to the session that started the round trip. */
const stateBinding = z.object({ sessionId: z.string().min(1) });

const stateSecret = stateBinding.extend({
  credential: z.string().nullable(),
  verifier: z.string(),
  clientId: z.string(),
  clientSecret: z.string().nullable(),
  tokenEndpoint: z.string(),
  redirectUri: z.string(),
  resource: z.string().nullable(),
  /** Issuer checked in the discovery: the response only counts with an equal `iss` (RFC 9207). */
  issuer: z.string().optional(),
  issParameterSupported: z.boolean().optional(),
  scope: z.string().nullable().optional(),
});
type StateSecret = z.infer<typeof stateSecret>;

export const MAX_SCOPE_ATTEMPTS = 2;

export const integrationSealer = (deps: AppDeps): Sealer =>
  createSealer(deps.config.authSecret, "integrations");
const sealJson = (deps: AppDeps, v: unknown) => integrationSealer(deps).seal(JSON.stringify(v));
/**
 * The connection's kept credential. One in an old or broken shape is never used: the connection asks to be
 * reconnected instead of sending a header built from it.
 */
function openSecret(deps: AppDeps, sealed: string): ConnSecret {
  let raw: unknown;
  try {
    raw = JSON.parse(integrationSealer(deps).open(sealed));
  } catch {
    throw new McpAuthRequired(null);
  }
  const parsed = connSecret.safeParse(raw);
  if (!parsed.success) throw new McpAuthRequired(null);
  return parsed.data;
}

function secretsOf(secret: ConnSecret | null): string[] {
  if (secret?.kind === "api_key") return [secret.apiKey];
  if (secret?.kind === "oauth")
    return [secret.tokens.accessToken, secret.tokens.refreshToken, secret.tokens.clientSecret].filter(
      (v): v is string => !!v,
    );
  return [];
}

/** The shortest part of an address treated as a credential: a shorter one would blank common words in errors. */
const ADDRESS_SECRET_MIN = 6;

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/**
 * What an own server's address can carry as a credential, for redaction: its query string (`?key=…`), each value in
 * it raw, percent-decoded and form-decoded (`+` read as a space), and a sign-in part (`user:pass@`).
 */
function addressSecrets(url: string | null | undefined): string[] {
  if (!url || !URL.canParse(url)) return [];
  const address = new URL(url);
  const query = address.search.slice(1);
  const raw = query.split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
  const parts = [
    query,
    ...raw,
    ...raw.map(decoded),
    ...address.searchParams.values(),
    address.username,
    address.password,
    decoded(address.username),
    decoded(address.password),
  ];
  return [...new Set(parts.filter((part) => part.length >= ADDRESS_SECRET_MIN))];
}

function rowSecrets(deps: AppDeps, row: { secret: string | null; serverUrl?: string | null }): string[] {
  const inAddress = addressSecrets(row.serverUrl);
  if (!row.secret) return inAddress;
  try {
    return [...secretsOf(openSecret(deps, row.secret)), ...inAddress];
  } catch {
    return inAddress;
  }
}

/**
 * The connection's credential as kept now, for redaction: a call may have refreshed the token since the row was
 * read, and a service may echo whichever one it got.
 */
export async function connectionSecrets(deps: AppDeps, row: ConnectionRow): Promise<string[]> {
  const [current] = await deps.db
    .select({ secret: connections.secret })
    .from(connections)
    .where(eq(connections.id, row.id));
  return [...rowSecrets(deps, row), ...(current ? rowSecrets(deps, current) : [])];
}

const unreachable = (err: unknown, secrets: readonly string[]) =>
  new HttpError(400, "connector.unreachable", outsideText(err, secrets) || "Server unreachable");

export const callbackUrl = (deps: AppDeps) => `${deps.config.publicUrl}/api/v1/connectors/oauth/callback`;
/** The address of the client metadata document (CIMD): it is the `client_id` itself. */
export const clientMetadataUrl = (deps: AppDeps) =>
  `${deps.config.publicUrl}/api/v1/oauth/client-metadata.json`;

/**
 * The authorization server can fetch the document only from a public https address. In development, with the
 * local network allowed, localhost over http counts (the test server lives there).
 */
export function cimdReachable(deps: Pick<AppDeps, "config">): boolean {
  const url = new URL(deps.config.publicUrl);
  if (url.protocol === "https:") return true;
  return deps.config.integrations.allowPrivateNetworks && ["localhost", "127.0.0.1"].includes(url.hostname);
}

/** Only back into the app: an absolute path, without a scheme or a host. */
export function safeReturnTo(raw: string, workspaceId: string): string {
  if (/^\/(?!\/)[^\s\\]*$/.test(raw) && !raw.startsWith("/api/")) return raw;
  return `/workspace/${encodeURIComponent(workspaceId)}/settings/connectors`;
}

export type Starter = WorkspaceMember & { sessionId: string };

export interface Viewer {
  userId: string;
  sessionId: string;
}

export async function saveState(
  deps: AppDeps,
  me: Starter,
  input: { kind: StateRow["kind"]; targetId: string | null; nextPath: string; ttlMs: number },
  payload: Record<string, unknown> = {},
): Promise<string> {
  const state = randomId(32);
  await deps.db.insert(oauthStates).values({
    state,
    workspaceId: me.workspaceId,
    userId: me.userId,
    kind: input.kind,
    targetId: input.targetId,
    secret: sealJson(deps, { ...payload, sessionId: me.sessionId }),
    nextPath: safeReturnTo(input.nextPath, me.workspaceId),
    expiresAt: new Date(deps.now().getTime() + input.ttlMs),
  });
  return state;
}

export type TakenState =
  | { ok: false; row: null }
  | { ok: false; row: StateRow }
  | { ok: true; row: StateRow; payload: unknown };

/** Atomically consumes OAuth state once, validating matching user, session, expiry, and current permission. */
export async function takeState(
  deps: AppDeps,
  kind: StateRow["kind"],
  raw: string | undefined,
  viewer: Viewer,
): Promise<TakenState> {
  const [st] = raw ? await deps.db.delete(oauthStates).where(eq(oauthStates.state, raw)).returning() : [];
  if (st?.kind !== kind) return { ok: false, row: null };
  if (st.userId !== viewer.userId || st.expiresAt <= deps.now() || !st.secret) return { ok: false, row: st };
  let payload: unknown;
  try {
    payload = JSON.parse(integrationSealer(deps).open(st.secret));
  } catch {
    return { ok: false, row: st };
  }
  const binding = stateBinding.safeParse(payload);
  if (!binding.success || binding.data.sessionId !== viewer.sessionId) return { ok: false, row: st };
  const [m] = await deps.db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, st.workspaceId), eq(members.userId, viewer.userId)));
  if (!m) return { ok: false, row: st };
  const own = await ownAccountAgent(deps, st);
  const allowed = own
    ? can(m.role, "manage_agents") || own.ownerUserId === viewer.userId
    : can(m.role, "configure");
  if (!allowed) return { ok: false, row: st };
  return { ok: true, row: st, payload };
}

async function ownAccountAgent(deps: AppDeps, st: StateRow): Promise<{ ownerUserId: string | null } | null> {
  if (st.kind !== "connector" || !st.targetId) return null;
  const [target] = await deps.db
    .select({ ownerUserId: agents.ownerUserId })
    .from(connections)
    .innerJoin(agents, eq(agents.id, connections.agentId))
    .where(and(eq(connections.id, st.targetId), eq(connections.workspaceId, st.workspaceId)));
  return target ?? null;
}

const serverUrlOf = (deps: AppDeps, raw: string) => {
  const { allowPrivate, allowPlaintext } = netPolicy(deps.config.integrations);
  return checkServerUrl(raw, allowPrivate, undefined, allowPlaintext);
};

export const backTo = (st: StateRow, params: string) =>
  `${st.nextPath}${st.nextPath.includes("?") ? "&" : "?"}${params}`;

export const toConnection = (row: ConnectionRow): Connection => ({
  id: row.id,
  connector: row.connector,
  label: row.label,
  accountDisplayName: row.accountDisplayName,
  status: row.status === "reauth_required" ? "reauth_required" : "active",
  createdAt: row.createdAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  scopeRequest: row.scopeRequest ? { scope: row.scopeRequest.scope, tool: row.scopeRequest.tool } : null,
});

/**
 * An own server's address as members read it: without the query string and the sign-in part, which can carry a key
 * and stay write-only like the other credentials. `queryHidden` says the saved address has one of them.
 */
function shownAddress(url: string | null): { serverUrl: string; queryHidden: boolean } {
  if (!url || !URL.canParse(url)) return { serverUrl: "", queryHidden: false };
  const address = new URL(url);
  const queryHidden = address.search !== "" || address.username !== "" || address.password !== "";
  address.search = "";
  address.hash = "";
  address.username = "";
  address.password = "";
  return { serverUrl: address.toString(), queryHidden };
}

export const toCustomServer = (row: ConnectionRow): CustomServer => ({
  id: row.id,
  label: row.label,
  ...shownAddress(row.serverUrl),
  createdAt: row.createdAt.toISOString(),
  vettedAt: row.vettedAt?.toISOString() ?? null,
  tools: row.tools.map((t) => ({
    name: t.name,
    description: t.description,
    label: t.label,
    access: t.access,
    proposedAccess: t.proposedAccess,
    readOnlyHint: t.readOnlyHint,
    confirmed: t.confirmed,
  })),
});

/**
 * Merges the new list with the decisions there already were. A catalog connector comes out decided (read for
 * what is read-only, approval for the sensitive, write for the rest). On an own MCP server, a new tool waits for
 * the workspace's review.
 */
function mergeTools(
  fresh: readonly McpTool[],
  previous: readonly StoredTool[],
  custom: boolean,
  defaultToolAccess?: ToolAccessLevel,
): StoredTool[] {
  const before = new Map(previous.map((t) => [t.name, t]));
  return fresh.map((t) => {
    const readOnly = t.annotations?.readOnlyHint === true;
    const sensitive = SENSITIVE_TOOL.test(t.name);
    const fallbackAccess: ToolAccessLevel = defaultToolAccess ?? (readOnly ? "read" : "approval");
    const proposed: ToolAccessLevel = sensitive ? "approval" : readOnly ? "read" : fallbackAccess;
    const old = before.get(t.name);
    const catalogAccess: ToolAccessLevel = sensitive ? "approval" : readOnly ? "read" : "write";
    const access =
      old?.access ??
      (defaultToolAccess ? (sensitive ? "approval" : defaultToolAccess) : custom ? proposed : catalogAccess);
    return {
      name: t.name,
      description: (t.description ?? t.annotations?.title ?? "").slice(0, 2000),
      label: old?.label ?? "",
      access: sensitive && access !== "off" ? "approval" : access,
      proposedAccess: proposed,
      readOnlyHint: readOnly,
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      confirmed: old?.confirmed ?? !custom,
    };
  });
}

function headersFor(secret: ConnSecret): Record<string, string> {
  if (secret.kind === "api_key") return { authorization: `Bearer ${secret.apiKey}` };
  if (secret.kind === "oauth") return { authorization: `Bearer ${secret.tokens.accessToken}` };
  return {};
}

/**
 * The connection's credential, refreshed when its OAuth token is about to expire. The refresh reads, decides
 * and writes under the connection's row lock: two runs that need it at once make one exchange (a rotated
 * refresh token can only be used once) and the second reads the first one's result. The lock is the row's id,
 * never the server address, so two servers whose paths differ only in case never share a credential.
 */
async function liveSecret(deps: AppDeps, row: ConnectionRow): Promise<ConnSecret> {
  const currentRow = await connectionById(deps, row.workspaceId, row.id);
  if (!currentRow.secret) {
    if (currentRow.authKind !== "none") throw new McpAuthRequired(null);
    return { kind: "none" };
  }
  const seen = openSecret(deps, currentRow.secret);
  if (seen.kind !== "oauth" || !needsRefresh(seen.tokens, deps.now())) return seen;
  return deps.db.transaction(async (tx): Promise<ConnSecret> => {
    const [locked] = await tx
      .select({ secret: connections.secret, revokedAt: connections.revokedAt })
      .from(connections)
      .where(eq(connections.id, row.id))
      .for("update");
    if (!locked?.secret || locked.revokedAt) throw new McpAuthRequired(null);
    const current = openSecret(deps, locked.secret);
    if (current.kind !== "oauth" || !needsRefresh(current.tokens, deps.now())) return current;
    const tokens = await freshTokens(
      deps.fetchExternal,
      current.tokens,
      deps.now(),
      netPolicy(deps.config.integrations),
    ).catch(() => null);
    if (!tokens) throw new McpAuthRequired(null);
    const next: ConnSecret = { ...current, tokens };
    await tx
      .update(connections)
      .set({ secret: sealJson(deps, next), updatedAt: deps.now() })
      .where(eq(connections.id, row.id));
    return next;
  });
}

export async function mcpFor(
  deps: AppDeps,
  row: ConnectionRow,
  opts: { timeoutMs?: number } = {},
): Promise<McpClient> {
  if (!row.serverUrl) throw new McpError("Connection has no server address");
  const secret = await liveSecret(deps, row);
  const client = new McpClient({
    url: row.serverUrl,
    fetch: deps.fetchExternal,
    policy: netPolicy(deps.config.integrations),
    headers: headersFor(secret),
    ...opts,
  });
  sentBy.set(client, [...secretsOf(secret), ...addressSecrets(row.serverUrl)]);
  return client;
}

/** The credential each client sends (a token refreshed for it included), for redaction. */
const sentBy = new WeakMap<McpClient, string[]>();
export const secretsSentBy = (client: McpClient | undefined): string[] =>
  (client && sentBy.get(client)) || [];

export async function markNeedsReconnect(deps: AppDeps, connectionId: string): Promise<void> {
  await deps.db
    .update(connections)
    .set({ status: "reauth_required" })
    .where(and(eq(connections.id, connectionId), isNull(connections.revokedAt)));
}

async function listToolsWithSecret(deps: AppDeps, row: ConnectionRow, used: ConnSecret): Promise<McpTool[]> {
  try {
    if (!row.serverUrl) throw new McpError("Connection has no server address");
    return await probe(deps, row.serverUrl, used);
  } catch (err) {
    if (err instanceof McpAuthRequired) {
      await markNeedsReconnect(deps, row.id);
      throw new HttpError(400, "connector.auth", "The server rejected the credential");
    }
    throw unreachable(err, [...rowSecrets(deps, row), ...secretsOf(used)]);
  }
}

async function listToolsOf(deps: AppDeps, row: ConnectionRow): Promise<McpTool[]> {
  let used: ConnSecret | null = null;
  try {
    if (!row.serverUrl) throw new McpError("Connection has no server address");
    used = await liveSecret(deps, row);
    return await probe(deps, row.serverUrl, used);
  } catch (err) {
    if (err instanceof McpAuthRequired) {
      await markNeedsReconnect(deps, row.id);
      throw new HttpError(400, "connector.auth", "The server rejected the credential");
    }
    throw unreachable(err, [...rowSecrets(deps, row), ...secretsOf(used)]);
  }
}

export async function connectionById(deps: AppDeps, workspaceId: string, id: string): Promise<ConnectionRow> {
  const [row] = await deps.db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, workspaceId),
        eq(connections.id, id),
        isNull(connections.revokedAt),
        ne(connections.connector, "wiki_git"),
      ),
    );
  if (!row) throw notFound("Connection not found");
  return row;
}

async function probe(deps: AppDeps, url: string, secret: ConnSecret): Promise<McpTool[]> {
  const client = new McpClient({
    url,
    fetch: deps.fetchExternal,
    policy: netPolicy(deps.config.integrations),
    headers: headersFor(secret),
  });
  return client.listTools();
}

/** Connects with an API key. With `agentId`, scopes the connection as that agent's own account. */
export async function connectWithKey(
  deps: AppDeps,
  me: WorkspaceMember,
  input: { connector: string; apiKey: string; label?: string },
  agentId: string | null = null,
): Promise<ConnectionRow> {
  const entry = catalogEntry(input.connector);
  if (!entry) throw new HttpError(400, "connector.unknown", "Unknown connector");
  if (!entry.auth.includes("api_key"))
    throw new HttpError(400, "connector.key_unsupported", "This connector connects with OAuth");
  const url = (await serverUrlOf(deps, entry.serverUrl)).toString();
  const secret: ConnSecret = { kind: "api_key", apiKey: input.apiKey };
  let tools: McpTool[];
  try {
    tools = await probe(deps, url, secret);
  } catch (err) {
    if (err instanceof McpAuthRequired)
      throw new HttpError(400, "connector.invalid_key", "The key was rejected");
    throw unreachable(err, secretsOf(secret));
  }
  const at = deps.now();
  const [row] = await deps.db
    .insert(connections)
    .values({
      id: newId("con"),
      workspaceId: me.workspaceId,
      connector: entry.id,
      custom: false,
      label: input.label?.trim() || entry.label,
      serverUrl: url,
      authKind: "api_key",
      secret: sealJson(deps, secret),
      tools: mergeTools(tools, [], false),
      status: "active",
      createdBy: me.userId,
      agentId,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("connection insert failed");
  return row;
}

interface Challenge {
  resourceMetadata: string | null;
  scope: string | null;
}

async function beginOAuth(
  deps: AppDeps,
  me: Starter,
  row: ConnectionRow,
  nextPath: string,
  challenge: Challenge,
  reuse: { issuer: string; clientId: string; clientSecret: string | null } | null = null,
): Promise<string> {
  const url = row.serverUrl ?? "";
  // RFC 8707 resource URI strips query, fragment, and userinfo so credentials never leak into consent links.
  const resource = shownAddress(url).serverUrl;
  if (!challenge.resourceMetadata) {
    try {
      await probe(deps, url, { kind: "none" });
    } catch (err) {
      if (err instanceof McpAuthRequired)
        challenge = { resourceMetadata: err.resourceMetadata, scope: scopeUnion(challenge.scope, err.scope) };
    }
  }
  const server: AuthServer | null = await discoverAuthServer(
    deps.fetchExternal,
    resource,
    challenge.resourceMetadata,
    netPolicy(deps.config.integrations),
    challenge.scope,
  ).catch(() => null);
  if (!server)
    throw new HttpError(400, "connector.oauth_unavailable", "This server does not offer OAuth sign-in");
  const redirectUri = callbackUrl(deps);
  // The credential is bound to the issuer: a client registered with another issuer doesn't serve here.
  let client: { clientId: string; clientSecret: string | null } | null =
    reuse && reuse.issuer === server.issuer ? reuse : null;
  if (!client && server.client_id_metadata_document_supported === true && cimdReachable(deps))
    client = { clientId: clientMetadataUrl(deps), clientSecret: null };
  if (!client) {
    if (!server.registration_endpoint)
      throw new HttpError(400, "connector.oauth_unavailable", "This server does not offer OAuth sign-in");
    client = await registerClient(
      deps.fetchExternal,
      server.registration_endpoint,
      redirectUri,
      PRODUCT.name,
      netPolicy(deps.config.integrations),
    ).catch(() => null);
  }
  if (!client)
    throw new HttpError(400, "connector.oauth_unavailable", "The server rejected the client registration");
  const { verifier, challenge: pkce } = await pkcePair();
  const secret: Omit<StateSecret, "sessionId"> = {
    credential: row.secret,
    verifier,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    tokenEndpoint: server.token_endpoint,
    redirectUri,
    resource,
    issuer: server.issuer,
    issParameterSupported: server.issParameterSupported,
    scope: server.scope,
  };
  const state = await saveState(
    deps,
    me,
    { kind: "connector", targetId: row.id, nextPath, ttlMs: STATE_TTL_MS },
    secret,
  );
  return consentUrl({
    endpoint: server.authorization_endpoint,
    clientId: client.clientId,
    redirectUri,
    state,
    challenge: pkce,
    scope: server.scope,
    resource,
  });
}

async function pendingConnection(
  deps: AppDeps,
  me: WorkspaceMember,
  values: { connector: string; custom: boolean; label: string; serverUrl: string; agentId?: string | null },
): Promise<ConnectionRow> {
  const at = deps.now();
  const [row] = await deps.db
    .insert(connections)
    .values({
      id: newId("con"),
      workspaceId: me.workspaceId,
      ...values,
      authKind: "oauth",
      secret: null,
      tools: [],
      status: "pending",
      createdBy: me.userId,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("connection insert failed");
  return row;
}

export async function startCatalogOAuth(
  deps: AppDeps,
  me: Starter,
  connector: string,
  nextPath: string,
  agentId: string | null = null,
): Promise<string> {
  const entry = catalogEntry(connector);
  if (!entry) throw new HttpError(400, "connector.unknown", "Unknown connector");
  if (!entry.auth.includes("oauth"))
    throw new HttpError(400, "connector.oauth_unavailable", "This connector connects with a key");
  const url = (await serverUrlOf(deps, entry.serverUrl)).toString();
  const row = await pendingConnection(deps, me, {
    connector: entry.id,
    custom: false,
    label: entry.label,
    serverUrl: url,
    agentId,
  });
  try {
    return await beginOAuth(deps, me, row, nextPath, { resourceMetadata: null, scope: null });
  } catch (err) {
    await deps.db.delete(connections).where(eq(connections.id, row.id));
    throw err;
  }
}

export async function connectCustom(
  deps: AppDeps,
  me: Starter,
  input: { serverUrl: string; apiKey?: string; label?: string; nextPath: string },
): Promise<CustomConnectStart> {
  const url = (await serverUrlOf(deps, input.serverUrl)).toString();
  const label = input.label?.trim() || new URL(url).hostname;
  const secret: ConnSecret = input.apiKey ? { kind: "api_key", apiKey: input.apiKey } : { kind: "none" };
  let tools: McpTool[];
  try {
    tools = await probe(deps, url, secret);
  } catch (err) {
    if (!(err instanceof McpAuthRequired))
      throw unreachable(err, [...secretsOf(secret), ...addressSecrets(url)]);
    if (input.apiKey) return { status: "key_missing", serverId: null };
    const row = await pendingConnection(deps, me, {
      connector: "custom",
      custom: true,
      label,
      serverUrl: url,
    });
    try {
      const authorize = await beginOAuth(deps, me, row, input.nextPath, {
        resourceMetadata: err.resourceMetadata,
        scope: err.scope,
      });
      return { status: "oauth", consentUrl: authorize, serverId: row.id };
    } catch {
      await deps.db.delete(connections).where(eq(connections.id, row.id));
      return { status: "key_missing", serverId: null };
    }
  }
  const at = deps.now();
  const [row] = await deps.db
    .insert(connections)
    .values({
      id: newId("con"),
      workspaceId: me.workspaceId,
      connector: "custom",
      custom: true,
      label,
      serverUrl: url,
      authKind: secret.kind,
      secret: secret.kind === "none" ? null : sealJson(deps, secret),
      tools: mergeTools(tools, [], true),
      status: "active",
      createdBy: me.userId,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("connection insert failed");
  return { status: "server", server: toCustomServer(row) };
}

async function archivedAgent(db: AppDeps["db"], agentId: string): Promise<boolean> {
  const [agent] = await db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, agentId));
  return !agent || agent.archivedAt !== null;
}

/** OAuth callback: verifies RFC 9207 §2.4 `iss` before surfacing `error` or exchanging the code. */
export async function finishOAuth(
  deps: AppDeps,
  viewer: Viewer,
  query: { code?: string; state?: string; error?: string; iss?: string },
): Promise<string> {
  const taken = await takeState(deps, "connector", query.state, viewer);
  if (!taken.row?.targetId) return "/?connector_error=state";
  const st = taken.row;
  const back = (params: string) => backTo(st, params);
  if (!taken.ok) return back("connector_error=state");
  const parsed = stateSecret.safeParse(taken.payload);
  if (!parsed.success) return back("connector_error=state");
  const s = parsed.data;
  const [row] = await deps.db
    .select()
    .from(connections)
    .where(and(eq(connections.id, st.targetId ?? ""), eq(connections.workspaceId, st.workspaceId)));
  if (!row || row.revokedAt) return back("connector_error=state");
  // Only a connection that is still pending and unrevoked in the database goes: this callback may have made
  // it active and a revoke may have ended it since `row` was read, and the revoked row stays as the record.
  const dropPending = () =>
    deps.db
      .delete(connections)
      .where(
        and(eq(connections.id, row.id), eq(connections.status, "pending"), isNull(connections.revokedAt)),
      );
  // An agent's own account doesn't come alive once the agent is archived (the archive leaves a pending row).
  if (row.agentId && (await archivedAgent(deps.db, row.agentId))) {
    await dropPending();
    return back("connector_error=gone");
  }
  if (s.issuer !== undefined) {
    try {
      checkIssuer({ iss: query.iss, expected: s.issuer, supported: s.issParameterSupported === true });
    } catch (err) {
      log.warn("connector.oauth_issuer", { connectionId: row.id, error: outsideText(err, []) });
      await dropPending();
      return back("connector_error=issuer");
    }
  }
  if (query.error || !query.code) {
    await dropPending();
    return back(`connector_error=${encodeURIComponent(query.error ?? "denied")}`);
  }
  const received: string[] = [];
  try {
    const tokens = await exchangeCode(
      deps.fetchExternal,
      {
        tokenEndpoint: s.tokenEndpoint,
        code: query.code,
        verifier: s.verifier,
        redirectUri: s.redirectUri,
        clientId: s.clientId,
        clientSecret: s.clientSecret,
        resource: s.resource,
        issuer: s.issuer ?? null,
        scope: s.scope ?? null,
      },
      deps.now(),
      netPolicy(deps.config.integrations),
    );
    const secret: ConnSecret = { kind: "oauth", tokens, authorizationId: randomId(16) };
    received.push(...secretsOf(secret));
    // Recheck consent under the lock. A token refresh preserves it; revocation or a newer consent does not.
    const active = await deps.db.transaction(async (tx) => {
      // The agent's row first (as deleting an agent reaches its connections): an archive waits for this activation
      // or this one sees it, so an archived agent's account never comes alive.
      if (row.agentId) {
        const [owner] = await tx
          .select({ archivedAt: agents.archivedAt })
          .from(agents)
          .where(eq(agents.id, row.agentId))
          .for("share");
        if (!owner || owner.archivedAt) return null;
      }
      const [locked] = await tx.select().from(connections).where(eq(connections.id, row.id)).for("update");
      if (!locked || locked.revokedAt) return null;
      if (locked.secret !== s.credential) {
        const started = s.credential ? openSecret(deps, s.credential) : null;
        const current = locked.secret ? openSecret(deps, locked.secret) : null;
        if (
          started?.kind !== "oauth" ||
          current?.kind !== "oauth" ||
          started.authorizationId !== current.authorizationId
        )
          return null;
      }
      const granted =
        locked.scopeRequest !== null && !widens(locked.scopeRequest.scope, tokens.scope ?? null);
      const [written] = await tx
        .update(connections)
        .set({
          secret: sealJson(deps, secret),
          status: "active",
          ...(granted ? { scopeRequest: null } : {}),
          updatedAt: deps.now(),
        })
        .where(eq(connections.id, row.id))
        .returning();
      return written ?? null;
    });
    if (!active) return back("connector_error=gone");
    await settleScopeCards(deps, row.id, tokens.scope ?? null);
    const tools = await listToolsOf(deps, active).catch(() => null);
    if (tools === null) return back("connector_error=tools");
    await saveDiscoveredTools(deps, active, tools);
  } catch (err) {
    log.warn("connector.oauth_failed", {
      connectionId: row.id,
      error: outsideText(err, [s.clientSecret, s.verifier, query.code, ...received]),
    });
    await dropPending();
    // The agent got its own account on this service by another route meanwhile (one per service).
    return back(isUniqueViolation(err) ? "connector_error=exists" : "connector_error=token");
  }
  return back(`connected=${encodeURIComponent(row.custom ? `custom:${row.id}` : row.connector)}`);
}

const scopeCard = z.object({
  connectionId: z.string(),
  connector: z.string(),
  label: z.string(),
  owner: z.enum(["agent", "workspace"]),
  scopes: z.array(z.string()),
  state: z.enum(["granted", "pending"]).optional(),
  tool: z.string(),
}) satisfies z.ZodType<NonNullable<MessageMeta["connectorScope"]>>;

async function settleScopeCards(deps: AppDeps, connectionId: string, scope: string | null): Promise<void> {
  const rows = await deps.db
    .select({ id: messages.id, meta: messages.meta, channelId: messages.channelId })
    .from(messages)
    .where(sql`${messages.meta} -> 'connectorScope' ->> 'connectionId' = ${connectionId}`);
  for (const m of rows) {
    const parsed = scopeCard.safeParse(m.meta.connectorScope);
    if (!parsed.success || parsed.data.state === "granted" || widens(parsed.data.scopes.join(" "), scope))
      continue;
    const card = parsed.data;
    const meta = { ...m.meta, connectorScope: { ...card, state: "granted" as const } };
    await deps.db.update(messages).set({ meta }).where(eq(messages.id, m.id));
    deps.hub.toChannel(m.channelId, {
      type: "connector.scope",
      messageId: m.id,
      connectorScope: meta.connectorScope,
    });
  }
}

type ScopeOutcome =
  | { kind: "ask"; scope: string; missing: string[]; first: boolean }
  | { kind: "exhausted" }
  | { kind: "key" };

/** Step-up authorization on `insufficient_scope`: requests the scope union and caps retries to avoid auth loops. */
export async function requestScope(
  deps: AppDeps,
  row: ConnectionRow,
  tool: string,
  challenge: string | null,
): Promise<ScopeOutcome> {
  if (row.authKind !== "oauth") return { kind: "key" };
  // Reads and writes in the same transaction, with the row locked: two runs that hit the 403 at the same time
  // count two attempts and only one posts the card.
  return deps.db.transaction(async (tx): Promise<ScopeOutcome> => {
    const [fresh] = await tx.select().from(connections).where(eq(connections.id, row.id)).for("update");
    if (!fresh?.secret) return { kind: "key" };
    const secret = openSecret(deps, fresh.secret);
    if (secret.kind !== "oauth") return { kind: "key" };
    const current = secret.tokens.scope ?? null;
    const union = scopeUnion(current, fresh.scopeRequest?.scope, challenge);
    if (!union || !widens(union, current)) return { kind: "exhausted" };
    const before = fresh.scopeRequest;
    const attempts = before && before.scope === union ? before.attempts + 1 : 1;
    if (attempts > MAX_SCOPE_ATTEMPTS) return { kind: "exhausted" };
    await tx
      .update(connections)
      .set({ scopeRequest: { scope: union, attempts, tool, at: deps.now().toISOString() } })
      .where(eq(connections.id, row.id));
    const have = new Set((current ?? "").split(/\s+/));
    return {
      kind: "ask",
      scope: union,
      missing: union.split(" ").filter((t) => !have.has(t)),
      first: attempts === 1,
    };
  });
}

export async function startScopeStepUp(
  deps: AppDeps,
  me: Starter,
  row: ConnectionRow,
  nextPath: string,
): Promise<string> {
  if (row.authKind !== "oauth" || !row.scopeRequest)
    throw new HttpError(400, "connector.no_scope_request", "This connection is not waiting for permission");
  const secret = row.secret ? openSecret(deps, row.secret) : null;
  const tokens = secret?.kind === "oauth" ? secret.tokens : null;
  const reuse =
    tokens?.issuer != null
      ? { issuer: tokens.issuer, clientId: tokens.clientId, clientSecret: tokens.clientSecret }
      : null;
  return beginOAuth(
    deps,
    me,
    row,
    nextPath,
    { resourceMetadata: null, scope: row.scopeRequest.scope },
    reuse,
  );
}

export async function refreshCustom(deps: AppDeps, row: ConnectionRow): Promise<ConnectionRow> {
  const authorized = await deps.db.transaction(async (tx) => {
    const pluginMeta = await pluginConnectorMeta(tx, row.workspaceId, row.id, { lock: "share" });
    const [current] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.id, row.id), eq(connections.workspaceId, row.workspaceId)))
      .for("share");
    if (!current || current.revokedAt) throw notFound("Connection not found");
    if (pluginMeta?.inactive || (pluginMeta?.requiresSecret && !current.secret)) {
      throw new HttpError(
        409,
        "plugin.unavailable",
        "The owning plugin is paused, uninstalled, missing credentials, or no longer defines this connector",
      );
    }
    if (!current.secret) {
      if (current.authKind !== "none") {
        return { current, secret: null as ConnSecret | null, needsOAuth: false, authFailed: true };
      }
      return {
        current,
        secret: { kind: "none" } as ConnSecret,
        needsOAuth: false,
        authFailed: false,
      };
    }
    let opened: ConnSecret;
    try {
      opened = openSecret(deps, current.secret);
    } catch (err) {
      if (err instanceof McpAuthRequired) {
        return { current, secret: null as ConnSecret | null, needsOAuth: false, authFailed: true };
      }
      throw err;
    }
    return {
      current,
      secret: opened,
      needsOAuth: pluginMeta === null && opened.kind === "oauth",
      authFailed: false,
    };
  });
  if (authorized.authFailed) {
    await markNeedsReconnect(deps, authorized.current.id);
    throw new HttpError(400, "connector.auth", "The server rejected the credential");
  }
  const tools =
    authorized.needsOAuth || !authorized.secret
      ? await listToolsOf(deps, authorized.current)
      : await listToolsWithSecret(deps, authorized.current, authorized.secret);
  return saveDiscoveredTools(deps, authorized.current, tools);
}

type ConnTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function pluginConnectorMeta(
  db: Db | ConnTx,
  workspaceId: string,
  connectionId: string,
  opts?: { lock?: "share" },
): Promise<{ defaultToolAccess?: ToolAccessLevel; inactive: boolean; requiresSecret: boolean } | null> {
  const query = db
    .select({
      status: pluginInstallations.status,
      uninstalledAt: pluginInstallations.uninstalledAt,
      manifestJson: pluginInstallations.manifestJson,
      provisionedJson: pluginInstallations.provisionedJson,
    })
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        sql`${pluginInstallations.provisionedJson} -> 'connectionIds' @> ${JSON.stringify([connectionId])}::jsonb`,
      ),
    )
    .limit(1);
  const [inst] = await (opts?.lock === "share" ? query.for("share") : query);
  if (!inst) return null;
  const prov = inst.provisionedJson as {
    connectionIds?: string[];
    connectors?: { id: string; name: string; defaultToolAccess?: ToolAccessLevel }[];
  };
  const mapped = prov.connectors?.find((c) => c.id === connectionId);
  const byIdx = (prov.connectionIds ?? []).indexOf(connectionId);
  const def = mapped
    ? (inst.manifestJson.connectors ?? []).find((c) => c.id === mapped.name)
    : byIdx >= 0
      ? inst.manifestJson.connectors?.[byIdx]
      : undefined;
  return {
    defaultToolAccess: mapped?.defaultToolAccess ?? def?.defaultToolAccess,
    inactive: inst.status !== "active" || inst.uninstalledAt !== null || !def,
    requiresSecret: def?.auth === "api_key",
  };
}

export async function saveDiscoveredTools(
  deps: AppDeps,
  row: ConnectionRow,
  tools: McpTool[],
): Promise<ConnectionRow> {
  return deps.db.transaction(async (tx) => {
    const pluginMeta = await pluginConnectorMeta(tx, row.workspaceId, row.id, { lock: "share" });
    const [current] = await tx.select().from(connections).where(eq(connections.id, row.id)).for("update");
    if (!current || current.revokedAt) throw notFound("Connection not found");
    if (pluginMeta?.inactive || (pluginMeta?.requiresSecret && !current.secret)) {
      const [paused] = await tx
        .update(connections)
        .set({
          status: "reauth_required",
          updatedAt: deps.now(),
        })
        .where(eq(connections.id, row.id))
        .returning();
      return paused ?? current;
    }
    const [updated] = await tx
      .update(connections)
      .set({
        tools: mergeTools(tools, current.tools, current.custom, pluginMeta?.defaultToolAccess),
        status: "active",
        updatedAt: deps.now(),
      })
      .where(eq(connections.id, row.id))
      .returning();
    return updated ?? current;
  });
}

export async function saveCustomTools(
  deps: AppDeps,
  row: ConnectionRow,
  input: SaveToolsInput,
): Promise<ConnectionRow> {
  const decided = new Map(input.tools.map((t) => [t.name, t]));
  for (const name of decided.keys())
    if (!row.tools.some((t) => t.name === name))
      throw new HttpError(400, "connector.unknown_tool", "That tool is not on this server", { name });
  const tools = row.tools.map((t) => {
    const d = decided.get(t.name);
    if (!d) return t;
    const access: ToolAccessLevel =
      SENSITIVE_TOOL.test(t.name) && (d.access === "read" || d.access === "write") ? "approval" : d.access;
    return { ...t, access, label: d.label.trim().slice(0, 120), confirmed: d.confirmed ?? true };
  });
  const [updated] = await deps.db
    .update(connections)
    .set({ tools, label: input.label.trim() || row.label, vettedAt: deps.now(), updatedAt: deps.now() })
    .where(eq(connections.id, row.id))
    .returning();
  return updated ?? row;
}

export const disconnect = (deps: AppDeps, row: ConnectionRow) => disconnectAll(deps, [row]);

export async function disconnectAll(deps: AppDeps, rows: readonly ConnectionRow[]) {
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return;
  await deps.db.transaction(async (tx) => {
    await tx
      .update(connections)
      .set({ revokedAt: deps.now(), secret: null, updatedAt: deps.now() })
      .where(inArray(connections.id, ids));
    await tx.delete(agentGrants).where(inArray(agentGrants.connectionId, ids));
    await tx.delete(agentChannelAccess).where(inArray(agentChannelAccess.connectionId, ids));
  });
}
