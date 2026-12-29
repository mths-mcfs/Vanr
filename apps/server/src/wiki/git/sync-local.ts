import type { ActorRef } from "@vanr/contract";
import type { PropDef } from "@vanr/core/props";
import type { Db } from "@vanr/engine/db";
import type { AppDeps, WorkspaceMember } from "../../context";
import { HttpError } from "../../http";
import { createPages, type NewPage, savePage, savePropSchema, trashPage, type WikiRow } from "../wiki";
import { assertLeaseHeld, assertLeaseHeldInDb, type SyncLease } from "./lease";
import type { SyncPlan, SyncRecorder } from "./sync-plan";
import type { StagedRemoteWrite } from "./tree";
import { packText, renderPageMarkdown, repoFullPath, sha256Hex, titleFromRelPath } from "./tree";
import type { ManifestEntry, StoredWikiGitSecret, WikiGitTestOverrides } from "./types";

const enc = new TextEncoder();

export async function applyLocalChanges(input: {
  deps: AppDeps;
  me: WorkspaceMember;
  overrides: WikiGitTestOverrides | undefined;
  lease: SyncLease;
  actor: ActorRef;
  secretState: StoredWikiGitSecret;
  defs: PropDef[];
  plan: SyncPlan;
  stagedWrites: StagedRemoteWrite[];
  nextManifest: Record<string, ManifestEntry>;
  recorder: SyncRecorder;
}): Promise<{
  createdCount: number;
  updatedCount: number;
  deletedCount: number;
  skippedRestricted: number;
}> {
  const { deps, me, overrides, lease, actor, secretState, defs, plan, stagedWrites, nextManifest, recorder } =
    input;
  const { pagesToCreate, pagesToUpdate, pagesToTrash } = plan;
  const { schemaNowDefs, schemaNowVersion } = plan;
  const { recordConflict } = recorder;
  const fenceWriteTx = async (tx: Pick<Db, "select" | "update">) => {
    if (overrides?.onBeforeCommitWrite) {
      await overrides.onBeforeCommitWrite(tx);
    }
    await assertLeaseHeldInDb(tx, deps, me.workspaceId, lease, { lockRow: true });
  };

  const schemaChanged = JSON.stringify(defs) !== JSON.stringify(schemaNowDefs);
  let createdCount = 0;
  let updatedCount = 0;
  let deletedCount = 0;
  let skipped = plan.skippedRestricted;

  if (pagesToCreate.length > 0) {
    const inputs: NewPage[] = pagesToCreate.map(({ note }) => ({
      workspaceId: me.workspaceId,
      title: note.title,
      folder: note.folder,
      body: note.body,
      tags: note.tags,
      aliases: note.aliases,
      props: note.props,
      author: actor,
      note: "git sync",
    }));
    const createdRows = await createPages(
      deps,
      me.workspaceId,
      actor,
      inputs,
      schemaChanged ? { defs, version: schemaNowVersion } : undefined,
      fenceWriteTx,
    );
    createdCount = createdRows.length;
    for (let i = 0; i < createdRows.length; i++) {
      const row = createdRows[i];
      const plan = pagesToCreate[i];
      if (!row || !plan) continue;
      const canonical = renderPageMarkdown(row, defs);
      const lSha = sha256Hex(canonical);
      const rSha = sha256Hex(plan.content);
      nextManifest[plan.path] = {
        pageId: row.id,
        slug: row.slug,
        sha256: rSha,
        localSha256: lSha,
        remoteSha256: rSha,
        contentDeflated: packText(plan.content),
      };
    }
  } else if (schemaChanged && pagesToUpdate.length > 0) {
    await savePropSchema(deps, me.workspaceId, defs, schemaNowVersion, actor, fenceWriteTx);
  }

  for (const item of pagesToUpdate) {
    await assertLeaseHeld(deps, me.workspaceId, lease);
    let saved: WikiRow;
    try {
      saved = await savePage(deps, {
        row: item.row,
        author: actor,
        canBypassLock: true,
        parentVersion: item.row.version,
        title: item.note.title,
        folder: item.note.folder,
        body: item.note.body,
        tags: item.note.tags,
        aliases: item.note.aliases,
        props: item.note.props,
        note: "git sync",
        inTx: async (tx, locked) => {
          await fenceWriteTx(tx);
          if (locked.access !== null) {
            throw new HttpError(
              409,
              "wiki.git.restricted_collision",
              "Restricted pages cannot be overwritten by Git sync",
            );
          }
        },
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === "wiki.git.restricted_collision") {
        skipped++;
        const { baseTitle } = titleFromRelPath(item.path);
        recordConflict({
          path: item.path,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
        if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
        continue;
      }
      if (err instanceof HttpError && err.code === "wiki.stale_draft") {
        recordConflict(
          {
            path: item.path,
            kind: "content",
            slug: item.row.slug,
            title: item.row.title,
            localContent: null,
            remoteContent: item.finalContent,
            detail: "Page was edited concurrently during Git sync",
          },
          item.row.id,
        );
        if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
        continue;
      }
      throw err;
    }
    updatedCount++;
    const rendered = renderPageMarkdown(saved, defs);
    const lSha = sha256Hex(rendered);
    if (item.alsoPush) {
      const full = repoFullPath(secretState.baseDir, item.path);
      const nextEntry: ManifestEntry = {
        pageId: saved.id,
        slug: saved.slug,
        sha256: lSha,
        localSha256: lSha,
        remoteSha256: lSha,
        contentDeflated: packText(rendered),
      };
      stagedWrites.push({
        pageId: saved.id,
        plannedVersion: saved.version,
        relPath: item.path,
        fullPath: full,
        bytes: enc.encode(rendered),
        prevManifestEntry: item.prevManifestEntry,
        nextManifestEntry: nextEntry,
      });
      nextManifest[item.path] = nextEntry;
    } else {
      const rSha = sha256Hex(item.finalContent);
      nextManifest[item.path] = {
        pageId: saved.id,
        slug: saved.slug,
        sha256: rSha,
        localSha256: lSha,
        remoteSha256: rSha,
        contentDeflated: packText(item.finalContent),
      };
    }
  }

  if (pagesToTrash.length > 0 && overrides?.onBeforeTrash) {
    await overrides.onBeforeTrash();
  }

  for (const item of pagesToTrash) {
    await assertLeaseHeld(deps, me.workspaceId, lease);
    try {
      await trashPage(deps, item.row, me, async (tx, locked) => {
        await fenceWriteTx(tx);
        if (locked.access !== null) {
          throw new HttpError(
            409,
            "wiki.git.restricted_collision",
            "Restricted pages cannot be trashed by Git sync",
          );
        }
        if (locked.version !== item.row.version) {
          throw new HttpError(
            409,
            "wiki.git.version_changed",
            "Page was edited concurrently before Git sync could trash it",
          );
        }
      });
      deletedCount++;
    } catch (err) {
      if (err instanceof HttpError && err.code === "wiki.git.restricted_collision") {
        skipped++;
        const { baseTitle } = titleFromRelPath(item.path);
        recordConflict({
          path: item.path,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
        if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
        continue;
      }
      if (err instanceof HttpError && err.code === "wiki.git.version_changed") {
        recordConflict(
          {
            path: item.path,
            kind: "delete_modify",
            slug: item.row.slug,
            title: item.row.title,
            localContent: null,
            remoteContent: null,
            detail: "Page was edited locally before remote deletion could be applied",
          },
          item.row.id,
        );
        if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
        continue;
      }
      if (err instanceof HttpError && err.status === 404) {
        continue;
      }
      throw err;
    }
  }
  return {
    createdCount,
    updatedCount,
    deletedCount,
    skippedRestricted: skipped,
  };
}
