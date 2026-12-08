// What the decision screens share: the workspace's sectors by id (name, tone, paused), the signed-in
// person and what they may resolve, and the pieces every item wears (its sector, its effect, its age).
import { useApiQuery } from "@vanr/client/react";
import { can, type DecisionItem, type Role, type Sector } from "@vanr/contract";
import { EffectScaleBar, SECTOR_TONES, SectorBadge, type SectorTone } from "@vanr/ui";
import { useMemo } from "react";
import { namesOtherSector } from "../../frame/waiting.ts";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useSession } from "../../session/react.tsx";

/** A day: an item due sooner than this is urgent. */
const URGENT_MS = 86_400_000;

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

/** The workspace's live sectors. Until they load (or when they can't), an item shows no sector badge. */
export function useSectors(workspaceId: string): Sectors {
  const query = useApiQuery("listSectors", { workspaceId });
  return useMemo(() => {
    const list = (query.data ?? []).filter((sector) => sector.archivedAt === null);
    const map = new Map(list.map((sector) => [sector.id, sector]));
    return { list, byId: (sectorId) => (sectorId === null ? undefined : map.get(sectorId)) };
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
 * item's sector unless it is a debate naming another sector. The server decides; this only keeps the answer form
 * away from who would be refused.
 * An approval's item asks the approval itself (`decidable`).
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

export function SectorTag({ sectors, sectorId }: { sectors: Sectors; sectorId: string | null }) {
  const t = useMessages("decisions");
  const sector = sectors.byId(sectorId);
  if (sector === undefined) return null;
  return (
    <SectorBadge
      name={sector.name}
      tone={sectorTone(sector.id)}
      {...(sector.status === "paused" && { pausedLabel: t("sector.paused") })}
    />
  );
}

export function EffectTag({ effect }: { effect: DecisionItem["effect"] }) {
  const t = useMessages("decisions");
  if (effect === null) return null;
  return <EffectScaleBar effect={effect} label={t("effect.label")} description={t(`effect.${effect}`)} />;
}

/** How pressing an open item is: past its due time, due within a day, or neither. */
export function useUrgency(): (item: Pick<DecisionItem, "dueAt" | "status">) => "overdue" | "soon" | null {
  const clock = useClock();
  return (item) => {
    if (item.status !== "pending" || item.dueAt === null) return null;
    const left = Date.parse(item.dueAt) - clock.now();
    if (Number.isNaN(left)) return null;
    if (left <= 0) return "overdue";
    return left <= URGENT_MS ? "soon" : null;
  };
}

/** When the item was asked, and when it is due if that presses. */
export function ItemTiming({ item }: { item: Pick<DecisionItem, "createdAt" | "dueAt" | "status"> }) {
  const t = useMessages("decisions");
  const when = useRelativeTime();
  const urgency = useUrgency()(item);
  return (
    <span className="decision-timing">
      <span>{t("item.asked", { when: when(item.createdAt) })}</span>
      {urgency !== null && item.dueAt !== null && (
        <span className="decision-timing__due" data-urgency={urgency}>
          {urgency === "overdue" ? t("item.overdue") : t("item.dueSoon", { when: when(item.dueAt) })}
        </span>
      )}
    </span>
  );
}
