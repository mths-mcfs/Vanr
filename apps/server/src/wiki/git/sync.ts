import type { ActorRef, WikiGitSyncInput, WikiGitSyncResult, WikiGitSyncSummary } from "@vanr/contract";
import { can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import git, { type HttpClient } from "isomorphic-git";
import type { AppDeps, WorkspaceMember } from "../../context";
import { forbidden, HttpError } from "../../http";
import type { WikiViewer } from "../access";
import { rejectNul } from "../wiki";
import { createGuardedGitHttpClient } from "./http-client";
import {
  acquireSyncLock,
  assertLeaseHeld,
  assertNotExpired,
  finalizeSyncRow,
  releaseSyncLock,
  type SyncLease,
  startSyncDeadline,
} from "./lease";
import { filterSummaryForViewer, readStoredRow, requireAdminInDb, toPublicConfig } from "./storage";
import { applyLocalChanges } from "./sync-local";
import { createSyncRecorder, planSync } from "./sync-plan";
import { pushRemoteChanges } from "./sync-push";
import { type RejectedTreeEntry, readRemoteMarkdownTree } from "./tree";
import {
  DEFAULT_GIT_NET_POLICY,
  type StoredWikiGitSecret,
  WIKI_GIT_LIMITS,
  type WikiGitLimits,
  type WikiGitTestOverrides,
} from "./types";
import { redactGitText, secretsOf, validateGitRemoteUrl } from "./validation";
import { createMemoryGitFs } from "./vfs";

const { knowledgePages } = schema;

export async function syncWikiGit(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WikiGitSyncInput = {},
  overrides?: WikiGitTestOverrides,
): Promise<WikiGitSyncResult> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can run Wiki Git sync");
  rejectNul(input);
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);

  const limits: WikiGitLimits = { ...WIKI_GIT_LIMITS, ...overrides?.limits };
  const stored = await readStoredRow(deps, me.workspaceId);
  if (!stored?.row.serverUrl) {
    throw new HttpError(400, "wiki.git.not_configured", "Configure a Git repository before syncing");
  }

  const remoteUrl = stored.row.serverUrl;
  const secretState = stored.secret;
  const policy = overrides?.netPolicy ?? DEFAULT_GIT_NET_POLICY;
  const direction = input.direction ?? "both";
  const secretsForRedaction = secretsOf(secretState);
  const viewer: WikiViewer = { workspaceId: me.workspaceId, userId: me.userId };

  const deadline = startSyncDeadline(deps, limits.timeoutMs);
  let lease: SyncLease;
  try {
    await validateGitRemoteUrl(remoteUrl, policy, deadline.abort.signal);
    lease = await acquireSyncLock(deps, me.workspaceId, secretState.configVersion, deadline);
  } catch (err) {
    clearTimeout(deadline.timer);
    throw err;
  }

  const dir = "/repo";
  const fs = createMemoryGitFs(limits.maxRepoBytes, limits.maxFiles * 12 + 4000);
  const http: HttpClient =
    overrides?.httpClient ??
    createGuardedGitHttpClient({
      fetchFn: deps.fetchExternal,
      policy,
      maxBytes: limits.maxRepoBytes,
      deadlineMs: lease.deadlineMs,
      signal: lease.abort.signal,
      now: deps.now,
      packLimits: {
        maxObjects: limits.maxObjects,
        maxBlobBytes: limits.maxBlobBytes,
        maxObjectBytes: limits.maxObjectBytes,
        maxDecodedBytes: limits.maxDecodedBytes,
      },
      secrets: secretsForRedaction,
    });

  const onAuth = () =>
    secretState.token
      ? { username: secretState.username || "x-access-token", password: secretState.token }
      : undefined;

  const recorder = createSyncRecorder(secretsForRedaction, limits);
  const { conflicts, conflictPageIds, recordConflict } = recorder;

  try {
    assertNotExpired(deps, lease);
    await git.init({ fs, dir, defaultBranch: secretState.branch });

    const refName = `refs/heads/${secretState.branch}`;
    const refs = await git.listServerRefs({
      http,
      url: remoteUrl,
      prefix: refName,
      onAuth,
    });
    assertNotExpired(deps, lease);

    const branchRef = refs.find((r) => r.ref === refName);
    let remoteHeadOid: string | null = branchRef?.oid ?? null;
    let remoteTreeOid: string | null = null;
    const remoteFiles = new Map<string, string>();
    const rejectedEntries: RejectedTreeEntry[] = [];

    const hadTrackedState =
      secretState.lastCommitSha !== null || Object.keys(secretState.manifest).length > 0;
    if (!remoteHeadOid && hadTrackedState) {
      const restrictedRows = await deps.db
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));
      let skippedRestrictedCount = 0;
      if (restrictedRows.length > 0) {
        const all = await deps.db
          .select({ access: knowledgePages.access })
          .from(knowledgePages)
          .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));
        skippedRestrictedCount = all.filter((r) => r.access !== null).length;
      }

      recordConflict({
        path: refName,
        kind: "branch_missing",
        slug: null,
        title: secretState.branch,
        localContent: null,
        remoteContent: null,
        detail: `Tracked branch "${secretState.branch}" is missing on the remote repository; restore or reconfigure the branch before syncing`,
      });

      const syncedAt = deps.now().toISOString();
      const summary: WikiGitSyncSummary = {
        at: syncedAt,
        commitSha: secretState.lastCommitSha,
        conflicts,
        created: 0,
        deleted: 0,
        pushed: 0,
        skippedRestricted: skippedRestrictedCount,
        status: "conflict",
        updated: 0,
      };
      const nextSecret: StoredWikiGitSecret = {
        ...secretState,
        lastSyncAt: syncedAt,
        lastError: null,
        lastSync: summary,
        conflictPageIds,
      };
      const saved = await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, nextSecret);
      if (!saved) {
        throw new HttpError(
          409,
          "wiki.git.lease_lost",
          "Wiki Git sync lease expired or configuration changed mid-sync",
        );
      }
      const filteredSummary =
        (await filterSummaryForViewer(deps, me.workspaceId, nextSecret, viewer)) ?? summary;
      return { config: toPublicConfig(remoteUrl, nextSecret, filteredSummary), summary: filteredSummary };
    }

    if (remoteHeadOid) {
      const fetched = await git.fetch({
        fs,
        http,
        dir,
        url: remoteUrl,
        ref: secretState.branch,
        singleBranch: true,
        tags: false,
        onAuth,
      });
      assertNotExpired(deps, lease);
      remoteHeadOid = fetched.fetchHead ?? remoteHeadOid;
      const { commit } = await git.readCommit({ fs, dir, oid: remoteHeadOid });
      remoteTreeOid = commit.tree;
      const walked = await readRemoteMarkdownTree(fs, dir, remoteTreeOid, secretState.baseDir, limits, () =>
        assertNotExpired(deps, lease),
      );
      for (const [p, content] of walked.files) remoteFiles.set(p, content);
      rejectedEntries.push(...walked.rejectedEntries);
    }

    if (overrides?.onAfterFetch) {
      await overrides.onAfterFetch();
    }
    await assertLeaseHeld(deps, me.workspaceId, lease);

    const actor: ActorRef = { type: "person", id: me.userId };
    const plan = await planSync({
      deps,
      workspaceId: me.workspaceId,
      secretState,
      remoteFiles,
      rejectedEntries,
      limits,
      direction,
      recorder,
    });
    await assertLeaseHeld(deps, me.workspaceId, lease);
    const local = await applyLocalChanges({
      deps,
      me,
      overrides,
      lease,
      actor,
      secretState,
      defs: plan.defs,
      plan,
      stagedWrites: plan.stagedWrites,
      nextManifest: plan.nextManifest,
      recorder,
    });
    const push = await pushRemoteChanges({
      deps,
      me,
      input,
      overrides,
      lease,
      fs,
      dir,
      http,
      remoteUrl,
      secretState,
      remoteHeadOid,
      remoteTreeOid,
      direction,
      stagedWrites: plan.stagedWrites,
      stagedDeletes: plan.stagedDeletes,
      nextManifest: plan.nextManifest,
      recorder,
      skippedRestricted: local.skippedRestricted,
      secretsForRedaction,
    });

    if (overrides?.onBeforeFinalize) {
      await overrides.onBeforeFinalize();
    }

    const syncedAt = deps.now().toISOString();
    const summary: WikiGitSyncSummary = {
      at: syncedAt,
      commitSha: push.finalCommitSha,
      conflicts,
      created: local.createdCount,
      deleted: local.deletedCount,
      pushed: push.pushedCount,
      skippedRestricted: push.skippedRestricted,
      status: conflicts.length > 0 ? "conflict" : "ok",
      updated: local.updatedCount,
    };

    const updatedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastCommitSha: push.finalCommitSha,
      lastSyncAt: syncedAt,
      lastError: null,
      lastSync: summary,
      conflictPageIds,
      manifest: plan.nextManifest,
    };
    const finalized = await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, updatedSecret);
    if (!finalized) {
      throw new HttpError(
        409,
        "wiki.git.lease_lost",
        "Wiki Git sync lease expired or configuration changed mid-sync",
      );
    }

    const filteredSummary =
      (await filterSummaryForViewer(deps, me.workspaceId, updatedSecret, viewer)) ?? summary;
    return {
      config: toPublicConfig(remoteUrl, updatedSecret, filteredSummary),
      summary: filteredSummary,
    };
  } catch (err) {
    const safeError = redactGitText(err, secretsForRedaction) || "Wiki Git sync failed";
    const failedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastError: safeError,
    };
    await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, failedSecret).catch(() => {});
    if (err instanceof HttpError) {
      throw new HttpError(err.status, err.code, safeError);
    }
    const statusCode =
      typeof err === "object" && err !== null && "data" in err
        ? (err as { data?: { statusCode?: number } }).data?.statusCode
        : undefined;
    if (statusCode === 401 || statusCode === 403) {
      throw new HttpError(401, "wiki.git.auth_failed", "Git remote rejected authentication");
    }
    throw new HttpError(502, "wiki.git.sync_failed", safeError);
  } finally {
    await releaseSyncLock(deps, me.workspaceId, lease);
  }
}
