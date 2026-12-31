import type * as T from "@vanr/contract";
import {
  DESK_AUDIENCE_MODES,
  DESK_AUTO_REPLY_OVERRIDES,
  DESK_CONVERSATION_STATUSES,
  DESK_PAUSE_REASONS,
  DESK_PLATFORMS,
  DESK_PROVIDERS,
} from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import { requireDeskConversationAccess } from "../desk/access";
import { getDeskHealthSummary } from "../desk/metrics";
import { deskConversationRuntime, deskSectorResources } from "../desk/outcomes";
import { errorBody, HttpError, param, readJson, readQuery } from "../http";
import { imageResponse } from "../images";
import * as desk from "../integrations/desk-bridges";
import { deskConfigBody, deskPersonaBody } from "../integrations/desk-compiler";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";
import { registerDeskContacts } from "./contacts";

const s = (max: number, min = 1) => z.string().trim().min(min).max(max);
const attach = z
  .object({
    kind: s(40),
    id: s(200, 0).optional(),
    name: s(200, 0).optional(),
    mimeType: s(120, 0).optional(),
    url: s(2000, 0).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();
const bridgeBase = {
  label: s(120),
  mailConnectionId: s(80).nullable(),
  pluginInstallationId: s(80).nullable(),
  baseUrl: s(500).nullable(),
  accountRef: s(200).nullable(),
  apiToken: s(500),
  clientToken: s(500, 0),
  webhookSecret: s(500, 16),
  verifyToken: s(500, 16),
  audienceMode: z.enum(DESK_AUDIENCE_MODES),
  allowlist: z.array(s(160)).max(desk.MAX_ALLOWLIST_ENTRIES),
  blocklist: z.array(s(160)).max(desk.MAX_BLOCKLIST_ENTRIES),
  autoReplyEnabled: z.boolean(),
  enabled: z.boolean(),
  sectorId: s(80).nullable(),
  intakeProcessId: s(80).nullable(),
  outboundPersona: deskPersonaBody.nullable(),
  deskConfig: deskConfigBody,
};
const createBridgeBody = z
  .object({
    platform: z.enum(DESK_PLATFORMS),
    provider: z.enum(DESK_PROVIDERS),
    ...z.object(bridgeBase).partial().shape,
    label: bridgeBase.label,
  })
  .strict() satisfies z.ZodType<T.CreateDeskBridgeInput>;
const updateBridgeBody = z
  .object({
    ...bridgeBase,
    clientToken: bridgeBase.clientToken.nullable(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .partial()
  .strict() satisfies z.ZodType<T.UpdateDeskBridgeInput>;
const rotateBody = z
  .object({ webhookSecret: s(500, 16).optional(), verifyToken: s(500, 16).optional() })
  .strict();
const updateConvBody = z
  .object({
    status: z.enum(DESK_CONVERSATION_STATUSES),
    assignedUserId: s(80).nullable(),
    autoReplyOverride: z.enum(DESK_AUTO_REPLY_OVERRIDES),
    pauseReason: z.enum(DESK_PAUSE_REASONS),
    markRead: z.boolean(),
  })
  .partial()
  .strict() satisfies z.ZodType<T.UpdateDeskConversationInput>;
const createMsgBody = z
  .object({
    direction: z.enum(["outbound", "internal_note"]),
    body: s(16_000, 0),
    attachments: z.array(attach).max(10).optional(),
  })
  .strict()
  .refine((v) => v.body.length > 0 || (v.attachments?.length ?? 0) > 0, {
    message: "Message body or at least one attachment is required",
    path: ["body"],
  }) satisfies z.ZodType<T.CreateDeskMessageInput>;
const listConvsQuery = z.object({
  platform: z.enum(DESK_PLATFORMS).optional(),
  bridgeId: s(80).optional(),
  status: z.enum(DESK_CONVERSATION_STATUSES).optional(),
  assignedUserId: s(80).optional(),
  mine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  unassigned: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  sectorId: s(80).optional(),
  pauseReason: z.enum(DESK_PAUSE_REASONS).optional(),
  q: z.string().trim().max(200).optional(),
  cursor: z.string().trim().min(1).max(256).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^-?\d+$/)
    .transform((v) => Number(v))
    .refine((v) => Number.isSafeInteger(v))
    .optional(),
});
const listMsgsQuery = z.object({
  before: z.string().trim().min(1).max(80).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const healthQuery = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).default(24),
  sectorId: s(80).optional(),
  bridgeId: s(80).optional(),
});
const createDraftBody = z
  .object({
    agentId: s(80).optional(),
    instruction: s(2000, 0).optional(),
    saveAsNote: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<T.CreateDeskDraftInput>;

const ipOf = (c: Ctx) =>
  desk.resolveVerifiedClientAddress(
    c.env?.remoteAddress,
    { xForwardedFor: c.req.header("x-forwarded-for"), xRealIp: c.req.header("x-real-ip") },
    c.get("deps").config.trustedProxies,
  );

async function handleWebhook(c: Ctx, pathToken?: string) {
  const deps = c.get("deps");
  const clientKey = ipOf(c);
  const admitted = desk.admitUnauthenticatedWebhook(deps, clientKey);
  if (!admitted.ok) {
    c.header("retry-after", "60");
    return c.json(errorBody(admitted.code, admitted.message), admitted.status);
  }
  const lim = desk.MAX_DESK_WEBHOOK_BODY;
  if (Number(c.req.header("content-length") ?? Number.NaN) > lim)
    throw new HttpError(413, "payload_too_large", "The request body is too large", { limitBytes: lim });
  const rawBytes = await desk.readStreamBytes(c.req.raw.body, lim, true);
  const h = {
    hubSignature256: c.req.header("x-hub-signature-256"),
    uazapiSecret: c.req.header("x-uazapi-webhook-secret"),
    zapiSecret: c.req.header("x-zapi-webhook-secret"),
    webhookSecret: c.req.header("x-webhook-secret"),
    authorization: c.req.header("authorization"),
    clientKey,
    unauthAdmitted: true,
    ...(pathToken !== undefined ? { pathToken } : {}),
  };
  const out = await desk.receiveDeskWebhook(deps, param(c, "bridgeId"), h, rawBytes);
  if (out.status === 429) c.header("retry-after", "60");
  return "body" in out ? c.json(out.body, out.status) : c.json(errorBody(out.code, out.message), out.status);
}

export function registerDeskWebhooks(app: Hono<AppEnv>) {
  app.get("/api/v1/webhooks/bridges/:bridgeId", async (c) => {
    const q = {
      mode: c.req.query("hub.mode"),
      verifyToken: c.req.query("hub.verify_token"),
      challenge: c.req.query("hub.challenge"),
    };
    const out = await desk.verifyMetaWebhookChallenge(c.get("deps"), param(c, "bridgeId"), q, ipOf(c));
    if (out.status === 429) c.header("retry-after", "60");
    if (out.status === 200) {
      c.header("x-content-type-options", "nosniff");
      return c.text(out.challenge, 200);
    }
    return c.json(errorBody(out.code, out.message), out.status);
  });
  app.post("/api/v1/webhooks/bridges/:bridgeId", (c) => handleWebhook(c));
  app.post("/api/v1/webhooks/bridges/:bridgeId/:token", (c) => handleWebhook(c, c.req.param("token")));
}

export function registerDesk(app: Hono<AppEnv>) {
  const B = `${WORKSPACE}/desk/bridges`;
  const C = `${WORKSPACE}/desk/conversations`;
  type RouteFn = (d: AppDeps, me: WorkspaceMember, c: Ctx) => Promise<Response>;
  const adm = (fn: RouteFn) => (c: Ctx) => fn(c.get("deps"), requirePermission(c, "configure"), c);
  const mem = (fn: RouteFn) => (c: Ctx) => fn(c.get("deps"), requireMember(c), c);

  app.get(
    B,
    adm(async (d, me, c) => c.json({ bridges: await desk.listDeskBridges(d, me.workspaceId) })),
  );
  app.post(
    B,
    adm(async (d, me, c) =>
      c.json(await desk.createDeskBridge(d, me, await readJson(c, createBridgeBody)), 201),
    ),
  );
  app.patch(
    `${B}/:bridgeId`,
    adm(async (d, me, c) =>
      c.json(await desk.updateDeskBridge(d, me, param(c, "bridgeId"), await readJson(c, updateBridgeBody))),
    ),
  );
  app.delete(
    `${B}/:bridgeId`,
    adm(async (d, me, c) => {
      await desk.deleteDeskBridge(d, me, param(c, "bridgeId"));
      return c.body(null, 204);
    }),
  );
  app.post(
    `${B}/:bridgeId/test`,
    adm(async (d, me, c) => c.json(await desk.testDeskBridge(d, me, param(c, "bridgeId")))),
  );
  app.post(
    `${B}/:bridgeId/rotate-secret`,
    adm(async (d, me, c) =>
      c.json(await desk.rotateDeskBridgeSecret(d, me, param(c, "bridgeId"), await readJson(c, rotateBody))),
    ),
  );
  app.post(
    `${B}/:bridgeId/pause`,
    adm(async (d, me, c) =>
      c.json({
        bridge: (await desk.updateDeskBridge(d, me, param(c, "bridgeId"), { enabled: false })).bridge,
      }),
    ),
  );
  app.post(
    `${B}/:bridgeId/resume`,
    adm(async (d, me, c) =>
      c.json({
        bridge: (await desk.updateDeskBridge(d, me, param(c, "bridgeId"), { enabled: true })).bridge,
      }),
    ),
  );

  app.get(
    `${WORKSPACE}/desk/sectors/:sectorId/resources`,
    adm(async (d, me, c) => c.json(await deskSectorResources(d, me, param(c, "sectorId")))),
  );

  app.get(
    `${WORKSPACE}/desk/health`,
    mem(async (d, me, c) => c.json(await getDeskHealthSummary(d, me, readQuery(c, healthQuery)))),
  );

  app.get(
    C,
    mem(async (d, me, c) => c.json(await desk.listDeskConversations(d, me, readQuery(c, listConvsQuery)))),
  );
  app.get(
    `${C}/:conversationId`,
    mem(async (d, me, c) => {
      const { conversation: row } = await requireDeskConversationAccess(d.db, me, param(c, "conversationId"));
      return c.json({
        conversation: {
          ...desk.toDeskConversation(row),
          runtime: await deskConversationRuntime(d.db, me, row),
        },
      });
    }),
  );
  app.patch(
    `${C}/:conversationId`,
    mem(async (d, me, c) =>
      c.json({
        conversation: await desk.updateDeskConversation(
          d,
          me,
          param(c, "conversationId"),
          await readJson(c, updateConvBody),
        ),
      }),
    ),
  );
  app.get(
    `${C}/:conversationId/messages`,
    mem(async (d, me, c) =>
      c.json(await desk.listDeskMessages(d, me, param(c, "conversationId"), readQuery(c, listMsgsQuery))),
    ),
  );
  app.post(
    `${C}/:conversationId/messages`,
    mem(async (d, me, c) =>
      c.json(
        {
          message: await desk.createDeskMessage(
            d,
            me,
            param(c, "conversationId"),
            await readJson(c, createMsgBody),
          ),
        },
        201,
      ),
    ),
  );
  app.get(
    `${C}/:conversationId/messages/:messageId/attachments/:index`,
    mem(async (d, me, c) =>
      imageResponse(
        await desk.getDeskAttachmentBlob(
          d,
          me,
          param(c, "conversationId"),
          param(c, "messageId"),
          param(c, "index"),
        ),
        c.req.header("if-none-match"),
      ),
    ),
  );
  app.post(
    `${C}/:conversationId/messages/:messageId/retry`,
    mem(async (d, me, c) =>
      c.json({
        message: await desk.retryDeskMessage(d, me, param(c, "conversationId"), param(c, "messageId")),
      }),
    ),
  );
  app.post(
    `${C}/:conversationId/draft`,
    mem(async (d, me, c) =>
      c.json({
        draft: await desk.createDeskDraft(
          d,
          me,
          param(c, "conversationId"),
          await readJson(c, createDraftBody),
        ),
      }),
    ),
  );
  registerDeskContacts(app);
}
