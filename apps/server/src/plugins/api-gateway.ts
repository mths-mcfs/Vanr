import type { PluginScope } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { sha256Hex } from "@vanr/engine/ids";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppDeps, AppEnv, Ctx } from "../context";
import { forbidden, notFound, param, readJson, unauthorized } from "../http";
import { PRIORITIES } from "../issue-ai";
import { createIssue } from "../issues";
import { postMessage } from "../messages";
import { deletePluginKv, getPluginKv, listPluginKv, putPluginKvValue } from "./sandbox";
import { PLUGIN_TOKEN_PREFIX } from "./service";

const { channels, dbDatabases, issues, knowledgePages, pluginInstallations, pluginTokens } = schema;

export const PLUGIN_API_PREFIX = "/api/v1/plugin-api";

const kvPutBody = z.object({ value: z.unknown() }).strict();
const createIssueBody = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).optional(),
    priority: z.enum(PRIORITIES).optional(),
  })
  .strict();
const postMessageBody = z.object({ body: z.string().trim().min(1).max(20_000) }).strict();

interface PluginApiAuth {
  tokenId: string;
  tokenCreatedBy: string | null;
  installationId: string;
  workspaceId: string;
  slug: string;
  name: string;
  version: string;
  installedBy: string | null;
  scopes: PluginScope[];
}

function bearerToken(c: Ctx): string | null {
  const header = c.req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  const raw = match[1];
  return raw.startsWith(PLUGIN_TOKEN_PREFIX) ? raw : null;
}

async function authenticate(deps: AppDeps, c: Ctx, requiredScope?: PluginScope): Promise<PluginApiAuth> {
  const raw = bearerToken(c);
  if (!raw) throw unauthorized();
  const now = deps.now();
  const tokenHash = sha256Hex(raw);
  const [row] = await deps.db
    .select({
      tokenId: pluginTokens.id,
      tokenScopes: pluginTokens.scopes,
      tokenCreatedBy: pluginTokens.createdBy,
      installationId: pluginInstallations.id,
      workspaceId: pluginInstallations.workspaceId,
      slug: pluginInstallations.slug,
      name: pluginInstallations.name,
      version: pluginInstallations.version,
      grantedScopes: pluginInstallations.grantedScopes,
      installedBy: pluginInstallations.installedBy,
    })
    .from(pluginTokens)
    .innerJoin(
      pluginInstallations,
      and(
        eq(pluginInstallations.workspaceId, pluginTokens.workspaceId),
        eq(pluginInstallations.id, pluginTokens.installationId),
      ),
    )
    .where(
      and(
        eq(pluginTokens.tokenHash, tokenHash),
        isNull(pluginTokens.revokedAt),
        gt(pluginTokens.expiresAt, now),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  if (!row) throw unauthorized();
  const granted = new Set<PluginScope>(row.grantedScopes);
  const scopes = row.tokenScopes.filter((s) => granted.has(s));
  if (requiredScope && !scopes.includes(requiredScope)) {
    throw forbidden(`Plugin token lacks ${requiredScope} scope`);
  }
  await deps.db
    .update(pluginTokens)
    .set({ lastUsedAt: now })
    .where(eq(pluginTokens.id, row.tokenId))
    .catch(() => {});
  return {
    tokenId: row.tokenId,
    tokenCreatedBy: row.tokenCreatedBy,
    installationId: row.installationId,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    version: row.version,
    installedBy: row.installedBy,
    scopes,
  };
}

export function registerPluginApi(app: Hono<AppEnv>) {
  app.get(`${PLUGIN_API_PREFIX}/me`, async (c) => {
    const auth = await authenticate(c.get("deps"), c);
    return c.json({
      installationId: auth.installationId,
      workspaceId: auth.workspaceId,
      slug: auth.slug,
      name: auth.name,
      version: auth.version,
      scopes: auth.scopes,
    });
  });

  app.get(`${PLUGIN_API_PREFIX}/kv`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:read");
    return c.json({ entries: await listPluginKv(deps.db, auth.workspaceId, auth.installationId) });
  });

  app.get(`${PLUGIN_API_PREFIX}/kv/:kvKey`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:read");
    const entry = await getPluginKv(deps.db, auth.workspaceId, auth.installationId, param(c, "kvKey"));
    if (!entry) throw notFound("KV key not found");
    return c.json(entry);
  });

  app.put(`${PLUGIN_API_PREFIX}/kv/:kvKey`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:write");
    const input = await readJson(c, kvPutBody);
    const entry = await putPluginKvValue(deps.db, {
      workspaceId: auth.workspaceId,
      installationId: auth.installationId,
      key: param(c, "kvKey"),
      value: input.value,
      now: deps.now(),
      requireActive: true,
      requireWriteScope: true,
    });
    return c.json(entry);
  });

  app.delete(`${PLUGIN_API_PREFIX}/kv/:kvKey`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:write");
    await deletePluginKv(deps.db, auth.workspaceId, auth.installationId, param(c, "kvKey"), {
      requireActive: true,
      requireWriteScope: true,
    });
    return c.body(null, 204);
  });

  app.get(`${PLUGIN_API_PREFIX}/issues`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "issues:read");
    const publicChannels = sql`(
      select ${channels.id} from ${channels}
      where ${channels.workspaceId} = ${auth.workspaceId}
        and ${channels.kind} = 'channel'
        and ${channels.visibility} = 'public'
        and ${channels.archivedAt} is null
    )`;
    const rows = await deps.db
      .select({
        id: issues.id,
        number: issues.number,
        title: issues.title,
        description: issues.description,
        priority: issues.priority,
        columnId: issues.columnId,
        labels: issues.labels,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.workspaceId, auth.workspaceId),
          isNull(issues.archivedAt),
          isNull(issues.projectId),
          or(isNull(issues.channelId), sql`${issues.channelId} in ${publicChannels}`),
        ),
      )
      .orderBy(desc(issues.number))
      .limit(200);
    return c.json({
      issues: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    });
  });

  app.post(`${PLUGIN_API_PREFIX}/issues`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "issues:write");
    const input = await readJson(c, createIssueBody);
    const actorId = auth.tokenCreatedBy ?? auth.installedBy ?? `plugin:${auth.installationId}`;
    const row = await createIssue(deps, {
      workspaceId: auth.workspaceId,
      title: input.title,
      description: input.description,
      priority: input.priority,
      source: { kind: "manual", id: auth.installationId },
      author: { type: "person", id: actorId },
    });
    return c.json(
      {
        id: row.id,
        number: row.number,
        title: row.title,
        description: row.description,
        priority: row.priority,
        columnId: row.columnId,
        labels: row.labels,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
      201,
    );
  });

  app.get(`${PLUGIN_API_PREFIX}/bases`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "bases:read");
    const rows = await deps.db
      .select({
        id: dbDatabases.id,
        title: dbDatabases.title,
        icon: dbDatabases.icon,
        kind: dbDatabases.kind,
        updatedAt: dbDatabases.updatedAt,
      })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, auth.workspaceId), isNull(dbDatabases.pageId)))
      .orderBy(desc(dbDatabases.updatedAt))
      .limit(200);
    return c.json({
      bases: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
    });
  });

  app.get(`${PLUGIN_API_PREFIX}/wiki`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "wiki:read");
    const rows = await deps.db
      .select({
        id: knowledgePages.id,
        slug: knowledgePages.slug,
        title: knowledgePages.title,
        folder: knowledgePages.folder,
        tags: knowledgePages.tags,
        updatedAt: knowledgePages.updatedAt,
      })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, auth.workspaceId),
          isNull(knowledgePages.deletedAt),
          isNull(knowledgePages.access),
        ),
      )
      .orderBy(desc(knowledgePages.updatedAt))
      .limit(200);
    return c.json({
      pages: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
    });
  });

  app.post(`${PLUGIN_API_PREFIX}/channels/:channelId/messages`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "chat:post");
    const channelId = param(c, "channelId");
    const input = await readJson(c, postMessageBody);
    const [channel] = await deps.db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, auth.workspaceId),
          eq(channels.id, channelId),
          eq(channels.kind, "channel"),
          eq(channels.visibility, "public"),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);
    if (!channel) throw notFound("Channel not found");
    const actorId = auth.tokenCreatedBy ?? auth.installedBy ?? `plugin:${auth.installationId}`;
    const posted = await postMessage(deps, {
      workspaceId: auth.workspaceId,
      channel,
      author: { type: "person", id: actorId },
      body: input.body,
      clientId: null,
      mentions: false,
    });
    return c.json(posted.message, 201);
  });
}
