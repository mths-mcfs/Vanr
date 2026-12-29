import { createHash } from "node:crypto";
import type { PropDef, Props } from "@vanr/core/props";
import { formatFrontmatter, splitFrontmatter, vaultMeta } from "@vanr/core/wiki/frontmatter";
import { bodyTags } from "@vanr/core/wiki/links";
import { frontmatterToProps, propsToFrontmatter } from "@vanr/core/wiki/props-vault";
import { deflateSync, inflateSync } from "fflate";
import git, { type TreeEntry } from "isomorphic-git";
import { HttpError } from "../http";
import { MAX_BODY, normalizeFolder, TITLE_BREAKS_LINK, type WikiRow } from "../wiki";
import { checkLinks } from "../wiki-links";
import type { ManifestEntry, WikiGitLimits } from "./types";
import { validateCanonicalGitPath } from "./validation";
import type { createMemoryGitFs } from "./vfs";

const enc = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export const packText = (text: string): string =>
  Buffer.from(deflateSync(enc.encode(text), { level: 6 })).toString("base64");

export const unpackText = (b64: string): string =>
  strictUtf8.decode(inflateSync(new Uint8Array(Buffer.from(b64, "base64"))));

export const VANR_ID_KEY = "vanr_id";

export const fileSafe = (s: string) =>
  [...s]
    .map((ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? "-" : ch))
    .join("")
    .replace(/^\.+/, "")
    .trim() || "page";

export const normalizeEol = (s: string) => s.replace(/\r\n?/g, "\n");
export const pageKey = (folder: string, title: string) => `${folder}\u0000${title.toLowerCase()}`;

export function renderPageMarkdown(page: WikiRow, defs: readonly PropDef[]): string {
  const data = {
    [VANR_ID_KEY]: page.id,
    ...(page.aliases.length ? { aliases: page.aliases } : {}),
    ...(page.tags.length ? { tags: page.tags } : {}),
    ...Object.fromEntries(
      Object.entries(propsToFrontmatter(defs, page.props)).filter(
        ([k]) => k.toLowerCase() !== "title" && k.toLowerCase() !== VANR_ID_KEY,
      ),
    ),
    title: page.title,
  };
  const body = normalizeEol(page.body);
  const head = formatFrontmatter(data) || (splitFrontmatter(body).body !== body ? "---\n---\n" : "");
  return `${head}${body}`;
}

export function repoFullPath(baseDir: string, relPath: string): string {
  return baseDir ? `${baseDir}/${relPath}` : relPath;
}

function stripBaseDir(baseDir: string, fullPath: string): string | null {
  if (!baseDir) return fullPath;
  const prefix = `${baseDir}/`;
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : null;
}

export function titleFromRelPath(relPath: string): { folder: string; baseTitle: string } {
  const parts = relPath.split("/").filter(Boolean);
  const leaf = parts.pop() ?? "page.md";
  return {
    folder: normalizeFolder(parts.join("/")),
    baseTitle: leaf.replace(/\.md$/i, "").trim(),
  };
}

export interface ParsedRemoteNote {
  vanrId: string | null;
  title: string;
  folder: string;
  body: string;
  tags: string[];
  aliases: string[];
  props: Props;
  nextDefs: PropDef[];
}

export type ParseNoteOutcome = { ok: true; note: ParsedRemoteNote } | { ok: false; detail: string };

export function parseRemoteNoteSafe(
  relPath: string,
  content: string,
  defs: readonly PropDef[],
): ParseNoteOutcome {
  const cleanText = normalizeEol(content).replace(/^\uFEFF/, "");
  if (cleanText.includes("\0")) {
    return { ok: false, detail: `Note at "${relPath}" contains a NUL character` };
  }
  const { folder, baseTitle } = titleFromRelPath(relPath);
  const fm = splitFrontmatter(cleanText);
  if (fm.error !== null) {
    return { ok: false, detail: `Frontmatter YAML parse error (${fm.error}) in "${relPath}"` };
  }
  const meta = vaultMeta(fm.data);
  let vanrId: string | null = null;
  const userRest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta.rest)) {
    if (key.toLowerCase() === VANR_ID_KEY) {
      if (typeof value === "string" && value.trim()) vanrId = value.trim().slice(0, 128);
      continue;
    }
    userRest[key] = value;
  }

  const title = (meta.title ?? baseTitle)
    .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
    .trim()
    .slice(0, 200);
  if (!title) {
    return { ok: false, detail: `Note at "${relPath}" has no valid title` };
  }
  if (fm.body.length > MAX_BODY) {
    return { ok: false, detail: `Note at "${relPath}" exceeds maximum page length` };
  }
  try {
    checkLinks(fm.body);
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : "Invalid wiki link syntax" };
  }

  const converted = frontmatterToProps(defs, userRest);
  if (converted.rejected.length > 0 || converted.overLimit.length > 0) {
    const bad = [...new Set([...converted.rejected, ...converted.overLimit])].slice(0, 10).join(", ");
    return {
      ok: false,
      detail: `Rejected frontmatter properties (${bad}) in "${relPath}"`,
    };
  }

  return {
    ok: true,
    note: {
      vanrId,
      title,
      folder,
      body: fm.body,
      tags: [...meta.tags, ...bodyTags(fm.body)],
      aliases: meta.aliases,
      props: converted.write,
      nextDefs: converted.defs,
    },
  };
}

export function samePageSemantics(page: WikiRow, note: ParsedRemoteNote, defs: readonly PropDef[]): boolean {
  if (page.folder !== note.folder || page.title !== note.title) return false;
  if (normalizeEol(page.body) !== normalizeEol(note.body)) return false;
  const normList = (arr: readonly string[]) => JSON.stringify([...new Set(arr.map((s) => s.trim()))].sort());
  if (normList(page.tags) !== normList(note.tags)) return false;
  if (normList(page.aliases) !== normList(note.aliases)) return false;
  const localFm = propsToFrontmatter(defs, page.props);
  const remoteFm = propsToFrontmatter(note.nextDefs, note.props);
  const normProps = (obj: Record<string, unknown>) =>
    JSON.stringify(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
  return normProps(localFm) === normProps(remoteFm);
}

export interface RejectedTreeEntry {
  path: string;
  reason: string;
  isHidden: boolean;
}

export async function readRemoteMarkdownTree(
  fs: ReturnType<typeof createMemoryGitFs>,
  dir: string,
  treeOid: string,
  baseDir: string,
  limits: WikiGitLimits,
  checkDeadline: () => void,
): Promise<{ files: Map<string, string>; rejectedEntries: RejectedTreeEntry[] }> {
  const files = new Map<string, string>();
  const rejectedEntries: RejectedTreeEntry[] = [];
  const byLower = new Map<string, string[]>();
  let aggregateDecodedBytes = 0;

  async function walk(oid: string, prefix: string, depth: number) {
    checkDeadline();
    if (depth > limits.maxDepth) {
      const rel = stripBaseDir(baseDir, prefix || "");
      rejectedEntries.push({
        path: rel ?? (prefix || "/"),
        reason: "Folder nesting exceeds maximum depth",
        isHidden: false,
      });
      return;
    }
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      checkDeadline();
      const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;

      if (entry.mode === "120000" || entry.mode === "160000" || entry.type === "commit") {
        const rel = stripBaseDir(baseDir, fullPath);
        const coversBaseDir = baseDir !== "" && (fullPath === baseDir || baseDir.startsWith(`${fullPath}/`));
        if (rel !== null || coversBaseDir) {
          rejectedEntries.push({
            path: rel ?? "",
            reason:
              entry.mode === "120000"
                ? "Symbolic links are not supported"
                : "Git submodules are not supported",
            isHidden: entry.path.startsWith("."),
          });
        }
        continue;
      }

      if (entry.type === "tree") {
        if (entry.path.startsWith(".")) {
          const rel = stripBaseDir(baseDir, fullPath);
          const coversBaseDir =
            baseDir !== "" && (fullPath === baseDir || baseDir.startsWith(`${fullPath}/`));
          if (rel !== null || coversBaseDir) {
            rejectedEntries.push({
              path: rel ?? "",
              reason: "Hidden directories are skipped",
              isHidden: true,
            });
          }
          continue;
        }
        if (
          baseDir &&
          !baseDir.startsWith(fullPath) &&
          !fullPath.startsWith(`${baseDir}/`) &&
          fullPath !== baseDir
        ) {
          continue;
        }
        await walk(entry.oid, fullPath, depth + 1);
        continue;
      }

      if (entry.type !== "blob") continue;
      const rel = stripBaseDir(baseDir, fullPath);
      if (rel === null) continue;
      if (!/\.md$/i.test(rel)) continue;

      const isHidden = rel.split("/").some((part) => part.startsWith("."));
      const canonical = validateCanonicalGitPath(rel, limits);
      if (!canonical) {
        rejectedEntries.push({
          path: rel,
          reason: isHidden ? "Hidden dotfile skipped" : "Unsupported or invalid path",
          isHidden,
        });
        continue;
      }
      if (files.size >= limits.maxFiles) {
        throw new HttpError(413, "wiki.git.too_many_files", "Remote repository has too many wiki files", {
          max: limits.maxFiles,
        });
      }
      const { blob } = await git.readBlob({ fs, dir, oid: entry.oid });
      if (blob.byteLength > limits.maxBlobBytes) {
        throw new HttpError(413, "wiki.git.blob_too_large", "A file in the remote repository is too large", {
          maxBytes: limits.maxBlobBytes,
        });
      }
      aggregateDecodedBytes += blob.byteLength;
      if (aggregateDecodedBytes > limits.maxDecodedBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
          maxBytes: limits.maxDecodedBytes,
        });
      }
      let decoded: string;
      try {
        decoded = strictUtf8.decode(blob);
      } catch {
        rejectedEntries.push({ path: canonical, reason: "File is not valid UTF-8", isHidden: false });
        continue;
      }
      if (decoded.includes("\0")) {
        rejectedEntries.push({ path: canonical, reason: "File contains NUL bytes", isHidden: false });
        continue;
      }
      files.set(canonical, normalizeEol(decoded));
      const lower = canonical.toLowerCase();
      const list = byLower.get(lower);
      if (list) list.push(canonical);
      else byLower.set(lower, [canonical]);
    }
  }

  await walk(treeOid, "", 0);

  for (const colliding of byLower.values()) {
    if (colliding.length < 2) continue;
    for (const p of colliding) {
      files.delete(p);
      rejectedEntries.push({
        path: p,
        reason: `Case-colliding paths in remote repository (${colliding.join(", ")})`,
        isHidden: false,
      });
    }
  }

  return { files, rejectedEntries };
}

function gitTreeSortKey(entry: TreeEntry): string {
  return entry.type === "tree" ? `${entry.path}/` : entry.path;
}

export async function buildUpdatedTree(
  fs: ReturnType<typeof createMemoryGitFs>,
  dir: string,
  baseTreeOid: string | null,
  writes: ReadonlyMap<string, Uint8Array>,
  deletes: ReadonlySet<string>,
  prefix = "",
): Promise<string | null> {
  const existing = new Map<string, TreeEntry>();
  if (baseTreeOid) {
    const { tree } = await git.readTree({ fs, dir, oid: baseTreeOid });
    for (const entry of tree) existing.set(entry.path, entry);
  }

  const directWrites = new Map<string, Uint8Array>();
  const directDeletes = new Set<string>();
  const touchedSubdirs = new Set<string>();
  const prefixSlash = prefix ? `${prefix}/` : "";

  for (const [path, bytes] of writes) {
    if (prefix && !path.startsWith(prefixSlash)) continue;
    const rest = prefix ? path.slice(prefixSlash.length) : path;
    const slash = rest.indexOf("/");
    if (slash < 0) directWrites.set(rest, bytes);
    else touchedSubdirs.add(rest.slice(0, slash));
  }
  for (const path of deletes) {
    if (prefix && !path.startsWith(prefixSlash)) continue;
    const rest = prefix ? path.slice(prefixSlash.length) : path;
    const slash = rest.indexOf("/");
    if (slash < 0) directDeletes.add(rest);
    else touchedSubdirs.add(rest.slice(0, slash));
  }

  for (const name of directDeletes) {
    if (!directWrites.has(name)) existing.delete(name);
  }

  for (const [name, bytes] of directWrites) {
    const prev = existing.get(name);
    if (prev && prev.type === "tree") {
      throw new HttpError(
        409,
        "wiki.git.path_conflict",
        `Path "${prefixSlash}${name}" collides with a folder`,
      );
    }
    const oid = await git.writeBlob({ fs, dir, blob: bytes });
    existing.set(name, { mode: "100644", path: name, oid, type: "blob" });
  }

  for (const subdir of touchedSubdirs) {
    const prev = existing.get(subdir);
    if (prev && prev.type !== "tree") {
      throw new HttpError(
        409,
        "wiki.git.path_conflict",
        `Folder "${prefixSlash}${subdir}" collides with an existing file`,
      );
    }
    const nextPrefix = prefix ? `${prefix}/${subdir}` : subdir;
    const subOid = await buildUpdatedTree(fs, dir, prev?.oid ?? null, writes, deletes, nextPrefix);
    if (subOid === null) existing.delete(subdir);
    else existing.set(subdir, { mode: "040000", path: subdir, oid: subOid, type: "tree" });
  }

  const entries = [...existing.values()].sort((a, b) => {
    const ka = gitTreeSortKey(a);
    const kb = gitTreeSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  if (entries.length === 0 && prefix !== "") return null;
  return git.writeTree({ fs, dir, tree: entries });
}

export interface StagedRemoteWrite {
  pageId: string;
  plannedVersion: number;
  relPath: string;
  fullPath: string;
  bytes: Uint8Array;
  prevManifestEntry: ManifestEntry | undefined;
  nextManifestEntry: ManifestEntry;
}

export interface StagedRemoteDelete {
  pageId: string;
  relPath: string;
  fullPath: string;
  prevManifestEntry: ManifestEntry;
  movedToPath?: string;
}
