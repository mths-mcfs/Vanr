import postgres from "postgres";
import { log } from "../logger";
import type { RealtimeEvent } from "./hub";

export const MAX_PG_NOTIFY_BYTES = 7_500;
export const PG_REALTIME_CHANNEL = "vanr_realtime";

export type BrokerEnvelope =
  | {
      originNodeId: string;
      kind: "channel";
      channelId: string;
      exceptUserId?: string;
      event: RealtimeEvent;
    }
  | {
      originNodeId: string;
      kind: "user";
      workspaceId: string;
      userId: string;
      channelId?: string;
      event: RealtimeEvent;
    }
  | {
      originNodeId: string;
      kind: "workspace";
      workspaceId: string;
      event: RealtimeEvent;
    }
  | {
      originNodeId: string;
      kind: "resync";
      scope: "channel" | "user" | "workspace";
      channelId?: string;
      workspaceId?: string;
      userId?: string;
      exceptUserId?: string;
      originalType?: string;
    }
  | {
      originNodeId: string;
      kind: "drop_session";
      sessionId: string;
    }
  | {
      originNodeId: string;
      kind: "drop_user";
      workspaceId: string;
      userId: string;
      channelId?: string;
    };

export interface RealtimeBroker {
  publish(envelope: BrokerEnvelope): void | Promise<void>;
  subscribe(handler: (envelope: BrokerEnvelope) => void): () => void;
  close(): Promise<void>;
}

export interface PostgresNotifyHandle {
  unlisten(): Promise<void>;
}

export interface PostgresNotifyClient {
  listen(channel: string, onnotify: (payload: string) => void): Promise<PostgresNotifyHandle>;
  notify(channel: string, payload: string): Promise<unknown>;
  end(options?: { timeout?: number }): Promise<void>;
}

export interface PostgresNotifyBrokerOptions {
  url?: string;
  client?: PostgresNotifyClient;
  channel?: string;
  ownsClient?: boolean;
  onError?: (err: unknown) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function encodeBrokerEnvelope(envelope: BrokerEnvelope): string {
  const payload = JSON.stringify(envelope);
  if (
    Buffer.byteLength(payload, "utf8") <= MAX_PG_NOTIFY_BYTES ||
    envelope.kind === "resync" ||
    envelope.kind === "drop_session" ||
    envelope.kind === "drop_user"
  ) {
    return payload;
  }
  const compact: BrokerEnvelope =
    envelope.kind === "channel"
      ? {
          originNodeId: envelope.originNodeId,
          kind: "resync",
          scope: "channel",
          channelId: envelope.channelId,
          ...(envelope.exceptUserId !== undefined ? { exceptUserId: envelope.exceptUserId } : {}),
          originalType: envelope.event.type,
        }
      : envelope.kind === "user"
        ? {
            originNodeId: envelope.originNodeId,
            kind: "resync",
            scope: "user",
            workspaceId: envelope.workspaceId,
            userId: envelope.userId,
            ...(envelope.channelId !== undefined ? { channelId: envelope.channelId } : {}),
            originalType: envelope.event.type,
          }
        : {
            originNodeId: envelope.originNodeId,
            kind: "resync",
            scope: "workspace",
            workspaceId: envelope.workspaceId,
            originalType: envelope.event.type,
          };
  return JSON.stringify(compact);
}

export function decodeBrokerEnvelope(raw: string): BrokerEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const {
    originNodeId,
    kind,
    scope,
    channelId,
    workspaceId,
    userId,
    exceptUserId,
    sessionId,
    originalType,
    event,
  } = parsed;
  if (!isNonEmptyString(originNodeId)) return null;

  if (kind === "drop_session") {
    if (!isNonEmptyString(sessionId)) return null;
    return { originNodeId, kind, sessionId };
  }

  if (kind === "drop_user") {
    if (!isNonEmptyString(workspaceId) || !isNonEmptyString(userId)) return null;
    if (channelId !== undefined && !isNonEmptyString(channelId)) return null;
    return {
      originNodeId,
      kind,
      workspaceId,
      userId,
      ...(channelId !== undefined ? { channelId } : {}),
    };
  }

  if (kind === "resync") {
    if (originalType !== undefined && !isNonEmptyString(originalType)) return null;
    if (scope === "channel") {
      if (!isNonEmptyString(channelId)) return null;
      if (exceptUserId !== undefined && typeof exceptUserId !== "string") return null;
      return {
        originNodeId,
        kind,
        scope,
        channelId,
        ...(exceptUserId !== undefined ? { exceptUserId } : {}),
        ...(originalType !== undefined ? { originalType } : {}),
      };
    }
    if (scope === "user") {
      if (!isNonEmptyString(workspaceId) || !isNonEmptyString(userId)) return null;
      if (channelId !== undefined && !isNonEmptyString(channelId)) return null;
      return {
        originNodeId,
        kind,
        scope,
        workspaceId,
        userId,
        ...(channelId !== undefined ? { channelId } : {}),
        ...(originalType !== undefined ? { originalType } : {}),
      };
    }
    if (scope === "workspace") {
      if (!isNonEmptyString(workspaceId)) return null;
      return {
        originNodeId,
        kind,
        scope,
        workspaceId,
        ...(originalType !== undefined ? { originalType } : {}),
      };
    }
    return null;
  }

  if (!isRecord(event) || !isNonEmptyString(event.type)) return null;

  if (kind === "channel") {
    if (!isNonEmptyString(channelId)) return null;
    if (exceptUserId !== undefined && typeof exceptUserId !== "string") return null;
    return {
      originNodeId,
      kind,
      channelId,
      ...(exceptUserId !== undefined ? { exceptUserId } : {}),
      event: event as RealtimeEvent,
    };
  }

  if (kind === "user") {
    if (!isNonEmptyString(workspaceId) || !isNonEmptyString(userId)) return null;
    if (channelId !== undefined && typeof channelId !== "string") return null;
    return {
      originNodeId,
      kind,
      workspaceId,
      userId,
      ...(channelId !== undefined ? { channelId } : {}),
      event: event as RealtimeEvent,
    };
  }

  if (kind === "workspace") {
    if (!isNonEmptyString(workspaceId)) return null;
    return {
      originNodeId,
      kind,
      workspaceId,
      event: event as RealtimeEvent,
    };
  }

  return null;
}

export function createInMemoryBroker(): RealtimeBroker {
  const handlers = new Set<(envelope: BrokerEnvelope) => void>();
  let closed = false;

  return {
    publish(envelope) {
      if (closed) return;
      for (const handler of [...handlers]) {
        handler(envelope);
      }
    },
    subscribe(handler) {
      if (closed) return () => {};
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async close() {
      closed = true;
      handlers.clear();
    },
  };
}

export async function createPostgresNotifyBroker(opts: PostgresNotifyBrokerOptions): Promise<RealtimeBroker> {
  const channel = opts.channel ?? PG_REALTIME_CHANNEL;
  const onError = opts.onError ?? ((err: unknown) => log.warn("realtime.broker_error", { err }));
  if (!opts.client && !opts.url) {
    throw new Error("PostgresNotifyBroker requires either url or client");
  }
  const client: PostgresNotifyClient =
    opts.client ??
    postgres(opts.url as string, {
      max: 2,
      onnotice: () => {},
      connection: { application_name: "vanr_realtime" },
    });
  const ownsClient = opts.ownsClient ?? true;
  const handlers = new Set<(envelope: BrokerEnvelope) => void>();
  let closed = false;
  let closing: Promise<void> | null = null;
  let publishQueue: Promise<void> = Promise.resolve();

  let handle: PostgresNotifyHandle;
  try {
    handle = await client.listen(channel, (raw) => {
      if (closed) return;
      const envelope = decodeBrokerEnvelope(raw);
      if (!envelope) return;
      for (const handler of [...handlers]) {
        try {
          handler(envelope);
        } catch (err) {
          onError(err);
        }
      }
    });
  } catch (err) {
    if (ownsClient) {
      await client.end({ timeout: 5 }).catch(() => {});
    }
    throw err;
  }

  return {
    publish(envelope) {
      if (closed) return Promise.resolve();
      const isRevocation = envelope.kind === "drop_session" || envelope.kind === "drop_user";
      const run = publishQueue.then(async () => {
        if (closed) return;
        const payload = encodeBrokerEnvelope(envelope);
        await client.notify(channel, payload);
      });
      publishQueue = run.catch(() => {});
      return run.catch((err) => {
        onError(err);
        if (isRevocation) throw err;
      });
    },
    subscribe(handler) {
      if (closed) return () => {};
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    close() {
      if (closing) return closing;
      closed = true;
      handlers.clear();
      closing = (async () => {
        await handle.unlisten().catch(onError);
        if (ownsClient) {
          await client.end({ timeout: 5 }).catch(onError);
        }
      })();
      return closing;
    },
  };
}
