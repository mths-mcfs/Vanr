// Extraction worker: the PDF parser and the zip run off the server thread, with a deadline (the
// caller ends the Worker when the deadline passes).
import { DEFAULT_LIMITS, extractPages } from "./drive-extract-core";

declare const self: Worker;

self.onmessage = async (e: MessageEvent<{ bytes: Uint8Array; type: string }>) => {
  try {
    const { bytes, type } = e.data;
    const pages = await extractPages(bytes, type, DEFAULT_LIMITS, (child) => postMessage({ child }));
    postMessage({ ok: true, pages });
  } catch (err) {
    postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
