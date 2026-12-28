// OAuth 2.1 + PKCE connector client (RFC 9728, 8414, 7591, 9207) over caller-supplied guarded fetch.
import {
  allowInsecureRequests,
  ClientSecretPost,
  calculatePKCECodeChallenge,
  customFetch,
  discoveryRequest,
  dynamicClientRegistrationRequest,
  generateRandomCodeVerifier,
  genericTokenEndpointRequest,
  None,
  resourceDiscoveryRequest,
} from "oauth4webapi";
import { z } from "zod";
import { type NetPolicy, parseServerUrl } from "./net";

class OAuthError extends Error {}

const protectedResource = z.object({
  resource: z.string().url(),
  authorization_servers: z.array(z.string().url()).min(1),
  scopes_supported: z.array(z.string()).optional(),
});

const serverMetadata = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  registration_endpoint: z.string().url().optional(),
  scopes_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  client_id_metadata_document_supported: z.boolean().optional(),
});
type AuthServerMetadata = z.infer<typeof serverMetadata>;

export interface AuthServer extends AuthServerMetadata {
  issuer: string;
  issParameterSupported: boolean;
  scope: string | null;
}

export const MAX_EXPIRES_IN_S = 10 * 365 * 24 * 60 * 60;

const tokenResponse = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().int().min(0).max(MAX_EXPIRES_IN_S).optional(),
  scope: z.string().optional(),
});

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string | null;
  /** Issuer bound to this token and client (MCP Authorization Server Binding). */
  issuer?: string | null;
  scope?: string | null;
  resource?: string | null;
}

/** Token requests keep `redirect: "manual"`; discovery and registration follow guarded redirects. */
const http = (fetchFn: typeof fetch, net: NetPolicy, opts: { follow?: boolean; at?: string } = {}) => ({
  [customFetch]: (url: string, init: RequestInit) =>
    fetchFn(opts.at ?? url, opts.follow ? { ...init, redirect: "follow" } : init),
  [allowInsecureRequests]: net.allowPlaintext,
  signal: AbortSignal.timeout(10_000),
});

async function metadata(pending: Promise<Response>): Promise<unknown | null> {
  const res = await pending.catch(() => null);
  return res?.ok ? res.json().catch(() => null) : null;
}

const noSlash = (path: string) => path.replace(/\/+$/, "");

async function resourceMetadata(
  fetchFn: typeof fetch,
  resourceUrl: string,
  fromChallenge: string | null,
  net: NetPolicy,
): Promise<{ document: unknown; expected: string } | null> {
  const { origin, pathname } = new URL(resourceUrl);
  const at = fromChallenge ? safeUrl(fromChallenge, net) : undefined;
  for (const expected of at ? [resourceUrl] : new Set([`${origin}${noSlash(pathname)}`, origin])) {
    const pending = resourceDiscoveryRequest(new URL(expected), http(fetchFn, net, { follow: true, at }));
    const document = await metadata(pending);
    if (document !== null) return { document, expected };
  }
  return null;
}

async function authServerMetadata(
  fetchFn: typeof fetch,
  issuer: string,
  net: NetPolicy,
): Promise<AuthServerMetadata | null> {
  const { origin, pathname } = new URL(issuer);
  const path = noSlash(pathname);
  const attempts: ["oauth2" | "oidc", at?: string][] = [["oauth2"], ["oidc"]];
  if (path) attempts.splice(1, 0, ["oidc", `${origin}/.well-known/openid-configuration${path}`]);
  for (const [algorithm, at] of attempts) {
    const pending = discoveryRequest(new URL(`${origin}${path}`), {
      algorithm,
      ...http(fetchFn, net, { follow: true, at }),
    });
    const parsed = serverMetadata.safeParse(await metadata(pending));
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** Discovers the auth server; requires exact issuer match (RFC 8414 §3.3) to block mix-up attacks. */
export async function discoverAuthServer(
  fetchFn: typeof fetch,
  resourceUrl: string,
  resourceMetadataUrl: string | null,
  net: NetPolicy,
  challengeScope: string | null = null,
): Promise<AuthServer> {
  let prm: z.infer<typeof protectedResource> | null = null;
  const found = await resourceMetadata(fetchFn, resourceUrl, resourceMetadataUrl, net);
  if (found) {
    const parsed = protectedResource.safeParse(found.document);
    if (!parsed.success || parsed.data.resource !== found.expected)
      throw new OAuthError("The protected resource metadata does not match the resource");
    prm = parsed.data;
  }
  // Old servers don't publish the resource: the domain itself plays the authorization server.
  const issuer = prm?.authorization_servers[0] ?? new URL(resourceUrl).origin;
  safeUrl(issuer, net);
  const meta = await authServerMetadata(fetchFn, issuer, net);
  if (!meta) throw new OAuthError("The server does not publish OAuth metadata");
  if (meta.issuer !== issuer) throw new OAuthError("The authorization server issuer does not match");
  const safe = safeEndpoints(meta, net);
  const supported = prm?.scopes_supported?.length ? prm.scopes_supported.join(" ") : null;
  return {
    ...safe,
    issuer,
    issParameterSupported: safe.authorization_response_iss_parameter_supported === true,
    scope: challengeScope?.trim() || supported,
  };
}

function safeUrl(raw: string, net: NetPolicy): string {
  try {
    return parseServerUrl(raw, net.allowPrivate, net.allowPlaintext).toString();
  } catch {
    throw new OAuthError("The server published an unsafe OAuth address");
  }
}

/** Verifies RFC 9207 §2.4 `iss` with exact comparison before exchanging the authorization code. */
export function checkIssuer(input: { iss: string | undefined; expected: string; supported: boolean }): void {
  if (input.iss === undefined) {
    if (input.supported) throw new OAuthError("The authorization response has no issuer");
    return;
  }
  if (input.iss !== input.expected)
    throw new OAuthError("The authorization response came from another issuer");
}

export function scopeUnion(...scopes: ReadonlyArray<string | null | undefined>): string | null {
  const seen: string[] = [];
  for (const s of scopes)
    for (const token of (s ?? "").split(/\s+/)) if (token && !seen.includes(token)) seen.push(token);
  return seen.length ? seen.join(" ") : null;
}

export function widens(union: string | null, current: string | null): boolean {
  const have = new Set((current ?? "").split(/\s+/).filter(Boolean));
  return (union ?? "").split(/\s+/).some((t) => t && !have.has(t));
}

/** Rejects non-http(s), disallowed plaintext, or userinfo in published endpoints. */
function safeEndpoints(meta: AuthServerMetadata, net: NetPolicy): AuthServerMetadata {
  const urls = [meta.authorization_endpoint, meta.token_endpoint, meta.registration_endpoint];
  try {
    for (const u of urls) if (u !== undefined) parseServerUrl(u, net.allowPrivate, net.allowPlaintext);
  } catch {
    throw new OAuthError("The server published an unsafe OAuth address");
  }
  return meta;
}

export function clientMetadataDocument(input: {
  clientId: string;
  redirectUri: string;
  clientName: string;
  clientUri: string;
}): Record<string, unknown> {
  return {
    client_id: input.clientId,
    client_name: input.clientName,
    client_uri: input.clientUri,
    application_type: "web",
    redirect_uris: [input.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export async function registerClient(
  fetchFn: typeof fetch,
  registrationEndpoint: string,
  redirectUri: string,
  clientName: string,
  net: NetPolicy,
): Promise<{ clientId: string; clientSecret: string | null }> {
  const res = await dynamicClientRegistrationRequest(
    { issuer: registrationEndpoint, registration_endpoint: registrationEndpoint },
    {
      client_name: clientName,
      // Required in the 2026-07-28 registration: the redirect goes to a server of ours, not localhost.
      application_type: "web",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    http(fetchFn, net, { follow: true }),
  ).catch(() => null);
  if (!res?.ok) throw new OAuthError("Client registration failed");
  const parsed = z
    .object({ client_id: z.string().min(1), client_secret: z.string().optional() })
    .safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new OAuthError("Client registration returned no client_id");
  return { clientId: parsed.data.client_id, clientSecret: parsed.data.client_secret ?? null };
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = generateRandomCodeVerifier();
  return { verifier, challenge: await calculatePKCECodeChallenge(verifier) };
}

export function consentUrl(input: {
  endpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  scope?: string | null;
  resource?: string | null;
}): string {
  const url = new URL(input.endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (input.scope) url.searchParams.set("scope", input.scope);
  if (input.resource) url.searchParams.set("resource", input.resource);
  return url.toString();
}

async function tokenRequest(
  fetchFn: typeof fetch,
  endpoint: string,
  grantType: "authorization_code" | "refresh_token",
  form: Record<string, string>,
  now: Date,
  net: NetPolicy,
  client: { clientId: string; clientSecret: string | null },
  previous: {
    refreshToken: string | null;
    issuer: string | null;
    scope: string | null;
    resource: string | null;
  },
): Promise<OAuthTokens> {
  // Prevent resending code, verifier, or secret on 307/308 redirects.
  const res = await genericTokenEndpointRequest(
    { issuer: previous.issuer ?? endpoint, token_endpoint: endpoint },
    { client_id: client.clientId },
    client.clientSecret ? ClientSecretPost(client.clientSecret) : None(),
    grantType,
    form,
    http(fetchFn, net),
  ).catch(() => null);
  if (!res?.ok) throw new OAuthError("Token exchange failed");
  const parsed = tokenResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new OAuthError("Token response has no access_token");
  const t = parsed.data;
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? previous.refreshToken,
    expiresAt:
      t.expires_in === undefined ? null : new Date(now.getTime() + t.expires_in * 1000).toISOString(),
    tokenEndpoint: endpoint,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    issuer: previous.issuer,
    scope: t.scope ?? previous.scope,
    resource: previous.resource,
  };
}

export function exchangeCode(
  fetchFn: typeof fetch,
  input: {
    tokenEndpoint: string;
    code: string;
    verifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string | null;
    resource?: string | null;
    issuer?: string | null;
    scope?: string | null;
  },
  now: Date,
  net: NetPolicy,
): Promise<OAuthTokens> {
  return tokenRequest(
    fetchFn,
    input.tokenEndpoint,
    "authorization_code",
    {
      code: input.code,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
      ...(input.resource ? { resource: input.resource } : {}),
    },
    now,
    net,
    input,
    {
      refreshToken: null,
      issuer: input.issuer ?? null,
      scope: input.scope ?? null,
      resource: input.resource ?? null,
    },
  );
}

export const REFRESH_MARGIN_MS = 60_000;

export function needsRefresh(tokens: OAuthTokens, now: Date): boolean {
  if (!tokens.expiresAt || !tokens.refreshToken) return false;
  const at = Date.parse(tokens.expiresAt);
  // An unreadable expiry is treated as expired: refreshing is the safe side.
  return !Number.isFinite(at) || at - now.getTime() <= REFRESH_MARGIN_MS;
}

export async function freshTokens(
  fetchFn: typeof fetch,
  tokens: OAuthTokens,
  now: Date,
  net: NetPolicy,
): Promise<OAuthTokens> {
  if (!needsRefresh(tokens, now) || !tokens.refreshToken) return tokens;
  return tokenRequest(
    fetchFn,
    tokens.tokenEndpoint,
    "refresh_token",
    {
      refresh_token: tokens.refreshToken,
      ...(tokens.resource ? { resource: tokens.resource } : {}),
    },
    now,
    net,
    tokens,
    {
      refreshToken: tokens.refreshToken,
      issuer: tokens.issuer ?? null,
      scope: tokens.scope ?? null,
      resource: tokens.resource ?? null,
    },
  );
}
