// The browser's realtime connection (/api/v1/realtime?workspaceId=). It reconnects on its own with a
// growing wait and a ceiling, subscribes again to every channel (and live view) it had after each
// reconnect, and hands each event over already validated against its payload schema. Two close codes end
// it for good: 4401 (the session ended) and 4003 (the person left the workspace).
//
// Events only signal: after a reconnect the app refetches over HTTP (`onReconnect`), since anything that
// happened while the socket was down was not delivered.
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

/** The part of a WebSocket the client uses (tests pass a fake one). */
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
/** With no frame at all for this long the connection is taken as dead and replaced. */
export const SILENCE_LIMIT_MS = 60_000;
/**
 * A connection counts as healthy once it has stayed open this long; only then does the wait go back to the
 * base. One that drops sooner (accepted, then cut right away) counts as a failed attempt.
 */
export const STABLE_AFTER_MS = 30_000;

export type RealtimeStatus = "connecting" | "open" | "reconnecting" | "removed" | "signed_out" | "stopped";

/** Where an event came from: a channel the client subscribed to, the person, or the whole workspace. */
export type EventScope = { kind: "channel"; channelId: string } | { kind: "user" } | { kind: "workspace" };

export interface RealtimeEvent<E extends BrowserEventName = BrowserEventName> {
  type: E;
  payload: EventPayload<E>;
  scope: EventScope;
  /** Per-channel monotonic sequence number, when delivered on a channel stream. */
  seq?: number;
  /** True when replayed from the server's channel buffer after a reconnect. */
  replay?: boolean;
}

export type AnyRealtimeEvent = { [E in BrowserEventName]: RealtimeEvent<E> }[BrowserEventName];

export interface RealtimeOptions {
  /** Origin of the server; empty means the page's own (`ws(s)://` + host). */
  baseUrl?: string;
  workspaceId: string;
  createSocket?: (url: string) => SocketLike;
  clock?: Clock;
  /** 0..1, for the jitter on each wait (tests pass a fixed one). */
  random?: () => number;
  /** The socket came back after a drop: refetch what may have changed meanwhile. */
  onReconnect?: () => void;
  /** The connection ended for good (4401 or 4003). */
  onEnded?: (status: "removed" | "signed_out") => void;
  /** A frame that failed validation or named an event this client doesn't know. Dropped after this. */
  onIgnoredFrame?: (info: { reason: string; frame: unknown }) => void;
  /** The server stopped sending a channel (access to it was lost). */
  onUnsubscribed?: (channelId: string) => void;
  /**
   * The channel's replay buffer could not satisfy `afterSeq` (evicted or server restarted):
   * the app should refetch the channel's authoritative state over HTTP.
   */
  onChannelResync?: (channelId: string, reason: ChannelResyncReason) => void;
}

/** Wait before reconnect attempt `attempt` (0-based): doubling from the base up to the cap, with jitter. */
export function reconnectDelay(attempt: number, random: () => number): number {
  const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** attempt);
  // Between half and all of the ceiling, so many tabs that dropped together don't come back together.
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const ServerFrame = s.union(
  s.object({ type: s.literal("ready"), workspaceId: s.string, userId: s.string }),
  s.object({ type: s.literal("pong") }),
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

/** A real WebSocket behind the SocketLike shape. */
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

/** Empty outside a browser. */
const pageOrigin = () => (globalThis as { location?: { origin: string } }).location?.origin ?? "";

export function realtimeUrl(baseUrl: string, workspaceId: string): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  return `${ws}/api/v1/realtime?workspaceId=${encodeURIComponent(workspaceId)}`;
}

/**
 * The socket of the wiki's live pages (/api/v1/wiki/collab?workspaceId=): each open page keeps its Yjs
 * document in sync over it with the server's Hocuspocus. The session cookie signs it in.
 */
export function wikiCollabUrl(baseUrl: string, workspaceId: string, schemaVersion?: number): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  const version =
    schemaVersion === undefined ? "" : `&schemaVersion=${encodeURIComponent(String(schemaVersion))}`;
  return `${ws}/api/v1/wiki/collab?workspaceId=${encodeURIComponent(workspaceId)}${version}`;
}

/**
 * The socket of a collaborative Excalidraw whiteboard (/api/v1/wiki/whiteboard/collab): authenticates
 * with the session cookie and broadcasts validated scene snapshots to co-editors on the same Drive file.
 */
export function whiteboardCollabUrl(baseUrl: string, workspaceId: string, fileId: string): string {
  const origin = baseUrl || pageOrigin();
  const ws = origin.replace(/^http/, "ws");
  return `${ws}/api/v1/wiki/whiteboard/collab?workspaceId=${encodeURIComponent(workspaceId)}&fileId=${encodeURIComponent(fileId)}`;
}

/** Opens a whiteboard collaboration socket using the configured factory or the browser WebSocket. */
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
  /** Channels whose subscription the server has acknowledged on the current socket. */
  private readonly confirmedChannels = new Set<string>();
  /** Last confirmed contiguous sequence number per channel, sent as `afterSeq` on reconnect. */
  private readonly channelSeq = new Map<string, number>();
  /** Stream generation/epoch per channel from the server's `subscribed` ack, sent on reconnect. */
  private readonly channelEpoch = new Map<string, string>();
  /**
   * Tracks in-flight channel resumes separately from `channelSeq`: if a live `toUser` event (e.g. seq 3)
   * arrives while `canReadChannel` is awaiting on the server, it is recorded in `early` without promoting
   * `confirmed` so a lower replayed sequence (e.g. seq 2) is delivered instead of dropped.
   */
  private readonly pendingResume = new Map<
    string,
    {
      confirmed: number;
      /**
       * Early live frames received before replay finishes, held keyed by `seq` so listeners always
       * receive replayed + live events in strict ascending `seq` order (and pre-ack drops never
       * double-deliver unconfirmed events).
       */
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

  /** Closes the connection and stops reconnecting (the app unmounted or switched workspace). */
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

  /** Receives the channel's events from now on, across reconnects. */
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

  /** Last confirmed contiguous channel cursor, or undefined before the channel has reported a sequence. */
  channelCursor(channelId: string): number | undefined {
    return this.channelSeq.get(channelId);
  }

  /** Last server stream epoch recorded for `channelId`, if any. */
  channelStreamEpoch(channelId: string): string | undefined {
    return this.channelEpoch.get(channelId);
  }

  /** Tells the channel the person is typing (the server throttles it). */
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

  /** Asks for the text of the dialog waiting on a watched live view: it comes as `live_view.dialog`. */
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

  /** Called after each reconnect (not the first connection): what changed meanwhile wasn't delivered. */
  onReconnect(listener: () => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  /** Called when the server could not replay a channel continuously and the client must refetch state. */
  onChannelResync(listener: (channelId: string, reason: ChannelResyncReason) => void): () => void {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  /** Whether the server has acknowledged subscribing to `channelId` on the current connection. */
  isChannelSubscribed(channelId: string): boolean {
    return this.confirmedChannels.has(channelId);
  }

  /** Called when the server acknowledges subscribing to a channel (`subscribed`). */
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
        const reconnected = this.everOpened;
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
        // Fresh subscribe (no prior cursor): initialize cursor when no replay frames follow.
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

  /** A binary frame is the live view's: its header becomes the event and the raw JPEG goes in `image`. */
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
          // Flush any earlier buffered live frames (`bufferedSeq < frame.seq`) in ascending order
          // BEFORE emitting this replayed frame and advancing `confirmed`, so requester-only events
          // received pre-ack (e.g. seq 2 before channel replay seq 3) are never dropped.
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
        // Buffer early/concurrent live frames while replay is in progress instead of emitting them
        // out of order: finishResume will flush them in strict ascending `seq` order once replay ends.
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
