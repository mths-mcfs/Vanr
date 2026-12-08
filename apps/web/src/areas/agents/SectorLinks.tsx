// Where an agent's budget and operational connectors live now: the sectors. A short line says so, then a
// link to the sectors and one to each sector active in the workspace, with a paused one marked. The list
// is a help, not a gate: while it loads or if it fails, the link to the sectors stays.
import { useApiQuery } from "@vanr/client/react";
import type { Sector } from "@vanr/contract";
import { SECTOR_TONES, SectorBadge, type SectorTone } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

/** A sector's tone, the same on every screen: picked from its id. */
export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/** The sectors that work today: not archived. */
export const liveSectors = (sectors: readonly Sector[]) =>
  sectors.filter((sector) => sector.archivedAt === null);

export function SectorLinks({ workspaceId, text }: { workspaceId: string; text: string }) {
  const t = useMessages("agents");
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} });
  const live = liveSectors(sectors.data ?? []);
  return (
    <div className="agent-sectors">
      <p className="page__muted">{text}</p>
      <ul className="agent-sectors__list" aria-label={t("sectors.list")}>
        <li>
          <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
            {t("sectors.open")}
          </AppLink>
        </li>
        {live.map((sector) => (
          <li key={sector.id}>
            <AppLink
              className="agent-sectors__link"
              route="sector"
              params={{ workspaceId, sectorId: sector.id }}
              aria-label={t(sector.status === "paused" ? "sectors.pausedOne" : "sectors.one", {
                name: sector.name,
              })}
            >
              <SectorBadge
                name={sector.name}
                tone={sectorTone(sector.id)}
                pausedLabel={sector.status === "paused" ? t("sectors.paused") : undefined}
              />
            </AppLink>
          </li>
        ))}
      </ul>
    </div>
  );
}
