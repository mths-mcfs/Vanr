// Drive text extraction (runs inside the extraction Worker): PDF per page, Office, OpenDocument, EPUB, HTML and
// plain text become markdown per page. An outside file is hostile: the zip is read as a stream counting the bytes
// that come out (a zip bomb stops at the limit, even with a size that lies in the header), and the total text has a
// cap.

import { isTextual, isZipDocument } from "@vanr/engine/file-type";
import { Unzip, UnzipInflate, zipSync } from "fflate";

export interface Page {
  page: number;
  markdown: string;
}

export interface ExtractLimits {
  /** Uncompressed bytes per file inside the zip. */
  entryBytes: number;
  /** Uncompressed bytes in the whole zip. */
  zipBytes: number;
  /** Entries read from the zip. */
  entries: number;
  /** Text characters in the result (the rest is cut). */
  textChars: number;
  /** Maximum bytes read from the native extractor's stdout before killing it. */
  stdoutBytes?: number;
}

export const MAX_STDOUT_BYTES = 32 * 1024 * 1024;

export const DEFAULT_LIMITS: ExtractLimits = {
  entryBytes: 20 * 1024 * 1024,
  zipBytes: 100 * 1024 * 1024,
  entries: 2000,
  textChars: 5_000_000,
  stdoutBytes: MAX_STDOUT_BYTES,
};

export class ExtractError extends Error {}

export const EXTRACT_TIMEOUT_MS = 60_000;

/** Reads the chosen entries of the zip, stopping at the limit (counts what comes out of inflate, not the header). */
export function readZip(
  bytes: Uint8Array,
  want: (name: string) => boolean,
  limits: ExtractLimits = DEFAULT_LIMITS,
  deadlineMs?: number,
): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let total = 0;
  let seen = 0;
  let failure: Error | null = null;
  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.onfile = (file) => {
    if (failure) return;
    if (++seen > limits.entries) {
      failure = new ExtractError("zip has too many entries");
      return;
    }
    if (!want(file.name)) return;
    const parts: Uint8Array[] = [];
    let size = 0;
    file.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = new ExtractError(`zip entry ${file.name}: ${err.message}`);
        return;
      }
      size += chunk.length;
      total += chunk.length;
      if (size > limits.entryBytes || total > limits.zipBytes) {
        failure = new ExtractError("zip expands beyond the limit");
        file.terminate();
        return;
      }
      parts.push(chunk);
      if (final) out.set(file.name, concat(parts, size));
    };
    file.start();
  };
  try {
    // DEFLATE can expand roughly 1032 bytes per input byte. Bound each synchronous inflate.
    const step = Math.max(1, Math.min(1024, Math.floor(Math.min(limits.entryBytes, limits.zipBytes) / 1032)));
    for (let at = 0; at < bytes.length && !failure; at += step) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        failure = new Error("extraction timed out");
        break;
      }
      uz.push(bytes.subarray(at, at + step), at + step >= bytes.length);
    }
  } catch (err) {
    if (!failure) throw new ExtractError(`invalid zip: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (failure) throw failure;
  return out;
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function pdf(bytes: Uint8Array): Promise<Page[]> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // Runs in the Worker, which is terminated at the end: no need to free the document.
  const { text } = await extractText(await getDocumentProxy(bytes), { mergePages: false });
  return text.map((t, i) => ({ page: i + 1, markdown: t.trim() })).filter((p) => p.markdown);
}

/**
 * The parts of a zip document that hold text (an EPUB chapter may have no extension). Media, fonts and embedded files
 * are never inflated.
 */
const TEXT_PART = /(?:\.(?:xml|rels|xhtml|html?|opf|ncx)|(?:^|\/)[^./]+)$/i;

/** Told the process that reads the document, and null when it ended: whoever has the deadline can kill it. */
export type OnChild = (pid: number | null) => void;

/**
 * Office, OpenDocument and EPUB through Xberg, in a process of its own (see extract-native.ts). Xberg gets a new
 * zip with only the parts that passed the limits: it finds entries through the central directory and `readZip`
 * through the local headers, so the original could show each of them a different file.
 */
async function readStdoutCapped(
  stream: ReadableStream<Uint8Array> | number | undefined,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) throw signal.reason ?? new Error("extraction timed out");
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason ?? new Error("extraction timed out");
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new ExtractError("the document output exceeds the size limit");
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(concat(chunks, total));
}

const RELATIONSHIP_TAG = /<(?:\w+:)?Relationship\s[^<>]*>/g;
const SLD_ID_TAG = /<(?:\w+:)?sldId\s[^<>]*>/g;
const ATTR_ID = /\sId\s*=\s*(["'])(.*?)\1/s;
const ATTR_TARGET = /\sTarget\s*=\s*(["'])(.*?)\1/s;
const ATTR_REL_ID = /\s\w+:id\s*=\s*(["'])(.*?)\1/s;

/**
 * Computes the presentation's slide display order as slide file numbers (`slideN.xml` -> `N`), bounded by
 * `maxSlides`, or `null` if this archive is not a PPTX or its slide-order metadata is missing/unparseable.
 * Runs inside the ZIP Worker so raw presentation XML never crosses to or is parsed on the main thread.
 */
function parseSlideOrder(parts: Map<string, Uint8Array>, maxSlides: number): number[] | null {
  const presentationBytes = parts.get("ppt/presentation.xml");
  const relsBytes = parts.get("ppt/_rels/presentation.xml.rels");
  if (!presentationBytes || !relsBytes) return null;
  const dec = new TextDecoder();
  const presentation = dec.decode(presentationBytes);
  const rels = dec.decode(relsBytes);
  const targets = new Map<string, number>();
  for (const tag of rels.match(RELATIONSHIP_TAG) ?? []) {
    const id = ATTR_ID.exec(tag)?.[2] ?? "";
    const target = ATTR_TARGET.exec(tag)?.[2] ?? "";
    const rawNum = /slide(\d+)\.xml$/.exec(target)?.[1];
    const slideNum = rawNum ? Number(rawNum) : Number.NaN;
    targets.set(id, Number.isSafeInteger(slideNum) && slideNum > 0 ? slideNum : Number.NaN);
  }
  const shown: number[] = [];
  for (const tag of presentation.match(SLD_ID_TAG) ?? []) {
    const relId = ATTR_REL_ID.exec(tag)?.[2] ?? "";
    const slideNum = targets.get(relId) ?? Number.NaN;
    if (!Number.isSafeInteger(slideNum) || slideNum <= 0) return null;
    shown.push(slideNum);
    if (shown.length > maxSlides) return null;
  }
  return shown.length ? shown : null;
}

/**
 * Phase A of zip-document extraction (runs inside a terminable Worker off the main thread): validates and
 * inflates only text parts within `limits`, repacks them into a clean uncompressed ZIP for Xberg, and
 * pre-computes any PPTX slide display order as a bounded integer array (never transferring raw XML to the
 * main thread). Spawns no child process.
 */
export function prepareZipArchive(
  bytes: Uint8Array,
  limits: ExtractLimits = DEFAULT_LIMITS,
  deadlineMs?: number,
): { stdin: Uint8Array; slideOrder: number[] | null } | null {
  const parts = readZip(bytes, (name) => TEXT_PART.test(name), limits, deadlineMs);
  if (!parts.size) return null;
  return {
    stdin: zipSync(Object.fromEntries(parts), { level: 0 }),
    slideOrder: parseSlideOrder(parts, limits.entries),
  };
}

async function runNativeExtract(
  stdin: Uint8Array,
  type: string,
  limits: ExtractLimits,
  slideOrder: number[] | null,
  onChild?: OnChild,
  signal?: AbortSignal,
): Promise<Page[]> {
  if (signal?.aborted)
    throw signal.reason instanceof Error ? signal.reason : new Error("extraction timed out");
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/extract-native.ts`, type, JSON.stringify(limits)],
    {
      cwd: import.meta.dir,
      env: {},
      stdin,
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const maxStdout = limits.stdoutBytes ?? MAX_STDOUT_BYTES;
  let reaped = false;
  const killAndReap = async () => {
    if (!reaped) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await child.exited.catch(() => {});
      reaped = true;
    }
  };
  const onAbort = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  let out: string;
  let code: number;
  try {
    onChild?.(child.pid);
    if (signal?.aborted) throw signal.reason ?? new Error("extraction timed out");
    out = await readStdoutCapped(child.stdout, maxStdout, signal);
    code = await child.exited;
    reaped = true;
    if (signal?.aborted) throw signal.reason ?? new Error("extraction timed out");
  } catch (err) {
    await killAndReap();
    if (signal?.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error("extraction timed out");
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    onChild?.(null);
  }
  if (code !== 0) throw new ExtractError("the document takes too much memory or time to read");
  let result: { pages: Page[] } | { error: string };
  try {
    result = JSON.parse(out) as { pages: Page[] } | { error: string };
  } catch {
    throw new ExtractError("the document extractor returned invalid output");
  }
  if ("error" in result) throw new ExtractError(result.error);
  return inSlideOrder(result.pages, slideOrder);
}

async function zipDocument(
  bytes: Uint8Array,
  type: string,
  limits: ExtractLimits,
  onChild?: OnChild,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<Page[]> {
  if (signal?.aborted) throw signal.reason ?? new Error("extraction timed out");
  const prepared = prepareZipArchive(bytes, limits, deadlineMs);
  if (!prepared) return [];
  if (signal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs))
    throw signal?.reason instanceof Error ? signal.reason : new Error("extraction timed out");
  return runNativeExtract(prepared.stdin, type, limits, prepared.slideOrder, onChild, signal);
}

/**
 * Phase B of zip-document extraction (runs directly under the main supervisor): executes ONLY the async
 * native Xberg subprocess on already-sanitized archive bytes with a hard timeout, guaranteeing the child
 * handle is always killed and reaped (`child.exited`) before settling.
 */
export async function extractPreparedZipDocument(
  stdin: Uint8Array,
  type: string,
  limits: ExtractLimits = DEFAULT_LIMITS,
  slideOrder: number[] | null = null,
  timeoutMs = EXTRACT_TIMEOUT_MS,
  onChild?: OnChild,
): Promise<Page[]> {
  if (timeoutMs <= 0) throw new Error("extraction timed out");
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("extraction timed out"));
  }, timeoutMs);
  try {
    const pages = await runNativeExtract(stdin, type, limits, slideOrder, onChild, controller.signal);
    return capped(pages, limits.textChars);
  } finally {
    clearTimeout(timer);
  }
}

/** Xberg numbers the slides by their files (slide1.xml, slide2.xml); reorder into presentation display order in O(n log n). */
function inSlideOrder(pages: Page[], slideOrder: number[] | null): Page[] {
  if (!slideOrder?.length) return pages;
  const shownPos = new Map<number, number>();
  for (let i = 0; i < slideOrder.length; i++) {
    const slideNum = slideOrder[i];
    if (slideNum === undefined || !Number.isSafeInteger(slideNum) || slideNum <= 0) return pages;
    if (!shownPos.has(slideNum)) shownPos.set(slideNum, i + 1);
  }
  const byFile = [...shownPos.keys()].sort((a, b) => a - b);
  return pages
    .map((p) => {
      const slideNum = byFile[p.page - 1];
      const target = slideNum !== undefined ? shownPos.get(slideNum) : undefined;
      return { ...p, page: target ?? p.page };
    })
    .sort((a, b) => a.page - b.page);
}

/** The page's main content as markdown, without navigation, scripts and other chrome. Nothing is fetched. */
async function html(source: string): Promise<Page[]> {
  const [{ Defuddle }, { parseHTML }] = await Promise.all([import("defuddle/node"), import("linkedom")]);
  // linkedom takes the first tag of a fragment as the document.
  const { document } = parseHTML(/<body[\s>]/i.test(source) ? source : `<html><body>${source}</body></html>`);
  const { title, content } = await Defuddle(document, "about:blank", {
    markdown: true,
    removeImages: true,
    useAsync: false,
  });
  // Defuddle takes the heading that repeats the title out of the content.
  const markdown = [title && `# ${title}`, content.trim()].filter(Boolean).join("\n\n");
  return markdown ? [{ page: 1, markdown }] : [];
}

/** Cuts the total text at the cap, page by page. */
export function capped(pages: Page[], max: number): Page[] {
  const out: Page[] = [];
  let left = max;
  for (const p of pages) {
    if (left <= 0) break;
    out.push(p.markdown.length > left ? { ...p, markdown: p.markdown.slice(0, left) } : p);
    left -= p.markdown.length;
  }
  return out;
}

/** Text per page of the file, by the detected type. A type without text (image, video) returns []. */
export async function extractPages(
  bytes: Uint8Array,
  type: string,
  limits: ExtractLimits = DEFAULT_LIMITS,
  onChild?: OnChild,
): Promise<Page[]> {
  let pages: Page[] = [];
  if (type === "application/pdf") pages = await pdf(bytes);
  else if (isZipDocument(type)) pages = await zipDocument(bytes, type, limits, onChild);
  else if (isTextual(type) || type === "text/html") {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, limits.textChars * 4));
    if (type === "text/html") pages = await html(text.slice(0, limits.textChars));
    else if (text.trim()) pages = [{ page: 1, markdown: text }];
  }
  return capped(pages, limits.textChars);
}

/**
 * Worker handler for Phase A zip preparation when `drive-extract-core.ts` is launched directly as a Worker.
 * Ignores messages without `zipPrep`, so importing this module from `extract-worker.ts` has no effect.
 */
if (!Bun.isMainThread) {
  const scope = globalThis as unknown as Pick<Worker, "addEventListener" | "postMessage">;
  scope.addEventListener("message", (e: MessageEvent<unknown>) => {
    const data = e.data;
    if (!data || typeof data !== "object" || !("zipPrep" in data)) return;
    const { bytes, limits } = data as { zipPrep: true; bytes: Uint8Array; limits: ExtractLimits };
    try {
      const prepared = prepareZipArchive(bytes, limits);
      if (!prepared) {
        scope.postMessage({ ok: true, empty: true });
        return;
      }
      scope.postMessage({ ok: true, empty: false, stdin: prepared.stdin, slideOrder: prepared.slideOrder }, [
        prepared.stdin.buffer as ArrayBuffer,
      ]);
    } catch (err) {
      scope.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}
