// Browser storage is read through a schema and never trusted; blocked storage remembers nothing and breaks nothing.
import { PRODUCT } from "@vanr/product";
import type { z } from "zod";

export type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const STORAGE_KEYS = {
  locale: `${PRODUCT.storagePrefix}locale`,
  theme: `${PRODUCT.storagePrefix}theme`,
  appearance: `${PRODUCT.storagePrefix}appearance`,
  sidebar: `${PRODUCT.storagePrefix}sidebar`,
  lastWorkspace: `${PRODUCT.storagePrefix}lastWorkspace`,
  drafts: `${PRODUCT.storagePrefix}drafts`,
  filesView: `${PRODUCT.storagePrefix}files.view`,
  /** Files: the upload session of each file being sent, so a reload can go on from where it stopped. */
  uploads: `${PRODUCT.storagePrefix}files.uploads`,
  wikiTreeExpanded: `${PRODUCT.storagePrefix}wiki.tree.expanded`,
} as const;

/** A store that keeps values for the life of the page: the fallback when the browser's is blocked. */
export function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

export function browserStore(kind: "localStorage" | "sessionStorage"): KeyValueStore {
  try {
    const store = globalThis[kind];
    const probe = `${PRODUCT.storagePrefix}probe`;
    store.setItem(probe, "1");
    store.removeItem(probe);
    return store;
  } catch {
    return memoryStore();
  }
}

export function readStored<T>(store: KeyValueStore, key: string, schema: z.ZodType<T>): T | undefined {
  let text: string | null;
  try {
    text = store.getItem(key);
  } catch {
    return undefined;
  }
  if (text === null) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function writeStored(store: KeyValueStore, key: string, value: unknown): void {
  try {
    if (value === undefined) store.removeItem(key);
    else store.setItem(key, JSON.stringify(value));
  } catch {
    // Blocked or full: the choice simply lasts for this page.
  }
}
