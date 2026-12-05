// External channel bridge routes:
// - Cookie-free authenticated inbound webhooks mounted BEFORE workspace auth routes:
//   POST /api/v1/hooks/external-channels/:bridgeId           (Chatwoot HMAC headers, or UAZAPI/Z-API header auth)
//   POST /api/v1/hooks/external-channels/:bridgeId/:token    (UAZAPI/Z-API authenticated path-embedded webhook token)
// - Workspace admin-only (`configure`) CRUD, connectivity test, and webhook secret rotation:
//   GET/POST /api/v1/workspaces/:workspaceId/external-channels
//   PATCH/DELETE /api/v1/workspaces/:workspaceId/external-channels/:bridgeId
//   POST /api/v1/workspaces/:workspaceId/external-channels/:bridgeId/test
//   POST /api/v1/workspaces/:workspaceId/external-channels/:bridgeId/rotate-secret
import type { CreateExternalChannelBridgeInput, UpdateExternalChannelBridgeInput } from "@vanr/contract";
import { EXTERNAL_CHANNEL_PROVIDERS } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "../context";
import { errorBody, HttpError, param, readJson } from "../http";
import {
  admitUnauthenticatedWebhook,
  createExternalChannelBridge,
  deleteExternalChannelBridge,
  listExternalChannelBridges,
  MAX_ALLOWLIST_ENTRIES,
  MAX_EXTERNAL_WEBHOOK_BODY,
  receiveExternalChannelWebhook,
  resolveVerifiedClientAddress,
  rotateExternalChannelSecret,
  testExternalChannelBridge,
  updateExternalChannelBridge,
} from "../integrations/external-channels";
import { requirePermission, WORKSPACE } from "../workspace-scope";

const allowlistSchema = z.array(z.string().trim().min(1).max(160)).max(MAX_ALLOWLIST_ENTRIES);

const createBridgeBody = z
  .object({
    provider: z.enum(EXTERNAL_CHANNEL_PROVIDERS),
    label: z.string().trim().min(1).max(120),
    channelId: z.string().trim().min(1).max(80),
    agentId: z.string().trim().min(1).max(80),
    baseUrl: z.string().trim().min(1).max(500),
    apiToken: z.string().trim().min(1).max(500),
    accountId: z.string().trim().max(120).optional(),
    inboxId: z.string().trim().max(120).optional(),
    instanceId: z.string().trim().max(160).optional(),
    clientToken: z.string().trim().max(500).optional(),
    webhookSecret: z.string().trim().min(16).max(500).optional(),
    allowlist: allowlistSchema.optional(),
    autoReplyEnabled: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<CreateExternalChannelBridgeInput>;

const updateBridgeBody = z
  .object({
    label: z.string().trim().min(1).max(120),
    channelId: z.string().trim().min(1).max(80),
    agentId: z.string().trim().min(1).max(80),
    baseUrl: z.string().trim().min(1).max(500),
    apiToken: z.string().trim().min(1).max(500),
    accountId: z.string().trim().max(120).nullable(),
    inboxId: z.string().trim().max(120).nullable(),
    instanceId: z.string().trim().max(160).nullable(),
    clientToken: z.string().trim().max(500).nullable(),
    webhookSecret: z.string().trim().min(16).max(500),
    allowlist: allowlistSchema,
    autoReplyEnabled: z.boolean(),
    enabled: z.boolean(),
  })
  .partial()
  .strict() satisfies z.ZodType<UpdateExternalChannelBridgeInput>;

const rotateSecretBody = z
  .object({
    webhookSecret: z.string().trim().min(16).max(500).optional(),
  })
  .strict();

/** Reads exact raw request bytes up to `limit`, failing closed with 413 if larger. */
async function readRawBytes(req: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    throw new HttpError(413, "payload_too_large", "The request body is too large", { limitBytes: limit });
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        throw new HttpError(413, "payload_too_large", "The request body is too large", {
          limitBytes: limit,
        });
      }
      chunks.push(next.value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

async function handleInboundWebhook(c: Ctx, pathToken?: string) {
  const deps = c.get("deps");
  // Resolve verified socket peer IP (honoring forwarded headers ONLY from configured trustedProxies)
  // and enforce the bounded unauthenticated admission limit BEFORE reading/buffering the request body!
  const clientKey = resolveVerifiedClientAddress(
    c.env?.remoteAddress,
    {
      xForwardedFor: c.req.header("x-forwarded-for"),
      xRealIp: c.req.header("x-real-ip"),
    },
    deps.config.trustedProxies,
  );
  const admitted = admitUnauthenticatedWebhook(deps, clientKey);
  if (!admitted.ok) {
    c.header("retry-after", "60");
    return c.json(errorBody(admitted.code, admitted.message), admitted.status);
  }

  const rawBytes = await readRawBytes(c.req.raw, MAX_EXTERNAL_WEBHOOK_BODY);
  const out = await receiveExternalChannelWebhook(
    deps,
    param(c, "bridgeId"),
    {
      chatwootSignature: c.req.header("x-chatwoot-signature"),
      chatwootTimestamp: c.req.header("x-chatwoot-timestamp"),
      uazapiSecret: c.req.header("x-uazapi-webhook-secret"),
      zapiSecret: c.req.header("x-zapi-webhook-secret"),
      webhookSecret: c.req.header("x-webhook-secret"),
      authorization: c.req.header("authorization"),
      clientKey,
      unauthAdmitted: true,
      ...(pathToken !== undefined ? { pathToken } : {}),
    },
    rawBytes,
  );
  if (out.status === 429) c.header("retry-after", "60");
  return "body" in out ? c.json(out.body, out.status) : c.json(errorBody(out.code, out.message), out.status);
}

/**
 * Cookie-free inbound webhook mounts: registered BEFORE authenticated workspace routes.
 * Auth is verified per-bridge over exact raw bytes (`x-chatwoot-signature` + `x-chatwoot-timestamp`
 * for Chatwoot; constant-time path-embedded token or secret header verification for UAZAPI and Z-API).
 */
export function registerExternalChannelWebhook(app: Hono<AppEnv>) {
  app.post("/api/v1/hooks/external-channels/:bridgeId", (c) => handleInboundWebhook(c));
  app.post("/api/v1/hooks/external-channels/:bridgeId/:token", (c) =>
    handleInboundWebhook(c, c.req.param("token")),
  );
}

/** Admin-only (`configure`) workspace management routes for external channel bridges. */
export function registerExternalChannels(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/external-channels`, async (c) => {
    const me = requirePermission(c, "configure");
    const bridges = await listExternalChannelBridges(c.get("deps"), me.workspaceId);
    return c.json({ bridges });
  });

  app.post(`${WORKSPACE}/external-channels`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, createBridgeBody);
    const created = await createExternalChannelBridge(c.get("deps"), me, input);
    return c.json(created, 201);
  });

  app.patch(`${WORKSPACE}/external-channels/:bridgeId`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, updateBridgeBody);
    const updated = await updateExternalChannelBridge(c.get("deps"), me, param(c, "bridgeId"), input);
    return c.json(updated);
  });

  app.delete(`${WORKSPACE}/external-channels/:bridgeId`, async (c) => {
    const me = requirePermission(c, "configure");
    await deleteExternalChannelBridge(c.get("deps"), me, param(c, "bridgeId"));
    return c.body(null, 204);
  });

  app.post(`${WORKSPACE}/external-channels/:bridgeId/test`, async (c) => {
    const me = requirePermission(c, "configure");
    const result = await testExternalChannelBridge(c.get("deps"), me, param(c, "bridgeId"));
    return c.json(result);
  });

  app.post(`${WORKSPACE}/external-channels/:bridgeId/rotate-secret`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, rotateSecretBody);
    const rotated = await rotateExternalChannelSecret(
      c.get("deps"),
      me,
      param(c, "bridgeId"),
      input.webhookSecret,
    );
    return c.json(rotated);
  });
}
