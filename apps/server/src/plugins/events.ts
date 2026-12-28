import { createHmac } from "node:crypto";
import type { PluginManifestWebhook } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { BusEvent, Subscriber } from "../events/bus";
import { guardedFetch, netPolicy, type Resolver } from "../integrations/net";
import { log } from "../logger";
import { pluginRedactor, runPluginScript } from "./sandbox";
import { deriveWebhookSecret, openPluginSecrets, type PluginRow } from "./service";

const { pluginInstallations, pluginWebhookDeliveries } = schema;

const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_ERROR_CHARS = 500;

export function eventPatternMatches(patterns: readonly string[], eventType: string): boolean {
  return patterns.some((pattern) =>
    pattern === "*"
      ? true
      : pattern.endsWith(".*")
        ? eventType.startsWith(pattern.slice(0, -1))
        : pattern === eventType,
  );
}

function allowsEvent(
  entry: { events: readonly string[]; untrusted?: boolean },
  event: Pick<BusEvent, "type" | "untrusted">,
): boolean {
  if (event.untrusted && entry.untrusted !== true) return false;
  return eventPatternMatches(entry.events, event.type);
}

async function deliverWebhook(
  deps: AppDeps,
  row: PluginRow,
  webhook: PluginManifestWebhook,
  event: BusEvent,
  secrets: Record<string, string>,
  opts?: { resolve?: Resolver },
): Promise<void> {
  const [already] = await deps.db
    .select({ id: pluginWebhookDeliveries.id })
    .from(pluginWebhookDeliveries)
    .where(
      and(
        eq(pluginWebhookDeliveries.workspaceId, row.workspaceId),
        eq(pluginWebhookDeliveries.installationId, row.id),
        eq(pluginWebhookDeliveries.webhookName, webhook.name),
        eq(pluginWebhookDeliveries.eventId, event.id),
        eq(pluginWebhookDeliveries.status, "delivered"),
      ),
    )
    .limit(1);
  if (already) return;

  const signingSecret = secrets.webhook_secret || deriveWebhookSecret(deps, row.id, webhook.name);
  const body = JSON.stringify({
    id: event.id,
    type: event.type,
    workspaceId: event.workspaceId,
    sectorId: event.sectorId,
    subjectKind: event.subjectKind,
    subjectId: event.subjectId,
    payload: event.payload,
    untrusted: event.untrusted,
    occurredAt: event.occurredAt,
  });
  const signature = `sha256=${createHmac("sha256", signingSecret).update(body, "utf8").digest("hex")}`;
  const policy = netPolicy(deps.config.integrations);
  const redact = pluginRedactor(deps, [signingSecret, ...Object.values(secrets)]);
  const fetcher = guardedFetch(
    deps.fetchExternal,
    policy.allowPrivate,
    opts?.resolve ?? policy.resolve,
    policy.allowPlaintext,
  );

  let status: "delivered" | "failed" = "failed";
  let httpStatus: number | null = null;
  let error: string | null = null;

  try {
    const res = await fetcher(webhook.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "x-vanr-signature-256": signature,
        "x-vanr-event": event.type,
        "x-vanr-event-id": event.id,
      },
      body,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    httpStatus = res.status;
    res.body?.cancel().catch(() => {});
    if (res.ok) {
      status = "delivered";
    } else if (res.status >= 300 && res.status < 400) {
      error = `Redirect blocked (HTTP ${res.status})`;
    } else {
      error = `HTTP ${res.status}`;
    }
  } catch (err) {
    error = redact(err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
  }

  await deps.db.insert(pluginWebhookDeliveries).values({
    id: newId("pwd"),
    workspaceId: row.workspaceId,
    installationId: row.id,
    webhookName: webhook.name,
    eventId: event.id,
    eventType: event.type,
    status,
    httpStatus,
    error,
    deliveredAt: deps.now(),
  });
}

export async function dispatchPluginEvent(
  deps: AppDeps,
  event: BusEvent,
  opts?: { resolve?: Resolver },
): Promise<void> {
  const rows = await deps.db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, event.workspaceId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
        sql`'events:subscribe' = any(${pluginInstallations.grantedScopes})`,
      ),
    );
  for (const row of rows) {
    try {
      const secrets = row.sealedSecrets ? openPluginSecrets(deps, row.sealedSecrets) : {};
      const secretValues = Object.values(secrets).filter(Boolean);
      for (const hook of row.manifestJson.hooks ?? []) {
        if (!allowsEvent(hook, event)) continue;
        try {
          const run = await runPluginScript(deps, {
            workspaceId: row.workspaceId,
            installationId: row.id,
            slug: row.slug,
            label: `hook:${hook.name}`,
            code: hook.code,
            bindings: {
              kind: "hook",
              event: {
                id: event.id,
                type: event.type,
                workspaceId: event.workspaceId,
                sectorId: event.sectorId,
                subjectKind: event.subjectKind,
                subjectId: event.subjectId,
                payload: event.payload,
                actor: event.actor,
                untrusted: event.untrusted,
                source: event.source,
                occurredAt: event.occurredAt,
              },
            },
            grantedScopes: row.grantedScopes,
            secretValues,
            timeoutMs: hook.timeoutMs,
            allowWrites: true,
          });
          if (!run.outcome.ok) {
            log.warn("plugin.hook_failed", {
              plugin: row.slug,
              hook: hook.name,
              eventId: event.id,
              error: run.redactText(`${run.outcome.error.name}: ${run.outcome.error.message}`),
            });
          }
        } catch (err) {
          log.warn("plugin.hook_error", { plugin: row.slug, hook: hook.name, eventId: event.id, err });
        }
      }
      for (const webhook of row.manifestJson.webhooks ?? []) {
        if (!allowsEvent(webhook, event)) continue;
        try {
          await deliverWebhook(deps, row, webhook, event, secrets, opts);
        } catch (err) {
          log.warn("plugin.webhook_error", {
            plugin: row.slug,
            webhook: webhook.name,
            eventId: event.id,
            err,
          });
        }
      }
    } catch (err) {
      log.warn("plugin.event_dispatch_failed", { plugin: row.slug, eventId: event.id, err });
    }
  }
}

export function pluginEventSubscriber(deps: AppDeps): Subscriber {
  return {
    name: "plugins.event_dispatch",
    untrusted: true,
    async handle(event) {
      await dispatchPluginEvent(deps, event);
    },
  };
}
