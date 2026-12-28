import type {
  PluginInstallInput,
  PluginKvPutInput,
  PluginManifest,
  PluginPatchInput,
  PluginScope,
  PluginSecretsInput,
  PluginTokenInput,
  PluginToolInvokeInput,
} from "@vanr/contract";
import { PLUGIN_SCOPES } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, requireUser } from "../context";
import { param, readJson } from "../http";
import { deletePluginKv, listPluginKv, putPluginKvValue } from "../plugins/sandbox";
import {
  canMemberWritePluginKv,
  createPluginToken,
  createPluginUiSession,
  getPlugin,
  installPlugin,
  invokePluginTool,
  listPluginCatalog,
  listPluginDeliveries,
  listPlugins,
  listPluginTokens,
  patchPlugin,
  pluginRowById,
  revokePluginToken,
  uninstallPlugin,
  updatePluginSecrets,
} from "../plugins/service";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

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

export function registerPlugins(app: Hono<AppEnv>) {
  const P = `${WORKSPACE}/plugins`;

  app.get("/api/v1/plugins/catalog", (c) => {
    requireUser(c);
    return c.json({ entries: listPluginCatalog() });
  });

  app.get(P, async (c) => {
    const me = requireMember(c);
    return c.json({ plugins: await listPlugins(c.get("deps"), me.workspaceId) });
  });

  app.get(`${P}/:pluginId`, async (c) => {
    const me = requireMember(c);
    return c.json(await getPlugin(c.get("deps"), me.workspaceId, param(c, "pluginId")));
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
    const row = await pluginRowById(deps.db, me.workspaceId, param(c, "pluginId"));
    return c.json({ entries: await listPluginKv(deps.db, me.workspaceId, row.id) });
  });

  app.put(`${P}/:pluginId/kv/:kvKey`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await canMemberWritePluginKv(deps, me, param(c, "pluginId"));
    const input = await readJson(c, kvPutBody);
    const entry = await putPluginKvValue(deps.db, {
      workspaceId: me.workspaceId,
      installationId: row.id,
      key: param(c, "kvKey"),
      value: input.value,
      now: deps.now(),
      requireActive: true,
      requireWriteScope: true,
    });
    return c.json(entry);
  });

  app.delete(`${P}/:pluginId/kv/:kvKey`, async (c) => {
    const me = requirePermission(c, "configure");
    const deps = c.get("deps");
    const row = await pluginRowById(deps.db, me.workspaceId, param(c, "pluginId"));
    await deletePluginKv(deps.db, me.workspaceId, row.id, param(c, "kvKey"));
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
    const input = await readJson(c, invokeBody);
    return c.json(await invokePluginTool(c.get("deps"), me, param(c, "pluginId"), input));
  });
}
