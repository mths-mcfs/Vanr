import { createHmac } from "node:crypto";
import type { PluginManifestHook, PluginManifestWebhook } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { BusEvent, Subscriber } from "../events/bus";
import { guardedFetch, netPolicy, type Resolver } from "../integrations/net";
import { log } from "../logger";
import { createPluginOpAuthorizer } from "./agent-tools";
import { pluginRedactor, runPluginScript } from "./sandbox";
import { deriveWebhookSecret, openPluginSecrets, type PluginRow } from "./service";

const {
  channels,
  dbDatabases,
  issues,
  knowledgePages,
  messages,
  pluginInstallations,
  pluginWebhookDeliveries,
  projects,
} = schema;

const WEBHOOK_TIMEOUT_MS = 10_000;
const STALE_PENDING_MS = 60_000;
const MAX_CONCURRENT_DELIVERIES = 6;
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

async function isPublicChannelRow(db: Db, workspaceId: string, channelId: string): Promise<boolean> {
  const [ch] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.id, channelId),
        eq(channels.kind, "channel"),
        eq(channels.visibility, "public"),
        isNull(channels.archivedAt),
      ),
    )
    .limit(1);
  return Boolean(ch);
}

async function isPublicWikiPage(db: Db, workspaceId: string, pageId: string): Promise<boolean> {
  const [page] = await db
    .select({ id: knowledgePages.id })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, workspaceId),
        eq(knowledgePages.id, pageId),
        isNull(knowledgePages.deletedAt),
        isNull(knowledgePages.access),
        isNull(knowledgePages.sectorId),
      ),
    )
    .limit(1);
  return Boolean(page);
}

async function canPluginSeeEvent(db: Db, row: PluginRow, event: BusEvent): Promise<boolean> {
  if (!row.grantedScopes.includes("events:subscribe")) return false;
  const family = event.type.split(".")[0] ?? "";
  if (family === "issue") {
    if (!row.grantedScopes.includes("issues:read")) return false;
    if (!event.subjectId) return false;
    const [issue] = await db
      .select({ channelId: issues.channelId, projectId: issues.projectId })
      .from(issues)
      .where(
        and(
          eq(issues.workspaceId, event.workspaceId),
          eq(issues.id, event.subjectId),
          isNull(issues.archivedAt),
        ),
      )
      .limit(1);
    if (!issue) return false;
    if (issue.channelId !== null && !(await isPublicChannelRow(db, event.workspaceId, issue.channelId))) {
      return false;
    }
    if (issue.projectId !== null) {
      const [proj] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.workspaceId, event.workspaceId),
            eq(projects.id, issue.projectId),
            eq(projects.visibility, "workspace"),
            isNull(projects.archivedAt),
          ),
        )
        .limit(1);
      if (!proj) return false;
    }
    return true;
  }
  if (family === "base") {
    if (!row.grantedScopes.includes("bases:read")) return false;
    const dbId =
      typeof event.payload.databaseId === "string"
        ? event.payload.databaseId
        : event.subjectKind === "base"
          ? event.subjectId
          : null;
    if (!dbId) return false;
    const [base] = await db
      .select({ pageId: dbDatabases.pageId, sectorId: dbDatabases.sectorId })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, event.workspaceId), eq(dbDatabases.id, dbId)))
      .limit(1);
    if (!base || base.sectorId !== null) return false;
    if (base.pageId !== null && !(await isPublicWikiPage(db, event.workspaceId, base.pageId))) {
      return false;
    }
    return true;
  }
  if (family === "wiki" || family === "knowledge") {
    if (!row.grantedScopes.includes("wiki:read")) return false;
    const pageId =
      event.subjectKind === "wiki_page"
        ? event.subjectId
        : typeof event.payload.pageId === "string"
          ? event.payload.pageId
          : null;
    if (!pageId) return false;
    return isPublicWikiPage(db, event.workspaceId, pageId);
  }
  if (family === "message" || family === "chat") {
    let channelId =
      typeof event.payload.channelId === "string"
        ? event.payload.channelId
        : event.subjectKind === "channel"
          ? event.subjectId
          : null;
    if (!channelId && event.subjectKind === "message" && event.subjectId) {
      const [msg] = await db
        .select({ channelId: messages.channelId })
        .from(messages)
        .where(and(eq(messages.workspaceId, event.workspaceId), eq(messages.id, event.subjectId)))
        .limit(1);
      channelId = msg?.channelId ?? null;
    }
    if (!channelId) return false;
    return isPublicChannelRow(db, event.workspaceId, channelId);
  }
  return false;
}

async function isLiveEventSubscriber(db: Db, workspaceId: string, installationId: string): Promise<boolean> {
  const [live] = await db
    .select({ id: pluginInstallations.id })
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        eq(pluginInstallations.id, installationId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
        sql`'events:subscribe' = any(${pluginInstallations.grantedScopes})`,
      ),
    )
    .limit(1);
  return Boolean(live);
}

async function claimDelivery(
  deps: AppDeps,
  input: {
    workspaceId: string;
    installationId: string;
    kind: "webhook" | "hook";
    name: string;
    eventId: string;
    eventType: string;
  },
): Promise<{ claimed: true; id: string } | { claimed: false }> {
  const now = deps.now();
  const staleBefore = new Date(now.getTime() - STALE_PENDING_MS);
  return deps.db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(pluginWebhookDeliveries)
      .values({
        id: newId("pwd"),
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        kind: input.kind,
        webhookName: input.name,
        eventId: input.eventId,
        eventType: input.eventType,
        status: "pending",
        attempts: 1,
        httpStatus: null,
        error: null,
        deliveredAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: pluginWebhookDeliveries.id });
    if (inserted) return { claimed: true, id: inserted.id };
    const [existing] = await tx
      .select({
        id: pluginWebhookDeliveries.id,
        status: pluginWebhookDeliveries.status,
      })
      .from(pluginWebhookDeliveries)
      .where(
        and(
          eq(pluginWebhookDeliveries.installationId, input.installationId),
          eq(pluginWebhookDeliveries.kind, input.kind),
          eq(pluginWebhookDeliveries.webhookName, input.name),
          eq(pluginWebhookDeliveries.eventId, input.eventId),
        ),
      )
      .limit(1);
    if (!existing || existing.status === "delivered") return { claimed: false };
    if (existing.status === "failed") {
      const [reclaimed] = await tx
        .update(pluginWebhookDeliveries)
        .set({
          status: "pending",
          attempts: sql`${pluginWebhookDeliveries.attempts} + 1`,
          httpStatus: null,
          error: null,
          deliveredAt: now,
        })
        .where(and(eq(pluginWebhookDeliveries.id, existing.id), eq(pluginWebhookDeliveries.status, "failed")))
        .returning({ id: pluginWebhookDeliveries.id });
      return reclaimed ? { claimed: true, id: reclaimed.id } : { claimed: false };
    }
    const [stale] = await tx
      .update(pluginWebhookDeliveries)
      .set({
        attempts: sql`${pluginWebhookDeliveries.attempts} + 1`,
        deliveredAt: now,
      })
      .where(
        and(
          eq(pluginWebhookDeliveries.id, existing.id),
          eq(pluginWebhookDeliveries.status, "pending"),
          lte(pluginWebhookDeliveries.deliveredAt, staleBefore),
        ),
      )
      .returning({ id: pluginWebhookDeliveries.id });
    return stale ? { claimed: true, id: stale.id } : { claimed: false };
  });
}

async function finishDelivery(
  deps: AppDeps,
  id: string,
  outcome: { status: "delivered" | "failed"; httpStatus: number | null; error: string | null },
): Promise<void> {
  await deps.db
    .update(pluginWebhookDeliveries)
    .set({
      status: outcome.status,
      httpStatus: outcome.httpStatus,
      error: outcome.error,
      deliveredAt: deps.now(),
    })
    .where(eq(pluginWebhookDeliveries.id, id));
}

async function deliverWebhook(
  deps: AppDeps,
  row: PluginRow,
  webhook: PluginManifestWebhook,
  event: BusEvent,
  secrets: Record<string, string>,
  opts?: { resolve?: Resolver },
): Promise<string | null> {
  const claim = await claimDelivery(deps, {
    workspaceId: row.workspaceId,
    installationId: row.id,
    kind: "webhook",
    name: webhook.name,
    eventId: event.id,
    eventType: event.type,
  });
  if (!claim.claimed) return null;

  if (!(await isLiveEventSubscriber(deps.db, row.workspaceId, row.id))) {
    await finishDelivery(deps, claim.id, {
      status: "failed",
      httpStatus: null,
      error: "plugin_unavailable",
    });
    return null;
  }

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
        "idempotency-key": `vanr:${row.id}:${webhook.name}:${event.id}`,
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

  await finishDelivery(deps, claim.id, { status, httpStatus, error });
  return status === "failed" ? `webhook ${row.slug}:${webhook.name}: ${error ?? "failed"}` : null;
}

async function deliverHook(
  deps: AppDeps,
  row: PluginRow,
  hook: PluginManifestHook,
  event: BusEvent,
  secretValues: readonly string[],
): Promise<string | null> {
  const claim = await claimDelivery(deps, {
    workspaceId: row.workspaceId,
    installationId: row.id,
    kind: "hook",
    name: hook.name,
    eventId: event.id,
    eventType: event.type,
  });
  if (!claim.claimed) return null;

  if (!(await isLiveEventSubscriber(deps.db, row.workspaceId, row.id))) {
    await finishDelivery(deps, claim.id, {
      status: "failed",
      httpStatus: null,
      error: "plugin_unavailable",
    });
    return null;
  }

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
      expectedManifestHash: row.manifestHash,
      authorizeOp: createPluginOpAuthorizer({
        workspaceId: row.workspaceId,
        sectorId: null,
        installationId: row.id,
        expectedManifestHash: row.manifestHash,
        readOnly: false,
        requireActive: true,
      }),
    });
    if (!run.outcome.ok) {
      const error = run
        .redactText(`${run.outcome.error.name}: ${run.outcome.error.message}`)
        .slice(0, MAX_ERROR_CHARS);
      log.warn("plugin.hook_failed", {
        plugin: row.slug,
        hook: hook.name,
        eventId: event.id,
        error,
      });
      await finishDelivery(deps, claim.id, { status: "failed", httpStatus: null, error });
      return `hook ${row.slug}:${hook.name}: ${error}`;
    }
    await finishDelivery(deps, claim.id, { status: "delivered", httpStatus: null, error: null });
    return null;
  } catch (err) {
    const error = pluginRedactor(
      deps,
      secretValues,
    )(err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
    log.warn("plugin.hook_error", { plugin: row.slug, hook: hook.name, eventId: event.id, err });
    await finishDelivery(deps, claim.id, { status: "failed", httpStatus: null, error });
    return `hook ${row.slug}:${hook.name}: ${error}`;
  }
}

async function runBounded(
  tasks: readonly (() => Promise<string | null>)[],
  limit: number,
): Promise<string[]> {
  const failures: string[] = [];
  for (let i = 0; i < tasks.length; i += limit) {
    const batch = tasks.slice(i, i + limit).map((fn) => fn());
    const settled = await Promise.allSettled(batch);
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value) failures.push(item.value);
      else if (item.status === "rejected") {
        failures.push(item.reason instanceof Error ? item.reason.message : String(item.reason));
      }
    }
  }
  return failures;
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
  const tasks: (() => Promise<string | null>)[] = [];
  for (const row of rows) {
    const hooks = (row.manifestJson.hooks ?? []).filter((h) => allowsEvent(h, event));
    const webhooks = (row.manifestJson.webhooks ?? []).filter((w) => allowsEvent(w, event));
    if (hooks.length === 0 && webhooks.length === 0) continue;
    if (!(await canPluginSeeEvent(deps.db, row, event))) continue;
    let secrets: Record<string, string> = {};
    try {
      secrets = row.sealedSecrets ? openPluginSecrets(deps, row.sealedSecrets) : {};
    } catch (err) {
      log.warn("plugin.event_dispatch_failed", { plugin: row.slug, eventId: event.id, err });
      continue;
    }
    const secretValues = Object.values(secrets).filter(Boolean);
    for (const hook of hooks) tasks.push(() => deliverHook(deps, row, hook, event, secretValues));
    for (const webhook of webhooks)
      tasks.push(() => deliverWebhook(deps, row, webhook, event, secrets, opts));
  }
  if (tasks.length === 0) return;
  const failures = await runBounded(tasks, MAX_CONCURRENT_DELIVERIES);
  if (failures.length > 0) {
    throw new Error(`Plugin event delivery failed: ${failures.join("; ")}`);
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
