import type { PluginScope } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { sha256Hex } from "@vanr/engine/ids";
import { parsePluginCard } from "@vanr/engine/plugin-card";
import { and, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppDeps, AppEnv, Ctx } from "../context";
import { badRequest, forbidden, notFound, param, readJson, unauthorized } from "../http";
import { PRIORITIES } from "../issue-ai";
import { createIssueTx } from "../issues";
import { postMessage } from "../messages";
import { deletePluginKv, getPluginKv, listPluginKv, type PluginTx, putPluginKvValue } from "./sandbox";
import { openPluginSecretValues, PLUGIN_TOKEN_PREFIX } from "./secrets";

const { channels, dbDatabases, issues, knowledgePages, pluginInstallations, pluginTokens, projects } = schema;

export const PLUGIN_API_PREFIX = "/api/v1/plugin-api";

const kvPutBody = z.object({ value: z.unknown() }).strict();
const createIssueBody = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).optional(),
    priority: z.enum(PRIORITIES).optional(),
    channelId: z.string().trim().min(1).max(80).optional(),
    projectId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();
const postMessageBody = z
  .object({ body: z.string().trim().min(1).max(20_000), card: z.unknown().optional() })
  .strict();

export interface PluginApiAuth {
  tokenId: string;
  installationId: string;
  workspaceId: string;
  slug: string;
  name: string;
  version: string;
  scopes: PluginScope[];
}

export async function revalidatePluginTokenTx(
  tx: PluginTx,
  auth: Pick<PluginApiAuth, "tokenId" | "installationId" | "workspaceId">,
  getNow: () => Date,
  requiredScope: PluginScope | undefined,
  lockMode: "share" | "update",
): Promise<PluginScope[]> {
  const instQuery = tx
    .select({
      grantedScopes: pluginInstallations.grantedScopes,
    })
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, auth.workspaceId),
        eq(pluginInstallations.id, auth.installationId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  const [inst] = await (lockMode === "update" ? instQuery.for("update") : instQuery.for("share"));
  if (!inst) throw unauthorized();
  if (requiredScope && !inst.grantedScopes.includes(requiredScope)) {
    throw forbidden(`Plugin lacks ${requiredScope} scope`);
  }
  const [tok] = await tx
    .select({ scopes: pluginTokens.scopes, expiresAt: pluginTokens.expiresAt })
    .from(pluginTokens)
    .where(
      and(
        eq(pluginTokens.id, auth.tokenId),
        eq(pluginTokens.workspaceId, auth.workspaceId),
        eq(pluginTokens.installationId, auth.installationId),
        isNull(pluginTokens.revokedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (!tok || tok.expiresAt.getTime() <= getNow().getTime()) throw unauthorized();
  const granted = new Set<PluginScope>(inst.grantedScopes);
  const liveScopes = tok.scopes.filter((s) => granted.has(s));
  if (requiredScope && !liveScopes.includes(requiredScope)) {
    throw forbidden(`Plugin token lacks ${requiredScope} scope`);
  }
  return liveScopes;
}

function touchPluginTokenUsage(deps: AppDeps, tokenId: string, at: Date): void {
  void deps.db
    .update(pluginTokens)
    .set({ lastUsedAt: at })
    .where(and(eq(pluginTokens.id, tokenId), isNull(pluginTokens.revokedAt)))
    .catch(() => {});
}

async function withVerifiedPluginReadTx<T>(
  deps: AppDeps,
  auth: PluginApiAuth,
  requiredScope: PluginScope | undefined,
  fn: (tx: PluginTx, liveScopes: PluginScope[]) => Promise<T>,
): Promise<T> {
  const result = await deps.db.transaction(async (tx) => {
    const liveScopes = await revalidatePluginTokenTx(tx, auth, deps.now, requiredScope, "share");
    return fn(tx, liveScopes);
  });
  touchPluginTokenUsage(deps, auth.tokenId, deps.now());
  return result;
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
      installationId: pluginInstallations.id,
      workspaceId: pluginInstallations.workspaceId,
      slug: pluginInstallations.slug,
      name: pluginInstallations.name,
      version: pluginInstallations.version,
      grantedScopes: pluginInstallations.grantedScopes,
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
  return {
    tokenId: row.tokenId,
    installationId: row.installationId,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    version: row.version,
    scopes,
  };
}

function containsLiveSecret(entry: { key: string; value: unknown }, secrets: readonly string[]): boolean {
  if (secrets.length === 0) return false;
  const serialized = JSON.stringify(entry.value) ?? "";
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (
      entry.key.includes(secret) ||
      entry.key.includes(escaped) ||
      serialized.includes(secret) ||
      serialized.includes(escaped)
    ) {
      return true;
    }
  }
  return false;
}

async function loadLiveSecretValuesTx(
  deps: AppDeps,
  tx: PluginTx,
  workspaceId: string,
  installationId: string,
): Promise<string[]> {
  const [row] = await tx
    .select({ sealedSecrets: pluginInstallations.sealedSecrets })
    .from(pluginInstallations)
    .where(and(eq(pluginInstallations.workspaceId, workspaceId), eq(pluginInstallations.id, installationId)))
    .limit(1);
  return row?.sealedSecrets ? openPluginSecretValues(deps, row.sealedSecrets) : [];
}

export function registerPluginApi(app: Hono<AppEnv>) {
  app.get(`${PLUGIN_API_PREFIX}/me`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c);
    const liveScopes = await withVerifiedPluginReadTx(deps, auth, undefined, async (_tx, scopes) => scopes);
    return c.json({
      installationId: auth.installationId,
      workspaceId: auth.workspaceId,
      slug: auth.slug,
      name: auth.name,
      version: auth.version,
      scopes: liveScopes,
    });
  });

  app.get(`${PLUGIN_API_PREFIX}/kv`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:read");
    let liveSecrets: string[] = [];
    const entries = await listPluginKv(deps.db, auth.workspaceId, auth.installationId, {
      authorizeOp: async (tx) => {
        await revalidatePluginTokenTx(tx, auth, deps.now, "kv:read", "share");
        liveSecrets = await loadLiveSecretValuesTx(deps, tx, auth.workspaceId, auth.installationId);
      },
    });
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
    return c.json({ entries: entries.filter((entry) => !containsLiveSecret(entry, liveSecrets)) });
  });

  app.get(`${PLUGIN_API_PREFIX}/kv/:kvKey`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:read");
    let liveSecrets: string[] = [];
    const entry = await getPluginKv(deps.db, auth.workspaceId, auth.installationId, param(c, "kvKey"), {
      authorizeOp: async (tx) => {
        await revalidatePluginTokenTx(tx, auth, deps.now, "kv:read", "share");
        liveSecrets = await loadLiveSecretValuesTx(deps, tx, auth.workspaceId, auth.installationId);
      },
    });
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
    if (!entry || containsLiveSecret(entry, liveSecrets)) throw notFound("KV key not found");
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
      openSecrets: (sealed) => openPluginSecretValues(deps, sealed),
      authorizeOp: async (tx) => {
        await revalidatePluginTokenTx(tx, auth, deps.now, "kv:write", "update");
      },
    });
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
    return c.json(entry);
  });

  app.delete(`${PLUGIN_API_PREFIX}/kv/:kvKey`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "kv:write");
    await deletePluginKv(deps.db, auth.workspaceId, auth.installationId, param(c, "kvKey"), {
      requireActive: true,
      requireWriteScope: true,
      authorizeOp: async (tx) => {
        await revalidatePluginTokenTx(tx, auth, deps.now, "kv:write", "update");
      },
    });
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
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
    const rows = await withVerifiedPluginReadTx(deps, auth, "issues:read", (tx) =>
      tx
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
        .limit(200),
    );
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
    let afterCommit: () => Promise<void> = async () => {};
    const row = await deps.db.transaction(async (tx) => {
      await revalidatePluginTokenTx(tx, auth, deps.now, "issues:write", "share");
      if (input.channelId) {
        const [ch] = await tx
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, auth.workspaceId),
              eq(channels.id, input.channelId),
              eq(channels.kind, "channel"),
              eq(channels.visibility, "public"),
              isNull(channels.archivedAt),
            ),
          )
          .limit(1)
          .for("share");
        if (!ch) throw notFound("Channel not found");
      }
      const lockedProjectIds = new Set<string>();
      if (input.projectId) {
        const [proj] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.workspaceId, auth.workspaceId),
              eq(projects.id, input.projectId),
              eq(projects.visibility, "workspace"),
              isNull(projects.archivedAt),
            ),
          )
          .limit(1)
          .for("share");
        if (!proj) throw notFound("Project not found");
        lockedProjectIds.add(proj.id);
      }
      const created = await createIssueTx(
        deps,
        tx,
        {
          workspaceId: auth.workspaceId,
          title: input.title,
          description: input.description,
          priority: input.priority,
          channelId: input.channelId ?? null,
          projectId: input.projectId ?? null,
          source: { kind: "plugin", id: auth.installationId },
          author: { type: "agent", id: auth.installationId },
          viewer: { workspaceId: auth.workspaceId, agentId: auth.installationId },
        },
        { lockedProjectIds },
      );
      afterCommit = created.afterCommit;
      return created.row;
    });
    await afterCommit();
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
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
    const rows = await withVerifiedPluginReadTx(deps, auth, "bases:read", (tx) =>
      tx
        .select({
          id: dbDatabases.id,
          title: dbDatabases.title,
          icon: dbDatabases.icon,
          kind: dbDatabases.kind,
          updatedAt: dbDatabases.updatedAt,
        })
        .from(dbDatabases)
        .where(
          and(
            eq(dbDatabases.workspaceId, auth.workspaceId),
            isNull(dbDatabases.pageId),
            isNull(dbDatabases.sectorId),
          ),
        )
        .orderBy(desc(dbDatabases.updatedAt))
        .limit(200),
    );
    return c.json({
      bases: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
    });
  });

  app.get(`${PLUGIN_API_PREFIX}/wiki`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "wiki:read");
    const rows = await withVerifiedPluginReadTx(deps, auth, "wiki:read", (tx) =>
      tx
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
            ne(knowledgePages.docStatus, "archived"),
            isNull(knowledgePages.access),
            isNull(knowledgePages.sectorId),
          ),
        )
        .orderBy(desc(knowledgePages.updatedAt))
        .limit(200),
    );
    return c.json({
      pages: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
    });
  });

  app.post(`${PLUGIN_API_PREFIX}/channels/:channelId/messages`, async (c) => {
    const deps = c.get("deps");
    const auth = await authenticate(deps, c, "chat:post");
    const channelId = param(c, "channelId");
    const input = await readJson(c, postMessageBody);
    const card = input.card === undefined ? null : parsePluginCard(input.card);
    if (input.card !== undefined && !card) {
      throw badRequest("Invalid plugin card", { field: "card" });
    }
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
    const posted = await postMessage(deps, {
      workspaceId: auth.workspaceId,
      channel,
      author: { type: "agent", id: auth.installationId },
      body: input.body,
      clientId: null,
      mentions: false,
      meta: {
        untrusted: `plugin:${auth.slug} (${auth.installationId})`,
        plugin: {
          installationId: auth.installationId,
          slug: auth.slug,
          name: auth.name,
          untrusted: true,
          ...(card ? { card } : {}),
        },
      },
      guard: async (tx) => {
        await revalidatePluginTokenTx(tx, auth, deps.now, "chat:post", "share");
        const [liveChannel] = await tx
          .select({ id: channels.id })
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
          .limit(1)
          .for("share");
        if (!liveChannel) throw notFound("Channel not found");
      },
    });
    touchPluginTokenUsage(deps, auth.tokenId, deps.now());
    return c.json(posted.message, 201);
  });
}
