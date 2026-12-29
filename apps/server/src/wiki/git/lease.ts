import { randomUUID } from "node:crypto";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, gt, isNull, lte, or } from "drizzle-orm";
import type { AppDeps } from "../../context";
import { HttpError } from "../../http";
import { log } from "../../logger";
import { gitSealer } from "./storage";
import { configLabelFor, rowIdFor, type StoredWikiGitSecret, WIKI_GIT_CONNECTOR } from "./types";

const { connections } = schema;

export interface SyncDeadline {
  monoDeadline: number;
  wallDeadlineMs: number;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

export interface SyncLease extends SyncDeadline {
  owner: string;
  configLabel: string;
  deadlineMs: number;
}

const activeWorkspaceSyncs = new Map<
  string,
  { owner: string; monoDeadline: number; wallDeadlineMs: number }
>();

export function startSyncDeadline(deps: AppDeps, timeoutMs: number): SyncDeadline {
  const wallDeadlineMs = deps.now().getTime() + timeoutMs;
  const monoDeadline = performance.now() + timeoutMs;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("wiki.git.timeout")), timeoutMs);
  return { monoDeadline, wallDeadlineMs, abort, timer };
}

function remainingBudgetMs(deps: AppDeps, deadline: SyncDeadline): number {
  if (deadline.abort.signal.aborted) return 0;
  return Math.min(deadline.monoDeadline - performance.now(), deadline.wallDeadlineMs - deps.now().getTime());
}

export async function acquireSyncLock(
  deps: AppDeps,
  workspaceId: string,
  configVersion: number,
  deadline: SyncDeadline,
): Promise<SyncLease> {
  const now = deps.now();
  const nowMs = now.getTime();
  const nowMono = performance.now();
  if (remainingBudgetMs(deps, deadline) <= 0) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
  const current = activeWorkspaceSyncs.get(workspaceId);
  if (current && nowMono < current.monoDeadline && nowMs < current.wallDeadlineMs) {
    throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
  }

  const owner = `lease:${randomUUID()}`;
  const configLabel = configLabelFor(configVersion);
  const expiresAt = new Date(deadline.wallDeadlineMs);
  activeWorkspaceSyncs.set(workspaceId, {
    owner,
    monoDeadline: deadline.monoDeadline,
    wallDeadlineMs: deadline.wallDeadlineMs,
  });

  try {
    const claimed = await deps.db
      .update(connections)
      .set({ vettedAt: expiresAt, accountDisplayName: owner })
      .where(
        and(
          eq(connections.id, rowIdFor(workspaceId)),
          eq(connections.workspaceId, workspaceId),
          eq(connections.connector, WIKI_GIT_CONNECTOR),
          eq(connections.label, configLabel),
          isNull(connections.revokedAt),
          or(isNull(connections.vettedAt), lte(connections.vettedAt, now)),
        ),
      )
      .returning({ id: connections.id });

    if (claimed.length === 0) {
      if (activeWorkspaceSyncs.get(workspaceId)?.owner === owner) {
        activeWorkspaceSyncs.delete(workspaceId);
      }
      const [row] = await deps.db
        .select({ label: connections.label, vettedAt: connections.vettedAt })
        .from(connections)
        .where(
          and(
            eq(connections.id, rowIdFor(workspaceId)),
            eq(connections.workspaceId, workspaceId),
            eq(connections.connector, WIKI_GIT_CONNECTOR),
            isNull(connections.revokedAt),
          ),
        );
      if (!row) {
        throw new HttpError(400, "wiki.git.not_configured", "Configure a Git repository before syncing");
      }
      if (row.label !== configLabel) {
        throw new HttpError(
          409,
          "wiki.git.config_changed",
          "Wiki Git configuration changed while starting sync",
        );
      }
      throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
    }
  } catch (err) {
    if (activeWorkspaceSyncs.get(workspaceId)?.owner === owner) {
      activeWorkspaceSyncs.delete(workspaceId);
    }
    throw err;
  }

  return { ...deadline, owner, configLabel, deadlineMs: deadline.wallDeadlineMs };
}

export function assertNotExpired(deps: AppDeps, deadline: SyncDeadline): void {
  if (remainingBudgetMs(deps, deadline) <= 0) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
}

export async function assertLeaseHeldInDb(
  db: Pick<Db, "select">,
  deps: AppDeps,
  workspaceId: string,
  lease: SyncLease,
  options?: { lockRow?: boolean },
): Promise<void> {
  assertNotExpired(deps, lease);
  const now = deps.now();
  const baseQuery = db
    .select({
      id: connections.id,
      label: connections.label,
      accountDisplayName: connections.accountDisplayName,
      revokedAt: connections.revokedAt,
      vettedAt: connections.vettedAt,
    })
    .from(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
      ),
    );
  const [row] = await (options?.lockRow ? baseQuery.for("share") : baseQuery);
  if (
    !row ||
    row.label !== lease.configLabel ||
    row.accountDisplayName !== lease.owner ||
    row.revokedAt !== null ||
    row.vettedAt === null ||
    row.vettedAt <= now
  ) {
    throw new HttpError(
      409,
      "wiki.git.lease_lost",
      "Wiki Git sync lease expired or configuration changed mid-sync",
    );
  }
}

export async function assertLeaseHeld(deps: AppDeps, workspaceId: string, lease: SyncLease): Promise<void> {
  return assertLeaseHeldInDb(deps.db, deps, workspaceId, lease);
}

export async function finalizeSyncRow(
  deps: AppDeps,
  workspaceId: string,
  lease: SyncLease,
  remoteUrl: string,
  secret: StoredWikiGitSecret,
): Promise<boolean> {
  const now = deps.now();
  if (remainingBudgetMs(deps, lease) <= 0) return false;
  const sealed = gitSealer(deps).seal(JSON.stringify(secret));
  const updated = await deps.db
    .update(connections)
    .set({
      secret: sealed,
      serverUrl: remoteUrl,
      updatedAt: now,
    })
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        eq(connections.label, lease.configLabel),
        eq(connections.accountDisplayName, lease.owner),
        isNull(connections.revokedAt),
        gt(connections.vettedAt, now),
      ),
    )
    .returning({ id: connections.id });
  return updated.length > 0;
}

export async function releaseSyncLock(deps: AppDeps, workspaceId: string, lease: SyncLease): Promise<void> {
  clearTimeout(lease.timer);
  if (activeWorkspaceSyncs.get(workspaceId)?.owner === lease.owner) {
    activeWorkspaceSyncs.delete(workspaceId);
  }
  await deps.db
    .update(connections)
    .set({ vettedAt: null, accountDisplayName: null })
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        eq(connections.accountDisplayName, lease.owner),
      ),
    )
    .catch((err) => log.warn("wiki.git_lock_release_failed", { workspaceId, err }));
}
