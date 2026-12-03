// The token response's lifetime read at the boundary, and the one door outside text goes through before it
// reaches an error or a log line.

import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { guardedFetch } from "../src/integrations/net";
import {
  discoverAuthServer,
  exchangeCode,
  freshTokens,
  MAX_EXPIRES_IN_S,
  needsRefresh,
  pkcePair,
  registerClient,
} from "../src/integrations/oauth";
import { OUTSIDE_TEXT_MAX, outsideText } from "../src/integrations/outside-text";

/** The default of a production installation. */
const CLOSED = { allowPrivate: false, allowPlaintext: false };
const NOW = new Date("2026-11-14T12:00:00Z");
const input = {
  tokenEndpoint: "https://auth.example.test/token",
  code: "c",
  verifier: "v",
  redirectUri: "https://vanr.example.test/back",
  clientId: "client",
  clientSecret: null,
};
const answering = (body: Record<string, unknown>) =>
  Object.assign(async () => Response.json({ access_token: "t", refresh_token: "r", ...body }), {
    preconnect: () => {},
  }) as typeof fetch;

describe("the token's lifetime", () => {
  test("0 is expired now and the next call refreshes; absent never expires; the ceiling is accepted", async () => {
    const zero = await exchangeCode(answering({ expires_in: 0 }), input, NOW, CLOSED);
    expect(zero.expiresAt).toBe(NOW.toISOString());
    expect(needsRefresh(zero, NOW)).toBe(true);
    const none = await exchangeCode(answering({}), input, NOW, CLOSED);
    expect(none.expiresAt).toBeNull();
    expect(needsRefresh(none, NOW)).toBe(false);
    const max = await exchangeCode(answering({ expires_in: MAX_EXPIRES_IN_S }), input, NOW, CLOSED);
    expect(max.expiresAt).toBe(new Date(NOW.getTime() + MAX_EXPIRES_IN_S * 1000).toISOString());
  });

  test("past the ten-year ceiling, negative, fractional, text or huge: the response is malformed", async () => {
    for (const value of [MAX_EXPIRES_IN_S + 1, -1, 1.5, "3600", 1e100, Number.MAX_VALUE]) {
      const out = await exchangeCode(answering({ expires_in: value }), input, NOW, CLOSED).catch(
        (e: unknown) => e,
      );
      expect([value, out instanceof Error ? out.message : out]).toEqual([
        value,
        "Token response has no access_token",
      ]);
    }
  });

  test("a kept expiry that can't be read counts as expired", () => {
    const tokens = { accessToken: "t", refreshToken: "r", tokenEndpoint: "x", clientId: "c" };
    expect(needsRefresh({ ...tokens, clientSecret: null, expiresAt: "not a date" }, NOW)).toBe(true);
  });
});

describe("outside text", () => {
  const secret = "s3cr3t/+key=";
  test("every form of the secrets goes, control characters go, and the text is cut", () => {
    const echoed = [
      `plain ${secret}`,
      `b64 ${Buffer.from(secret).toString("base64")}`,
      `b64url ${Buffer.from(secret).toString("base64url")}`,
      `pct ${encodeURIComponent(secret)} ${encodeURIComponent(secret).toLowerCase()}`,
      "bell\u0007 nul\u0000 esc\u001b[31m newline\r\n end",
    ].join(" | ");
    const out = outsideText(new Error(echoed), [secret, null, undefined, ""]);
    for (const form of [
      secret,
      Buffer.from(secret).toString("base64"),
      Buffer.from(secret).toString("base64").replace(/=+$/, ""),
      Buffer.from(secret).toString("base64url"),
      encodeURIComponent(secret),
    ])
      expect([form, out.includes(form)]).toEqual([form, false]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the assertion is about control characters
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(out)).toBe(false);
    expect(out).toContain("[redacted]");
  });

  test("a secret with a space is also taken out form-encoded, as a re-serialized query string carries it", () => {
    const secret = "abc def/ghi==";
    const form = new URLSearchParams({ key: secret }).toString().slice("key=".length);
    expect(form).toBe("abc+def%2Fghi%3D%3D");
    expect(outsideText(`bad key ${form} and ${form.toLowerCase()}`, [secret])).toBe(
      "bad key [redacted] and [redacted]",
    );
    // URLSearchParams also escapes what encodeURIComponent leaves as is.
    const marks = "key!(it's)~123";
    const escaped = new URLSearchParams({ key: marks }).toString().slice("key=".length);
    expect(escaped).toBe("key%21%28it%27s%29%7E123");
    expect(outsideText(`bad key ${escaped} and ${escaped.toLowerCase()}`, [marks])).toBe(
      "bad key [redacted] and [redacted]",
    );
    // A service may write the hex digits of its escapes in any case, even mixed in one secret.
    expect(outsideText("bad key key%21%c3%A9%7e123 (key%21%C3%a9%7E123)", ["key!é~123"])).toBe(
      "bad key [redacted] ([redacted])",
    );
  });

  test("the text keeps OUTSIDE_TEXT_MAX characters at most", () => {
    expect(outsideText("x".repeat(OUTSIDE_TEXT_MAX), [])).toBe("x".repeat(OUTSIDE_TEXT_MAX));
    const cut = outsideText("x".repeat(OUTSIDE_TEXT_MAX + 1), []);
    expect(cut.length).toBe(OUTSIDE_TEXT_MAX);
    expect(cut.endsWith("…")).toBe(true);
  });
});

test("resource metadata must identify the exact resource before its issuer is used", async () => {
  for (const resource of [undefined, "https://resource.test/other-tenant"]) {
    const fetcher = Object.assign(
      async () =>
        Response.json({
          resource,
          authorization_servers: ["https://issuer.test"],
          issuer: "https://issuer.test",
          authorization_endpoint: "https://issuer.test/auth",
          token_endpoint: "https://issuer.test/token",
        }),
      { preconnect() {} },
    );
    await expect(
      discoverAuthServer(fetcher, "https://resource.test/mcp", "https://resource.test/meta", {
        allowPrivate: false,
        allowPlaintext: false,
      }),
    ).rejects.toThrow();
  }
});

test("with the local network allowed and plain text off, a plain http OAuth endpoint is refused", async () => {
  const meta = (endpoints: { authorize: string; token: string }) =>
    Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === "https://resource.test/meta")
          return Response.json({
            resource: "https://resource.test/mcp",
            authorization_servers: ["https://issuer.test"],
          });
        return Response.json({
          issuer: "https://issuer.test",
          authorization_endpoint: endpoints.authorize,
          token_endpoint: endpoints.token,
        });
      },
      { preconnect() {} },
    );
  const discover = (endpoints: { authorize: string; token: string }, allowPlaintext: boolean) =>
    discoverAuthServer(meta(endpoints), "https://resource.test/mcp", "https://resource.test/meta", {
      allowPrivate: true,
      allowPlaintext,
    });
  const secure = { authorize: "https://issuer.test/auth", token: "https://issuer.test/token" };
  for (const plain of [
    { ...secure, authorize: "http://issuer.test/auth" },
    { ...secure, token: "http://issuer.test/token" },
  ]) {
    await expect(discover(plain, false)).rejects.toThrow("unsafe OAuth address");
    expect(await discover(plain, true)).toMatchObject({
      authorization_endpoint: plain.authorize,
      token_endpoint: plain.token,
    });
  }
  expect(await discover(secure, false)).toMatchObject({
    authorization_endpoint: secure.authorize,
    token_endpoint: secure.token,
  });
});

describe("every OAuth request goes through the caller's guarded fetch", () => {
  /** Each request the module makes, to `origin`. */
  const requests = (fetcher: typeof fetch, origin: string, net: typeof CLOSED) => [
    discoverAuthServer(fetcher, `${origin}/mcp`, null, net),
    discoverAuthServer(fetcher, "https://93.184.216.34/mcp", `${origin}/meta`, net),
    registerClient(fetcher, `${origin}/register`, input.redirectUri, "test", net),
    exchangeCode(fetcher, { ...input, tokenEndpoint: `${origin}/token` }, NOW, net),
    freshTokens(
      fetcher,
      {
        accessToken: "t",
        refreshToken: "r",
        expiresAt: NOW.toISOString(),
        tokenEndpoint: `${origin}/token`,
        clientId: "c",
        clientSecret: "s",
      },
      NOW,
      net,
    ),
  ];
  const recorder = () => {
    const seen: string[] = [];
    const raw = Object.assign(
      async (url: string | URL | Request) => {
        seen.push(String(url));
        return new Response("{}", { status: 404 });
      },
      { preconnect() {} },
    ) as typeof fetch;
    return { seen, raw };
  };

  test("the cloud's metadata address is never called, by it or by the global fetch", async () => {
    const global = spyOn(globalThis, "fetch");
    try {
      const { seen, raw } = recorder();
      const results = await Promise.allSettled(
        requests(guardedFetch(raw, false), "https://169.254.169.254", CLOSED),
      );
      expect(results.map((r) => r.status)).toEqual(Array(5).fill("rejected"));
      expect(seen.filter((url) => url.includes("169.254"))).toEqual([]);
      expect(global).not.toHaveBeenCalled();
    } finally {
      global.mockRestore();
    }
  });

  test("plain http is refused before the fetch, unless the installation allows plain text", async () => {
    const closed = recorder();
    await Promise.allSettled(requests(closed.raw, "http://auth.test", CLOSED));
    expect(closed.seen.filter((url) => url.startsWith("http:"))).toEqual([]);
    const open = recorder();
    await Promise.allSettled(requests(open.raw, "http://auth.test", { ...CLOSED, allowPlaintext: true }));
    expect(new Set(open.seen.filter((url) => url.startsWith("http:")))).toEqual(
      new Set([
        "http://auth.test/.well-known/oauth-protected-resource/mcp",
        "http://auth.test/.well-known/oauth-protected-resource",
        "http://auth.test/.well-known/oauth-authorization-server",
        "http://auth.test/.well-known/openid-configuration",
        "http://auth.test/meta",
        "http://auth.test/register",
        "http://auth.test/token",
      ]),
    );
  });
});

test("servers that stray from the specs still connect: registration with 200, moved metadata, no token_type", async () => {
  const answers: Record<string, () => Response> = {
    "https://93.184.216.34/.well-known/oauth-authorization-server": () =>
      new Response(null, { status: 302, headers: { location: "/moved" } }),
    "https://93.184.216.34/moved": () =>
      Response.json({
        issuer: "https://93.184.216.34",
        authorization_endpoint: "https://93.184.216.34/auth",
        token_endpoint: "https://93.184.216.34/token",
      }),
    "https://93.184.216.34/register": () => Response.json({ client_id: "c1", client_secret: "s1" }),
  };
  const raw = Object.assign(
    async (url: string | URL | Request) =>
      answers[String(url)]?.() ?? new Response("not found", { status: 404 }),
    { preconnect() {} },
  ) as typeof fetch;
  const fetcher = guardedFetch(raw, false);
  expect(await discoverAuthServer(fetcher, "https://93.184.216.34/mcp", null, CLOSED)).toMatchObject({
    token_endpoint: "https://93.184.216.34/token",
  });
  expect(
    await registerClient(fetcher, "https://93.184.216.34/register", input.redirectUri, "test", CLOSED),
  ).toEqual({ clientId: "c1", clientSecret: "s1" });
  expect((await exchangeCode(answering({}), input, NOW, CLOSED)).accessToken).toBe("t");
});

test("the PKCE challenge is the S256 of a verifier of its own", async () => {
  const [a, b] = [await pkcePair(), await pkcePair()];
  expect(a.challenge).toBe(createHash("sha256").update(a.verifier).digest("base64url"));
  expect(a.verifier).toMatch(/^[\w-]{43}$/);
  expect(a.verifier).not.toBe(b.verifier);
});
