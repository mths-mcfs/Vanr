import {
  can,
  type WikiGitConfig,
  type WikiGitConfigInput,
  type WikiGitConflict,
  type WikiGitSyncSummary,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../../context";
import { badRequest, forbidden, HttpError } from "../../http";
import { readablePagesSql, type WikiViewer } from "../access";
import { memberLock, rejectNul } from "../wiki";
import {
  configLabelFor,
  DEFAULT_GIT_NET_POLICY,
  type ManifestEntry,
  rowIdFor,
  type StoredWikiGitSecret,
  storedSecretSchema,
  WIKI_GIT_CONNECTOR,
  WIKI_GIT_LIMITS,
  type WikiGitTestOverrides,
} from "./types";
import {
  redactConflict,
  redactGitText,
  secretsOf,
  tokenPreviewOf,
  validateGitBaseDir,
  validateGitBranch,
  validateGitRemoteUrl,
} from "./validation";

const { connections, knowledgePages } = schema;

const sealers = new Map<string, Sealer>();
export function gitSealer(deps: Pick<AppDeps, "config">): Sealer {
  let s = sealers.get(deps.config.authSecret);
  if (!s) {
    s = createSealer(deps.config.authSecret, "wiki-git");
    sealers.set(deps.config.authSecret, s);
  }
  return s;
}
function emptyConfig(): WikiGitConfig {
  return {
    configured: false,
    remoteUrl: null,
    branch: "main",
    baseDir: "",
    username: null,
    hasToken: false,
    tokenPreview: null,
    lastSyncAt: null,
    lastCommitSha: null,
    lastError: null,
    lastSync: null,
  };
}

export function toPublicConfig(
  remoteUrl: string | null,
  secret: StoredWikiGitSecret | null,
  summaryOverride?: WikiGitSyncSummary | null,
): WikiGitConfig {
  if (!remoteUrl || !secret) return emptyConfig();
  const secrets = secretsOf(secret);
  const rawSummary = summaryOverride !== undefined ? summaryOverride : secret.lastSync;
  const safeSummary: WikiGitSyncSummary | null = rawSummary
    ? {
        ...rawSummary,
        conflicts: rawSummary.conflicts.map((c) =>
          redactConflict(c, secrets, WIKI_GIT_LIMITS.maxConflictContentChars),
        ),
      }
    : null;
  return {
    configured: true,
    remoteUrl,
    branch: secret.branch,
    baseDir: secret.baseDir,
    username: secret.username,
    hasToken: secret.token !== null && secret.token.length > 0,
    tokenPreview: tokenPreviewOf(secret.token),
    lastSyncAt: secret.lastSyncAt,
    lastCommitSha: secret.lastCommitSha,
    lastError: secret.lastError ? redactGitText(secret.lastError, secrets) : null,
    lastSync: safeSummary,
  };
}

export async function readStoredRow(
  deps: AppDeps,
  workspaceId: string,
): Promise<{ row: typeof connections.$inferSelect; secret: StoredWikiGitSecret } | null> {
  const [row] = await deps.db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        isNull(connections.revokedAt),
      ),
    );
  if (!row?.secret || !row.serverUrl) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(gitSealer(deps).open(row.secret));
  } catch {
    throw new HttpError(500, "wiki.git.corrupt_config", "Stored Wiki Git configuration could not be opened");
  }
  const parsed = storedSecretSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new HttpError(500, "wiki.git.corrupt_config", "Stored Wiki Git configuration is invalid");
  }
  const boundToken =
    parsed.data.sealedRemoteUrl && parsed.data.sealedRemoteUrl !== row.serverUrl ? null : parsed.data.token;
  const normalizedManifest: Record<string, ManifestEntry> = {};
  for (const [k, v] of Object.entries(parsed.data.manifest)) {
    normalizedManifest[k] = {
      pageId: v.pageId,
      slug: v.slug,
      sha256: v.sha256,
      localSha256: v.localSha256 ?? v.sha256,
      remoteSha256: v.remoteSha256 ?? v.sha256,
      contentDeflated: v.contentDeflated,
    };
  }
  return {
    row,
    secret: {
      ...parsed.data,
      configVersion: parsed.data.configVersion ?? 1,
      sealedRemoteUrl: parsed.data.sealedRemoteUrl ?? row.serverUrl,
      token: boundToken,
      conflictPageIds: parsed.data.conflictPageIds ?? {},
      manifest: normalizedManifest,
    },
  };
}

async function writeStoredRow(
  deps: AppDeps,
  workspaceId: string,
  userId: string,
  remoteUrl: string,
  secret: StoredWikiGitSecret,
) {
  const now = deps.now();
  const sealed = gitSealer(deps).seal(JSON.stringify(secret));
  const authKind = secret.token ? ("api_key" as const) : ("none" as const);
  const label = configLabelFor(secret.configVersion);
  await deps.db
    .insert(connections)
    .values({
      id: rowIdFor(workspaceId),
      workspaceId,
      connector: WIKI_GIT_CONNECTOR,
      custom: false,
      label,
      accountDisplayName: null,
      serverUrl: remoteUrl,
      authKind,
      secret: sealed,
      status: "active",
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    })
    .onConflictDoUpdate({
      target: connections.id,
      set: {
        label,
        serverUrl: remoteUrl,
        authKind,
        secret: sealed,
        status: "active",
        updatedAt: now,
        revokedAt: null,
      },
    });
}

export async function requireAdminInDb(db: Db, workspaceId: string, userId: string): Promise<void> {
  const role = await db.transaction((tx) => memberLock.role(tx, workspaceId, userId));
  if (!role || !can(role, "configure")) {
    throw forbidden("Only workspace admins can manage Wiki Git sync");
  }
}

export async function filterSummaryForViewer(
  deps: AppDeps,
  workspaceId: string,
  secret: StoredWikiGitSecret,
  viewer?: WikiViewer,
): Promise<WikiGitSyncSummary | null> {
  if (!secret.lastSync) return null;
  if (secret.lastSync.conflicts.length === 0) return secret.lastSync;

  const ids = new Set<string>();
  const slugs = new Set<string>();
  const pageIdForConflict = (c: WikiGitConflict, index: number): string | undefined =>
    secret.conflictPageIds[`idx:${index}`] ?? secret.conflictPageIds[c.path];
  secret.lastSync.conflicts.forEach((c, index) => {
    const mappedId = pageIdForConflict(c, index);
    if (mappedId) ids.add(mappedId);
    if (c.slug) slugs.add(c.slug);
  });

  const pageFilters = [];
  if (ids.size > 0) pageFilters.push(inArray(knowledgePages.id, [...ids]));
  if (slugs.size > 0) pageFilters.push(inArray(knowledgePages.slug, [...slugs]));

  const liveRows =
    pageFilters.length > 0
      ? await deps.db
          .select({
            id: knowledgePages.id,
            slug: knowledgePages.slug,
            access: knowledgePages.access,
          })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, workspaceId),
              isNull(knowledgePages.deletedAt),
              or(...pageFilters),
              viewer ? readablePagesSql(viewer) : isNull(knowledgePages.access),
            ),
          )
      : [];

  const readableWorkspaceWideIds = new Set<string>();
  const readableWorkspaceWideSlugs = new Set<string>();
  for (const row of liveRows) {
    if (row.access === null) {
      readableWorkspaceWideIds.add(row.id);
      readableWorkspaceWideSlugs.add(row.slug);
    }
  }

  const sanitizedConflicts: WikiGitConflict[] = secret.lastSync.conflicts.map((conflict, index) => {
    if (conflict.kind === "restricted_collision") {
      return { ...conflict, slug: null, localContent: null, remoteContent: null };
    }
    if (conflict.localContent === null && conflict.slug === null) {
      return conflict;
    }
    const mappedId = pageIdForConflict(conflict, index);
    const allowed =
      (mappedId !== undefined && readableWorkspaceWideIds.has(mappedId)) ||
      (mappedId === undefined && conflict.slug !== null && readableWorkspaceWideSlugs.has(conflict.slug));
    if (allowed) return conflict;
    return {
      ...conflict,
      slug: null,
      localContent: null,
    };
  });

  return {
    ...secret.lastSync,
    conflicts: sanitizedConflicts,
  };
}

export async function getWikiGitConfig(
  deps: AppDeps,
  workspaceId: string,
  viewer?: WikiViewer,
): Promise<WikiGitConfig> {
  const stored = await readStoredRow(deps, workspaceId);
  if (!stored) return emptyConfig();
  const safeSummary = await filterSummaryForViewer(deps, workspaceId, stored.secret, viewer);
  return toPublicConfig(stored.row.serverUrl, stored.secret, safeSummary);
}

export async function saveWikiGitConfig(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WikiGitConfigInput,
  overrides?: WikiGitTestOverrides,
): Promise<WikiGitConfig> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can configure Wiki Git sync");
  rejectNul(input);
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);
  const policy = overrides?.netPolicy ?? DEFAULT_GIT_NET_POLICY;
  const remoteUrl = await validateGitRemoteUrl(input.remoteUrl, policy);
  const branch = validateGitBranch(input.branch);
  const baseDir = validateGitBaseDir(input.baseDir);
  const username =
    input.username === undefined
      ? undefined
      : input.username === null || input.username.trim() === ""
        ? null
        : input.username.trim().slice(0, 120);

  const existing = await readStoredRow(deps, me.workspaceId);
  const prev = existing?.secret;
  const remoteUrlChanged = existing !== null && existing.row.serverUrl !== remoteUrl;
  const remoteTargetChanged =
    existing !== null && (remoteUrlChanged || prev?.branch !== branch || prev?.baseDir !== baseDir);

  let token: string | null;
  if (input.token === undefined) {
    if (remoteUrlChanged) {
      if (prev?.token) {
        throw new HttpError(
          400,
          "wiki.git.credential_required",
          "Provide a new token or clear the token when changing the remote URL",
        );
      }
      token = null;
    } else {
      token = prev?.token ?? null;
    }
  } else if (input.token === null || input.token.trim() === "") {
    token = null;
  } else {
    const t = input.token.trim();
    if (t.length > 2000) throw badRequest("Token is too long");
    token = t;
  }

  const nextSecret: StoredWikiGitSecret = {
    v: 1,
    configVersion: (prev?.configVersion ?? 0) + 1,
    sealedRemoteUrl: remoteUrl,
    token,
    username: username === undefined ? (remoteUrlChanged ? null : (prev?.username ?? null)) : username,
    branch,
    baseDir,
    lastCommitSha: remoteTargetChanged ? null : (prev?.lastCommitSha ?? null),
    lastSyncAt: remoteTargetChanged ? null : (prev?.lastSyncAt ?? null),
    lastError: remoteTargetChanged ? null : (prev?.lastError ?? null),
    lastSync: remoteTargetChanged ? null : (prev?.lastSync ?? null),
    conflictPageIds: remoteTargetChanged ? {} : (prev?.conflictPageIds ?? {}),
    manifest: remoteTargetChanged ? {} : (prev?.manifest ?? {}),
  };

  await writeStoredRow(deps, me.workspaceId, me.userId, remoteUrl, nextSecret);
  const viewer: WikiViewer = { workspaceId: me.workspaceId, userId: me.userId };
  const safeSummary = await filterSummaryForViewer(deps, me.workspaceId, nextSecret, viewer);
  return toPublicConfig(remoteUrl, nextSecret, safeSummary);
}

export async function deleteWikiGitConfig(deps: AppDeps, me: WorkspaceMember): Promise<void> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can remove Wiki Git sync");
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);
  await deps.db
    .delete(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(me.workspaceId)),
        eq(connections.workspaceId, me.workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
      ),
    );
}
