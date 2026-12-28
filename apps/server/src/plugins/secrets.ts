import { hkdfSync } from "node:crypto";
import type { schema } from "@vanr/engine/db";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import type { AppDeps } from "../context";

export type PluginRow = typeof schema.pluginInstallations.$inferSelect;
export const PLUGIN_TOKEN_PREFIX = "vanrplg_";

const sealers = new Map<string, Sealer>();

export function sealerOf(deps: AppDeps): Sealer {
  let s = sealers.get(deps.config.authSecret);
  if (!s) {
    s = createSealer(deps.config.authSecret, "plugins");
    sealers.set(deps.config.authSecret, s);
  }
  return s;
}

export function deriveWebhookSecret(deps: AppDeps, installationId: string, webhookName: string): string {
  return Buffer.from(
    hkdfSync("sha256", deps.config.authSecret, "vanr-plugin-webhook", `${installationId}:${webhookName}`, 32),
  ).toString("base64url");
}

export function openPluginSecrets(deps: AppDeps, sealed: string | null): Record<string, string> {
  if (!sealed) return {};
  const parsed: unknown = JSON.parse(sealerOf(deps).open(sealed));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid sealed plugin secrets");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function openPluginSecretValues(deps: AppDeps, sealed: string | null): string[] {
  return Object.values(openPluginSecrets(deps, sealed)).filter(Boolean);
}
