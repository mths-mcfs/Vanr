import { useApiQuery } from "@vanr/client/react";
import type { Channel, Sector } from "@vanr/contract";
import { SECTOR_TONES, SectorBadge, type SectorTone } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

type WithSector = Channel & { sectorId?: string | null };

export const channelSectorId = (channel: Channel | undefined): string | null =>
  (channel as WithSector | undefined)?.sectorId ?? null;

export function useChannelSector(workspaceId: string, channel: Channel | undefined): Sector | null {
  const sectorId = channelSectorId(channel);
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} }, { enabled: sectorId !== null });
  if (sectorId === null) return null;
  return sectors.data?.find((sector) => sector.id === sectorId) ?? null;
}

export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export function SectorCue({ workspaceId, sector }: { workspaceId: string; sector: Sector | null }) {
  const t = useMessages("chat");
  if (sector === null) return null;
  const paused = sector.status === "paused";
  return (
    <>
      <AppLink
        className="chat__sector"
        route="sector"
        params={{ workspaceId, sectorId: sector.id }}
        aria-label={t(paused ? "sector.linkPaused" : "sector.link", { name: sector.name })}
      >
        <SectorBadge
          name={sector.name}
          tone={sectorTone(sector.id)}
          pausedLabel={paused ? t("sector.paused") : undefined}
        />
      </AppLink>
      {paused && (
        <p className="chat__sector-note" role="status">
          {t("sector.pausedNote", { name: sector.name })}
        </p>
      )}
    </>
  );
}
