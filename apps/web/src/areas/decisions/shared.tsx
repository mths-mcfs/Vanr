// What the decision screens share: the workspace's sectors and processes by id, the signed-in person and
// what they may resolve, and what every item wears at its head (its tile, where it came from, when it is due).
import { useApiQuery } from "@vanr/client/react";
import { can, type DecisionItem, type DecisionKind, type Role, type Sector } from "@vanr/contract";
import { SECTOR_TONES, type SectorTone, Tile, type TileSize } from "@vanr/ui";
import {
  BookOpen,
  CircleHelp,
  Headset,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { useMemo } from "react";
import { namesOtherSector } from "../../frame/waiting.ts";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useSession } from "../../session/react.tsx";

/** How far ahead a due date is still named by its weekday ("until Friday"). */
const WEEK_MS = 6 * 86_400_000;

/** A sector always wears the same tone: picked from its id, so every screen agrees. */
export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export type Sectors = {
  list: readonly Sector[];
  byId: (sectorId: string | null) => Sector | undefined;
};

/** The workspace's live sectors. Until they load (or when they can't), an item names no sector. */
export function useSectors(workspaceId: string): Sectors {
  const query = useApiQuery("listSectors", { workspaceId });
  return useMemo(() => {
    const list = (query.data ?? []).filter((sector) => sector.archivedAt === null);
    const map = new Map(list.map((sector) => [sector.id, sector]));
    return { list, byId: (sectorId) => (sectorId === null ? undefined : map.get(sectorId)) };
  }, [query.data]);
}

/** The process an item came from, by the id its payload names; null when it names none or it can't be read. */
export type Processes = { nameOf: (item: Pick<DecisionItem, "payload">) => string | null };

export function useProcesses(workspaceId: string): Processes {
  const query = useApiQuery("listProcesses", { workspaceId }, { retry: false });
  return useMemo(() => {
    const map = new Map((query.data ?? []).map((process) => [process.id, process.name]));
    return {
      nameOf: (item) => {
        const id = item.payload.processId;
        return typeof id === "string" ? (map.get(id) ?? null) : null;
      },
    };
  }, [query.data]);
}

export type Me = { userId: string; role: Role };

export function useMe(workspaceId: string): Me {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { userId: me?.user.id ?? "", role };
}

/** Whether the person may resolve an item: yes, no, not known yet, or the check failed (with a retry). */
export type MayResolve = { state: "yes" | "no" | "loading" } | { state: "failed"; retry: () => void };

/**
 * Whether the person may resolve an item that is not an approval: a workspace admin, or a lead of the
 * item's sector unless it is a debate naming another sector. The server decides; this only keeps the answer
 * away from who would be refused. An approval's item asks the approval itself (`decidable`).
 */
export function useMayResolve(
  workspaceId: string,
  item: Pick<DecisionItem, "kind" | "payload" | "sectorId">,
): MayResolve {
  const me = useMe(workspaceId);
  const admin = can(me.role, "configure");
  const sectorId = item.kind === "action_approval" || admin || namesOtherSector(item) ? null : item.sectorId;
  const members = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: sectorId ?? "" },
    { enabled: sectorId !== null, retry: false },
  );
  if (admin) return { state: "yes" };
  if (sectorId === null) return { state: "no" };
  if (members.data === undefined)
    return members.isError ? { state: "failed", retry: () => void members.refetch() } : { state: "loading" };
  const lead = members.data.some((member) => member.userId === me.userId && member.role === "lead");
  return { state: lead ? "yes" : "no" };
}

/** The glyph of each kind, on the tone of the sector the item comes from. */
const KIND_ICONS: Record<DecisionKind, LucideIcon> = {
  action_approval: ShieldCheck,
  knowledge_gap: CircleHelp,
  process_ask: ListChecks,
  cross_sector_debate: MessagesSquare,
  premise_challenged: TriangleAlert,
  wiki_promote_conflict: BookOpen,
  desk_handoff: Headset,
};

export function ItemTile({ item, size }: { item: Pick<DecisionItem, "kind" | "sectorId">; size?: TileSize }) {
  return (
    <Tile
      tone={item.sectorId === null ? "ink" : sectorTone(item.sectorId)}
      icon={KIND_ICONS[item.kind]}
      {...(size !== undefined && { size })}
    />
  );
}

/** Under the item's name: its sector and the process it came from, or its kind when no process is known. */
export function useOrigin(
  sectors: Sectors,
  processes: Processes,
): (item: Pick<DecisionItem, "kind" | "sectorId" | "payload">) => string {
  const t = useMessages("decisions");
  return (item) => {
    const kind = t(`kind.${item.kind}`);
    const sector = sectors.byId(item.sectorId)?.name;
    if (sector === undefined) return kind;
    const process = processes.nameOf(item);
    return process === null ? t("origin.sector", { sector, kind }) : t("origin.process", { sector, process });
  };
}

export type Due = { text: string; pressing: boolean };

/**
 * When an open item is due, in words: late or due today press (the decision tone); a later day is only said.
 * A closed item, or one with no due time, says nothing.
 */
export function useDue(): (item: Pick<DecisionItem, "dueAt" | "status">) => Due | null {
  const t = useMessages("decisions");
  const { locale } = useLocale();
  const clock = useClock();
  return (item) => {
    if (item.status !== "pending" || item.dueAt === null) return null;
    const due = Date.parse(item.dueAt);
    if (Number.isNaN(due)) return null;
    const now = clock.now();
    if (due <= now) return { text: t("due.late"), pressing: true };
    if (new Date(due).toDateString() === new Date(now).toDateString())
      return { text: t("due.today"), pressing: true };
    if (due - now <= WEEK_MS)
      return {
        text: t("due.weekday", { day: new Intl.DateTimeFormat(locale, { weekday: "long" }).format(due) }),
        pressing: false,
      };
    return {
      text: t("due.date", {
        date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(due),
      }),
      pressing: false,
    };
  };
}
