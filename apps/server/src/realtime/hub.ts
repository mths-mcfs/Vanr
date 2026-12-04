// Event fan-out to the connected browsers, with a bounded per-channel sequence ring buffer for
// audience-preserving resumable streams. The database remains the source of truth: when a client's
// cursor is evicted or ahead of the server (e.g. after a restart), the server signals `resync: true`
// so the browser refetches over HTTP cleanly.
import type { AGUIEvent } from "@ag-ui/core";
import { newId } from "@vanr/engine/ids";
import type { ServerWebSocket } from "bun";
import { log } from "../logger";
import { toAgUiEvents } from "./ag-ui";
import { recordEmitted } from "./coverage";

export interface RealtimeEvent {
  type: string;
  [key: string]: unknown;
}

export interface BrowserSocketData {
  kind: "browser";
  workspaceId: string;
  userId: string;
  /** The Better Auth session that opened the socket: when it ends, the socket closes. */
  sessionId: string;
  channels: Set<string>;
  lastTypingAt: Map<string, number>;
}

export type BrowserSocket = ServerWebSocket<BrowserSocketData>;

/** Exact original audience of a buffered channel event. Enforced strictly on replay. */
export type BufferedAudience =
  | { kind: "channel"; exceptUserId?: string }
  | { kind: "user"; workspaceId: string; userId: string };

export interface BufferedChannelEvent {
  seq: number;
  channelId: string;
  event: RealtimeEvent;
  audience: BufferedAudience;
  timestamp: number;
}

export interface SubscribeResult {
  epoch: string;
  seq: number;
  replayed: number;
  resync: boolean;
  reason?: "evicted" | "cursor_ahead" | "epoch_mismatch";
}

export interface HubOptions {
  /** Maximum buffered events retained per channel for reconnect replay. */
  bufferSize?: number;
  /** Optional explicit stream epoch/generation (defaults to a fresh random id per Hub instance). */
  streamEpoch?: string;
}

export const DEFAULT_CHANNEL_BUFFER_SIZE = 500;

interface ChannelStream {
  nextSeq: number;
  buffer: BufferedChannelEvent[];
}

/** Who publishes events. Routes and services depend only on this; tests can record what went out. */
interface Publisher {
  toChannel(channelId: string, event: RealtimeEvent, opts?: { exceptUserId?: string }): void;
  toUser(workspaceId: string, userId: string, event: RealtimeEvent, opts?: { channelId?: string }): void;
  toWorkspace(workspaceId: string, event: RealtimeEvent): void;
}

/** Strictly enforces the original event audience before replaying to a socket or viewer. */
export function canDeliverBuffered(
  entry: Pick<BufferedChannelEvent, "audience">,
  viewer: { workspaceId: string; userId: string },
): boolean {
  if (entry.audience.kind === "user") {
    return viewer.workspaceId === entry.audience.workspaceId && viewer.userId === entry.audience.userId;
  }
  if (entry.audience.exceptUserId && viewer.userId === entry.audience.exceptUserId) {
    return false;
  }
  return true;
}

export class Hub implements Publisher {
  private readonly byChannel = new Map<string, Set<BrowserSocket>>();
  private readonly byUser = new Map<string, Set<BrowserSocket>>();
  private readonly byWorkspace = new Map<string, Set<BrowserSocket>>();
  private readonly listeners = new Set<(target: string, event: RealtimeEvent) => void>();
  private readonly streams = new Map<string, ChannelStream>();
  /** Exact channel seqs already sent to a socket before a replay completes (prevents duplicate delivery without skipping lower seqs). */
  private readonly sentSeqs = new WeakMap<BrowserSocket, Map<string, Set<number>>>();
  private readonly bufferSize: number;
  /** Unique generation of this Hub's in-memory sequence space: changes on every server restart. */
  readonly streamEpoch: string;

  constructor(opts: HubOptions = {}) {
    this.bufferSize = Math.max(0, opts.bufferSize ?? DEFAULT_CHANNEL_BUFFER_SIZE);
    this.streamEpoch = opts.streamEpoch ?? newId("gen");
  }

  /** For tests: receives everything that was published. */
  onPublish(listener: (target: string, event: RealtimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  add(ws: BrowserSocket): void {
    const { workspaceId, userId } = ws.data;
    add(this.byUser, `${workspaceId}:${userId}`, ws);
    add(this.byWorkspace, workspaceId, ws);
  }

  remove(ws: BrowserSocket): void {
    const { workspaceId, userId } = ws.data;
    remove(this.byUser, `${workspaceId}:${userId}`, ws);
    remove(this.byWorkspace, workspaceId, ws);
    for (const channelId of ws.data.channels) remove(this.byChannel, channelId, ws);
    ws.data.channels.clear();
  }

  subscribe(ws: BrowserSocket, channelId: string): void {
    ws.data.channels.add(channelId);
    add(this.byChannel, channelId, ws);
  }

  unsubscribe(ws: BrowserSocket, channelId: string): void {
    ws.data.channels.delete(channelId);
    remove(this.byChannel, channelId, ws);
    this.sentSeqs.get(ws)?.delete(channelId);
  }

  /** Current highest sequence number emitted on `channelId` (0 if none yet). */
  channelSeq(channelId: string): number {
    const stream = this.streams.get(channelId);
    return stream ? stream.nextSeq - 1 : 0;
  }

  /**
   * Subscribes `ws` to `channelId` and, when `afterSeq` is supplied, synchronously replays missed
   * audience-authorized events BEFORE joining the live fan-out so replay-before-live ordering holds
   * without duplicates. If `afterEpoch` differs from `this.streamEpoch` (e.g. server restarted and
   * sequences reset), immediately signals `resync: true, reason: "epoch_mismatch"` instead of
   * silently skipping new events `1..afterSeq`. Callers MUST verify `canReadChannel` before calling.
   */
  subscribeWithReplay(
    ws: BrowserSocket,
    channelId: string,
    afterSeq?: number,
    afterEpoch?: string,
  ): SubscribeResult {
    // Detach first if already subscribed so no live event interleaves with the synchronous replay pass.
    if (ws.data.channels.has(channelId)) {
      remove(this.byChannel, channelId, ws);
    }

    const stream = this.streams.get(channelId);
    const latestSeq = stream ? stream.nextSeq - 1 : 0;
    const oldestSeq = stream && stream.buffer.length > 0 ? (stream.buffer[0]?.seq ?? null) : null;

    let resync = false;
    let reason: "evicted" | "cursor_ahead" | "epoch_mismatch" | undefined;
    let toReplay: BufferedChannelEvent[] = [];

    if (afterEpoch !== undefined && afterEpoch !== this.streamEpoch) {
      resync = true;
      reason = "epoch_mismatch";
    } else if (afterSeq !== undefined) {
      if (afterSeq > latestSeq) {
        resync = true;
        reason = "cursor_ahead";
      } else if (afterSeq < latestSeq) {
        if (oldestSeq === null || afterSeq < oldestSeq - 1) {
          resync = true;
          reason = "evicted";
        } else if (stream) {
          const alreadySent = this.sentSeqs.get(ws)?.get(channelId);
          toReplay = stream.buffer.filter(
            (entry) =>
              entry.seq > afterSeq && !alreadySent?.has(entry.seq) && canDeliverBuffered(entry, ws.data),
          );
        }
      }
    }

    const ack: Record<string, unknown> = {
      type: "subscribed",
      channelId,
      epoch: this.streamEpoch,
      seq: latestSeq,
      ...(resync ? { resync: true, reason } : {}),
      ...(toReplay.length > 0 ? { replayed: toReplay.length } : {}),
    };
    send(ws, JSON.stringify(ack));

    for (const entry of toReplay) {
      const frame =
        entry.audience.kind === "user"
          ? {
              type: "event",
              scope: "user",
              channelId,
              seq: entry.seq,
              replay: true,
              event: entry.event,
            }
          : {
              type: "event",
              channelId,
              seq: entry.seq,
              replay: true,
              event: entry.event,
            };
      send(ws, JSON.stringify(frame));
      this.noteSent(ws, channelId, entry.seq);
    }

    this.sentSeqs.get(ws)?.delete(channelId);
    this.subscribe(ws, channelId);
    return {
      epoch: this.streamEpoch,
      seq: latestSeq,
      replayed: toReplay.length,
      resync,
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * Returns audience-filtered buffered events adapted into `@ag-ui/core@1.0.5` events for a channel
   * after `afterSeq`. If `afterEpoch` differs from `this.streamEpoch`, signals `resync: true`.
   */
  replayAgUi(
    channelId: string,
    viewer: { workspaceId: string; userId: string },
    afterSeq = 0,
    afterEpoch?: string,
  ): { epoch: string; seq: number; resync: boolean; events: AGUIEvent[] } {
    const stream = this.streams.get(channelId);
    const latestSeq = stream ? stream.nextSeq - 1 : 0;
    const oldestSeq = stream && stream.buffer.length > 0 ? (stream.buffer[0]?.seq ?? null) : null;
    if (afterEpoch !== undefined && afterEpoch !== this.streamEpoch) {
      return { epoch: this.streamEpoch, seq: latestSeq, resync: true, events: [] };
    }
    if (afterSeq > latestSeq) return { epoch: this.streamEpoch, seq: latestSeq, resync: true, events: [] };
    if (afterSeq === latestSeq || !stream) {
      return { epoch: this.streamEpoch, seq: latestSeq, resync: false, events: [] };
    }
    if (oldestSeq === null || afterSeq < oldestSeq - 1) {
      return { epoch: this.streamEpoch, seq: latestSeq, resync: true, events: [] };
    }
    const events: AGUIEvent[] = [];
    for (const entry of stream.buffer) {
      if (entry.seq <= afterSeq || !canDeliverBuffered(entry, viewer)) continue;
      events.push(
        ...toAgUiEvents(entry.event, {
          channelId,
          seq: entry.seq,
          timestamp: entry.timestamp,
        }),
      );
    }
    return { epoch: this.streamEpoch, seq: latestSeq, resync: false, events };
  }

  isOnline(workspaceId: string, userId: string): boolean {
    return (this.byUser.get(`${workspaceId}:${userId}`)?.size ?? 0) > 0;
  }

  /** Every browser socket now (the revalidation sweep walks them). */
  sockets(): BrowserSocket[] {
    return [...this.byWorkspace.values()].flatMap((set) => [...set]);
  }

  /** The session ended (sign-out, revoked): its sockets close at once. */
  dropSession(sessionId: string): void {
    for (const ws of this.sockets()) if (ws.data.sessionId === sessionId) this.cut(ws, 4401, "session ended");
  }

  /**
   * Removes a channel from someone who lost access (left the private channel), or every socket of a person who
   * left the workspace. Whoever removes a member or changes a role (routes/workspaces) calls it in the same path.
   * Each socket that followed a channel it loses is told (`unsubscribed`), so the browser drops what it cached.
   */
  dropUser(workspaceId: string, userId: string, channelId?: string): void {
    for (const ws of [...(this.byUser.get(`${workspaceId}:${userId}`) ?? [])]) {
      for (const lost of channelId ? [channelId] : [...ws.data.channels]) {
        if (!ws.data.channels.has(lost)) continue;
        this.unsubscribe(ws, lost);
        send(ws, JSON.stringify({ type: "unsubscribed", channelId: lost }));
      }
      if (!channelId) this.cut(ws, 4003, "removed");
    }
  }

  /** Takes the socket out of every audience before closing it: nothing more goes to it from here. */
  cut(ws: BrowserSocket, code: number, reason: string): void {
    this.remove(ws);
    ws.close(code, reason);
  }

  toChannel(channelId: string, event: RealtimeEvent, opts: { exceptUserId?: string } = {}): void {
    this.emit(`channel:${channelId}`, event);
    const seq = this.recordChannelEvent(channelId, event, {
      kind: "channel",
      ...(opts.exceptUserId ? { exceptUserId: opts.exceptUserId } : {}),
    });
    const frame = JSON.stringify({ type: "event", channelId, seq, event });
    for (const ws of this.byChannel.get(channelId) ?? []) {
      if (opts.exceptUserId && ws.data.userId === opts.exceptUserId) continue;
      send(ws, frame);
      this.noteSent(ws, channelId, seq);
    }
  }

  toUser(workspaceId: string, userId: string, event: RealtimeEvent, opts?: { channelId?: string }): void {
    this.emit(`user:${workspaceId}:${userId}`, event);
    if (opts?.channelId) {
      const channelId = opts.channelId;
      const seq = this.recordChannelEvent(channelId, event, { kind: "user", workspaceId, userId });
      const frame = JSON.stringify({ type: "event", scope: "user", channelId, seq, event });
      for (const ws of this.byUser.get(`${workspaceId}:${userId}`) ?? []) {
        send(ws, frame);
        this.noteSent(ws, channelId, seq);
      }
      return;
    }
    const frame = JSON.stringify({ type: "event", scope: "user", event });
    for (const ws of this.byUser.get(`${workspaceId}:${userId}`) ?? []) send(ws, frame);
  }

  toWorkspace(workspaceId: string, event: RealtimeEvent): void {
    this.emit(`workspace:${workspaceId}`, event);
    const frame = JSON.stringify({ type: "event", scope: "workspace", event });
    for (const ws of this.byWorkspace.get(workspaceId) ?? []) send(ws, frame);
  }

  private recordChannelEvent(channelId: string, event: RealtimeEvent, audience: BufferedAudience): number {
    let stream = this.streams.get(channelId);
    if (!stream) {
      stream = { nextSeq: 1, buffer: [] };
      this.streams.set(channelId, stream);
    }
    const seq = stream.nextSeq++;
    if (this.bufferSize > 0) {
      stream.buffer.push({ seq, channelId, event, audience, timestamp: Date.now() });
      if (stream.buffer.length > this.bufferSize) {
        stream.buffer.splice(0, stream.buffer.length - this.bufferSize);
      }
    }
    return seq;
  }

  private noteSent(ws: BrowserSocket, channelId: string, seq: number): void {
    // Only need to track exact live seqs delivered while the socket is NOT yet subscribed to the channel
    // (e.g. a `toUser(..., { channelId })` firing while `canReadChannel` is awaited before replay).
    if (ws.data.channels.has(channelId)) return;
    let byChannel = this.sentSeqs.get(ws);
    if (!byChannel) {
      byChannel = new Map();
      this.sentSeqs.set(ws, byChannel);
    }
    let set = byChannel.get(channelId);
    if (!set) {
      set = new Set();
      byChannel.set(channelId, set);
    }
    set.add(seq);
    if (set.size > this.bufferSize + 16) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private emit(target: string, event: RealtimeEvent) {
    recordEmitted(event.type);
    for (const l of this.listeners) l(target, event);
  }
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function remove<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

function send(ws: BrowserSocket, frame: string) {
  try {
    ws.send(frame);
  } catch (err) {
    log.warn("ws.send_failed", { err });
  }
}
