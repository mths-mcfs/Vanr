// Drive extraction queue: claims with SKIP LOCKED, extracts off-thread with deadline, reclaims stale claims after 10 min.
import { schema } from "@vanr/engine/db";
import {
  isLegacyOffice,
  isOffice,
  isTextual,
  isZipDocument,
  SNIFF_BYTES,
  sniffType,
} from "@vanr/engine/file-type";
import { randomId } from "@vanr/engine/ids";
import { and, asc, eq, exists, inArray, isNull, lt, or, sql } from "drizzle-orm";
import sharp from "sharp";
import type { AppDeps } from "./context";
import {
  DEFAULT_LIMITS,
  EXTRACT_TIMEOUT_MS,
  extractPreparedZipDocument,
  type Page,
} from "./drive-extract-core";
import { confirmBlobs, DestinationChanged, discardBlob, StorageUnavailable } from "./integrations/storage";
import { log } from "./logger";
import { reindex } from "./search-index";

const { files, fileVersions } = schema;

export const MAX_EXTRACT_BYTES = 100 * 1024 * 1024;
const STALE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 3;
/** Exponential storage backoff (1 min -> 1 h); records start/wait count in reason text. */
export const STORAGE_BACKOFF = {
  firstMs: 60_000,
  maxMs: 60 * 60_000,
  giveUpMs: 24 * 60 * 60_000,
  recheckMs: 60 * 60_000,
};
export const STORAGE_GAVE_UP = "storage unavailable for over 24 h";
const STORAGE_WAIT = /^storage unavailable since (\S+); wait (\d+)$/;
const waitOf = (n: number) => Math.min(STORAGE_BACKOFF.firstMs * 2 ** (n - 1), STORAGE_BACKOFF.maxMs);

function outageOf(reason: string | null): { since: number; waits: number } | null {
  const m = STORAGE_WAIT.exec(reason ?? "");
  const since = m ? Date.parse(m[1] ?? "") : Number.NaN;
  return m && Number.isFinite(since) ? { since, waits: Number(m[2]) } : null;
}
const MAX_THUMB_PIXELS = 40_000_000;
const THUMB_TYPES = /^image\/(png|jpeg|gif|webp|avif)$/;
const AUDIO_TYPES = /^audio\/(mpeg|wav|ogg|mp4|webm)$/;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const WHISPER_TIMEOUT_MS = 2 * 60_000;
export const WHISPER_TIMEOUT_ERROR = "whisper transcription timed out";

const hasText = (type: string) =>
  type === "application/pdf" || type === "text/html" || isTextual(type) || isZipDocument(type);

export function extractable(type: string, drive: AppDeps["config"]["drive"]): boolean {
  return (
    hasText(type) ||
    isLegacyOffice(type) ||
    THUMB_TYPES.test(type) ||
    (drive.whisperUrl !== null && AUDIO_TYPES.test(type))
  );
}

type WorkerMessage = { child: number | null } | { ok: true; pages: Page[] } | { ok: false; error: string };

type ZipPrepMessage =
  | { ok: true; empty: true }
  | { ok: true; empty: false; stdin: Uint8Array; slideOrder: number[] | null }
  | { ok: false; error: string };

/** Phase A in a terminable Worker (no child processes) so hostile zips never block the event loop. */
function prepareZipInWorker(
  bytes: Uint8Array,
  timeoutMs: number,
): Promise<{ stdin: Uint8Array; slideOrder: number[] | null } | null> {
  if (timeoutMs <= 0) return Promise.reject(new Error("extraction timed out"));
  const worker = new Worker(new URL("./drive-extract-core.ts", import.meta.url).href);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("extraction timed out"));
    }, timeoutMs);
    worker.onmessage = ({ data }: MessageEvent<ZipPrepMessage>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!data.ok) reject(new Error(data.error));
      else resolve(data.empty ? null : { stdin: data.stdin, slideOrder: data.slideOrder });
    };
    worker.onerror = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(e.message || "extraction worker crashed"));
    };
    worker.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("extraction worker message failed"));
    };
    worker.postMessage({ zipPrep: true, bytes, limits: DEFAULT_LIMITS }, [bytes.buffer as ArrayBuffer]);
  });
}

/** Zip docs split Phase A (Worker) and Phase B (supervised Xberg subprocess); pure-JS extractors run in Worker. */
export async function extractInWorker(
  bytes: Uint8Array,
  type: string,
  timeoutMs = EXTRACT_TIMEOUT_MS,
): Promise<Page[]> {
  if (isZipDocument(type)) {
    const deadline = Date.now() + timeoutMs;
    const prepared = await prepareZipInWorker(bytes, timeoutMs);
    if (!prepared) return [];
    const remainingMs = deadline - Date.now();
    return extractPreparedZipDocument(prepared.stdin, type, DEFAULT_LIMITS, prepared.slideOrder, remainingMs);
  }
  const worker = new Worker(new URL("./extract-worker.ts", import.meta.url).href);
  return new Promise<Page[]>((resolve, reject) => {
    let child: number | null = null;
    let settled = false;
    const killChild = (pid: number | null) => {
      if (pid === null) return;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      killChild(child);
      child = null;
      worker.terminate();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("extraction timed out"));
    }, timeoutMs);
    worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      if ("child" in data) {
        if (settled) {
          killChild(data.child);
          return;
        }
        child = data.child;
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      if (data.ok) resolve(data.pages);
      else reject(new Error(data.error));
    };
    worker.onerror = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(e.message || "extraction worker crashed"));
    };
    worker.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("extraction worker message failed"));
    };
    worker.postMessage({ bytes, type }, [bytes.buffer as ArrayBuffer]);
  });
}

async function thumbnail(bytes: Uint8Array): Promise<Uint8Array> {
  const out = await sharp(bytes, { limitInputPixels: MAX_THUMB_PIXELS, animated: false })
    .rotate()
    .resize(320, 320, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 70 })
    .toBuffer();
  return new Uint8Array(out);
}

async function officeToPdf(url: string, bytes: Uint8Array, fileName: string): Promise<Uint8Array> {
  const form = new FormData();
  form.set("files", new Blob([bytes]), fileName);
  const res = await fetch(`${url}/forms/libreoffice/convert`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`gotenberg ${res.status}`);
  const pdf = new Uint8Array(await res.arrayBuffer());
  if (sniffType(pdf.subarray(0, SNIFF_BYTES), "x.pdf") !== "application/pdf")
    throw new Error("gotenberg: not a PDF");
  return pdf;
}

async function transcribe(
  url: string,
  bytes: Uint8Array,
  fileName: string,
  timeoutMs = WHISPER_TIMEOUT_MS,
): Promise<Page[]> {
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error("audio is too large to transcribe");
  const form = new FormData();
  form.set("file", new Blob([bytes]), fileName);
  form.set("language", "auto");
  form.set("response_format", "json");
  let payload: { text?: unknown };
  try {
    const res = await fetch(`${url}/inference`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`whisper ${res.status}`);
    payload = (await res.json()) as { text?: unknown };
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
      throw new Error(WHISPER_TIMEOUT_ERROR);
    throw err;
  }
  if (typeof payload.text !== "string") throw new Error("whisper: no text in the answer");
  const markdown = payload.text.trim().slice(0, DEFAULT_LIMITS.textChars);
  return markdown ? [{ page: 1, markdown }] : [];
}

type VersionRow = typeof fileVersions.$inferSelect;

async function claim(deps: AppDeps, batch: number): Promise<VersionRow[]> {
  const now = deps.now();
  return deps.db.transaction(async (tx) => {
    const due = await tx
      .select({ fileId: fileVersions.fileId, version: fileVersions.version })
      .from(fileVersions)
      .where(
        and(
          exists(
            tx
              .select({ id: files.id })
              .from(files)
              .where(and(eq(files.id, fileVersions.fileId), isNull(files.deletedAt))),
          ),
          or(
            eq(fileVersions.extractStatus, "pending"),
            and(
              eq(fileVersions.extractStatus, "working"),
              lt(fileVersions.extractClaimedAt, new Date(now.getTime() - STALE_MS)),
            ),
            and(
              eq(fileVersions.extractStatus, "failed"),
              eq(fileVersions.extractError, STORAGE_GAVE_UP),
              lt(fileVersions.extractClaimedAt, new Date(now.getTime() - STORAGE_BACKOFF.recheckMs)),
            ),
          ),
        ),
      )
      .orderBy(asc(fileVersions.createdAt))
      .limit(batch)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(fileVersions)
      .set({
        extractStatus: "working",
        extractClaimedAt: now,
        extractAttempts: sql`${fileVersions.extractAttempts} + 1`,
      })
      .where(
        or(...due.map((d) => and(eq(fileVersions.fileId, d.fileId), eq(fileVersions.version, d.version)))),
      )
      .returning();
  });
}

/** Fences writes by `extractClaimedAt` so a stale worker cannot overwrite a new claim's result. */
const ownClaim = (v: VersionRow) =>
  and(
    eq(fileVersions.fileId, v.fileId),
    eq(fileVersions.version, v.version),
    eq(fileVersions.extractStatus, "working"),
    v.extractClaimedAt ? eq(fileVersions.extractClaimedAt, v.extractClaimedAt) : undefined,
  );

async function finish(
  deps: AppDeps,
  v: VersionRow,
  set: Partial<VersionRow>,
  written: string[],
): Promise<void> {
  // Record bucket outputs only if destination bucket has not changed.
  const saved = await deps.db.transaction(async (tx) => {
    await confirmBlobs(tx, written);
    return tx
      .update(fileVersions)
      .set({ ...set, extractClaimedAt: null })
      .where(ownClaim(v))
      .returning({ id: fileVersions.fileId });
  });
  // Claim lost or version gone: delete only blobs written by this pass.
  if (!saved.length) for (const key of written) await discardBlob(deps.blobs, key);
}

/** Refunds the attempt and backs off on storage outage; marks STORAGE_GAVE_UP after 24 h. */
async function waitForStorage(deps: AppDeps, v: VersionRow, written: string[]): Promise<void> {
  for (const key of written) await discardBlob(deps.blobs, key);
  const now = deps.now().getTime();
  const outage = outageOf(v.extractError);
  const since = outage?.since ?? now;
  const waits = (outage?.waits ?? 0) + 1;
  // Negative elapsed time (clock stepped back) keeps waiting without resetting outage start.
  const gaveUp = v.extractError === STORAGE_GAVE_UP || now - since >= STORAGE_BACKOFF.giveUpMs;
  log.warn("drive.extract_storage_unavailable", { fileId: v.fileId, version: v.version, waits, gaveUp });
  const attempts = Math.max(0, v.extractAttempts - 1);
  await deps.db
    .update(fileVersions)
    .set(
      gaveUp
        ? {
            extractStatus: "failed",
            extractError: STORAGE_GAVE_UP,
            extractClaimedAt: new Date(now),
            extractAttempts: attempts,
          }
        : {
            extractStatus: "working",
            extractError: `storage unavailable since ${new Date(since).toISOString()}; wait ${waits}`,
            extractClaimedAt: new Date(now - STALE_MS + waitOf(waits)),
            extractAttempts: attempts,
          },
    )
    .where(ownClaim(v));
}

async function extractOne(
  deps: AppDeps,
  v: VersionRow,
  timeoutMs: number,
  whisperTimeoutMs: number,
): Promise<void> {
  if (v.extractAttempts > MAX_ATTEMPTS) {
    await finish(deps, v, { extractStatus: "failed", extractError: "gave up after repeated failures" }, []);
    return;
  }
  const [parent] = await deps.db
    .select({ deletedAt: files.deletedAt })
    .from(files)
    .where(eq(files.id, v.fileId));
  if (!parent || parent.deletedAt !== null) {
    await deps.db
      .update(fileVersions)
      .set({
        extractStatus: "pending",
        extractClaimedAt: null,
        extractAttempts: Math.max(0, v.extractAttempts - 1),
      })
      .where(ownClaim(v));
    return;
  }
  const written: string[] = [];
  try {
    const handle = v.blobKey ? await deps.blobs.open(v.blobKey) : null;
    if (!handle) throw new Error("file not found");
    if (handle.size > MAX_EXTRACT_BYTES) throw new Error("file is too large to extract");
    const bytes = await handle.body.bytes();
    const type = v.detectedType ?? sniffType(bytes.subarray(0, SNIFF_BYTES), v.fileName ?? "") ?? "";
    const set: Partial<VersionRow> = { extractStatus: "ready", extractError: null };
    if (THUMB_TYPES.test(type)) {
      // Per-attempt key so a stale pass never deletes the winner's thumbnail.
      const key = `${v.blobKey}.thumb-${randomId(8)}.webp`;
      await deps.blobs.put(key, await thumbnail(bytes), "image/webp");
      written.push(key);
      set.thumbKey = key;
    }
    let source: Uint8Array = bytes;
    let sourceType = type;
    const gotenberg = deps.config.drive.gotenbergUrl;
    if (gotenberg && (isOffice(type) || isLegacyOffice(type))) {
      const pdf = await officeToPdf(gotenberg, bytes, v.fileName ?? "file");
      const key = `${v.blobKey}.preview-${randomId(8)}.pdf`;
      await deps.blobs.put(key, pdf, "application/pdf");
      written.push(key);
      set.previewKey = key;
      if (isLegacyOffice(type)) {
        source = pdf;
        sourceType = "application/pdf";
      }
    }
    const whisper = deps.config.drive.whisperUrl;
    if (whisper && AUDIO_TYPES.test(type)) {
      set.pages = await transcribe(whisper, bytes, v.fileName ?? "audio", whisperTimeoutMs);
    } else if (hasText(sourceType)) {
      // Transfer a copy when thumbnail generation still needs `bytes`.
      set.pages = await extractInWorker(source === bytes ? bytes.slice() : source, sourceType, timeoutMs);
    }
    await finish(deps, v, set, written);
  } catch (err) {
    if (err instanceof StorageUnavailable || err instanceof DestinationChanged) {
      await waitForStorage(deps, v, written);
      return;
    }
    const message = err instanceof Error ? err.message.slice(0, 300) : "extraction failed";
    log.warn("drive.extract_failed", { fileId: v.fileId, version: v.version, err: message });
    await finish(deps, v, { extractStatus: "failed", extractError: message }, written);
  }
}

export async function extractPending(
  deps: AppDeps,
  opts: { batch?: number; timeoutMs?: number; whisperTimeoutMs?: number } = {},
): Promise<number> {
  const claimed = await claim(deps, opts.batch ?? 4);
  const timeoutMs = opts.timeoutMs ?? EXTRACT_TIMEOUT_MS;
  const whisperTimeoutMs = opts.whisperTimeoutMs ?? WHISPER_TIMEOUT_MS;
  for (const v of claimed) {
    try {
      await extractOne(deps, v, timeoutMs, whisperTimeoutMs);
    } catch (err) {
      log.warn("drive.extract_item_failed", {
        fileId: v.fileId,
        version: v.version,
        err: err instanceof Error ? err.message.slice(0, 300) : String(err),
      });
    }
  }
  const ids = [...new Set(claimed.map((v) => v.fileId))];
  if (ids.length) {
    const current = await deps.db
      .select({ id: files.id, version: files.version })
      .from(files)
      .where(and(inArray(files.id, ids), isNull(files.deletedAt)));
    for (const a of current)
      if (claimed.some((v) => v.fileId === a.id && v.version === a.version))
        await reindex(deps, { kind: "file", id: a.id });
  }
  return claimed.length;
}
