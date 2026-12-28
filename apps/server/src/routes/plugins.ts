import type {
  PluginInstallInput,
  PluginKvPutInput,
  PluginManifest,
  PluginPatchInput,
  PluginProcessTemplateApplyInput,
  PluginScope,
  PluginSecretsInput,
  PluginTokenInput,
  PluginToolInvokeInput,
} from "@vanr/contract";
import { can, PLUGIN_SCOPES } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import { type AppDeps, type AppEnv, type Ctx, requireUser } from "../context";
import { badRequest, forbidden, param, readJson, unauthorized } from "../http";
import { createPluginOpAuthorizer } from "../plugins/agent-tools";
import { deletePluginKv, type KvOp, listPluginKv, type PluginTx, putPluginKvValue } from "../plugins/sandbox";
import {
  applyPluginProcessTemplate,
  createPluginToken,
  createPluginUiSession,
  getPlugin,
  installPlugin,
  invokePluginTool,
  listPluginCatalog,
  listPluginDeliveries,
  listPlugins,
  listPluginTokens,
  openPluginSecrets,
  patchPlugin,
  pluginRowById,
  revokePluginToken,
  uninstallPlugin,
  updatePluginSecrets,
  type VerifiedPluginUiSession,
  verifyPluginUiSession,
} from "../plugins/service";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const UI_SESSION_HEADER = "x-vanr-plugin-session";

const scopeSchema = z.enum(PLUGIN_SCOPES);
const manifestSchema = z.record(z.string(), z.unknown()) as unknown as z.ZodType<PluginManifest>;
const installBody = z
  .object({
    manifest: manifestSchema.optional(),
    catalogSlug: z.string().trim().min(1).max(64).optional(),
    grantedScopes: z.array(scopeSchema).max(PLUGIN_SCOPES.length).optional(),
    secrets: z.record(z.string(), z.string()).optional(),
  })
  .strict() satisfies z.ZodType<PluginInstallInput>;

const patchBody = z
  .object({
    status: z.enum(["active", "paused"]).optional(),
    manifest: manifestSchema.optional(),
    grantedScopes: z.array(scopeSchema).max(PLUGIN_SCOPES.length).optional(),
  })
  .strict() satisfies z.ZodType<PluginPatchInput>;

const secretsBody = z
  .object({ secrets: z.record(z.string(), z.string().nullable()) })
  .strict() satisfies z.ZodType<PluginSecretsInput>;

const tokenBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    scopes: z.array(scopeSchema).min(1).max(PLUGIN_SCOPES.length),
  })
  .strict() satisfies z.ZodType<PluginTokenInput>;

const kvPutBody = z.object({ value: z.unknown() }).strict() satisfies z.ZodType<PluginKvPutInput>;

const invokeBody = z
  .object({
    tool: z.string().trim().min(1).max(64),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict() satisfies z.ZodType<PluginToolInvokeInput>;

const applyTemplateBody = z
  .object({
    sectorId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .strict() satisfies z.ZodType<PluginProcessTemplateApplyInput>;

async function resolvePluginCaller(
  c: Ctx,
  pluginId: string,
): Promise<{ kind: "ui"; session: VerifiedPluginUiSession } | { kind: "admin" }> {
  const token = c.req.header(UI_SESSION_HEADER)?.trim();
  if (token) {
    const me = requireMember(c);
    const session = await verifyPluginUiSession(c.get("deps"), {
      workspaceId: me.workspaceId,
      pluginId,
      userId: me.userId,
      token,
    });
    return { kind: "ui", session };
  }
  requirePermission(c, "configure");
  return { kind: "admin" };
}

function uiKvAuthorizer(deps: AppDeps, session: VerifiedPluginUiSession, requiredOp: KvOp) {
  const base = createPluginOpAuthorizer({
    workspaceId: session.workspaceId,
    sectorId: null,
    installationId: session.installationId,
    expectedManifestHash: session.manifestHash,
    readOnly: requiredOp === "kv:read",
    requireActive: true,
    requiredScope: requiredOp,
  });
  return async (tx: PluginTx, op: KvOp) => {
    await base(tx, op);
    if (deps.now().getTime() >= session.expiresAtMs) throw unauthorized();
  };
}

export function registerPlugins(app: Hono<AppEnv>) {
  const P = `${WORKSPACE}/plugins`;

  app.get("/api/v1/plugins/catalog", (c) => {
    requireUser(c);
    return c.json({ entries: listPluginCatalog() });
  });

  app.get(P, async (c) => {
    const me = requireMember(c);
    return c.json({
      plugins: await listPlugins(c.get("deps"), me.workspaceId, {
        memberView: !can(me.role, "configure"),
      }),
    });
  });

  app.get(`${P}/:pluginId`, async (c) => {
    const me = requireMember(c);
    return c.json(
      await getPlugin(c.get("deps"), me.workspaceId, param(c, "pluginId"), {
        memberView: !can(me.role, "configure"),
      }),
    );
  });

  app.post(P, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, installBody);
    return c.json(await installPlugin(c.get("deps"), me, input), 201);
  });

  app.patch(`${P}/:pluginId`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, patchBody);
    return c.json(await patchPlugin(c.get("deps"), me, param(c, "pluginId"), input));
  });

  app.delete(`${P}/:pluginId`, async (c) => {
    const me = requirePermission(c, "configure");
    await uninstallPlugin(c.get("deps"), me, param(c, "pluginId"));
    return c.body(null, 204);
  });

  app.put(`${P}/:pluginId/secrets`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, secretsBody);
    return c.json(await updatePluginSecrets(c.get("deps"), me, param(c, "pluginId"), input));
  });

  app.get(`${P}/:pluginId/tokens`, async (c) => {
    const me = requirePermission(c, "configure");
    return c.json({ tokens: await listPluginTokens(c.get("deps"), me.workspaceId, param(c, "pluginId")) });
  });

  app.post(`${P}/:pluginId/tokens`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(c, tokenBody);
    return c.json(
      await createPluginToken(c.get("deps"), me, param(c, "pluginId"), {
        name: input.name,
        scopes: input.scopes as PluginScope[],
      }),
      201,
    );
  });

  app.delete(`${P}/:pluginId/tokens/:tokenId`, async (c) => {
    const me = requirePermission(c, "configure");
    await revokePluginToken(c.get("deps"), me.workspaceId, param(c, "pluginId"), param(c, "tokenId"));
    return c.body(null, 204);
  });

  app.get(`${P}/:pluginId/kv`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const pluginId = param(c, "pluginId");
    const caller = await resolvePluginCaller(c, pluginId);
    if (caller.kind === "ui") {
      if (!caller.session.allowKv) {
        throw forbidden("Plugin UI session cannot read KV");
      }
      return c.json({
        entries: await listPluginKv(deps.db, me.workspaceId, caller.session.installationId, {
          requireActive: true,
          requireScope: true,
          expectedManifestHash: caller.session.manifestHash,
          authorizeOp: uiKvAuthorizer(deps, caller.session, "kv:read"),
        }),
      });
    }
    const row = await pluginRowById(deps.db, me.workspaceId, pluginId);
    return c.json({ entries: await listPluginKv(deps.db, me.workspaceId, row.id) });
  });

  app.put(`${P}/:pluginId/kv/:kvKey`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const pluginId = param(c, "pluginId");
    const caller = await resolvePluginCaller(c, pluginId);
    if (caller.kind === "ui" && !caller.session.allowKvWrite) {
      throw forbidden("Plugin UI session cannot write KV");
    }
    const input = await readJson(c, kvPutBody);
    const entry = await putPluginKvValue(deps.db, {
      workspaceId: me.workspaceId,
      installationId: caller.kind === "ui" ? caller.session.installationId : pluginId,
      key: param(c, "kvKey"),
      value: input.value,
      now: deps.now(),
      requireActive: true,
      requireWriteScope: true,
      openSecrets: (sealed) => Object.values(openPluginSecrets(deps, sealed)).filter(Boolean),
      expectedManifestHash: caller.kind === "ui" ? caller.session.manifestHash : undefined,
      authorizeOp: caller.kind === "ui" ? uiKvAuthorizer(deps, caller.session, "kv:write") : undefined,
    });
    return c.json(entry);
  });

  app.delete(`${P}/:pluginId/kv/:kvKey`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const pluginId = param(c, "pluginId");
    const caller = await resolvePluginCaller(c, pluginId);
    if (caller.kind === "ui" && !caller.session.allowKvWrite) {
      throw forbidden("Plugin UI session cannot delete KV");
    }
    await deletePluginKv(
      deps.db,
      me.workspaceId,
      caller.kind === "ui" ? caller.session.installationId : pluginId,
      param(c, "kvKey"),
      {
        requireActive: true,
        requireWriteScope: true,
        expectedManifestHash: caller.kind === "ui" ? caller.session.manifestHash : undefined,
        authorizeOp: caller.kind === "ui" ? uiKvAuthorizer(deps, caller.session, "kv:write") : undefined,
      },
    );
    return c.body(null, 204);
  });

  app.get(`${P}/:pluginId/deliveries`, async (c) => {
    const me = requirePermission(c, "configure");
    return c.json({
      deliveries: await listPluginDeliveries(c.get("deps"), me.workspaceId, param(c, "pluginId")),
    });
  });

  app.post(`${P}/:pluginId/ui-session`, async (c) => {
    const me = requireMember(c);
    return c.json(await createPluginUiSession(c.get("deps"), me, param(c, "pluginId")));
  });

  app.post(`${P}/:pluginId/invoke`, async (c) => {
    const me = requireMember(c);
    const pluginId = param(c, "pluginId");
    const caller = await resolvePluginCaller(c, pluginId);
    const input = await readJson(c, invokeBody);
    return c.json(
      await invokePluginTool(
        c.get("deps"),
        me,
        pluginId,
        input,
        caller.kind === "ui" ? { uiSession: caller.session } : undefined,
      ),
    );
  });

  app.post(`${P}/:pluginId/templates/:templateIndex/apply`, async (c) => {
    const me = requirePermission(c, "configure");
    const rawIdx = param(c, "templateIndex");
    if (!/^\d+$/.test(rawIdx)) {
      throw badRequest("templateIndex must be a non-negative integer", { field: "templateIndex" });
    }
    const input = await readJson(c, applyTemplateBody);
    return c.json(
      await applyPluginProcessTemplate(
        c.get("deps"),
        me,
        param(c, "pluginId"),
        Number.parseInt(rawIdx, 10),
        input,
      ),
      201,
    );
  });
}
