import type { PluginCard } from "@vanr/contract";
import { z } from "zod";

const MAX_URL_CHARS = 2_048;

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isHttpUrl(raw: string): boolean {
  if (hasControlChar(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isSafePluginCardHref(raw: string): boolean {
  if (hasControlChar(raw)) return false;
  if (raw.startsWith("/")) {
    return !raw.startsWith("//") && !raw.startsWith("/\\");
  }
  return isHttpUrl(raw);
}

const cardToneSchema = z.enum(["neutral", "info", "success", "warning", "danger"]);

const cardSchema = z.strictObject({
  $schema: z.literal("vanr.card.v1"),
  title: z.string().trim().min(1).max(160),
  subtitle: z.string().max(320).optional(),
  tone: cardToneSchema.optional(),
  metrics: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(60),
        value: z.string().min(1).max(60),
        delta: z.string().max(40).optional(),
        tone: cardToneSchema.optional(),
      }),
    )
    .max(8)
    .optional(),
  fields: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(80),
        value: z.string().max(500),
      }),
    )
    .max(16)
    .optional(),
  table: z
    .strictObject({
      columns: z.array(z.string().min(1).max(80)).min(1).max(12),
      rows: z.array(z.array(z.string().max(500)).max(12)).max(50),
    })
    .refine((table) => table.rows.every((row) => row.length === table.columns.length), {
      message: "each table row must match column count",
    })
    .optional(),
  links: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(80),
        href: z.string().min(1).max(MAX_URL_CHARS).refine(isSafePluginCardHref, "unsafe link URL"),
      }),
    )
    .max(8)
    .optional(),
  callout: z.string().max(1_000).optional(),
});

export function parsePluginCard(raw: unknown): PluginCard | null {
  const parsed = cardSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
