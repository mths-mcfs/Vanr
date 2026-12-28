// Outbound integration network guard: blocks internal IPs when private networks are disabled and pins DNS results to prevent rebinding.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { addressKind } from "@vanr/engine/net-address";
import { HttpError } from "../http";

/** True for non-public IPs and non-IP strings (matches browser net-address rules). */
export function isPrivateAddress(ip: string): boolean {
  return addressKind(ip) !== "public";
}

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

export async function resolveHost(
  host: string,
  allowPrivate: boolean,
  code = "blocked_host",
  resolve: Resolver = systemResolver,
): Promise<string> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (allowPrivate) return bare;
  let ips: string[];
  if (isIP(bare)) ips = [bare];
  else {
    try {
      ips = await resolve(bare);
    } catch {
      throw new HttpError(400, "unreachable", "That host does not resolve", { host });
    }
  }
  const first = ips[0];
  if (!first || ips.some(isPrivateAddress))
    throw new HttpError(400, code, "That address is on a private network", { host });
  return first;
}

export async function assertReachableHost(host: string, allowPrivate: boolean, code = "blocked_host") {
  await resolveHost(host, allowPrivate, code);
}

/** Rejects non-http(s), credentials in URL, and plaintext unless allowed (does not resolve DNS). */
export function parseServerUrl(raw: string, allowPrivate: boolean, allowPlaintext = allowPrivate): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "invalid_url", "That is not a valid address");
  }
  if (url.protocol !== "https:" && !(allowPlaintext && url.protocol === "http:"))
    throw new HttpError(400, "invalid_url", "Use an https:// address");
  if (url.username || url.password)
    throw new HttpError(400, "invalid_url", "Remove the credentials from the address");
  url.hash = "";
  return url;
}

export async function checkServerUrl(
  raw: string,
  allowPrivate: boolean,
  resolve: Resolver = systemResolver,
  allowPlaintext = allowPrivate,
): Promise<URL> {
  const url = parseServerUrl(raw, allowPrivate, allowPlaintext);
  await resolveHost(url.hostname, allowPrivate, "blocked_host", resolve);
  return url;
}

const MAX_REDIRECTS = 5;

/**
 * The only headers that follow a redirect to another origin: none of them carries a credential. Every other
 * header (`authorization`, `cookie`, `x-api-key` and any other a caller adds) stays with the origin it was
 * meant for. `range` keeps a ranged S3 read ranged; the S3 signer adds its own headers again on each hop.
 */
const CROSS_ORIGIN_HEADERS = new Set(["accept", "content-type", "user-agent", "range"]);

const UNGUARDED = Symbol("unguarded");

/** The request goes to the IP already checked; `Host` and the TLS SNI keep the name. */
export function pinned(url: URL, ip: string, init: RequestInit): [string, RequestInit] {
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
 * Resolves and SSRF-validates `url` once, returning a prepared IP-pinned sender so callers can run a final
 * synchronized revocation/authorization gate AFTER async DNS completes and immediately before launching HTTP.
 */
export function rawFetchOf(fetchFn: typeof fetch): typeof fetch {
  return (fetchFn as { [UNGUARDED]?: typeof fetch })[UNGUARDED] ?? fetchFn;
}

export async function preparePinnedRequest(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  policy: NetPolicy,
): Promise<{ checked: URL; send: () => Promise<Response> }> {
  const raw: typeof fetch = (fetchFn as { [UNGUARDED]?: typeof fetch })[UNGUARDED] ?? fetchFn;
  const checked = parseServerUrl(url, policy.allowPrivate, policy.allowPlaintext);
  if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
  const ip = await raceSignal(
    resolveHost(checked.hostname, policy.allowPrivate, "blocked_host", policy.resolve ?? systemResolver),
    init.signal,
  );
  if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
  const [target, sent] = pinned(checked, ip, { ...init, redirect: "manual" });
  return {
    checked,
    send: () => {
      if (sent.signal?.aborted) {
        return Promise.reject(sent.signal.reason ?? new DOMException("Aborted", "AbortError"));
      }
      return raw(target, sent);
    },
  };
}

/** Manual redirect-following fetch enforcing URL checks and IP pinning; unwraps existing guards instead of stacking layers. */
/** Races `promise` against `signal` abort, cleaning up the listener on settlement so nothing leaks. */
export function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function guardedFetch(
  fetchFn: typeof fetch,
  allowPrivate: boolean,
  resolve: Resolver = systemResolver,
  allowPlaintext = allowPrivate,
): typeof fetch {
  const raw: typeof fetch = (fetchFn as { [UNGUARDED]?: typeof fetch })[UNGUARDED] ?? fetchFn;
  const guarded = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    let url = input instanceof Request ? input.url : String(input);
    let req: RequestInit =
      input instanceof Request
        ? { method: input.method, headers: input.headers, body: input.body, ...init }
        : init;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const checked = parseServerUrl(url, allowPrivate, allowPlaintext);
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      const ip = await raceSignal(
        resolveHost(checked.hostname, allowPrivate, "blocked_host", resolve),
        req.signal,
      );
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      const [target, sent] = pinned(checked, ip, { ...req, redirect: "manual" });
      const res = await raw(target, sent);
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location || init.redirect === "manual") return res;
      const next = new URL(location, checked);
      const method = (req.method ?? "GET").toUpperCase();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST"))
        req = { ...req, method: "GET", body: undefined };
      if (next.origin !== checked.origin) {
        const headers = new Headers();
        for (const [name, value] of new Headers(req.headers))
          if (CROSS_ORIGIN_HEADERS.has(name)) headers.set(name, value);
        req = { ...req, headers };
      }
      url = next.toString();
    }
    throw new HttpError(400, "unreachable", "Too many redirects");
  };
  return Object.assign(guarded, { preconnect: () => {}, [UNGUARDED]: raw }) as typeof fetch;
}

export interface NetPolicy {
  allowPrivate: boolean;
  allowPlaintext: boolean;
  resolve?: Resolver;
}

export const netPolicy = (integrations: {
  allowPrivateNetworks: boolean;
  allowPlaintext: boolean;
}): NetPolicy => ({
  allowPrivate: integrations.allowPrivateNetworks,
  allowPlaintext: integrations.allowPlaintext,
});

export function assertTls(secure: boolean, policy: NetPolicy) {
  if (!secure && !policy.allowPlaintext)
    throw new HttpError(400, "tls_required", "This installation only connects to servers over TLS");
}

export async function socketAddress(host: string, secure: boolean, policy: NetPolicy): Promise<string> {
  assertTls(secure, policy);
  return resolveHost(host, policy.allowPrivate, "blocked_host", policy.resolve ?? systemResolver);
}
