import type { WikiGitSyncInput } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import type { HttpClient } from "isomorphic-git";
import git from "isomorphic-git";
import type { AppDeps, WorkspaceMember } from "../../context";
import { HttpError } from "../../http";
import { assertLeaseHeld, type SyncLease } from "./lease";
import type { SyncDirection, SyncRecorder } from "./sync-plan";
import { buildUpdatedTree, type StagedRemoteDelete, type StagedRemoteWrite, titleFromRelPath } from "./tree";
import type { ManifestEntry, StoredWikiGitSecret, WikiGitTestOverrides } from "./types";
import { redactGitText } from "./validation";
import type { createMemoryGitFs } from "./vfs";

const { knowledgePages } = schema;

export async function pushRemoteChanges(input: {
  deps: AppDeps;
  me: WorkspaceMember;
  input: WikiGitSyncInput;
  overrides: WikiGitTestOverrides | undefined;
  lease: SyncLease;
  fs: ReturnType<typeof createMemoryGitFs>;
  dir: string;
  http: HttpClient;
  remoteUrl: string;
  secretState: StoredWikiGitSecret;
  remoteHeadOid: string | null;
  remoteTreeOid: string | null;
  direction: SyncDirection;
  stagedWrites: StagedRemoteWrite[];
  stagedDeletes: StagedRemoteDelete[];
  nextManifest: Record<string, ManifestEntry>;
  recorder: SyncRecorder;
  skippedRestricted: number;
  secretsForRedaction: string[];
}): Promise<{ pushedCount: number; finalCommitSha: string | null; skippedRestricted: number }> {
  const {
    deps,
    me,
    input: syncInput,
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
    stagedWrites,
    stagedDeletes,
    nextManifest,
    recorder,
    secretsForRedaction,
  } = input;
  const { recordConflict } = recorder;
  let skipped = input.skippedRestricted;
  const refName = `refs/heads/${secretState.branch}`;
  const onAuth = () =>
    secretState.token
      ? { username: secretState.username || "x-access-token", password: secretState.token }
      : undefined;
  if ((stagedWrites.length > 0 || stagedDeletes.length > 0) && overrides?.onBeforePush) {
    await overrides.onBeforePush();
  }

  const repoWrites = new Map<string, Uint8Array>();
  const repoDeletes = new Set<string>();
  const acceptedWrites: StagedRemoteWrite[] = [];
  const acceptedDeletes: StagedRemoteDelete[] = [];
  const acceptedWriteByPageId = new Map<string, StagedRemoteWrite>();

  if (direction !== "pull" && (stagedWrites.length > 0 || stagedDeletes.length > 0)) {
    await assertLeaseHeld(deps, me.workspaceId, lease);

    const stagedIds = [
      ...new Set([...stagedWrites.map((w) => w.pageId), ...stagedDeletes.map((d) => d.pageId)]),
    ];
    const freshRows =
      stagedIds.length > 0
        ? await deps.db
            .select({
              id: knowledgePages.id,
              slug: knowledgePages.slug,
              title: knowledgePages.title,
              version: knowledgePages.version,
              access: knowledgePages.access,
              deletedAt: knowledgePages.deletedAt,
            })
            .from(knowledgePages)
            .where(and(eq(knowledgePages.workspaceId, me.workspaceId), inArray(knowledgePages.id, stagedIds)))
        : [];
    const freshById = new Map(freshRows.map((r) => [r.id, r]));

    for (const write of stagedWrites) {
      const current = freshById.get(write.pageId);
      if (!current || current.deletedAt !== null) {
        if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
        else delete nextManifest[write.relPath];
        const { baseTitle } = titleFromRelPath(write.relPath);
        recordConflict({
          path: write.relPath,
          kind: "delete_modify",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
          detail: "Page was deleted concurrently before Git push",
        });
        continue;
      }
      if (current.access !== null) {
        skipped++;
        if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
        else delete nextManifest[write.relPath];
        const { baseTitle } = titleFromRelPath(write.relPath);
        recordConflict({
          path: write.relPath,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
        continue;
      }
      if (current.version !== write.plannedVersion) {
        if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
        else delete nextManifest[write.relPath];
        recordConflict(
          {
            path: write.relPath,
            kind: "content",
            slug: current.slug,
            title: current.title,
            localContent: null,
            remoteContent: null,
            detail: "Page changed concurrently before Git push; re-run sync to push the latest version",
          },
          current.id,
        );
        continue;
      }
      repoWrites.set(write.fullPath, write.bytes);
      acceptedWrites.push(write);
      acceptedWriteByPageId.set(write.pageId, write);
      nextManifest[write.relPath] = write.nextManifestEntry;
    }

    for (const del of stagedDeletes) {
      const current = freshById.get(del.pageId);
      if (del.movedToPath) {
        const movedWrite = acceptedWriteByPageId.get(del.pageId);
        if (
          !movedWrite ||
          movedWrite.relPath !== del.movedToPath ||
          !current ||
          current.deletedAt !== null ||
          current.access !== null
        ) {
          if (current?.access !== null) skipped++;
          nextManifest[del.relPath] = del.prevManifestEntry;
          continue;
        }
        repoDeletes.add(del.fullPath);
        acceptedDeletes.push(del);
        continue;
      }
      if (current && current.deletedAt === null) {
        if (current.access !== null) skipped++;
        nextManifest[del.relPath] = del.prevManifestEntry;
        continue;
      }
      repoDeletes.add(del.fullPath);
      acceptedDeletes.push(del);
    }
  }

  let pushedCount = 0;
  let finalCommitSha = remoteHeadOid;

  if (direction !== "pull" && (repoWrites.size > 0 || repoDeletes.size > 0)) {
    await assertLeaseHeld(deps, me.workspaceId, lease);
    const nextTreeOid = await buildUpdatedTree(fs, dir, remoteTreeOid, repoWrites, repoDeletes);
    const treeOid = nextTreeOid ?? (await git.writeTree({ fs, dir, tree: [] }));
    if (treeOid !== remoteTreeOid) {
      const tsSec = Math.floor(deps.now().getTime() / 1000);
      const commitMessage = (syncInput.message?.trim() || "Wiki sync from Vanr").slice(0, 200);
      const newCommitOid = await git.writeCommit({
        fs,
        dir,
        commit: {
          message: `${commitMessage}\n`,
          tree: treeOid,
          parent: remoteHeadOid ? [remoteHeadOid] : [],
          author: {
            name: me.handle || "Vanr Admin",
            email: `${me.handle || "vanr"}@vanr.local`,
            timestamp: tsSec,
            timezoneOffset: 0,
          },
          committer: {
            name: "Vanr Wiki Sync",
            email: "wiki-sync@vanr.local",
            timestamp: tsSec,
            timezoneOffset: 0,
          },
        },
      });
      await git.writeRef({ fs, dir, ref: refName, value: newCommitOid, force: true });

      if (overrides?.onBeforeGitUpload) {
        await overrides.onBeforeGitUpload();
      }
      await assertLeaseHeld(deps, me.workspaceId, lease);
      const uploadCheckIds = [
        ...new Set([...acceptedWrites.map((w) => w.pageId), ...acceptedDeletes.map((d) => d.pageId)]),
      ];
      const uploadFreshRows =
        uploadCheckIds.length > 0
          ? await deps.db
              .select({
                id: knowledgePages.id,
                slug: knowledgePages.slug,
                title: knowledgePages.title,
                version: knowledgePages.version,
                access: knowledgePages.access,
                deletedAt: knowledgePages.deletedAt,
              })
              .from(knowledgePages)
              .where(
                and(
                  eq(knowledgePages.workspaceId, me.workspaceId),
                  inArray(knowledgePages.id, uploadCheckIds),
                ),
              )
          : [];
      const uploadFreshById = new Map(uploadFreshRows.map((r) => [r.id, r]));
      let uploadAborted = false;

      for (const write of acceptedWrites) {
        const current = uploadFreshById.get(write.pageId);
        if (!current || current.deletedAt !== null) {
          uploadAborted = true;
          const { baseTitle } = titleFromRelPath(write.relPath);
          recordConflict({
            path: write.relPath,
            kind: "delete_modify",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
            detail: "Page was deleted concurrently right before Git upload",
          });
        } else if (current.access !== null) {
          uploadAborted = true;
          skipped++;
          const { baseTitle } = titleFromRelPath(write.relPath);
          recordConflict({
            path: write.relPath,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
        } else if (current.version !== write.plannedVersion) {
          uploadAborted = true;
          recordConflict(
            {
              path: write.relPath,
              kind: "content",
              slug: current.slug,
              title: current.title,
              localContent: null,
              remoteContent: null,
              detail:
                "Page changed concurrently right before Git upload; re-run sync to push the latest version",
            },
            current.id,
          );
        }
      }
      for (const del of acceptedDeletes) {
        const current = uploadFreshById.get(del.pageId);
        if (del.movedToPath) {
          if (!current || current.deletedAt !== null || current.access !== null) {
            uploadAborted = true;
          }
        } else if (current && current.deletedAt === null) {
          uploadAborted = true;
          if (current.access !== null) skipped++;
        }
      }

      if (uploadAborted) {
        for (const write of acceptedWrites) {
          if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
          else delete nextManifest[write.relPath];
        }
        for (const del of acceptedDeletes) {
          nextManifest[del.relPath] = del.prevManifestEntry;
        }
      } else {
        const pushResult = await git.push({
          fs,
          http,
          dir,
          url: remoteUrl,
          ref: secretState.branch,
          remoteRef: refName,
          onAuth,
        });
        if (!pushResult.ok) {
          throw new HttpError(
            409,
            "wiki.git.push_rejected",
            redactGitText(pushResult.error ?? "Remote rejected push", secretsForRedaction),
          );
        }
        finalCommitSha = newCommitOid;
        pushedCount = repoWrites.size + repoDeletes.size;
      }
    }
  }
  return { pushedCount, finalCommitSha, skippedRestricted: skipped };
}
