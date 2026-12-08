// The sector a channel belongs to (its exception chat), and whether that sector is paused. While its kill
// switch holds, the sector's agents don't answer or use tools there, so the channel says so at the top and
// an agent's "budget ran out" note reads as the pause it really is.
import { useApiQuery } from "@vanr/client/react";
import type { Channel, Sector } from "@vanr/contract";
import { SECTOR_TONES, SectorBadge, type SectorTone } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

/** A channel as the server may send it: with the sector it belongs to, once the server says. */
type WithSector = Channel & { sectorId?: string | null };

/** The id of the sector a channel belongs to; null for a channel of no sector. */
export const channelSectorId = (channel: Channel | undefined): string | null =>
  (channel as WithSector | undefined)?.sectorId ?? null;

/** The sector of one channel, asked for only when the channel has one. Null while unknown. */
export function useChannelSector(workspaceId: string, channel: Channel | undefined): Sector | null {
  const sectorId = channelSectorId(channel);
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} }, { enabled: sectorId !== null });
  if (sectorId === null) return null;
  return sectors.data?.find((sector) => sector.id === sectorId) ?? null;
}

/**
 * The template an agent's note is read with. The server writes "my monthly budget ran out" for a run its
 * sector stopped too (paused or over its budget); in a channel whose sector is paused, that is the pause.
 */
export function pausedTemplate(template: string, sector: Pick<Sector, "status"> | null): string {
  return template === "run.budgetExhausted" && sector?.status === "paused" ? "run.sectorPaused" : template;
}

/** A sector's tone, the same on every screen: picked from its id. */
export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/** The channel's sector beside its topic, linked to the sector; a paused one also says what that means here. */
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
