// Obsidian zip import/export; counts real decompressed bytes (zip bomb) and rejects traversal paths (zip slip).
import type { ActorRef, WikiAttachment, WikiVaultImportResult } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { formatFrontmatter, splitFrontmatter, vaultMeta } from "@vanr/engine/wiki/frontmatter";
import { bodyTags } from "@vanr/engine/wiki/links";
import { frontmatterToProps, propsToFrontmatter } from "@vanr/engine/wiki/props-vault";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Unzip, UnzipInflate, Zip, ZipDeflate } from "fflate";
import type { AppDeps } from "./context";
import { createFile, MAX_UPLOAD_BYTES } from "./drive";
import { HttpError } from "./http";
import { log } from "./logger";
import {
  allPages,
  createPages,
  MAX_BODY,
  type NewPage,
  normalizeFolder,
  propSchemaOf,
  readerFilesWhere,
  rejectNul,
  requireWriter,
  TITLE_BREAKS_LINK,
  viewerOfAuthor,
} from "./wiki";
import type { WikiViewer } from "./wiki-access";
import { checkLinks } from "./wiki-links";

const { wikiAttachments, fileVersions, files } = schema;

export const VAULT_LIMITS = {
  entries: 2000,
  totalBytes: 100 * 1024 * 1024,
  noteBytes: 2 * 1024 * 1024,
  attachmentBytes: MAX_UPLOAD_BYTES,
  attachments: 500,
};

const CHUNK = 16 * 1024;
const SKIP = /(^|\/)(\.obsidian|\.trash|\.git|__MACOSX)(\/|$)|(^|\/)\.[^/]*$/;

class AttachmentPathOccupied extends Error {}

export interface VaultEntry {
  path: string;
  bytes: Uint8Array;
}

export function safeVaultPath(name: string): string | null {
  const p = name.replace(/\\/g, "/");
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.includes("\0")) return null;
  const parts = p.split("/").filter((s) => s && s !== ".");
  if (parts.some((s) => s === "..")) return null;
  return parts.join("/") || null;
}

function hasZipEnd(zip: Uint8Array): boolean {
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 22 - 0xffff); i--)
    if (zip[i] === 0x50 && zip[i + 1] === 0x4b && zip[i + 2] === 0x05 && zip[i + 3] === 0x06) return true;
  return false;
}

export function unzipVault(zip: Uint8Array): {
  entries: VaultEntry[];
  failed: { path: string; error: string }[];
} {
  if (!hasZipEnd(zip)) throw new HttpError(400, "wiki.import.invalid_zip", "This is not a valid zip file");
  const entries: VaultEntry[] = [];
  const failed: { path: string; error: string }[] = [];
  let count = 0;
  let total = 0;
  let declared = 0;
  let fatal: HttpError | null = null;
  const tooLarge = () =>
    new HttpError(413, "wiki.import.too_large", "The vault is too large once unpacked", {
      maxBytes: VAULT_LIMITS.totalBytes,
    });
  const uz = new Unzip((file) => {
    if (fatal) return;
    if (file.name.includes("\0")) {
      fatal = new HttpError(400, "wiki.invalid_text", "A file name in the vault contains a NUL character");
      return;
    }
    if (file.name.endsWith("/")) return;
    if (++count > VAULT_LIMITS.entries) {
      fatal = new HttpError(413, "wiki.import.too_many_files", "The vault has too many files", {
        max: VAULT_LIMITS.entries,
      });
      return;
    }
    const path = safeVaultPath(file.name);
    if (!path) {
      failed.push({ path: file.name.slice(0, 300), error: "wiki.import.unsafe_path" });
      return;
    }
    if (SKIP.test(path)) return;
    const max = /\.md$/i.test(path) ? VAULT_LIMITS.noteBytes : VAULT_LIMITS.attachmentBytes;
    if ((file.originalSize ?? 0) > max) {
      failed.push({ path, error: "wiki.import.too_large" });
      return;
    }
    declared += file.originalSize ?? 0;
    if (declared > VAULT_LIMITS.totalBytes) {
      fatal = tooLarge();
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    let done = false;
    file.ondata = (err, chunk, final) => {
      if (done) return;
      if (err) {
        done = true;
        failed.push({ path, error: "wiki.import.invalid_zip" });
        return;
      }
      size += chunk.byteLength;
      total += chunk.byteLength;
      if (total > VAULT_LIMITS.totalBytes) {
        done = true;
        file.terminate();
        fatal = tooLarge();
        return;
      }
      if (size > max) {
        done = true;
        file.terminate();
        failed.push({ path, error: "wiki.import.too_large" });
        return;
      }
      chunks.push(chunk);
      if (final) {
        done = true;
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.byteLength;
        }
        entries.push({ path, bytes });
      }
    };
    file.start();
  });
  uz.register(UnzipInflate);
  try {
    for (let i = 0; i < zip.byteLength && !fatal; i += CHUNK)
      uz.push(zip.subarray(i, i + CHUNK), i + CHUNK >= zip.byteLength);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "wiki.import.invalid_zip", "This is not a valid zip file");
  }
  if (fatal) throw fatal;
  const tops = new Set(
    [...entries, ...failed].map((e) => (e.path.includes("/") ? e.path.split("/")[0] : "")),
  );
  if (tops.size === 1 && !tops.has("")) {
    const top = `${[...tops][0]}/`;
    for (const e of entries) e.path = e.path.slice(top.length);
  }
  return { entries, failed };
}

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  canvas: "application/json",
  excalidraw: "application/json",
};
const contentTypeOf = (path: string) =>
  CONTENT_TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

export async function importVault(
  deps: AppDeps,
  input: {
    workspaceId: string;
    author: ActorRef;
    files: VaultEntry[];
    folder?: string;
    failed?: { path: string; error: string }[];
  },
): Promise<WikiVaultImportResult> {
  const result: WikiVaultImportResult = {
    created: 0,
    skipped: 0,
    attachments: 0,
    propsCreated: [],
    failed: [...(input.failed ?? [])],
  };
  // Check NUL across whole vault before transaction so rejected imports leave nothing.
  rejectNul([input.folder, input.files.map((f) => f.path)]);
  // Ignore unreadable restricted pages when skipping duplicates (avoids existence leak).
  const importerViewer = viewerOfAuthor(input.workspaceId, input.author);
  const existing = await allPages(deps.db, importerViewer);
  const key = (f: string, t: string) => `${f}\u0000${t.toLowerCase()}`;
  const taken = new Set(existing.map((p) => key(p.folder, p.title)));
  const schemaNow = await propSchemaOf(deps.db, input.workspaceId);
  let defs = schemaNow.defs;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const notes = input.files.filter((f) => /\.md$/i.test(f.path));
  const others = input.files.filter((f) => !/\.md$/i.test(f.path));
  const pages: NewPage[] = [];

  for (const file of notes) {
    const parts = file.path.split("/").filter(Boolean);
    const base = (parts.pop() ?? "").replace(/\.md$/i, "").trim();
    const text = decoder.decode(file.bytes).replace(/^\uFEFF/, "");
    if (text.includes("\0"))
      throw new HttpError(400, "wiki.invalid_text", "A note can't contain a NUL character", {
        path: file.path,
      });
    const fm = splitFrontmatter(text);
    const meta = vaultMeta(fm.data);
    const title = (meta.title ?? base)
      .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
      .trim()
      .slice(0, 200);
    const folder = normalizeFolder([input.folder ?? "", ...parts].join("/"));
    if (!title) {
      result.failed.push({ path: file.path, error: "wiki.import.no_title" });
      continue;
    }
    if (fm.body.length > MAX_BODY) {
      result.failed.push({ path: file.path, error: "wiki.import.too_large" });
      continue;
    }
    if (taken.has(key(folder, title))) {
      result.skipped++;
      continue;
    }
    try {
      checkLinks(fm.body);
    } catch (err) {
      if (err instanceof HttpError)
        throw new HttpError(err.status, err.code, err.message, { ...err.params, path: file.path });
      throw err;
    }
    const props = frontmatterToProps(defs, meta.rest);
    defs = props.defs;
    for (const name of props.created) if (!result.propsCreated.includes(name)) result.propsCreated.push(name);
    if (props.overLimit.length) result.failed.push({ path: file.path, error: "wiki.import.too_many_props" });
    pages.push({
      workspaceId: input.workspaceId,
      title,
      folder,
      body: fm.body,
      tags: [...meta.tags, ...bodyTags(fm.body)],
      aliases: meta.aliases,
      props: props.write,
      author: input.author,
      sourceType: "obsidian",
      note: "import",
    });
    taken.add(key(folder, title));
  }
  if (pages.length) {
    const changed = JSON.stringify(defs) !== JSON.stringify(schemaNow.defs);
    await createPages(
      deps,
      input.workspaceId,
      input.author,
      pages,
      changed ? { defs, version: schemaNow.version } : undefined,
    );
    result.created = pages.length;
  }

  // Check active attachment paths without ACL filtering to avoid overwriting or duplicating Drive files.
  const occupiedRows = await deps.db
    .select({ pathKey: wikiAttachments.pathKey })
    .from(wikiAttachments)
    .innerJoin(files, eq(files.id, wikiAttachments.fileId))
    .where(
      and(
        eq(wikiAttachments.workspaceId, input.workspaceId),
        eq(files.workspaceId, input.workspaceId),
        isNull(files.deletedAt),
      ),
    );
  const liveAttachments = new Set(occupiedRows.map((a) => a.pathKey));
  // Re-check author membership inside each attachment transaction.
  let removed = false;
  for (const file of others) {
    if (removed) {
      result.failed.push({ path: file.path, error: "forbidden" });
      continue;
    }
    if (result.attachments >= VAULT_LIMITS.attachments) {
      result.failed.push({ path: file.path, error: "wiki.import.too_many_attachments" });
      continue;
    }
    const name = file.path.split("/").pop() ?? file.path;
    const path = normalizeFolder([input.folder ?? "", file.path].join("/"));
    const pathKey = path.toLowerCase();
    // An attachment already at the same path stays as it is, like the notes: importing the same vault again
    if (liveAttachments.has(pathKey)) {
      result.skipped++;
      continue;
    }
    try {
      await createFile(deps, {
        workspaceId: input.workspaceId,
        title: name.slice(0, 200),
        author: input.author,
        note: "wiki import",
        file: { bytes: file.bytes, fileName: name.slice(0, 255), contentType: contentTypeOf(name) },
        inTx: async (tx, row) => {
          await requireWriter(tx, input.workspaceId, input.author);
          // Lock order: files (FOR SHARE) -> wiki_attachments (FOR UPDATE), matching purgeTrash.
          for (;;) {
            const [peek] = await tx
              .select({ fileId: wikiAttachments.fileId })
              .from(wikiAttachments)
              .where(
                and(eq(wikiAttachments.workspaceId, input.workspaceId), eq(wikiAttachments.pathKey, pathKey)),
              );
            let existingFile: { deletedAt: Date | null } | undefined;
            if (peek) {
              [existingFile] = await tx
                .select({ deletedAt: files.deletedAt })
                .from(files)
                .where(and(eq(files.id, peek.fileId), eq(files.workspaceId, input.workspaceId)))
                .for("share");
            }
            await tx.execute(sql`savepoint wiki_att_lock`);
            const [locked] = await tx
              .select({ fileId: wikiAttachments.fileId })
              .from(wikiAttachments)
              .where(
                and(eq(wikiAttachments.workspaceId, input.workspaceId), eq(wikiAttachments.pathKey, pathKey)),
              )
              .for("update");
            if (!locked) {
              await tx.execute(sql`release savepoint wiki_att_lock`);
              const inserted = await tx
                .insert(wikiAttachments)
                .values({
                  workspaceId: input.workspaceId,
                  path,
                  pathKey,
                  fileId: row.id,
                  createdAt: deps.now(),
                })
                .onConflictDoNothing({ target: [wikiAttachments.workspaceId, wikiAttachments.pathKey] })
                .returning({ fileId: wikiAttachments.fileId });
              if (inserted.length > 0) break;
              continue;
            }
            if (!peek || locked.fileId !== peek.fileId) {
              await tx.execute(sql`rollback to savepoint wiki_att_lock`);
              await tx.execute(sql`release savepoint wiki_att_lock`);
              continue;
            }
            await tx.execute(sql`release savepoint wiki_att_lock`);
            if (existingFile && existingFile.deletedAt === null) {
              throw new AttachmentPathOccupied();
            }
            await tx
              .update(wikiAttachments)
              .set({ path, fileId: row.id, createdAt: deps.now() })
              .where(
                and(eq(wikiAttachments.workspaceId, input.workspaceId), eq(wikiAttachments.pathKey, pathKey)),
              );
            break;
          }
        },
      });
    } catch (err) {
      if (err instanceof AttachmentPathOccupied) {
        liveAttachments.add(pathKey);
        result.skipped++;
        continue;
      }
      if (!(err instanceof HttpError && err.status === 403)) throw err;
      removed = true;
      result.failed.push({ path: file.path, error: "forbidden" });
      continue;
    }
    liveAttachments.add(pathKey);
    result.attachments++;
  }
  if (removed && !result.created && !result.attachments)
    throw new HttpError(403, "forbidden", "You are not a member of this workspace any more");
  return result;
}

export async function attachmentsOf(deps: AppDeps, viewer: WikiViewer): Promise<WikiAttachment[]> {
  return deps.db
    .select({
      path: wikiAttachments.path,
      fileId: wikiAttachments.fileId,
      contentType: fileVersions.contentType,
    })
    .from(wikiAttachments)
    .innerJoin(files, eq(files.id, wikiAttachments.fileId))
    .innerJoin(fileVersions, and(eq(fileVersions.fileId, files.id), eq(fileVersions.version, files.version)))
    .where(
      and(
        eq(wikiAttachments.workspaceId, viewer.workspaceId),
        eq(files.workspaceId, viewer.workspaceId),
        isNull(files.deletedAt),
        readerFilesWhere(viewer),
      ),
    )
    .orderBy(wikiAttachments.path);
}

const fileSafe = (s: string) =>
  [...s]
    .map((ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? "-" : ch))
    .join("")
    .trim() || "page";

/** Streams vault zip; emits opaque inline mentions verbatim so restricted titles never leak. */
export async function exportVault(deps: AppDeps, viewer: WikiViewer): Promise<ReadableStream<Uint8Array>> {
  const { workspaceId } = viewer;
  const pages = await allPages(deps.db, viewer);
  const { defs } = await propSchemaOf(deps.db, workspaceId);
  const enc = new TextEncoder();
  const used = new Set<string>();
  const entries: { path: string; bytes: () => Promise<Uint8Array | null> }[] = [];
  for (const p of pages) {
    const dir = `wiki/${p.folder ? `${p.folder.split("/").map(fileSafe).join("/")}/` : ""}`;
    let path = `${dir}${fileSafe(p.title)}.md`;
    for (let i = 2; used.has(path.toLowerCase()); i++) path = `${dir}${fileSafe(p.title)} (${i}).md`;
    used.add(path.toLowerCase());
    entries.push({
      path,
      bytes: async () => {
        const data = {
          ...(p.aliases.length ? { aliases: p.aliases } : {}),
          ...(p.tags.length ? { tags: p.tags } : {}),
          ...Object.fromEntries(
            Object.entries(propsToFrontmatter(defs, p.props)).filter(
              ([key]) => key.toLowerCase() !== "title",
            ),
          ),
          title: p.title,
        };
        // Prefix empty block when body starts with --- so round-trip does not parse it as front matter.
        const head =
          formatFrontmatter(data) || (splitFrontmatter(p.body).body !== p.body ? "---\n---\n" : "");
        return enc.encode(`${head}${p.body}`);
      },
    });
  }
  for (const a of await attachmentsOf(deps, viewer)) {
    const path = `wiki/${a.path.split("/").map(fileSafe).join("/")}`;
    if (used.has(path.toLowerCase())) continue;
    used.add(path.toLowerCase());
    entries.push({
      path,
      bytes: async () => {
        const [v] = await deps.db
          .select({ blobKey: fileVersions.blobKey })
          .from(fileVersions)
          .innerJoin(files, eq(files.id, fileVersions.fileId))
          .where(
            and(
              eq(fileVersions.fileId, a.fileId),
              eq(files.workspaceId, workspaceId),
              eq(fileVersions.version, files.version),
              isNull(files.deletedAt),
              readerFilesWhere(viewer),
            ),
          );
        const blob = v?.blobKey ? await deps.blobs.get(v.blobKey).catch(() => null) : null;
        if (!blob) log.warn("wiki.export_attachment_missing", { fileId: a.fileId });
        return blob?.bytes ?? null;
      },
    });
  }
  const zip = new Zip();
  let next = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      zip.ondata = (err, chunk, final) => {
        if (err) return controller.error(err);
        controller.enqueue(chunk);
        if (final) controller.close();
      };
    },
    async pull() {
      while (next < entries.length) {
        const entry = entries[next++];
        if (!entry) break;
        const bytes = await entry.bytes();
        if (!bytes) continue;
        const file = new ZipDeflate(entry.path, { level: 6 });
        zip.add(file);
        file.push(bytes, true);
        return;
      }
      zip.end();
    },
  });
}
