import { useQueryClient } from "@tanstack/react-query";
import { type KeyPrefix, prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { ActorRef, Role, WikiPageSummary } from "@vanr/contract";
import { resolveTarget } from "@vanr/engine/wiki/links";
import { AgentSigil, Avatar } from "@vanr/ui";
import { useCallback, useMemo } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

export const TITLE_MAX = 200;
export const FOLDER_MAX = 200;
export const BODY_MAX = 500_000;
export const SEARCH_MAX = 200;
export const TAGS_MAX = 20;
export const TAG_LENGTH = 40;
export const REFRESH_MS = 60_000;

const newlyCreated = new Set<string>();

export function markNewlyCreated(workspaceId: string, slug: string): void {
  if (newlyCreated.size > 32) newlyCreated.clear();
  newlyCreated.add(`${workspaceId}/${slug}`);
}

export function consumeNewlyCreated(workspaceId: string, slug: string): boolean {
  return newlyCreated.delete(`${workspaceId}/${slug}`);
}

const WIKI_READS = [
  "listWikiPages",
  "getWikiSearch",
  "getWikiPage",
  "getWikiPageHistory",
  "getWikiPageProvenance",
  "getWikiPagePanel",
  "getWikiPageAnnotations",
  "getWikiPageDiff",
  "getWikiReads",
  "getWikiTrash",
  "listWikiProps",
  "listWikiAttachments",
] as const;

export function useWikiRefresh(workspaceId: string): () => Promise<void> {
  const client = useVanrClient();
  const queries = useQueryClient();
  return useCallback(async () => {
    const prefixes: KeyPrefix[] = WIKI_READS.map(
      (method) => ({ method, args: { workspaceId } }) as KeyPrefix,
    );
    await Promise.all(
      prefixes.map((prefix) => queries.invalidateQueries({ queryKey: prefixKey(client, prefix) })),
    );
  }, [client, queries, workspaceId]);
}

export function useRole(workspaceId: string): { role: Role; userId: string | undefined } {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { role, userId: me?.user.id };
}

export function useActorName(workspaceId: string): (actor: ActorRef) => string {
  const t = useMessages("wiki");
  const members = useApiQuery("listMembers", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const member of members.data ?? []) names.set(`person:${member.userId}`, member.name);
    for (const agent of agents.data ?? []) names.set(`agent:${agent.id}`, agent.name);
    return (actor: ActorRef) => names.get(`${actor.type}:${actor.id}`) ?? t("actor.unknown");
  }, [members.data, agents.data, t]);
}

export function ActorFace({
  actor,
  name,
  size = "sm",
}: {
  actor: ActorRef;
  name: string;
  size?: "sm" | "md";
}) {
  return actor.type === "agent" ? (
    <AgentSigil agentId={actor.id} name={name} size={size} aria-hidden="true" />
  ) : (
    <Avatar name={name} size={size} aria-hidden="true" />
  );
}

export function linkResolver(pages: readonly WikiPageSummary[]): (target: string) => string | null {
  const candidates = pages.map((page) => ({
    slug: page.slug,
    title: page.title,
    folder: page.folder,
    aliases: page.altTitles,
    restricted: page.restricted,
  }));
  return (target) => resolveTarget(target, candidates)?.slug ?? null;
}

export function plainSnippet(text: string): string {
  return text.replace(
    /!?\[\[([^\]|#]*)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/g,
    (_match, target: string, anchor: string | undefined, label: string | undefined) =>
      label ?? `${target}${anchor === undefined ? "" : ` › ${anchor.slice(1).replace(/^\^/, "")}`}`.trim(),
  );
}

export function splitPath(path: string): { folder: string; title: string } {
  const parts = path
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const title = parts.pop() ?? "";
  return { folder: parts.join("/"), title };
}

export function parseList(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim().replace(/^#/, ""))
    .filter((part) => part !== "");
}

type Translate = ReturnType<typeof useMessages<"wiki">>;

export function versionNote(note: string, t: Translate): string {
  const renamed = /^renamed from "(.*)"$/s.exec(note);
  if (renamed) return t("note.renamed", { title: renamed[1] ?? "" });
  const restored = /^(?:restored version |restore:v)(\d+)$/.exec(note);
  if (restored) return t("note.restored", { version: restored[1] ?? "" });
  const relinked = /^link: "(.*)" → "(.*)"$/s.exec(note);
  if (relinked) return t("note.relinked", { from: relinked[1] ?? "", to: relinked[2] ?? "" });
  const linked = /^link to (.+)$/.exec(note);
  if (linked) return t("note.linked", { page: linked[1] ?? "" });
  if (/^proposal \S+$/.test(note)) return t("note.proposal");
  // The live draft's publish: the button, a quiet spell, or everyone leaving; "+N" counts the co-authors.
  const live = /^(publish|idle|session)(?: \+(\d+))?$/.exec(note);
  if (live) {
    const kind = live[1] === "idle" ? "note.idle" : live[1] === "session" ? "note.session" : "note.publish";
    const text = t(kind);
    return live[2] === undefined ? text : t("note.withOthers", { text, count: Number(live[2]) });
  }
  if (note === "meta") return t("note.meta");
  if (note === "import" || note === "wiki import") return t("note.import");
  if (note === "promoted") return t("note.promoted");
  if (note === "promoted with an exception") return t("note.promotedException");
  const template = /^applied template "(.*)"$/s.exec(note);
  if (template) return t("note.template", { title: template[1] ?? "" });
  return note;
}

export type ImportFile = { path: string; text: string };

const IMPORT_FILES_MAX = 500;
const IMPORT_PATH_MAX = 500;
const IMPORT_FILE_MAX = BODY_MAX + 10_000;
/** Leaves headroom below the server's 32 MiB JSON limit. */
const IMPORT_BATCH_BYTES = 24_000_000;
const encoder = new TextEncoder();
const weight = (file: ImportFile) => encoder.encode(JSON.stringify(file)).length + 1;

/** Splits imports into batches; excludes oversized files and >500-char paths in tooLarge. */
export function importBatches(files: readonly ImportFile[]): {
  batches: ImportFile[][];
  tooLarge: string[];
  skipped: number;
} {
  const batches: ImportFile[][] = [];
  const tooLarge: string[] = [];
  let skipped = 0;
  let current: ImportFile[] = [];
  let size = 0;
  for (const file of files) {
    if (!/\.md$/i.test(file.path)) {
      skipped += 1;
      continue;
    }
    if (file.text.length > IMPORT_FILE_MAX || file.path.length > IMPORT_PATH_MAX) {
      tooLarge.push(file.path);
      continue;
    }
    const bytes = weight(file);
    if (current.length === IMPORT_FILES_MAX || (current.length > 0 && size + bytes > IMPORT_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += bytes;
  }
  if (current.length > 0) batches.push(current);
  return { batches, tooLarge, skipped };
}
