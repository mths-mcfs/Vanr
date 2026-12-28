import { createHmac } from "node:crypto";
import type { PluginManifestHook, PluginManifestWebhook } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull, lte, ne, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { BusEvent, Subscriber } from "../events/bus";
import {
  netPolicy,
  parseServerUrl,
  pinned,
  type Resolver,
  raceSignal,
  rawFetchOf,
  resolveHost,
} from "../integrations/net";
import { log } from "../logger";
import {
  applyStagedKvOpsTx,
  createPluginOpAuthorizer,
  type PluginTx,
  pluginRedactor,
  runPluginScript,
} from "./sandbox";
import { deriveWebhookSecret, openPluginSecrets, openPluginSecretValues, type PluginRow } from "./secrets";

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

async function isPublicChannelRow(
  db: Db | PluginTx,
  workspaceId: string,
  channelId: string,
  lock?: "share",
): Promise<boolean> {
  const query = db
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
  const [ch] = await (lock === "share" ? query.for("share") : query);
  return Boolean(ch);
}

async function isPublicWikiPage(
  db: Db | PluginTx,
  workspaceId: string,
  pageId: string,
  lock?: "share",
): Promise<boolean> {
  const query = db
    .select({ id: knowledgePages.id })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, workspaceId),
        eq(knowledgePages.id, pageId),
        isNull(knowledgePages.deletedAt),
        ne(knowledgePages.docStatus, "archived"),
        isNull(knowledgePages.access),
        isNull(knowledgePages.sectorId),
      ),
    )
    .limit(1);
  const [page] = await (lock === "share" ? query.for("share") : query);
  return Boolean(page);
}

async function canPluginSeeEvent(
  db: Db | PluginTx,
  row: PluginRow,
  event: BusEvent,
  lock?: "share",
): Promise<boolean> {
  if (!row.grantedScopes.includes("events:subscribe")) return false;
  if (event.sectorId !== null) return false;
  const family = event.type.split(".")[0] ?? "";
  if (family === "issue") {
    if (!row.grantedScopes.includes("issues:read")) return false;
    if (!event.subjectId) return false;
    const [peek] = await db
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
    if (!peek) return false;
    if (peek.channelId !== null && !(await isPublicChannelRow(db, event.workspaceId, peek.channelId, lock))) {
      return false;
    }
    if (peek.projectId !== null) {
      const projQuery = db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.workspaceId, event.workspaceId),
            eq(projects.id, peek.projectId),
            eq(projects.visibility, "workspace"),
            isNull(projects.archivedAt),
          ),
        )
        .limit(1);
      const [proj] = await (lock === "share" ? projQuery.for("share") : projQuery);
      if (!proj) return false;
    }
    if (lock === "share") {
      const [lockedIssue] = await db
        .select({ channelId: issues.channelId, projectId: issues.projectId })
        .from(issues)
        .where(
          and(
            eq(issues.workspaceId, event.workspaceId),
            eq(issues.id, event.subjectId),
            isNull(issues.archivedAt),
          ),
        )
        .limit(1)
        .for("share");
      if (
        !lockedIssue ||
        lockedIssue.channelId !== peek.channelId ||
        lockedIssue.projectId !== peek.projectId
      ) {
        return false;
      }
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
    const baseQuery = db
      .select({ pageId: dbDatabases.pageId, sectorId: dbDatabases.sectorId })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, event.workspaceId), eq(dbDatabases.id, dbId)))
      .limit(1);
    const [base] = await (lock === "share" ? baseQuery.for("share") : baseQuery);
    if (!base || base.sectorId !== null) return false;
    if (base.pageId !== null && !(await isPublicWikiPage(db, event.workspaceId, base.pageId, lock))) {
      return false;
    }
    return true;
  }
  if (family === "wiki") {
    if (!row.grantedScopes.includes("wiki:read")) return false;
    const pageId =
      event.subjectKind === "wiki_page"
        ? event.subjectId
        : typeof event.payload.pageId === "string"
          ? event.payload.pageId
          : null;
    if (!pageId) return false;
    return isPublicWikiPage(db, event.workspaceId, pageId, lock);
  }
  if (family === "message" || family === "chat") {
    const payloadChannelId = typeof event.payload.channelId === "string" ? event.payload.channelId : null;
    if (family === "message" || event.subjectKind === "message") {
      const messageId =
        event.subjectKind === "message"
          ? event.subjectId
          : typeof event.payload.messageId === "string"
            ? event.payload.messageId
            : null;
      if (!messageId) return false;
      const [peek] = await db
        .select({ channelId: messages.channelId })
        .from(messages)
        .where(
          and(
            eq(messages.workspaceId, event.workspaceId),
            eq(messages.id, messageId),
            isNull(messages.deletedAt),
            sql`${messages.meta} -> 'retracted' is null`,
          ),
        )
        .limit(1);
      if (!peek) return false;
      if (payloadChannelId !== null && peek.channelId !== payloadChannelId) return false;
      if (!(await isPublicChannelRow(db, event.workspaceId, peek.channelId, lock))) return false;
      if (lock === "share") {
        const [lockedMsg] = await db
          .select({ channelId: messages.channelId })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, event.workspaceId),
              eq(messages.id, messageId),
              isNull(messages.deletedAt),
              sql`${messages.meta} -> 'retracted' is null`,
            ),
          )
          .limit(1)
          .for("share");
        if (!lockedMsg || lockedMsg.channelId !== peek.channelId) return false;
      }
      return true;
    }
    if (event.subjectKind === "channel" && event.subjectId) {
      if (payloadChannelId !== null && payloadChannelId !== event.subjectId) return false;
      return isPublicChannelRow(db, event.workspaceId, event.subjectId, lock);
    }
    return false;
  }
  return false;
}

type ClaimResult =
  | { kind: "claimed"; id: string; attempt: number }
  | { kind: "delivered" }
  | { kind: "busy" };

class ClaimSupersededError extends Error {
  constructor() {
    super("delivery_claim_superseded");
  }
}

class SubscriberUnavailableError extends Error {
  constructor(
    readonly reason: string,
    readonly retryable: boolean,
  ) {
    super(reason);
  }
}

async function loadLiveSubscriber<K extends "webhook" | "hook">(
  db: Db | PluginTx,
  workspaceId: string,
  installationId: string,
  kind: K,
  name: string,
  event: BusEvent,
  opts?: { expectedManifestHash?: string; lock?: "share" },
): Promise<
  | {
      ok: true;
      row: PluginRow;
      entry: K extends "webhook" ? PluginManifestWebhook : PluginManifestHook;
    }
  | { ok: false; reason: string; retryable: boolean }
> {
  const rowQuery = db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, workspaceId),
        eq(pluginInstallations.id, installationId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  const [row] = await (opts?.lock === "share" ? rowQuery.for("share") : rowQuery);
  if (!row?.grantedScopes.includes("events:subscribe")) {
    return { ok: false, reason: "plugin_unavailable", retryable: false };
  }
  if (opts?.expectedManifestHash && row.manifestHash !== opts.expectedManifestHash) {
    return { ok: false, reason: "manifest_changed", retryable: true };
  }
  const entry =
    kind === "webhook"
      ? (row.manifestJson.webhooks ?? []).find((w) => w.name === name)
      : (row.manifestJson.hooks ?? []).find((h) => h.name === name);
  if (!entry || !allowsEvent(entry, event)) {
    return { ok: false, reason: "subscription_removed", retryable: false };
  }
  if (!(await canPluginSeeEvent(db, row, event, opts?.lock))) {
    return { ok: false, reason: "event_not_visible", retryable: false };
  }
  return {
    ok: true,
    row,
    entry: entry as K extends "webhook" ? PluginManifestWebhook : PluginManifestHook,
  };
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
): Promise<ClaimResult> {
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
      .returning({ id: pluginWebhookDeliveries.id, attempts: pluginWebhookDeliveries.attempts });
    if (inserted) return { kind: "claimed", id: inserted.id, attempt: inserted.attempts };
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
    if (!existing) return { kind: "busy" };
    if (existing.status === "delivered") return { kind: "delivered" };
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
        .returning({ id: pluginWebhookDeliveries.id, attempts: pluginWebhookDeliveries.attempts });
      return reclaimed
        ? { kind: "claimed", id: reclaimed.id, attempt: reclaimed.attempts }
        : { kind: "busy" };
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
      .returning({ id: pluginWebhookDeliveries.id, attempts: pluginWebhookDeliveries.attempts });
    return stale ? { kind: "claimed", id: stale.id, attempt: stale.attempts } : { kind: "busy" };
  });
}

async function finishDelivery(
  deps: AppDeps,
  claim: { id: string; attempt: number },
  outcome: { status: "delivered" | "failed"; httpStatus: number | null; error: string | null },
): Promise<boolean> {
  const updated = await deps.db
    .update(pluginWebhookDeliveries)
    .set({
      status: outcome.status,
      httpStatus: outcome.httpStatus,
      error: outcome.error,
      deliveredAt: deps.now(),
    })
    .where(
      and(
        eq(pluginWebhookDeliveries.id, claim.id),
        eq(pluginWebhookDeliveries.status, "pending"),
        eq(pluginWebhookDeliveries.attempts, claim.attempt),
      ),
    )
    .returning({ id: pluginWebhookDeliveries.id });
  return updated.length > 0;
}

async function deliverWebhook(
  deps: AppDeps,
  target: { installationId: string; slug: string; name: string },
  event: BusEvent,
  opts?: { resolve?: Resolver },
): Promise<string | null> {
  const pre = await loadLiveSubscriber(
    deps.db,
    event.workspaceId,
    target.installationId,
    "webhook",
    target.name,
    event,
  );
  if (!pre.ok) return null;

  const claim = await claimDelivery(deps, {
    workspaceId: event.workspaceId,
    installationId: target.installationId,
    kind: "webhook",
    name: target.name,
    eventId: event.id,
    eventType: event.type,
  });
  if (claim.kind === "delivered") return null;
  if (claim.kind === "busy") {
    return `webhook ${pre.row.slug}:${target.name}: delivery busy`;
  }

  const live = await loadLiveSubscriber(
    deps.db,
    event.workspaceId,
    target.installationId,
    "webhook",
    target.name,
    event,
  );
  if (!live.ok) {
    await finishDelivery(deps, claim, {
      status: "failed",
      httpStatus: null,
      error: live.reason,
    });
    return null;
  }

  const policy = netPolicy(deps.config.integrations);
  const resolve = opts?.resolve ?? policy.resolve;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
  }, WEBHOOK_TIMEOUT_MS);
  const signal = controller.signal;
  const rawFetch = rawFetchOf(deps.fetchExternal);
  let redact = pluginRedactor(deps, []);
  let status: "delivered" | "failed" = "failed";
  let httpStatus: number | null = null;
  let error: string | null = null;

  try {
    const checked = parseServerUrl(live.entry.url, policy.allowPrivate, policy.allowPlaintext);
    const ip = await raceSignal(
      resolveHost(checked.hostname, policy.allowPrivate, "blocked_host", resolve),
      signal,
    );
    const launch = await deps.db.transaction(async (tx) => {
      const finalLive = await loadLiveSubscriber(
        tx,
        event.workspaceId,
        target.installationId,
        "webhook",
        target.name,
        event,
        { expectedManifestHash: live.row.manifestHash, lock: "share" },
      );
      if (!finalLive.ok) {
        return { kind: "aborted" as const, reason: finalLive.reason, retryable: finalLive.retryable };
      }
      if (
        parseServerUrl(finalLive.entry.url, policy.allowPrivate, policy.allowPlaintext).toString() !==
        checked.toString()
      ) {
        return { kind: "aborted" as const, reason: "manifest_changed", retryable: true };
      }
      if (signal.aborted) {
        return { kind: "aborted" as const, reason: "aborted", retryable: true };
      }
      const secrets = finalLive.row.sealedSecrets ? openPluginSecrets(deps, finalLive.row.sealedSecrets) : {};
      const signingSecret =
        secrets.webhook_secret || deriveWebhookSecret(deps, finalLive.row.id, finalLive.entry.name);
      redact = pluginRedactor(deps, [signingSecret, ...Object.values(secrets)]);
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
      const [pinnedUrl, pinnedInit] = pinned(checked, ip, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-vanr-signature-256": signature,
          "x-vanr-event": event.type,
          "x-vanr-event-id": event.id,
          "idempotency-key": `vanr:${finalLive.row.id}:${finalLive.entry.name}:${event.id}`,
        },
        body,
        signal,
      });
      const [renewed] = await tx
        .update(pluginWebhookDeliveries)
        .set({ deliveredAt: deps.now() })
        .where(
          and(
            eq(pluginWebhookDeliveries.id, claim.id),
            eq(pluginWebhookDeliveries.status, "pending"),
            eq(pluginWebhookDeliveries.attempts, claim.attempt),
          ),
        )
        .returning({ id: pluginWebhookDeliveries.id });
      if (!renewed) {
        return { kind: "superseded" as const };
      }
      return { kind: "ready" as const, pinnedUrl, pinnedInit, slug: finalLive.row.slug };
    });
    if (launch.kind === "superseded") {
      return `webhook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
    }
    if (launch.kind === "aborted") {
      await finishDelivery(deps, claim, {
        status: "failed",
        httpStatus: null,
        error: launch.reason,
      });
      return launch.retryable ? `webhook ${live.row.slug}:${target.name}: ${launch.reason}` : null;
    }
    if (signal.aborted) {
      await finishDelivery(deps, claim, {
        status: "failed",
        httpStatus: null,
        error: "aborted",
      });
      return `webhook ${live.row.slug}:${target.name}: aborted`;
    }
    const res = await rawFetch(launch.pinnedUrl, launch.pinnedInit);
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
  } finally {
    clearTimeout(timeout);
  }

  const finished = await finishDelivery(deps, claim, { status, httpStatus, error });
  if (!finished) return `webhook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
  return status === "failed" ? `webhook ${live.row.slug}:${target.name}: ${error ?? "failed"}` : null;
}

async function deliverHook(
  deps: AppDeps,
  target: { installationId: string; slug: string; name: string },
  event: BusEvent,
): Promise<string | null> {
  const pre = await loadLiveSubscriber(
    deps.db,
    event.workspaceId,
    target.installationId,
    "hook",
    target.name,
    event,
  );
  if (!pre.ok) return null;

  const claim = await claimDelivery(deps, {
    workspaceId: event.workspaceId,
    installationId: target.installationId,
    kind: "hook",
    name: target.name,
    eventId: event.id,
    eventType: event.type,
  });
  if (claim.kind === "delivered") return null;
  if (claim.kind === "busy") {
    return `hook ${pre.row.slug}:${target.name}: delivery busy`;
  }

  const live = await loadLiveSubscriber(
    deps.db,
    event.workspaceId,
    target.installationId,
    "hook",
    target.name,
    event,
  );
  if (!live.ok) {
    await finishDelivery(deps, claim, {
      status: "failed",
      httpStatus: null,
      error: live.reason,
    });
    return null;
  }

  let secrets: Record<string, string> = {};
  try {
    secrets = live.row.sealedSecrets ? openPluginSecrets(deps, live.row.sealedSecrets) : {};
  } catch (err) {
    const error = pluginRedactor(
      deps,
      [],
    )(err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
    await finishDelivery(deps, claim, { status: "failed", httpStatus: null, error });
    return `hook ${live.row.slug}:${target.name}: ${error}`;
  }
  const secretValues = Object.values(secrets).filter(Boolean);

  try {
    const run = await runPluginScript(deps, {
      workspaceId: live.row.workspaceId,
      installationId: live.row.id,
      slug: live.row.slug,
      label: `hook:${live.entry.name}`,
      code: live.entry.code,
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
      grantedScopes: live.row.grantedScopes,
      secretValues,
      timeoutMs: live.entry.timeoutMs,
      allowWrites: true,
      stageWrites: true,
      expectedManifestHash: live.row.manifestHash,
      authorizeOp: createPluginOpAuthorizer({
        workspaceId: live.row.workspaceId,
        sectorId: null,
        installationId: live.row.id,
        expectedManifestHash: live.row.manifestHash,
        readOnly: false,
        requireActive: true,
        requiredScope: "events:subscribe",
      }),
    });
    if (!run.outcome.ok) {
      const error = run
        .redactText(`${run.outcome.error.name}: ${run.outcome.error.message}`)
        .slice(0, MAX_ERROR_CHARS);
      log.warn("plugin.hook_failed", {
        plugin: live.row.slug,
        hook: live.entry.name,
        eventId: event.id,
        error,
      });
      const finished = await finishDelivery(deps, claim, { status: "failed", httpStatus: null, error });
      if (!finished) return `hook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
      return `hook ${live.row.slug}:${live.entry.name}: ${error}`;
    }
    const stagedOps = run.stagedOps ?? [];
    await deps.db.transaction(async (tx) => {
      const [inst] = await tx
        .select()
        .from(pluginInstallations)
        .where(
          and(
            eq(pluginInstallations.workspaceId, live.row.workspaceId),
            eq(pluginInstallations.id, live.row.id),
            isNull(pluginInstallations.uninstalledAt),
          ),
        )
        .limit(1)
        .for("update");
      if (inst?.status !== "active" || !inst.grantedScopes.includes("events:subscribe")) {
        throw new SubscriberUnavailableError("plugin_unavailable", false);
      }
      if (inst.manifestHash !== live.row.manifestHash) {
        throw new SubscriberUnavailableError("manifest_changed", true);
      }
      const liveHook = (inst.manifestJson.hooks ?? []).find((h) => h.name === live.entry.name);
      if (!liveHook || !allowsEvent(liveHook, event)) {
        throw new SubscriberUnavailableError("subscription_removed", false);
      }
      if (stagedOps.length > 0 && !inst.grantedScopes.includes("kv:write")) {
        throw new SubscriberUnavailableError("kv_write_revoked", false);
      }
      if (!(await canPluginSeeEvent(tx, inst, event, "share"))) {
        throw new SubscriberUnavailableError("event_not_visible", false);
      }
      const [completed] = await tx
        .update(pluginWebhookDeliveries)
        .set({
          status: "delivered",
          httpStatus: null,
          error: null,
          deliveredAt: deps.now(),
        })
        .where(
          and(
            eq(pluginWebhookDeliveries.id, claim.id),
            eq(pluginWebhookDeliveries.status, "pending"),
            eq(pluginWebhookDeliveries.attempts, claim.attempt),
          ),
        )
        .returning({ id: pluginWebhookDeliveries.id });
      if (!completed) throw new ClaimSupersededError();
      if (stagedOps.length > 0) {
        const liveSecrets = inst.sealedSecrets ? openPluginSecretValues(deps, inst.sealedSecrets) : [];
        const allSecrets = liveSecrets.length > 0 ? [...secretValues, ...liveSecrets] : secretValues;
        await applyStagedKvOpsTx(tx, {
          workspaceId: inst.workspaceId,
          installationId: inst.id,
          ops: stagedOps,
          now: deps.now(),
          secretValues: allSecrets,
        });
      }
    });
    return null;
  } catch (err) {
    if (err instanceof ClaimSupersededError) {
      return `hook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
    }
    if (err instanceof SubscriberUnavailableError) {
      const finished = await finishDelivery(deps, claim, {
        status: "failed",
        httpStatus: null,
        error: err.reason,
      });
      if (!finished) return `hook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
      return err.retryable ? `hook ${live.row.slug}:${target.name}: ${err.reason}` : null;
    }
    const error = pluginRedactor(
      deps,
      secretValues,
    )(err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
    log.warn("plugin.hook_error", { plugin: live.row.slug, hook: target.name, eventId: event.id, err });
    const finished = await finishDelivery(deps, claim, { status: "failed", httpStatus: null, error });
    if (!finished) return `hook ${live.row.slug}:${target.name}: delivery_claim_superseded`;
    return `hook ${live.row.slug}:${target.name}: ${error}`;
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
    for (const hook of hooks) {
      const target = { installationId: row.id, slug: row.slug, name: hook.name };
      tasks.push(() => deliverHook(deps, target, event));
    }
    for (const webhook of webhooks) {
      const target = { installationId: row.id, slug: row.slug, name: webhook.name };
      tasks.push(() => deliverWebhook(deps, target, event, opts));
    }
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
