// A page's live document: one Y.Doc per open page, kept in sync by the server's Hocuspocus. The
// server stamps who each person is in the presence, and says by a stateless message when the draft
// was published, discarded or ran into a newer version.
//
// How the server ends a socket decides what happens next: an ended session sends the person to sign
// in, a rejected update (4412, 4413) drops the local document and loads the page again, and a lost
// right (4403) leaves the published text to read. Everything else reconnects on its own.
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { useRuntime } from "../../../app/context.tsx";
import { WIKI_CLOSE, wikiCollabUrl, wikiDocumentName } from "../../../realtime/wiki-collab.ts";

export type LiveStatus = "connecting" | "synced" | "offline" | "denied" | "outdated";

export type LivePeer = {
  clientId: number;
  id: string;
  name: string;
  color: string;
  kind: "person" | "agent";
};

export type LiveEvent =
  | { type: "published"; version: number }
  | { type: "conflict"; version: number }
  | { type: "discarded"; version: number }
  | { type: "publish_failed" }
  | { type: "draft_save_failed" }
  | { type: "annotations_changed"; action?: string; annotationId?: string }
  | { type: "synced" }
  /** The server changed what this person may do on the page (a lock, a revoked read): read it again. */
  | { type: "rights" };

export type Live = {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** Synchronous read-only flag updated immediately on 4409/4403/4422/4401/4412/4413/readonly sync. */
  isReadOnly?: () => boolean;
  /** Synchronous access-revocation flag updated immediately on 4403/4401/auth failure. */
  isRevoked?: () => boolean;
  /** Subscribes to synchronous read-only transitions before React flushes state updates. */
  onReadOnlyChange?: (listener: (readOnly: boolean) => void) => () => void;
};

export type LiveState = {
  live: Live | null;
  status: LiveStatus;
  /** Changes made here that the server has not confirmed yet. */
  unsynced: number;
  peers: LivePeer[];
  /**
   * The document synced with the server at least once: from then on it stays the one on screen, also
   * while the connection is away (edits wait in it and sync on reconnect).
   */
  ready: boolean;
  /** The server opened the page to read only (a locked page, for someone who may not unlock it). */
  readOnly: boolean;
  /**
   * The document changed since it was opened or last published: here, or by someone else once it synced (their
   * text shows in the editor before the server's draft flag is read again).
   */
  touched: boolean;
  clearTouched: () => void;
};

function parseEvent(payload: string): LiveEvent | null {
  try {
    const event: unknown = JSON.parse(payload);
    if (typeof event !== "object" || event === null || !("type" in event)) return null;
    const type = String(event.type);
    const version = "version" in event && typeof event.version === "number" ? event.version : 0;
    if (type === "published" || type === "conflict" || type === "discarded") return { type, version };
    if (type === "publish_failed" || type === "draft_save_failed") return { type };
    if (type === "annotations_changed") {
      const action = "action" in event && typeof event.action === "string" ? event.action : undefined;
      const annotationId =
        "annotationId" in event && typeof event.annotationId === "string" ? event.annotationId : undefined;
      return {
        type,
        ...(action !== undefined && { action }),
        ...(annotationId !== undefined && { annotationId }),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function peersOf(provider: HocuspocusProvider): LivePeer[] {
  const me = provider.awareness?.clientID;
  const peers: LivePeer[] = [];
  for (const [clientId, state] of provider.awareness?.getStates() ?? []) {
    const user: unknown = state.user;
    if (clientId === me || typeof user !== "object" || user === null) continue;
    const { id, name, color, kind } = user as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string" || name === "") continue;
    // One person in two tabs is one face.
    if (peers.some((peer) => peer.id === id)) continue;
    peers.push({
      clientId,
      id,
      name,
      color: typeof color === "string" ? color : "",
      kind: kind === "agent" ? "agent" : "person",
    });
  }
  return peers;
}

/** Opens the page's live document while `enabled`, and closes it when the page closes. */
export function useLive(
  workspaceId: string,
  slug: string,
  enabled: boolean,
  onEvent: (event: LiveEvent) => void,
): LiveState {
  const { openSocket, gate } = useRuntime();
  const [live, setLive] = useState<Live | null>(null);
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const [unsynced, setUnsynced] = useState(0);
  const [peers, setPeers] = useState<LivePeer[]>([]);
  const [readOnly, setReadOnly] = useState(false);
  const [ready, setReady] = useState(false);
  const [touched, setTouched] = useState(false);
  // A rejected update means the local document is wrong: a new one is loaded from the server.
  const [generation, setGeneration] = useState(0);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` asks for a fresh document.
  useEffect(() => {
    if (!enabled) return;
    const socket = new HocuspocusProviderWebsocket({
      url: wikiCollabUrl(openSocket, workspaceId),
      ...(openSocket.wikiSocket !== undefined && { WebSocketPolyfill: openSocket.wikiSocket }),
    });
    const doc = new Y.Doc();
    let stopped = false;
    // What the first sync brings is the draft as the page was read; what the server sends after it is new.
    let synced = false;
    let syncReadOnly = false;
    let syncRevoked = false;
    const readOnlyListeners = new Set<(readOnly: boolean) => void>();
    const setSyncReadOnly = (next: boolean) => {
      if (syncReadOnly === next) return;
      syncReadOnly = next;
      for (const listener of readOnlyListeners) listener(next);
    };
    /** The server took the page away from this person: stop for good, never reconnect. */
    const deny = () => {
      stopped = true;
      syncRevoked = true;
      setSyncReadOnly(true);
      setStatus("denied");
      socket.disconnect();
      handler.current({ type: "rights" });
    };
    /** The client's editor schema is older than the server's: stop reconnecting and ask for a reload. */
    const outdated = () => {
      stopped = true;
      setSyncReadOnly(true);
      setStatus("outdated");
      socket.disconnect();
    };
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: wikiDocumentName(workspaceId, slug),
      document: doc,
      // The session travels in the cookie; the token only fulfils the protocol.
      token: "session",
      onStateless: ({ payload }) => {
        const event = parseEvent(payload);
        if (event === null) return;
        if (event.type === "published" || event.type === "discarded") setTouched(false);
        handler.current(event);
      },
      onSynced: () => {
        synced = true;
        const ro = provider.authorizedScope === "readonly";
        setSyncReadOnly(ro);
        setStatus("synced");
        setReady(true);
        setReadOnly(ro);
        handler.current({ type: "synced" });
      },
      onAuthenticationFailed: deny,
      onStatus: ({ status: next }) => {
        if (stopped) return;
        // Once the page was live, every retry is still "offline" to the person, not a new start.
        if (next === "disconnected") setStatus("offline");
        else if (next === "connecting")
          setStatus((current) => (current === "connecting" ? "connecting" : "offline"));
      },
      onClose: ({ event }) => {
        if (event.code === WIKI_CLOSE.sessionEnded) {
          stopped = true;
          syncRevoked = true;
          setSyncReadOnly(true);
          setStatus("denied");
          socket.disconnect();
          gate.ended();
        } else if (
          event.code === WIKI_CLOSE.OUTDATED_SCHEMA ||
          (event.code === WIKI_CLOSE.revoked && event.reason === "outdated-schema")
        )
          outdated();
        else if (event.code === WIKI_CLOSE.revoked) deny();
        else if (event.code === WIKI_CLOSE.readOnly) {
          // Locked while open: block edits synchronously before React renders, until reconnect confirms scope.
          setSyncReadOnly(true);
          setReadOnly(true);
          handler.current({ type: "rights" });
        } else if (event.code === WIKI_CLOSE.outOfSync || event.code === WIKI_CLOSE.tooLarge) {
          setSyncReadOnly(true);
          setGeneration((n) => n + 1);
        }
      },
      onUnsyncedChanges: ({ number }) => setUnsynced(number),
      onAwarenessChange: () => setPeers(peersOf(provider)),
    });
    provider.attach();
    // Being on the page is declared here; the server writes who it is over whatever is sent.
    provider.setAwarenessField("user", { present: true });
    // A change of this person's, or one from the server after the first sync: someone else's text, an agent's,
    // or a version merged in (a "published" or "discarded" notice that follows it says where that left the draft).
    const onUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin !== provider || synced) setTouched(true);
    };
    doc.on("update", onUpdate);
    setStatus("connecting");
    setReady(false);
    setTouched(false);
    setLive({
      doc,
      provider,
      isReadOnly: () => syncReadOnly,
      isRevoked: () => syncRevoked,
      onReadOnlyChange: (listener) => {
        readOnlyListeners.add(listener);
        return () => {
          readOnlyListeners.delete(listener);
        };
      },
    });
    return () => {
      readOnlyListeners.clear();
      doc.off("update", onUpdate);
      setLive(null);
      setPeers([]);
      provider.destroy();
      socket.destroy();
      doc.destroy();
    };
  }, [workspaceId, slug, enabled, openSocket, gate, generation]);

  return { live, status, unsynced, peers, ready, readOnly, touched, clearTouched: () => setTouched(false) };
}

/**
 * Waits up to about three seconds for the changes still on their way, before a publish reads them.
 * False when some are still on their way: publishing then would leave them out.
 */
export async function settle(live: Live | null): Promise<boolean> {
  for (let attempt = 0; attempt < 50 && live?.provider.hasUnsyncedChanges === true; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return live?.provider.hasUnsyncedChanges !== true;
}
