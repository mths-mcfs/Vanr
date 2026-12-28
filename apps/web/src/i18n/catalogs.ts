import type account from "../messages/account/en.ts";
import type agents from "../messages/agents/en.ts";
import type chat from "../messages/chat/en.ts";
import type common from "../messages/common/en.ts";
import type control from "../messages/control/en.ts";
import type debates from "../messages/debates/en.ts";
import type decisions from "../messages/decisions/en.ts";
import type desk from "../messages/desk/en.ts";
import type errors from "../messages/errors/en.ts";
import type files from "../messages/files/en.ts";
import type inbox from "../messages/inbox/en.ts";
import type processes from "../messages/processes/en.ts";
import type sectors from "../messages/sectors/en.ts";
import type settings from "../messages/settings/en.ts";
import type shell from "../messages/shell/en.ts";
import type wiki from "../messages/wiki/en.ts";
import type work from "../messages/work/en.ts";
import { AREAS } from "../routes.ts";
import type { Catalog } from "./format.ts";
import type { Locale } from "./locales.ts";

export const NAMESPACES = [...AREAS, "common", "errors", "settings", "inbox"] as const;
export type Namespace = (typeof NAMESPACES)[number];

export type Catalogs = {
  account: typeof account;
  shell: typeof shell;
  chat: typeof chat;
  desk: typeof desk;
  agents: typeof agents;
  wiki: typeof wiki;
  files: typeof files;
  work: typeof work;
  debates: typeof debates;
  control: typeof control;
  sectors: typeof sectors;
  processes: typeof processes;
  decisions: typeof decisions;
  common: typeof common;
  errors: typeof errors;
  settings: typeof settings;
  inbox: typeof inbox;
};

type Tracked<T> = Promise<T> & { status?: "pending" | "fulfilled" | "rejected"; value?: T; reason?: unknown };

const loading = new Map<string, Tracked<Catalog>>();

export function loadCatalog(namespace: Namespace, locale: Locale): Promise<Catalog> {
  const id = `${namespace}/${locale}`;
  let pending = loading.get(id);
  if (pending === undefined) {
    const tracked: Tracked<Catalog> = import(`../messages/${namespace}/${locale}.ts`).then(
      (module: { default: Catalog }) => module.default,
    );
    tracked.status = "pending";
    tracked.then(
      (catalog) => {
        tracked.status = "fulfilled";
        tracked.value = catalog;
      },
      (reason: unknown) => {
        tracked.status = "rejected";
        tracked.reason = reason;
      },
    );
    loading.set(id, tracked);
    pending = tracked;
  }
  return pending;
}

export function preloadCatalogs(namespaces: readonly Namespace[], locale: Locale): Promise<unknown> {
  return Promise.all(namespaces.map((namespace) => loadCatalog(namespace, locale)));
}

export function requestedNamespaces(): Namespace[] {
  const names = new Set([...loading.keys()].map((id) => id.split("/")[0]));
  return NAMESPACES.filter((namespace) => names.has(namespace));
}
