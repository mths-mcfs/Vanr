import { useQueryClient } from "@tanstack/react-query";
import { type KeyPrefix, prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { ActorRef, FileKind } from "@vanr/contract";
import { AgentSigil, Avatar, Tile } from "@vanr/ui";
import { Code, FileDiff, FileText, type LucideIcon, Paperclip, Table2, Workflow } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useMessages } from "../../i18n/react.tsx";

export { relativeTime, useRelativeTime } from "../../i18n/relative-time.tsx";

export const FILE_KINDS: readonly FileKind[] = ["document", "table", "diff", "diagram", "html", "file"];

export const KIND_ICON: Record<FileKind, LucideIcon> = {
  document: FileText,
  table: Table2,
  diff: FileDiff,
  diagram: Workflow,
  html: Code,
  file: Paperclip,
};

export function KindTile({ kind, size = "sm" }: { kind: FileKind; size?: "sm" | "md" }) {
  return <Tile icon={KIND_ICON[kind]} size={size} className="files-kind" />;
}

export const TITLE_MAX = 200;
export const DOCUMENT_MAX = 1_000_000;

export function useActorName(workspaceId: string): (actor: ActorRef) => string {
  const t = useMessages("files");
  const members = useApiQuery("listMembers", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const member of members.data ?? []) names.set(`person:${member.userId}`, member.name);
    for (const agent of agents.data ?? []) names.set(`agent:${agent.id}`, agent.name);
    return (actor: ActorRef) => names.get(`${actor.type}:${actor.id}`) ?? t("actor.unknown");
  }, [members.data, agents.data, t]);
}

export function ActorFace({ actor, name }: { actor: ActorRef; name: string }) {
  return actor.type === "agent" ? (
    <AgentSigil agentId={actor.id} name={name} size="sm" aria-hidden="true" />
  ) : (
    <Avatar name={name} size="sm" aria-hidden="true" />
  );
}

export function formatBytes(bytes: number, locale: string): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: units[unit],
    unitDisplay: "short",
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const words = query
    .split(/\s+/)
    .map((word) => word.replace(/^"|"$/g, ""))
    .filter((word) => word.length >= 2 && !word.startsWith("-") && !/^[a-z]+:/i.test(word))
    .map(fold)
    .filter((word) => word !== "");
  if (words.length === 0) return [{ text, hit: false }];
  const folded = fold(text);
  // Folding can change the length (a decomposed letter); fall back to no marks then.
  if (folded.length !== text.length) return [{ text, hit: false }];
  const marks = new Array<boolean>(text.length).fill(false);
  for (const word of words) {
    for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + word.length)) {
      marks.fill(true, at, at + word.length);
    }
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1);
    if (last !== undefined && last.hit === marks[i]) last.text += text[i];
    else parts.push({ text: text[i] ?? "", hit: marks[i] ?? false });
  }
  return parts;
}

export function Marked({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlightParts(text, query).map((part, index) =>
        part.hit ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text never move.
          <mark key={index} className="files-mark">
            {part.text}
          </mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text never move.
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** Refetches what a change made stale, named by method and arguments as in `invalidates`. */
export function useRefetch(): (prefixes: readonly KeyPrefix[]) => Promise<void> {
  const client = useVanrClient();
  const queries = useQueryClient();
  return useCallback(
    async (prefixes) => {
      await Promise.all(
        prefixes.map((prefix) => queries.invalidateQueries({ queryKey: prefixKey(client, prefix) })),
      );
    },
    [client, queries],
  );
}
