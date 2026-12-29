import type { WikiGitConflict } from "@vanr/contract";
import type { PropDef } from "@vanr/core/props";
import { formatFrontmatter, splitFrontmatter, vaultMeta } from "@vanr/core/wiki/frontmatter";
import { merge3 } from "@vanr/core/wiki/merge";
import { schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../../context";
import { HttpError } from "../../http";
import { MAX_BODY, propSchemaOf, TITLE_BREAKS_LINK, type WikiRow } from "../wiki";
import {
  fileSafe,
  normalizeEol,
  type ParsedRemoteNote,
  packText,
  pageKey,
  parseRemoteNoteSafe,
  type RejectedTreeEntry,
  renderPageMarkdown,
  repoFullPath,
  type StagedRemoteDelete,
  type StagedRemoteWrite,
  samePageSemantics,
  sha256Hex,
  titleFromRelPath,
  unpackText,
  VANR_ID_KEY,
} from "./tree";
import type { ManifestEntry, StoredWikiGitSecret, WikiGitLimits } from "./types";
import { redactConflict, validateCanonicalGitPath } from "./validation";

const { knowledgePages } = schema;
const enc = new TextEncoder();

export type SyncDirection = "both" | "pull" | "push";

export interface SyncRecorder {
  conflicts: WikiGitConflict[];
  conflictPageIds: Record<string, string>;
  recordConflict: (conflict: WikiGitConflict, pageId?: string) => void;
}

export interface PlannedCreate {
  path: string;
  note: ParsedRemoteNote;
  content: string;
}

export interface PlannedUpdate {
  path: string;
  row: WikiRow;
  note: ParsedRemoteNote;
  finalContent: string;
  alsoPush: boolean;
  prevManifestEntry: ManifestEntry | undefined;
}

export interface PlannedTrash {
  path: string;
  row: WikiRow;
  prevManifestEntry: ManifestEntry | undefined;
}

export interface SyncPlan {
  defs: PropDef[];
  schemaNowDefs: PropDef[];
  schemaNowVersion: number;
  nextManifest: Record<string, ManifestEntry>;
  stagedWrites: StagedRemoteWrite[];
  stagedDeletes: StagedRemoteDelete[];
  pagesToCreate: PlannedCreate[];
  pagesToUpdate: PlannedUpdate[];
  pagesToTrash: PlannedTrash[];
  skippedRestricted: number;
}

export function createSyncRecorder(
  secrets: ReadonlyArray<string | null | undefined>,
  limits: WikiGitLimits,
): SyncRecorder {
  const conflicts: WikiGitConflict[] = [];
  const conflictPageIds: Record<string, string> = {};
  const recordConflict = (conflict: WikiGitConflict, pageId?: string) => {
    if (conflicts.length < limits.maxConflicts) {
      const index = conflicts.length;
      conflicts.push(redactConflict(conflict, secrets, limits.maxConflictContentChars));
      if (pageId) conflictPageIds[`idx:${index}`] = pageId;
    }
  };
  return { conflicts, conflictPageIds, recordConflict };
}

export async function planSync(input: {
  deps: AppDeps;
  workspaceId: string;
  secretState: StoredWikiGitSecret;
  remoteFiles: Map<string, string>;
  rejectedEntries: RejectedTreeEntry[];
  limits: WikiGitLimits;
  direction: SyncDirection;
  recorder: SyncRecorder;
}): Promise<SyncPlan> {
  const { deps, workspaceId, secretState, remoteFiles, rejectedEntries, limits, direction, recorder } = input;
  const { recordConflict } = recorder;
  const allLivePages = await deps.db
    .select()
    .from(knowledgePages)
    .where(and(eq(knowledgePages.workspaceId, workspaceId), isNull(knowledgePages.deletedAt)));

  const eligiblePages: WikiRow[] = [];
  const eligibleById = new Map<string, WikiRow>();
  const restrictedPageIds = new Set<string>();
  const restrictedKeys = new Set<string>();
  for (const row of allLivePages) {
    if (row.access !== null) {
      restrictedPageIds.add(row.id);
      restrictedKeys.add(pageKey(row.folder, row.title));
    } else {
      eligiblePages.push(row);
      eligibleById.set(row.id, row);
    }
  }
  const skippedRestricted = restrictedPageIds.size;

  const schemaNow = await propSchemaOf(deps.db, workspaceId);
  let defs: PropDef[] = schemaNow.defs;

  const manifestByPageId = new Map<string, { path: string; entry: ManifestEntry }>();
  for (const [path, entry] of Object.entries(secretState.manifest)) {
    manifestByPageId.set(entry.pageId, { path, entry });
  }

  const localByPath = new Map<string, { page: WikiRow; content: string }>();
  const localPathByPageId = new Map<string, string>();
  const usedPaths = new Set<string>();
  const sortedEligible = [...eligiblePages].sort((a, b) =>
    a.folder !== b.folder ? a.folder.localeCompare(b.folder) : a.title.localeCompare(b.title),
  );

  const assignLocalPath = (p: WikiRow, relPath: string): boolean => {
    const canonical = validateCanonicalGitPath(relPath, limits);
    if (!canonical) return false;
    if (localByPath.size >= limits.maxFiles) {
      throw new HttpError(413, "wiki.git.too_many_files", "Workspace has too many wiki pages to sync", {
        max: limits.maxFiles,
      });
    }
    usedPaths.add(canonical.toLowerCase());
    localByPath.set(canonical, { page: p, content: renderPageMarkdown(p, defs) });
    localPathByPageId.set(p.id, canonical);
    return true;
  };

  const unassigned: WikiRow[] = [];
  for (const p of sortedEligible) {
    const tracked = manifestByPageId.get(p.id);
    if (
      tracked &&
      titleFromRelPath(tracked.path).folder === p.folder &&
      !usedPaths.has(tracked.path.toLowerCase())
    ) {
      if (assignLocalPath(p, tracked.path)) continue;
    }
    unassigned.push(p);
  }

  for (const p of unassigned) {
    const folderPart = p.folder ? `${p.folder.split("/").map(fileSafe).join("/")}/` : "";
    let rel = `${folderPart}${fileSafe(p.title)}.md`;
    for (let n = 2; usedPaths.has(rel.toLowerCase()); n++) {
      rel = `${folderPart}${fileSafe(p.title)} (${n}).md`;
    }
    assignLocalPath(p, rel);
  }

  const rejectedByLower = new Map<string, RejectedTreeEntry>();
  const rejectedDirPrefixes: { prefix: string; entry: RejectedTreeEntry }[] = [];
  let rootRejection: RejectedTreeEntry | null = null;
  for (const rej of rejectedEntries) {
    const normRej = rej.path.replace(/^\/+|\/+$/g, "").toLowerCase();
    if (normRej === "") {
      rootRejection ??= rej;
      continue;
    }
    if (!rejectedByLower.has(normRej)) rejectedByLower.set(normRej, rej);
    rejectedDirPrefixes.push({ prefix: `${normRej}/`, entry: rej });
  }
  const matchingRejectionFor = (relPath: string): RejectedTreeEntry | null => {
    if (rootRejection) return rootRejection;
    const lower = relPath.toLowerCase();
    const exact = rejectedByLower.get(lower);
    if (exact) return exact;
    for (const { prefix, entry } of rejectedDirPrefixes) {
      if (lower.startsWith(prefix)) {
        return entry;
      }
    }
    return null;
  };

  const eligibleByKey = new Map<string, WikiRow>(eligiblePages.map((p) => [pageKey(p.folder, p.title), p]));
  const preHandledPaths = new Set<string>();
  const nextManifest: Record<string, ManifestEntry> = {};

  for (const [relPath, remoteContent] of [...remoteFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (secretState.manifest[relPath]) continue;
    if (localByPath.has(relPath)) continue;

    const parsedOutcome = parseRemoteNoteSafe(relPath, remoteContent, defs);
    if (!parsedOutcome.ok) {
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict({
        path: relPath,
        kind: "frontmatter_error",
        slug: null,
        title: baseTitle,
        localContent: null,
        remoteContent,
        detail: parsedOutcome.detail,
      });
      preHandledPaths.add(relPath);
      continue;
    }

    const parsed = parsedOutcome.note;
    if (
      (parsed.vanrId && restrictedPageIds.has(parsed.vanrId)) ||
      restrictedKeys.has(pageKey(parsed.folder, parsed.title))
    ) {
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict({
        path: relPath,
        kind: "restricted_collision",
        slug: null,
        title: baseTitle,
        localContent: null,
        remoteContent: null,
      });
      preHandledPaths.add(relPath);
      continue;
    }

    const matchedPage =
      (parsed.vanrId ? eligibleById.get(parsed.vanrId) : undefined) ??
      eligibleByKey.get(pageKey(parsed.folder, parsed.title));

    if (matchedPage) {
      const existingLocalPath = localPathByPageId.get(matchedPage.id);
      if (existingLocalPath && existingLocalPath !== relPath) {
        if (samePageSemantics(matchedPage, parsed, defs)) {
          const moved = localByPath.get(existingLocalPath);
          if (moved) {
            localByPath.delete(existingLocalPath);
            localByPath.set(relPath, moved);
            localPathByPageId.set(matchedPage.id, relPath);
            const lSha = sha256Hex(moved.content);
            const rSha = sha256Hex(remoteContent);
            nextManifest[relPath] = {
              pageId: matchedPage.id,
              slug: matchedPage.slug,
              sha256: rSha,
              localSha256: lSha,
              remoteSha256: rSha,
              contentDeflated: packText(remoteContent),
            };
            preHandledPaths.add(relPath);
            preHandledPaths.add(existingLocalPath);
          }
        } else {
          const localEntry = localByPath.get(existingLocalPath);
          recordConflict(
            {
              path: relPath,
              kind: "content",
              slug: matchedPage.slug,
              title: matchedPage.title,
              localContent: localEntry?.content ?? renderPageMarkdown(matchedPage, defs),
              remoteContent,
              detail: `Existing workspace page "${matchedPage.title}" differs from remote "${relPath}" with no common sync base`,
            },
            matchedPage.id,
          );
          preHandledPaths.add(relPath);
          preHandledPaths.add(existingLocalPath);
          const prevManifest = secretState.manifest[existingLocalPath];
          if (prevManifest) nextManifest[existingLocalPath] = prevManifest;
        }
      }
    }
  }

  const remoteByLower = new Map<string, string>();
  for (const rp of remoteFiles.keys()) {
    if (!preHandledPaths.has(rp)) remoteByLower.set(rp.toLowerCase(), rp);
  }
  for (const [lp, localEntry] of localByPath.entries()) {
    if (preHandledPaths.has(lp)) continue;
    const matchingRemote = remoteByLower.get(lp.toLowerCase());
    if (matchingRemote && matchingRemote !== lp) {
      recordConflict(
        {
          path: lp,
          kind: "path_unsupported",
          slug: localEntry.page.slug,
          title: localEntry.page.title,
          localContent: localEntry.content,
          remoteContent: remoteFiles.get(matchingRemote) ?? null,
          detail: `Case-colliding local and remote paths ("${lp}" vs "${matchingRemote}")`,
        },
        localEntry.page.id,
      );
      preHandledPaths.add(lp);
      preHandledPaths.add(matchingRemote);
      const prevLocal = secretState.manifest[lp];
      if (prevLocal) nextManifest[lp] = prevLocal;
      const prevRemote = secretState.manifest[matchingRemote];
      if (prevRemote) nextManifest[matchingRemote] = prevRemote;
    }
  }

  const allPaths = new Set<string>([
    ...Object.keys(secretState.manifest),
    ...localByPath.keys(),
    ...remoteFiles.keys(),
  ]);

  const stagedWrites: StagedRemoteWrite[] = [];
  const stagedDeletes: StagedRemoteDelete[] = [];
  const pagesToCreate: PlannedCreate[] = [];
  const pagesToUpdate: PlannedUpdate[] = [];
  const pagesToTrash: PlannedTrash[] = [];

  const checkRestrictedCollision = (relPath: string, content: string): boolean => {
    const { folder, baseTitle } = titleFromRelPath(relPath);
    const fm = splitFrontmatter(content);
    const meta = vaultMeta(fm.data);
    for (const [k, v] of Object.entries(meta.rest)) {
      if (k.toLowerCase() === VANR_ID_KEY && typeof v === "string" && restrictedPageIds.has(v.trim())) {
        return true;
      }
    }
    const noteTitle = (meta.title ?? baseTitle)
      .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
      .trim()
      .slice(0, 200);
    return restrictedKeys.has(pageKey(folder, noteTitle));
  };

  const surfacedRejected = new Set<string>();

  for (const relPath of [...allPaths].sort()) {
    if (preHandledPaths.has(relPath)) continue;

    const baseEntry = secretState.manifest[relPath];
    const baseContent = baseEntry ? normalizeEol(unpackText(baseEntry.contentDeflated)) : undefined;
    const local = localByPath.get(relPath);
    const remote = remoteFiles.get(relPath);

    const rej = matchingRejectionFor(relPath);
    if (rej) {
      surfacedRejected.add(rej.path.toLowerCase());
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict(
        {
          path: relPath,
          kind: "path_unsupported",
          slug: local?.page.slug ?? null,
          title: local?.page.title ?? baseTitle,
          localContent: local?.content ?? null,
          remoteContent: null,
          detail: rej.reason,
        },
        local?.page.id,
      );
      if (baseEntry) nextManifest[relPath] = baseEntry;
      continue;
    }

    if (baseEntry && restrictedPageIds.has(baseEntry.pageId)) {
      if (remote !== undefined && remote !== baseContent) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
      }
      nextManifest[relPath] = baseEntry;
      continue;
    }

    const localContent = local?.content;
    const localChanged = baseEntry
      ? localContent === undefined || sha256Hex(localContent) !== baseEntry.localSha256
      : localContent !== undefined;
    const remoteChanged = baseEntry
      ? remote === undefined || sha256Hex(remote) !== baseEntry.remoteSha256
      : remote !== undefined;

    if (
      (localContent !== undefined && remote !== undefined && localContent === remote) ||
      (!localChanged && !remoteChanged && local !== undefined && remote !== undefined)
    ) {
      if (local && remote !== undefined) {
        const lSha = sha256Hex(local.content);
        const rSha = sha256Hex(remote);
        nextManifest[relPath] = {
          pageId: local.page.id,
          slug: local.page.slug,
          sha256: rSha,
          localSha256: lSha,
          remoteSha256: rSha,
          contentDeflated: packText(remote),
        };
      }
      continue;
    }

    if (localContent === undefined && remote === undefined) {
      continue;
    }

    if (localChanged && !remoteChanged) {
      if (direction === "pull") {
        if (baseEntry) nextManifest[relPath] = baseEntry;
        continue;
      }
      const full = repoFullPath(secretState.baseDir, relPath);
      if (localContent !== undefined && local) {
        const sha = sha256Hex(localContent);
        const nextEntry: ManifestEntry = {
          pageId: local.page.id,
          slug: local.page.slug,
          sha256: sha,
          localSha256: sha,
          remoteSha256: sha,
          contentDeflated: packText(localContent),
        };
        stagedWrites.push({
          pageId: local.page.id,
          plannedVersion: local.page.version,
          relPath,
          fullPath: full,
          bytes: enc.encode(localContent),
          prevManifestEntry: baseEntry,
          nextManifestEntry: nextEntry,
        });
        nextManifest[relPath] = nextEntry;
      } else if (baseEntry) {
        const movedTo = localPathByPageId.get(baseEntry.pageId);
        stagedDeletes.push({
          pageId: baseEntry.pageId,
          relPath,
          fullPath: full,
          prevManifestEntry: baseEntry,
          ...(movedTo && movedTo !== relPath ? { movedToPath: movedTo } : {}),
        });
      }
      continue;
    }

    if (!localChanged && remoteChanged) {
      if (direction === "push") {
        if (baseEntry) nextManifest[relPath] = baseEntry;
        continue;
      }
      if (remote !== undefined) {
        if (checkRestrictedCollision(relPath, remote)) {
          const { baseTitle } = titleFromRelPath(relPath);
          recordConflict({
            path: relPath,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
          if (baseEntry) nextManifest[relPath] = baseEntry;
          continue;
        }
        const parsedOutcome = parseRemoteNoteSafe(relPath, remote, defs);
        if (!parsedOutcome.ok) {
          const { baseTitle } = titleFromRelPath(relPath);
          recordConflict(
            {
              path: relPath,
              kind: "frontmatter_error",
              slug: local?.page.slug ?? null,
              title: local?.page.title ?? baseTitle,
              localContent: local?.content ?? null,
              remoteContent: remote,
              detail: parsedOutcome.detail,
            },
            local?.page.id,
          );
          if (baseEntry) nextManifest[relPath] = baseEntry;
          continue;
        }
        const parsed = parsedOutcome.note;
        defs = parsed.nextDefs;
        if (local?.page) {
          pagesToUpdate.push({
            path: relPath,
            row: local.page,
            note: parsed,
            finalContent: remote,
            alsoPush: false,
            prevManifestEntry: baseEntry,
          });
        } else {
          pagesToCreate.push({ path: relPath, note: parsed, content: remote });
        }
      } else if (local) {
        pagesToTrash.push({ path: relPath, row: local.page, prevManifestEntry: baseEntry });
      }
      continue;
    }

    if (baseEntry) nextManifest[relPath] = baseEntry;

    if (localContent === undefined || remote === undefined) {
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict(
        {
          path: relPath,
          kind: "delete_modify",
          slug: local?.page.slug ?? null,
          title: local?.page.title ?? baseTitle,
          localContent: localContent ?? null,
          remoteContent: remote ?? null,
        },
        local?.page.id,
      );
      continue;
    }

    if (checkRestrictedCollision(relPath, remote)) {
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict({
        path: relPath,
        kind: "restricted_collision",
        slug: null,
        title: baseTitle,
        localContent: null,
        remoteContent: null,
      });
      continue;
    }

    if (baseContent === undefined && local) {
      const parsedOutcome = parseRemoteNoteSafe(relPath, remote, defs);
      if (!parsedOutcome.ok) {
        recordConflict(
          {
            path: relPath,
            kind: "frontmatter_error",
            slug: local.page.slug,
            title: local.page.title,
            localContent,
            remoteContent: remote,
            detail: parsedOutcome.detail,
          },
          local.page.id,
        );
        continue;
      }
      if (samePageSemantics(local.page, parsedOutcome.note, defs)) {
        const lSha = sha256Hex(local.content);
        const rSha = sha256Hex(remote);
        nextManifest[relPath] = {
          pageId: local.page.id,
          slug: local.page.slug,
          sha256: rSha,
          localSha256: lSha,
          remoteSha256: rSha,
          contentDeflated: packText(remote),
        };
        continue;
      }
    }

    let mergedSuccessfully = false;
    if (baseContent !== undefined && local) {
      const baseFm = splitFrontmatter(baseContent);
      const localFm = splitFrontmatter(localContent);
      const remoteFm = splitFrontmatter(remote);
      if (remoteFm.error !== null) {
        recordConflict(
          {
            path: relPath,
            kind: "frontmatter_error",
            slug: local.page.slug,
            title: local.page.title,
            localContent,
            remoteContent: remote,
            detail: `Frontmatter YAML parse error (${remoteFm.error}) in "${relPath}"`,
          },
          local.page.id,
        );
        continue;
      }
      const stripId = (obj: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(obj).filter(([k]) => k.toLowerCase() !== VANR_ID_KEY));
      const baseMetaJson = JSON.stringify(stripId(baseFm.data));
      const localMetaJson = JSON.stringify(stripId(localFm.data));
      const remoteMetaJson = JSON.stringify(stripId(remoteFm.data));
      const metaCompatible =
        localMetaJson === remoteMetaJson || localMetaJson === baseMetaJson || remoteMetaJson === baseMetaJson;
      if (metaCompatible) {
        const merged = merge3(baseFm.body, localFm.body, remoteFm.body);
        if (merged.ok && merged.text.length <= MAX_BODY) {
          const winningMeta = {
            [VANR_ID_KEY]: local.page.id,
            ...(remoteMetaJson !== baseMetaJson ? stripId(remoteFm.data) : stripId(localFm.data)),
          };
          const head =
            formatFrontmatter(winningMeta) ||
            (splitFrontmatter(merged.text).body !== merged.text ? "---\n---\n" : "");
          const mergedFull = `${head}${merged.text}`;
          const parsedOutcome = parseRemoteNoteSafe(relPath, mergedFull, defs);
          if (!parsedOutcome.ok) {
            recordConflict(
              {
                path: relPath,
                kind: "frontmatter_error",
                slug: local.page.slug,
                title: local.page.title,
                localContent,
                remoteContent: remote,
                detail: parsedOutcome.detail,
              },
              local.page.id,
            );
            continue;
          }
          defs = parsedOutcome.note.nextDefs;
          pagesToUpdate.push({
            path: relPath,
            row: local.page,
            note: parsedOutcome.note,
            finalContent: mergedFull,
            alsoPush: direction !== "pull",
            prevManifestEntry: baseEntry,
          });
          mergedSuccessfully = true;
        }
      }
    }

    if (!mergedSuccessfully) {
      const { baseTitle } = titleFromRelPath(relPath);
      recordConflict(
        {
          path: relPath,
          kind: "content",
          slug: local?.page.slug ?? null,
          title: local?.page.title ?? baseTitle,
          localContent,
          remoteContent: remote,
        },
        local?.page.id,
      );
    }
  }

  for (const rej of rejectedEntries) {
    if (rej.isHidden || surfacedRejected.has(rej.path.toLowerCase())) continue;
    surfacedRejected.add(rej.path.toLowerCase());
    const { baseTitle } = titleFromRelPath(rej.path);
    recordConflict({
      path: rej.path,
      kind: "path_unsupported",
      slug: null,
      title: baseTitle,
      localContent: null,
      remoteContent: null,
      detail: rej.reason,
    });
  }

  return {
    defs,
    schemaNowDefs: schemaNow.defs,
    schemaNowVersion: schemaNow.version,
    nextManifest,
    stagedWrites,
    stagedDeletes,
    pagesToCreate,
    pagesToUpdate,
    pagesToTrash,
    skippedRestricted,
  };
}
