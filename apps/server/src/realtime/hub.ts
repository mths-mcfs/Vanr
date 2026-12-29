import type { AGUIEvent } from "@ag-ui/core";
import { newId } from "@vanr/engine/ids";
import type { ServerWebSocket } from "bun";
import { log } from "../logger";
import { toAgUiEvents } from "./ag-ui";
import type { BrokerEnvelope, RealtimeBroker } from "./broker";
import { recordEmitted } from "./coverage";
import {
  addToMapSet as add,
  makeMonotonicClock,
  pruneLedger,
  type ReplayBudgetOptions,
  type ReplayLedger,
  type ResolvedReplayBudget,
  recordLedger,
  removeFromMapSet as remove,
  sendFrame as send,
} from "./hub-helpers";

export type { ReplayBudgetOptions };

export interface RealtimeEvent {
  type: string;
  [key: string]: unknown;
}

export interface BrowserSocketData {
  kind: "browser";
  workspaceId: string;
  userId: string;
  sessionId: string;
  channels: Set<string>;
  lastTypingAt: Map<string, number>;
}

export type BrowserSocket = ServerWebSocket<BrowserSocketData>;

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
  reason?: "evicted" | "cursor_ahead" | "epoch_mismatch" | "replay_budget";
}

export interface DeliveryTarget {
  kind: "channel" | "user" | "workspace";
  channelId?: string;
  workspaceId?: string;
  userId?: string;
}

export type DeliveryAuthorizer = (ws: BrowserSocket, target: DeliveryTarget) => boolean | Promise<boolean>;

export interface HubOptions {
  bufferSize?: number;
  streamEpoch?: string;
  now?: () => number;
  replayBudget?: ReplayBudgetOptions;
  broker?: RealtimeBroker;
  nodeId?: string;
  authorizeDelivery?: DeliveryAuthorizer;
}

export const DEFAULT_CHANNEL_BUFFER_SIZE = 500;
export const DEFAULT_REPLAY_WINDOW_MS = 10_000;
export const DEFAULT_REPLAY_MAX_REQUESTS = 30;
export const DEFAULT_REPLAY_MAX_EVENTS = 1_000;
export const DEFAULT_REPLAY_MAX_BYTES = 2 * 1024 * 1024;

interface ChannelStream {
  nextSeq: number;
  buffer: BufferedChannelEvent[];
}

export interface Publisher {
  toChannel(channelId: string, event: RealtimeEvent, opts?: { exceptUserId?: string }): void;
  toUser(workspaceId: string, userId: string, event: RealtimeEvent, opts?: { channelId?: string }): void;
  toWorkspace(workspaceId: string, event: RealtimeEvent): void;
}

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
  private readonly sentSeqs = new WeakMap<BrowserSocket, Map<string, Set<number>>>();
  private readonly connBudgets = new WeakMap<BrowserSocket, ReplayLedger>();
  private readonly sessionBudgets = new Map<string, ReplayLedger>();
  private sessionSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionSweepAt: number | null = null;
  private readonly bufferSize: number;
  private readonly now: () => number;
  private readonly budget: ResolvedReplayBudget;
  private readonly broker: RealtimeBroker | null;
  private readonly authorizeDelivery: DeliveryAuthorizer | null;
  private brokerQueue: Promise<void> = Promise.resolve();
  private deliveryQueue: Promise<void> = Promise.resolve();
  private unsubBroker: (() => void) | null;
  readonly streamEpoch: string;
  readonly nodeId: string;

  constructor(opts: HubOptions = {}) {
    this.bufferSize = Math.max(0, opts.bufferSize ?? DEFAULT_CHANNEL_BUFFER_SIZE);
    this.streamEpoch = opts.streamEpoch ?? newId("gen");
    this.nodeId = opts.nodeId ?? newId("node");
    this.broker = opts.broker ?? null;
    this.authorizeDelivery = opts.authorizeDelivery ?? null;
    this.unsubBroker = this.broker ? this.broker.subscribe((envelope) => this.applyRemote(envelope)) : null;
    this.now = makeMonotonicClock(opts.now);
    const rb = opts.replayBudget;
    const maxRequests = Math.max(0, rb?.maxRequests ?? DEFAULT_REPLAY_MAX_REQUESTS);
    const maxEvents = Math.max(0, rb?.maxEvents ?? DEFAULT_REPLAY_MAX_EVENTS);
    const maxBytes = Math.max(0, rb?.maxBytes ?? DEFAULT_REPLAY_MAX_BYTES);
    this.budget = {
      windowMs: Math.max(1, rb?.windowMs ?? DEFAULT_REPLAY_WINDOW_MS),
      maxRequests,
      maxEvents,
      maxBytes,
      maxSessionRequests: Math.max(0, rb?.maxSessionRequests ?? maxRequests * 2),
      maxSessionEvents: Math.max(0, rb?.maxSessionEvents ?? maxEvents * 2),
      maxSessionBytes: Math.max(0, rb?.maxSessionBytes ?? maxBytes * 2),
    };
  }

  onPublish(listener: (target: string, event: RealtimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  add(ws: BrowserSocket): void {
    this.pruneExpiredReplayBudgets();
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
    this.pruneExpiredReplayBudgets();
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

  channelSeq(channelId: string): number {
    const stream = this.streams.get(channelId);
    return stream ? stream.nextSeq - 1 : 0;
  }

  subscribeWithReplay(
    ws: BrowserSocket,
    channelId: string,
    afterSeq?: number,
    afterEpoch?: string,
  ): SubscribeResult {
    if (ws.data.channels.has(channelId)) {
      remove(this.byChannel, channelId, ws);
    }

    const stream = this.streams.get(channelId);
    const latestSeq = stream ? stream.nextSeq - 1 : 0;
    const oldestSeq = stream && stream.buffer.length > 0 ? (stream.buffer[0]?.seq ?? null) : null;

    let resync = false;
    let reason: "evicted" | "cursor_ahead" | "epoch_mismatch" | "replay_budget" | undefined;
    let replayFrames: { seq: number; serialized: string }[] = [];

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
          const now = this.now();
          const cutoff = now - this.budget.windowMs;
          this.pruneExpiredReplayBudgets(now);
          const connLedger = this.connLedgerFor(ws, cutoff);
          const sessKey = ws.data.sessionId;
          const sessLedger = this.sessionLedgerFor(sessKey, cutoff);
          const sessRequests = sessLedger?.entries.length ?? 0;
          const sessEvents = sessLedger?.events ?? 0;
          const sessBytes = sessLedger?.bytes ?? 0;
          if (
            connLedger.entries.length >= this.budget.maxRequests ||
            sessRequests >= this.budget.maxSessionRequests
          ) {
            resync = true;
            reason = "replay_budget";
          } else {
            const alreadySent = this.sentSeqs.get(ws)?.get(channelId);
            const frames: { seq: number; serialized: string }[] = [];
            let replayEvents = 0;
            let replayBytes = 0;
            let exceeded = false;
            for (const entry of stream.buffer) {
              if (
                entry.seq <= afterSeq ||
                alreadySent?.has(entry.seq) ||
                !canDeliverBuffered(entry, ws.data)
              ) {
                continue;
              }
              replayEvents++;
              if (
                connLedger.events + replayEvents > this.budget.maxEvents ||
                sessEvents + replayEvents > this.budget.maxSessionEvents
              ) {
                exceeded = true;
                break;
              }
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
              const serialized = JSON.stringify(frame);
              replayBytes += Buffer.byteLength(serialized, "utf8");
              if (
                connLedger.bytes + replayBytes > this.budget.maxBytes ||
                sessBytes + replayBytes > this.budget.maxSessionBytes
              ) {
                exceeded = true;
                break;
              }
              frames.push({ seq: entry.seq, serialized });
            }
            if (exceeded) {
              recordLedger(connLedger, now, 0, 0);
              this.recordSessionLedger(sessKey, now, 0, 0);
              resync = true;
              reason = "replay_budget";
            } else {
              recordLedger(connLedger, now, frames.length, replayBytes);
              this.recordSessionLedger(sessKey, now, frames.length, replayBytes);
              replayFrames = frames;
            }
          }
        }
      }
    }

    const wireReason = reason === "replay_budget" ? undefined : reason;
    const ack: Record<string, unknown> = {
      type: "subscribed",
      channelId,
      epoch: this.streamEpoch,
      seq: latestSeq,
      ...(resync ? { resync: true, ...(wireReason ? { reason: wireReason } : {}) } : {}),
      ...(replayFrames.length > 0 ? { replayed: replayFrames.length } : {}),
    };
    send(ws, JSON.stringify(ack));

    for (const frame of replayFrames) {
      send(ws, frame.serialized);
      this.noteSent(ws, channelId, frame.seq);
    }

    this.sentSeqs.get(ws)?.delete(channelId);
    this.subscribe(ws, channelId);
    return {
      epoch: this.streamEpoch,
      seq: latestSeq,
      replayed: replayFrames.length,
      resync,
      ...(reason ? { reason } : {}),
    };
  }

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

  sockets(): BrowserSocket[] {
    return [...this.byWorkspace.values()].flatMap((set) => [...set]);
  }

  dropSession(sessionId: string): Promise<void> {
    this.dropSessionLocal(sessionId);
    return this.publishBroker({ originNodeId: this.nodeId, kind: "drop_session", sessionId });
  }

  private dropSessionLocal(sessionId: string): void {
    for (const ws of this.sockets()) if (ws.data.sessionId === sessionId) this.cut(ws, 4401, "session ended");
    this.sessionBudgets.delete(sessionId);
    this.pruneExpiredReplayBudgets();
  }

  pruneExpiredReplayBudgets(now = this.now()): number {
    const cutoff = now - this.budget.windowMs;
    let evicted = 0;
    for (const [sessionId, ledger] of this.sessionBudgets) {
      if (ledger.lastAt > cutoff) break;
      this.sessionBudgets.delete(sessionId);
      evicted++;
    }
    this.syncSessionSweep(now);
    return evicted;
  }

  dropUser(workspaceId: string, userId: string, channelId?: string): Promise<void> {
    this.dropUserLocal(workspaceId, userId, channelId);
    return this.publishBroker({
      originNodeId: this.nodeId,
      kind: "drop_user",
      workspaceId,
      userId,
      ...(channelId ? { channelId } : {}),
    });
  }

  private dropUserLocal(workspaceId: string, userId: string, channelId?: string): void {
    for (const ws of [...(this.byUser.get(`${workspaceId}:${userId}`) ?? [])]) {
      for (const lost of channelId ? [channelId] : [...ws.data.channels]) {
        if (!ws.data.channels.has(lost)) continue;
        this.unsubscribe(ws, lost);
        send(ws, JSON.stringify({ type: "unsubscribed", channelId: lost }));
      }
      if (!channelId) this.cut(ws, 4003, "removed");
    }
  }

  cut(ws: BrowserSocket, code: number, reason: string): void {
    this.remove(ws);
    ws.close(code, reason);
  }

  async close(): Promise<void> {
    await this.brokerQueue;
    await this.deliveryQueue;
    this.unsubBroker?.();
    this.unsubBroker = null;
    if (this.sessionSweepTimer !== null) {
      clearTimeout(this.sessionSweepTimer);
      this.sessionSweepTimer = null;
      this.sessionSweepAt = null;
    }
  }

  toChannel(channelId: string, event: RealtimeEvent, opts: { exceptUserId?: string } = {}): void {
    this.deliverChannel(channelId, event, opts.exceptUserId);
    this.publishBroker({
      originNodeId: this.nodeId,
      kind: "channel",
      channelId,
      ...(opts.exceptUserId ? { exceptUserId: opts.exceptUserId } : {}),
      event,
    });
  }

  toUser(workspaceId: string, userId: string, event: RealtimeEvent, opts?: { channelId?: string }): void {
    this.deliverUser(workspaceId, userId, event, opts?.channelId);
    this.publishBroker({
      originNodeId: this.nodeId,
      kind: "user",
      workspaceId,
      userId,
      ...(opts?.channelId ? { channelId: opts.channelId } : {}),
      event,
    });
  }

  toWorkspace(workspaceId: string, event: RealtimeEvent): void {
    this.deliverWorkspace(workspaceId, event);
    this.publishBroker({
      originNodeId: this.nodeId,
      kind: "workspace",
      workspaceId,
      event,
    });
  }

  private deliverChannel(channelId: string, event: RealtimeEvent, exceptUserId?: string): void {
    this.emit(`channel:${channelId}`, event);
    const seq = this.recordChannelEvent(channelId, event, {
      kind: "channel",
      ...(exceptUserId ? { exceptUserId } : {}),
    });
    const frame = JSON.stringify({ type: "event", channelId, seq, event });
    const sockets = [...(this.byChannel.get(channelId) ?? [])].filter(
      (ws) => !(exceptUserId && ws.data.userId === exceptUserId),
    );
    this.dispatchFrames(sockets, { kind: "channel", channelId }, frame, channelId, seq);
  }

  private deliverUser(workspaceId: string, userId: string, event: RealtimeEvent, channelId?: string): void {
    this.emit(`user:${workspaceId}:${userId}`, event);
    const sockets = [...(this.byUser.get(`${workspaceId}:${userId}`) ?? [])];
    if (channelId) {
      const seq = this.recordChannelEvent(channelId, event, { kind: "user", workspaceId, userId });
      const frame = JSON.stringify({ type: "event", scope: "user", channelId, seq, event });
      this.dispatchFrames(sockets, { kind: "user", workspaceId, userId, channelId }, frame, channelId, seq);
      return;
    }
    const frame = JSON.stringify({ type: "event", scope: "user", event });
    this.dispatchFrames(sockets, { kind: "user", workspaceId, userId }, frame);
  }

  private deliverWorkspace(workspaceId: string, event: RealtimeEvent): void {
    this.emit(`workspace:${workspaceId}`, event);
    const frame = JSON.stringify({ type: "event", scope: "workspace", event });
    const sockets = [...(this.byWorkspace.get(workspaceId) ?? [])];
    this.dispatchFrames(sockets, { kind: "workspace", workspaceId }, frame);
  }

  private dispatchFrames(
    sockets: BrowserSocket[],
    target: DeliveryTarget,
    frame: string,
    channelId?: string,
    seq?: number,
  ): void {
    if (sockets.length === 0) return;
    const authorizer = this.authorizeDelivery;
    if (!authorizer) {
      for (const ws of sockets) {
        send(ws, frame);
        if (channelId !== undefined && seq !== undefined) this.noteSent(ws, channelId, seq);
      }
      return;
    }
    const run = this.deliveryQueue.then(async () => {
      const targetChannel = channelId ?? target.channelId;
      for (const ws of sockets) {
        if (!this.byWorkspace.get(ws.data.workspaceId)?.has(ws)) continue;
        if (target.kind === "channel" && targetChannel && !ws.data.channels.has(targetChannel)) continue;
        let allowed = false;
        try {
          allowed = await authorizer(ws, target);
        } catch (err) {
          log.warn("hub.delivery_authorize_failed", { kind: target.kind, err });
          allowed = false;
        }
        if (!allowed) {
          if (targetChannel && ws.data.channels.has(targetChannel)) {
            this.unsubscribe(ws, targetChannel);
            send(ws, JSON.stringify({ type: "unsubscribed", channelId: targetChannel }));
          }
          continue;
        }
        if (!this.byWorkspace.get(ws.data.workspaceId)?.has(ws)) continue;
        if (target.kind === "channel" && targetChannel && !ws.data.channels.has(targetChannel)) continue;
        send(ws, frame);
        if (channelId !== undefined && seq !== undefined) this.noteSent(ws, channelId, seq);
      }
    });
    this.deliveryQueue = run;
  }

  private publishBroker(envelope: BrokerEnvelope): Promise<void> {
    const broker = this.broker;
    if (!broker) return Promise.resolve();
    const isRevocation = envelope.kind === "drop_session" || envelope.kind === "drop_user";
    const run = this.brokerQueue.then(async () => {
      try {
        await broker.publish(envelope);
      } catch (err) {
        log.warn(isRevocation ? "hub.revocation_publish_failed" : "hub.broker_publish_failed", {
          ...(isRevocation ? { kind: envelope.kind } : {}),
          err,
        });
      }
    });
    this.brokerQueue = run;
    return run;
  }

  private applyRemote(envelope: BrokerEnvelope): void {
    if (envelope.originNodeId === this.nodeId) return;
    if (envelope.kind === "drop_session") {
      this.dropSessionLocal(envelope.sessionId);
      return;
    }
    if (envelope.kind === "drop_user") {
      this.dropUserLocal(envelope.workspaceId, envelope.userId, envelope.channelId);
      return;
    }
    if (envelope.kind === "resync") {
      this.deliverResync(envelope);
      return;
    }
    if (envelope.kind === "channel") {
      this.deliverChannel(envelope.channelId, envelope.event, envelope.exceptUserId);
      return;
    }
    if (envelope.kind === "user") {
      this.deliverUser(envelope.workspaceId, envelope.userId, envelope.event, envelope.channelId);
      return;
    }
    if (envelope.kind === "workspace") {
      this.deliverWorkspace(envelope.workspaceId, envelope.event);
    }
  }

  private bumpChannelForResync(channelId: string): number {
    let stream = this.streams.get(channelId);
    if (!stream) {
      stream = { nextSeq: 1, buffer: [] };
      this.streams.set(channelId, stream);
    }
    const seq = stream.nextSeq++;
    stream.buffer.length = 0;
    return seq;
  }

  private deliverResync(envelope: Extract<BrokerEnvelope, { kind: "resync" }>): void {
    if (envelope.scope === "channel" && envelope.channelId) {
      const seq = this.bumpChannelForResync(envelope.channelId);
      const frame = JSON.stringify({
        type: "subscribed",
        channelId: envelope.channelId,
        epoch: this.streamEpoch,
        seq,
        resync: true,
        reason: "evicted",
      });
      const sockets = [...(this.byChannel.get(envelope.channelId) ?? [])].filter(
        (ws) => !(envelope.exceptUserId && ws.data.userId === envelope.exceptUserId),
      );
      this.dispatchFrames(sockets, { kind: "channel", channelId: envelope.channelId }, frame);
      return;
    }
    if (envelope.scope === "user" && envelope.workspaceId && envelope.userId) {
      const sockets = [...(this.byUser.get(`${envelope.workspaceId}:${envelope.userId}`) ?? [])];
      if (envelope.channelId) {
        const seq = this.bumpChannelForResync(envelope.channelId);
        const channelFrame = JSON.stringify({
          type: "subscribed",
          channelId: envelope.channelId,
          epoch: this.streamEpoch,
          seq,
          resync: true,
          reason: "evicted",
        });
        const fallbackFrame = JSON.stringify({ type: "resync", scope: "user" });
        const subscribed = sockets.filter((ws) => ws.data.channels.has(envelope.channelId as string));
        const unsubscribed = sockets.filter((ws) => !ws.data.channels.has(envelope.channelId as string));
        const target: DeliveryTarget = {
          kind: "user",
          workspaceId: envelope.workspaceId,
          userId: envelope.userId,
          channelId: envelope.channelId,
        };
        this.dispatchFrames(subscribed, target, channelFrame);
        this.dispatchFrames(unsubscribed, target, fallbackFrame);
        return;
      }
      const frame = JSON.stringify({ type: "resync", scope: "user" });
      this.dispatchFrames(
        sockets,
        { kind: "user", workspaceId: envelope.workspaceId, userId: envelope.userId },
        frame,
      );
      return;
    }
    if (envelope.scope === "workspace" && envelope.workspaceId) {
      const frame = JSON.stringify({ type: "resync", scope: "workspace" });
      this.dispatchFrames(
        [...(this.byWorkspace.get(envelope.workspaceId) ?? [])],
        { kind: "workspace", workspaceId: envelope.workspaceId },
        frame,
      );
    }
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

  private connLedgerFor(ws: BrowserSocket, cutoff: number): ReplayLedger {
    let ledger = this.connBudgets.get(ws);
    if (!ledger) {
      ledger = { entries: [], events: 0, bytes: 0, lastAt: Number.NEGATIVE_INFINITY };
      this.connBudgets.set(ws, ledger);
    } else {
      pruneLedger(ledger, cutoff);
    }
    return ledger;
  }

  private sessionLedgerFor(sessionId: string, cutoff: number): ReplayLedger | undefined {
    const ledger = this.sessionBudgets.get(sessionId);
    if (!ledger) return undefined;
    pruneLedger(ledger, cutoff);
    if (ledger.entries.length === 0) {
      this.sessionBudgets.delete(sessionId);
      this.syncSessionSweep(cutoff + this.budget.windowMs);
      return undefined;
    }
    return ledger;
  }

  private recordSessionLedger(sessionId: string, at: number, events: number, bytes: number): void {
    const existing = this.sessionBudgets.get(sessionId);
    const ledger = existing ?? { entries: [], events: 0, bytes: 0, lastAt: at };
    recordLedger(ledger, at, events, bytes);
    if (existing) this.sessionBudgets.delete(sessionId);
    this.sessionBudgets.set(sessionId, ledger);
    this.syncSessionSweep(at);
  }

  private syncSessionSweep(now: number): void {
    const oldest = this.sessionBudgets.values().next().value;
    if (!oldest) {
      if (this.sessionSweepTimer !== null) {
        clearTimeout(this.sessionSweepTimer);
        this.sessionSweepTimer = null;
        this.sessionSweepAt = null;
      }
      return;
    }
    const nextAt = oldest.lastAt + this.budget.windowMs + 1;
    if (this.sessionSweepTimer !== null && this.sessionSweepAt !== null && this.sessionSweepAt <= nextAt) {
      return;
    }
    if (this.sessionSweepTimer !== null) {
      clearTimeout(this.sessionSweepTimer);
    }
    const delayMs = Math.max(1, Math.min(nextAt - now, 2_147_483_647));
    const armedAt = now;
    this.sessionSweepAt = nextAt;
    const timer = setTimeout(() => {
      this.sessionSweepTimer = null;
      this.sessionSweepAt = null;
      const currentNow = this.now();
      if (currentNow === armedAt) return;
      this.pruneExpiredReplayBudgets(currentNow);
    }, delayMs);
    timer.unref?.();
    this.sessionSweepTimer = timer;
  }

  private emit(target: string, event: RealtimeEvent) {
    recordEmitted(event.type);
    for (const l of this.listeners) l(target, event);
  }
}
