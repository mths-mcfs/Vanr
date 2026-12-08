// What the sector screens share that needs no React: the tone a sector wears, the list's search, which
// channels and wiki pages belong to a sector, and the budget a person typed.
import type { Channel, Sector, WikiPageSummary } from "@vanr/contract";
import { SECTOR_TONES, type SectorTone } from "@vanr/ui";

/** The server's own limits on a sector's fields: the forms stop at them instead of being refused. */
export const NAME_MAX = 80;
export const BUDGET_MAX = 1_000_000;
export const DESCRIPTION_MAX = 2_000;
export const REASON_MAX = 500;

/** The same sector always wears the same tone, picked from its id. */
export function toneOf(id: string): SectorTone {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export const isArchived = (sector: Pick<Sector, "archivedAt">) => sector.archivedAt !== null;
export const isPaused = (sector: Pick<Sector, "status">) => sector.status === "paused";

/** The sectors whose name, slug or description holds the search, in name order. */
export function filterSectors(sectors: readonly Sector[], search: string): Sector[] {
  const needle = search.trim().toLocaleLowerCase();
  return sectors
    .filter(
      (sector) =>
        needle === "" ||
        [sector.name, sector.slug, sector.description].join("\n").toLocaleLowerCase().includes(needle),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A sector's exception channels: the ones named after its slug, `#<slug>` or `#<slug>-<anything>`.
 * A channel has no sector of its own, so the name is the link.
 */
export function sectorChannels(channels: readonly Channel[], slug: string): Channel[] {
  return channels
    .filter((channel) => channel.name === slug || channel.name.startsWith(`${slug}-`))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const KIND_ORDER = { policy: 0, faq_external: 1, doc: 2 } as const;

/** The wiki pages of a sector: its policies first, then its FAQ, then the rest, each by title. */
export function sectorPages(pages: readonly WikiPageSummary[], sectorId: string): WikiPageSummary[] {
  return pages
    .filter((page) => page.sectorId === sectorId)
    .sort(
      (a, b) =>
        KIND_ORDER[a.docKind ?? "doc"] - KIND_ORDER[b.docKind ?? "doc"] || a.title.localeCompare(b.title),
    );
}

/** A monthly cap as typed: blank is no cap, otherwise dollars from 0 to the server's ceiling. */
export function parseBudget(text: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") return { ok: true, value: null };
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 && value <= BUDGET_MAX ? { ok: true, value } : { ok: false };
}
