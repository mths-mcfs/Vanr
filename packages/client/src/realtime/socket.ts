// Workspace realtime WebSocket client. Close codes 4401 (session ended) and 4003 (removed) terminate
// reconnecting. Events are signals, not durable state: after reconnecting, callers must refetch via `onReconnect`.
import { decodeLiveFrame } from "@vanr/contract";
import { type Clock, systemClock } from "../clock.ts";
import * as C from "../contract-schemas.ts";
import * as s from "../schema.ts";
import {
  BROWSER_EVENTS,
  type BrowserEventName,
  type ChannelResyncReason,
  type EventPayload,
  isBrowserEvent,
} from "./events.ts";

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export const SOCKET_OPEN = 1;

/** The session ended (signed out, expired or revoked): reconnecting can't help. */
export const CLOSE_SESSION_ENDED = 4401;
/** Removed from the workspace. */
export const CLOSE_REMOVED = 4003;

export const RECONNECT_BASE_MS = 500;
export const RECONNECT_CAP_MS = 30_000;
export const PING_EVERY_MS = 25_000;
export const SILENCE_LIMIT_MS = 60_000;
/** Backoff resets only after staying open this long. */
export const STABLE_AFTER_MS = 30_000;

export type RealtimeStatus = "connecting" | "open" | "reconnecting" | "removed" | "signed_out" | "stopped";

export type EventScope = { kind: "channel"; channelId: string } | { kind: "user" } | { kind: "workspace" };

export interface RealtimeEvent<E extends BrowserEventName = BrowserEventName> {
  type: E;
  payload: EventPayload<E>;
  scope: EventScope;
  /** Per-channel monotonic sequence number for cursor tracking and replay ordering. */
  seq?: number;
  /** True when replayed by the server after reconnecting. */
  replay?: boolean;
}

export type AnyRealtimeEvent = { [E in BrowserEventName]: RealtimeEvent<E> }[BrowserEventName];

export interface RealtimeOptions {
  /** Server origin (`http`/`https` mapped to `ws`/`wss`); defaults to current window origin. */
  baseUrl?: string;
  workspaceId: string;
  createSocket?: (url: string) => SocketLike;
  clock?: Clock;
  /** Jitter RNG for reconnect backoff (injectable for deterministic tests). */
  random?: () => number;
  /** Called after reconnects (not initial connect) so callers refetch missed state over HTTP. */
  onReconnect?: () => void;
  /** Called on terminal close (`4003` removed or `4401` signed_out); client stops reconnecting. */
  onEnded?: (status: "removed" | "signed_out") => void;
  /** Called when an incoming frame fails schema validation or is unknown. */
  onIgnoredFrame?: (info: { reason: string; frame: unknown }) => void;
  /** Called when the server revokes a channel subscription. */
  onUnsubscribed?: (channelId: string) => void;
  /** Called when the server could not continuously replay a channel and full HTTP resync is required. */
  onChannelResync?: (channelId: string, reason: ChannelResyncReason) => void;
}

export function reconnectDelay(attempt: number, random: () => number): number {
  const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** attempt);
  // Between half and all of the ceiling, so many tabs that dropped together don't come back together.
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const ServerFrame = s.union(
  s.object({ type: s.literal("ready"), workspaceId: s.string, userId: s.string }),
  s.object({ type: s.literal("pong") }),
  s.object({ type: s.literal("resync"), scope: s.optional(s.literal("user", "workspace")) }),
  s.object({
    type: s.literal("subscribed"),
    channelId: s.string,
    epoch: s.optional(s.string),
    seq: s.optional(s.number),
    replayed: s.optional(s.number),
    resync: s.optional(s.boolean),
    reason: s.optional(s.literal("evicted", "cursor_ahead", "epoch_mismatch")),
  }),
  s.object({ type: s.literal("unsubscribed"), channelId: s.string }),
  s.object({ type: s.literal("error"), code: s.string, channelId: s.optional(s.string) }),
  s.object(
    {
      type: s.literal("live_view.status", "live_view.dialog", "live_view.ended", "live_view.unavailable"),
    },
    s.unknown,
  ),
  s.object({
    type: s.literal("event"),
    channelId: s.optional(s.string),
    scope: s.optional(s.literal("user", "workspace")),
    seq: s.optional(s.number),
    replay: s.optional(s.boolean),
    event: s.object({ type: s.string }, s.unknown),
  }),
);

type Listener = (event: AnyRealtimeEvent) => void;

function browserSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  // The live view's frames come binary (`@vanr/contract`'s live frame).
  ws.binaryType = "arraybuffer";
  const adapter: SocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.onopen = (ev) => adapter.onopen?.(ev);
  ws.onmessage = (ev) => adapter.onmessage?.({ data: ev.data });
  ws.onclose = (ev) => adapter.onclose?.({ code: ev.code, reason: ev.reason });
  ws.onerror = (ev) => adapter.onerror?.(ev);
  return adapter;
}

const pageOrigin = () => (globalThis as { location?: { origin: string } }).location?.origin ?? "";

export function realtimeUrl(baseUrl: string, workspaceId: string): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  return `${ws}/api/v1/realtime?workspaceId=${encodeURIComponent(workspaceId)}`;
}

/** Yjs Hocuspocus socket; authenticates via session cookie. */
export function wikiCollabUrl(baseUrl: string, workspaceId: string, schemaVersion?: number): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  const version =
    schemaVersion === undefined ? "" : `&schemaVersion=${encodeURIComponent(String(schemaVersion))}`;
  return `${ws}/api/v1/wiki/collab?workspaceId=${encodeURIComponent(workspaceId)}${version}`;
}

export function whiteboardCollabUrl(baseUrl: string, workspaceId: string, fileId: string): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  return `${ws}/api/v1/wiki/whiteboard/collab?workspaceId=${encodeURIComponent(workspaceId)}&fileId=${encodeURIComponent(fileId)}`;
}

export function openWhiteboardSocket(url: string, createSocket?: (url: string) => SocketLike): SocketLike {
  return createSocket ? createSocket(url) : browserSocket(url);
}

export class RealtimeClient {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private everOpened = false;
  private cancelRetry: (() => void) | null = null;
  private cancelPing: (() => void) | null = null;
  private cancelStable: (() => void) | null = null;
  private lastFrameAt = 0;
  private readonly channels = new Set<string>();
  private readonly confirmedChannels = new Set<string>();
  private readonly channelSeq = new Map<string, number>();
  private readonly channelEpoch = new Map<string, string>();
  /** In-flight resumes kept apart from `channelSeq` so pre-ack live frames cannot drop earlier replays. */
  private readonly pendingResume = new Map<
    string,
    {
      confirmed: number;
      /** Early live frames keyed by `seq` to emit replayed and live frames in strict ascending order. */
      buffered: Map<
        number,
        {
          frame: {
            channelId?: string;
            scope?: "user" | "workspace";
            seq?: number;
            replay?: boolean;
            event: { type: string } & Record<string, unknown>;
          };
          raw: unknown;
        }
      >;
      acked: boolean;
      targetSeq: number;
      remainingReplay: number;
    }
  >();
  private readonly pendingUnsubscribes = new Map<string, number>();
  private readonly liveViews = new Set<string>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly anyListeners = new Set<Listener>();
  private readonly statusListeners = new Set<(s: RealtimeStatus) => void>();
  private readonly reconnectListeners = new Set<() => void>();
  private readonly resyncListeners = new Set<(channelId: string, reason: ChannelResyncReason) => void>();
  private readonly subscribedListeners = new Set<(channelId: string) => void>();
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly url: string;
  status: RealtimeStatus = "stopped";

  constructor(private readonly options: RealtimeOptions) {
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.createSocket = options.createSocket ?? browserSocket;
    this.url = realtimeUrl(options.baseUrl ?? "", options.workspaceId);
  }

  get workspaceId(): string {
    return this.options.workspaceId;
  }

  start(): void {
    if (this.status !== "stopped") return;
    this.connect("connecting");
  }

  stop(): void {
    this.clearTimers();
    this.confirmedChannels.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.close(1000, "client stopped");
    }
    this.setStatus("stopped");
  }

  subscribe(channelId: string): void {
    this.channels.add(channelId);
    this.sendSubscribe(channelId);
  }

  unsubscribe(channelId: string): void {
    this.channels.delete(channelId);
    this.confirmedChannels.delete(channelId);
    this.channelSeq.delete(channelId);
    this.channelEpoch.delete(channelId);
    this.pendingResume.delete(channelId);
    if (this.socket?.readyState === SOCKET_OPEN) {
      this.pendingUnsubscribes.set(channelId, (this.pendingUnsubscribes.get(channelId) ?? 0) + 1);
    }
    this.send({ type: "unsubscribe", channelId });
  }

  channelCursor(channelId: string): number | undefined {
    return this.channelSeq.get(channelId);
  }

  channelStreamEpoch(channelId: string): string | undefined {
    return this.channelEpoch.get(channelId);
  }

  typing(channelId: string): void {
    this.send({ type: "typing", channelId });
  }

  watchLiveView(agentId: string): void {
    this.liveViews.add(agentId);
    this.send({ type: "live_view.subscribe", agentId });
  }

  unwatchLiveView(agentId: string): void {
    this.liveViews.delete(agentId);
    this.send({ type: "live_view.unsubscribe", agentId });
  }

  sendLiveViewInput(agentId: string, events: Record<string, unknown>[]): void {
    this.send({ type: "live_view.input", agentId, events });
  }

  fetchLiveDialog(agentId: string): void {
    this.send({ type: "live_view.fetch_dialog", agentId });
  }

  on<E extends BrowserEventName>(type: E, listener: (event: RealtimeEvent<E>) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    // The map holds listeners for any event; this one is only ever called with events of type E.
    const l = listener as Listener;
    set.add(l);
    return () => set.delete(l);
  }

  onAny(listener: Listener): () => void {
    this.anyListeners.add(listener);
    return () => this.anyListeners.delete(listener);
  }

  onStatus(listener: (status: RealtimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onReconnect(listener: () => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  onChannelResync(listener: (channelId: string, reason: ChannelResyncReason) => void): () => void {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  isChannelSubscribed(channelId: string): boolean {
    return this.confirmedChannels.has(channelId);
  }

  onChannelSubscribed(listener: (channelId: string) => void): () => void {
    this.subscribedListeners.add(listener);
    return () => this.subscribedListeners.delete(listener);
  }

  private sendSubscribe(channelId: string) {
    const afterSeq = this.channelSeq.get(channelId);
    const epoch = this.channelEpoch.get(channelId);
    if (afterSeq !== undefined) {
      this.pendingResume.set(channelId, {
        confirmed: afterSeq,
        buffered: new Map(),
        acked: false,
        targetSeq: afterSeq,
        remainingReplay: 0,
      });
    }
    this.send(
      afterSeq !== undefined
        ? { type: "subscribe", channelId, afterSeq, ...(epoch !== undefined ? { epoch } : {}) }
        : { type: "subscribe", channelId },
    );
  }

  private setStatus(status: RealtimeStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const l of this.statusListeners) l(status);
  }

  private send(frame: Record<string, unknown>) {
    if (this.socket?.readyState === SOCKET_OPEN) this.socket.send(JSON.stringify(frame));
  }

  private clearTimers() {
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelPing?.();
    this.cancelPing = null;
    this.cancelStable?.();
    this.cancelStable = null;
  }

  private connect(status: "connecting" | "reconnecting") {
    this.clearTimers();
    this.pendingUnsubscribes.clear();
    // Preserve confirmed contiguous cursors on drop; clear any unfinished resume tracking.
    this.pendingResume.clear();
    this.setStatus(status);
    const socket = this.createSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.lastFrameAt = this.clock.now();
      // Subscriptions don't survive a reconnect on the server: ask for all of them again (with cursors).
      for (const channelId of this.channels) this.sendSubscribe(channelId);
      for (const agentId of this.liveViews) this.send({ type: "live_view.subscribe", agentId });
      this.schedulePing();
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      this.lastFrameAt = this.clock.now();
      this.receive(ev.data);
    };
    socket.onerror = () => {};
    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.confirmedChannels.clear();
      this.clearTimers();
      if (ev.code === CLOSE_SESSION_ENDED || ev.code === CLOSE_REMOVED) {
        const ended = ev.code === CLOSE_SESSION_ENDED ? "signed_out" : "removed";
        this.setStatus(ended);
        this.options.onEnded?.(ended);
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    const delay = reconnectDelay(this.attempt, this.random);
    this.attempt++;
    this.setStatus("reconnecting");
    this.cancelRetry = this.clock.setTimer(() => {
      this.cancelRetry = null;
      this.connect("reconnecting");
    }, delay);
  }

  private schedulePing() {
    this.cancelPing = this.clock.setTimer(() => {
      this.cancelPing = null;
      const socket = this.socket;
      if (!socket) return;
      if (this.clock.now() - this.lastFrameAt >= SILENCE_LIMIT_MS) {
        // Half-open connection: nothing arrives and no close event will. Replace it.
        this.socket = null;
        this.confirmedChannels.clear();
        socket.onclose = null;
        socket.close(4000, "silent");
        this.scheduleReconnect();
        return;
      }
      this.send({ type: "ping" });
      this.schedulePing();
    }, PING_EVERY_MS);
  }

  private ignore(reason: string, frame: unknown) {
    this.options.onIgnoredFrame?.({ reason, frame });
  }

  private receive(data: unknown) {
    if (data instanceof ArrayBuffer || data instanceof Uint8Array) return this.receiveLiveFrame(data);
    if (typeof data !== "string") return this.ignore("not a text frame", data);
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return this.ignore("not JSON", data);
    }
    const parsed = ServerFrame.check(raw, "$");
    if (!parsed.ok)
      return this.ignore(`unexpected frame: ${parsed.issue.expected} at ${parsed.issue.path}`, raw);
    const frame = parsed.value;
    switch (frame.type) {
      case "ready": {
        const reconnected = this.everOpened || this.attempt > 0;
        this.everOpened = true;
        this.cancelStable?.();
        this.cancelStable = this.clock.setTimer(() => {
          this.cancelStable = null;
          this.attempt = 0;
        }, STABLE_AFTER_MS);
        this.setStatus("open");
        if (reconnected) {
          this.options.onReconnect?.();
          for (const l of this.reconnectListeners) l();
        }
        return;
      }
      case "unsubscribed": {
        this.confirmedChannels.delete(frame.channelId);
        this.channelSeq.delete(frame.channelId);
        this.channelEpoch.delete(frame.channelId);
        this.pendingResume.delete(frame.channelId);
        const pending = this.pendingUnsubscribes.get(frame.channelId) ?? 0;
        if (pending > 0) {
          if (pending === 1) this.pendingUnsubscribes.delete(frame.channelId);
          else this.pendingUnsubscribes.set(frame.channelId, pending - 1);
          return;
        }
        if (this.channels.delete(frame.channelId)) this.options.onUnsubscribed?.(frame.channelId);
        return;
      }
      case "error":
        if (frame.code === "forbidden" && frame.channelId) {
          this.confirmedChannels.delete(frame.channelId);
          this.channelSeq.delete(frame.channelId);
          this.channelEpoch.delete(frame.channelId);
          this.pendingResume.delete(frame.channelId);
          if (this.channels.delete(frame.channelId)) this.options.onUnsubscribed?.(frame.channelId);
        }
        return;
      case "pong":
        return;
      case "resync":
        this.options.onReconnect?.();
        for (const l of this.reconnectListeners) l();
        return;
      case "subscribed": {
        const prevEpoch = this.channelEpoch.get(frame.channelId);
        if (frame.epoch !== undefined) this.channelEpoch.set(frame.channelId, frame.epoch);
        const notifySubscribed = () => {
          this.confirmedChannels.add(frame.channelId);
          for (const l of this.subscribedListeners) l(frame.channelId);
        };
        if (frame.resync === true) {
          const reason: ChannelResyncReason = frame.reason ?? "evicted";
          this.pendingResume.delete(frame.channelId);
          if (frame.seq !== undefined) this.channelSeq.set(frame.channelId, frame.seq);
          else this.channelSeq.delete(frame.channelId);
          this.options.onChannelResync?.(frame.channelId, reason);
          for (const l of this.resyncListeners) l(frame.channelId, reason);
          notifySubscribed();
          return;
        }
        const resume = this.pendingResume.get(frame.channelId);
        if (resume) {
          if (frame.epoch !== undefined && prevEpoch !== undefined && frame.epoch !== prevEpoch) {
            resume.buffered.clear();
          }
          resume.acked = true;
          resume.targetSeq = frame.seq ?? resume.confirmed;
          resume.remainingReplay = frame.replayed ?? 0;
          if (resume.remainingReplay <= 0) {
            this.finishResume(frame.channelId, resume);
          }
          notifySubscribed();
          return;
        }
        if (
          frame.seq !== undefined &&
          !this.channelSeq.has(frame.channelId) &&
          !(frame.replayed && frame.replayed > 0)
        ) {
          this.channelSeq.set(frame.channelId, frame.seq);
        }
        notifySubscribed();
        return;
      }
      case "event":
        return this.deliver(frame, raw);
      case "live_view.status":
      case "live_view.dialog":
      case "live_view.ended":
      case "live_view.unavailable":
        return this.deliver({ event: frame }, raw);
    }
  }

  private receiveLiveFrame(data: ArrayBuffer | Uint8Array) {
    const live = decodeLiveFrame(data);
    if (!live) return this.ignore("not a live view frame", data);
    const header = C.LiveFrameHeader.check(live.header, "$");
    if (!header.ok)
      return this.ignore(`live view frame: ${header.issue.expected} at ${header.issue.path}`, data);
    this.deliver({ event: { ...header.value, image: live.jpeg } }, data);
  }

  private finishResume(
    channelId: string,
    resume: {
      confirmed: number;
      buffered: Map<
        number,
        {
          frame: {
            channelId?: string;
            scope?: "user" | "workspace";
            seq?: number;
            replay?: boolean;
            event: { type: string } & Record<string, unknown>;
          };
          raw: unknown;
        }
      >;
      targetSeq: number;
    },
  ) {
    this.pendingResume.delete(channelId);
    const sorted = [...resume.buffered.entries()].sort((a, b) => a[0] - b[0]);
    let highest = Math.max(resume.confirmed, resume.targetSeq);
    for (const [seq] of sorted) if (seq > highest) highest = seq;
    this.channelSeq.set(channelId, highest);
    for (const [seq, item] of sorted) {
      if (seq <= resume.confirmed) continue;
      this.emitFrame(item.frame, item.raw);
    }
  }

  private emitFrame(
    frame: {
      channelId?: string;
      scope?: "user" | "workspace";
      seq?: number;
      replay?: boolean;
      event: { type: string } & Record<string, unknown>;
    },
    raw: unknown,
  ) {
    const { type, ...rest } = frame.event;
    if (!isBrowserEvent(type)) return this.ignore(`unknown event ${type}`, raw);
    const payload = BROWSER_EVENTS[type].check(rest, "$.event");
    if (!payload.ok) return this.ignore(`${type}: ${payload.issue.expected} at ${payload.issue.path}`, raw);
    const scope: EventScope =
      frame.scope !== undefined
        ? { kind: frame.scope }
        : frame.channelId
          ? { kind: "channel", channelId: frame.channelId }
          : { kind: "workspace" };
    // `payload` was checked by the schema of `type`, which is what pairs them.
    const event = {
      type,
      payload: payload.value,
      scope,
      ...(frame.seq !== undefined ? { seq: frame.seq } : {}),
      ...(frame.replay === true ? { replay: true } : {}),
    } as AnyRealtimeEvent;
    for (const l of this.listeners.get(type) ?? []) l(event);
    for (const l of this.anyListeners) l(event);
  }

  private deliver(
    frame: {
      channelId?: string;
      scope?: "user" | "workspace";
      seq?: number;
      replay?: boolean;
      event: { type: string } & Record<string, unknown>;
    },
    raw: unknown,
  ) {
    if (frame.channelId !== undefined && frame.seq !== undefined) {
      const frameSeq = frame.seq;
      const resume = this.pendingResume.get(frame.channelId);
      if (resume) {
        if (frameSeq <= resume.confirmed) {
          if (frame.replay === true && resume.acked) {
            resume.remainingReplay = Math.max(0, resume.remainingReplay - 1);
            if (resume.remainingReplay === 0) this.finishResume(frame.channelId, resume);
          }
          return;
        }
        if (frame.replay === true) {
          // Flush earlier buffered live frames before this replay so pre-ack requester events are not dropped.
          const earlier = [...resume.buffered.entries()]
            .filter(([seq]) => seq < frameSeq)
            .sort((a, b) => a[0] - b[0]);
          for (const [seq, item] of earlier) {
            resume.buffered.delete(seq);
            if (seq <= resume.confirmed) continue;
            resume.confirmed = seq;
            this.channelSeq.set(frame.channelId, resume.confirmed);
            this.emitFrame(item.frame, item.raw);
          }
          resume.confirmed = frame.seq;
          this.channelSeq.set(frame.channelId, resume.confirmed);
          // Drop any buffered early copy of this exact seq so finishResume won't re-emit it.
          resume.buffered.delete(frame.seq);
          this.emitFrame(frame, raw);
          if (resume.acked) {
            resume.remainingReplay = Math.max(0, resume.remainingReplay - 1);
            if (resume.remainingReplay === 0) this.finishResume(frame.channelId, resume);
          }
          return;
        }
        // Buffer live frames during replay; `finishResume` flushes them in ascending `seq` order.
        if (!resume.buffered.has(frame.seq)) {
          resume.buffered.set(frame.seq, { frame, raw });
        }
        return;
      }
      if (this.channels.has(frame.channelId)) {
        const prev = this.channelSeq.get(frame.channelId);
        if (prev !== undefined && frame.seq <= prev) return;
        this.channelSeq.set(frame.channelId, frame.seq);
      }
    }
    this.emitFrame(frame, raw);
  }
}

export const createRealtime = (options: RealtimeOptions) => new RealtimeClient(options);
