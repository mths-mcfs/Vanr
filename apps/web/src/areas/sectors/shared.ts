// What the sector screens share that needs no React: the tone and icon a sector wears, the list's search,
// which channels and wiki pages belong to a sector, and the budget a person typed.
import type { Channel, Sector, WikiPageSummary } from "@vanr/contract";
import { SECTOR_TONES, type SectorTone } from "@vanr/ui";
import {
  Blocks,
  Code,
  Cog,
  Gavel,
  Headset,
  type LucideIcon,
  Megaphone,
  Palette,
  Printer,
  ShoppingCart,
  Tag,
  Truck,
  Users,
  Wallet,
  Warehouse,
} from "lucide-react";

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

/** The word stems that say what a sector does, in English and Portuguese, and the glyph each one wears. */
const ICON_STEMS: readonly (readonly [LucideIcon, readonly string[]])[] = [
  [Wallet, ["financ", "billing", "account", "contab", "fiscal", "pagament", "payment", "tesour", "treasur"]],
  [Headset, ["support", "suport", "atendiment", "help", "ajuda", "servic", "customer", "cliente"]],
  [Tag, ["sale", "vend", "comercial", "commercial"]],
  [ShoppingCart, ["purchas", "compra", "procure", "suprimento", "supply"]],
  [Truck, ["ship", "logist", "envio", "entrega", "deliver", "expedi", "frete", "freight"]],
  [Warehouse, ["wholesale", "atacad", "estoq", "stock", "inventor", "warehouse", "armaz"]],
  [Printer, ["print", "grafic", "impress"]],
  [Megaphone, ["marketing", "brand", "marca", "comunica", "growth"]],
  [Users, ["people", "pessoa", "hr", "rh", "recruit", "recrut", "talent", "talento"]],
  [Gavel, ["legal", "jurid", "complian"]],
  [Code, ["engineer", "engenhar", "tech", "tecnolog", "developer", "desenvolv", "software"]],
  [Palette, ["design", "creative", "criac", "criativ"]],
  [Cog, ["opera", "ops", "admin"]],
];

/** The glyph a sector wears beside its tone: read from the words of its name and slug, Blocks otherwise. */
export function iconOf(sector: Pick<Sector, "name" | "slug">): LucideIcon {
  const words = `${sector.name} ${sector.slug}`
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  const found = ICON_STEMS.find(([, stems]) =>
    words.some((word) => stems.some((stem) => word.startsWith(stem))),
  );
  return found?.[0] ?? Blocks;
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

/** A sector's exception channels: the ones the server says belong to it, by name. */
export function sectorChannels(channels: readonly Channel[], sectorId: string): Channel[] {
  return channels
    .filter((channel) => channel.sectorId === sectorId)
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
