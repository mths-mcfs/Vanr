// Live co-editing hook for `.excalidraw` whiteboards over `/api/v1/wiki/whiteboard/collab`.
// Connects through `@vanr/client` (`whiteboardCollabUrl` + `openWhiteboardSocket`), synchronizes
// validated scenes between peers on the same Drive file, and tracks persisted Drive version bumps.
import { openWhiteboardSocket, type SocketLike, whiteboardCollabUrl } from "@vanr/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../../app/context.tsx";

export interface WhiteboardPeer {
  userId: string;
  name: string;
}

export interface WhiteboardCollabState {
  connected: boolean;
  peers: readonly WhiteboardPeer[];
  liveVersion: number | null;
  sendScene: (json: string) => void;
}

interface UseWhiteboardCollabOptions {
  workspaceId?: string;
  fileId?: string;
  enabled: boolean;
  onRemoteScene: (sceneJson: string, baseVersion: number) => void;
  onRemoteSaved: (version: number, sceneJson: string | null, persistedSceneJson: string | null) => void;
}

const BROADCAST_THROTTLE_MS = 120;

export function useWhiteboardCollab({
  workspaceId,
  fileId,
  enabled,
  onRemoteScene,
  onRemoteSaved,
}: UseWhiteboardCollabOptions): WhiteboardCollabState {
  const { openSocket } = useRuntime();
  const [connected, setConnected] = useState(false);
  const [peers, setPeers] = useState<WhiteboardPeer[]>([]);
  const [liveVersion, setLiveVersion] = useState<number | null>(null);

  const socketRef = useRef<SocketLike | null>(null);
  const onSceneRef = useRef(onRemoteScene);
  const onSavedRef = useRef(onRemoteSaved);
  onSceneRef.current = onRemoteScene;
  onSavedRef.current = onRemoteSaved;

  const pendingSendRef = useRef<string | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setConnected(false);
    setPeers([]);
    setLiveVersion(null);
    if (!enabled || !workspaceId || !fileId) return;
    // In tests over FakeServer without a whiteboardSocket, stay local rather than opening a real browser socket.
    if (openSocket.createSocket !== undefined && openSocket.whiteboardSocket === undefined) return;

    const url = whiteboardCollabUrl(openSocket.baseUrl, workspaceId, fileId);
    let closed = false;
    const sock = openWhiteboardSocket(url, openSocket.whiteboardSocket);
    socketRef.current = sock;

    sock.onopen = () => {
      if (!closed) setConnected(true);
    };
    sock.onclose = () => {
      if (!closed) {
        setConnected(false);
        setPeers([]);
      }
      if (socketRef.current === sock) socketRef.current = null;
    };
    sock.onerror = () => {
      if (!closed) setConnected(false);
    };
    sock.onmessage = (event) => {
      if (closed || typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const msg = parsed as {
        type?: unknown;
        scene?: unknown;
        persistedScene?: unknown;
        baseVersion?: unknown;
        version?: unknown;
        peers?: unknown;
      };
      if (msg.type === "welcome") {
        if (typeof msg.baseVersion === "number") setLiveVersion(msg.baseVersion);
        if (Array.isArray(msg.peers)) {
          setPeers(
            msg.peers.filter(
              (p): p is WhiteboardPeer =>
                !!p &&
                typeof p === "object" &&
                typeof (p as WhiteboardPeer).userId === "string" &&
                typeof (p as WhiteboardPeer).name === "string",
            ),
          );
        }
        if (typeof msg.scene === "string" && typeof msg.baseVersion === "number") {
          onSceneRef.current(msg.scene, msg.baseVersion);
        }
      } else if (msg.type === "peers" && Array.isArray(msg.peers)) {
        setPeers(
          msg.peers.filter(
            (p): p is WhiteboardPeer =>
              !!p &&
              typeof p === "object" &&
              typeof (p as WhiteboardPeer).userId === "string" &&
              typeof (p as WhiteboardPeer).name === "string",
          ),
        );
      } else if (msg.type === "scene" && typeof msg.scene === "string") {
        const version = typeof msg.baseVersion === "number" ? msg.baseVersion : 1;
        setLiveVersion((prev) => (prev === null || version > prev ? version : prev));
        onSceneRef.current(msg.scene, version);
      } else if (msg.type === "saved" && typeof msg.version === "number") {
        setLiveVersion(msg.version);
        onSavedRef.current(
          msg.version,
          typeof msg.scene === "string" ? msg.scene : null,
          typeof msg.persistedScene === "string" ? msg.persistedScene : null,
        );
      }
    };

    return () => {
      closed = true;
      if (throttleTimerRef.current !== null) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      pendingSendRef.current = null;
      if (socketRef.current === sock) socketRef.current = null;
      try {
        sock.close(1000, "closed");
      } catch {
        // ignore close errors during unmount
      }
    };
  }, [enabled, fileId, openSocket, workspaceId]);

  const flushSend = useCallback(() => {
    throttleTimerRef.current = null;
    const scene = pendingSendRef.current;
    pendingSendRef.current = null;
    const sock = socketRef.current;
    if (!scene || !sock || sock.readyState !== 1) return;
    try {
      sock.send(JSON.stringify({ type: "scene", scene }));
    } catch {
      // ignore send errors on closing socket
    }
  }, []);

  const sendScene = useCallback(
    (json: string) => {
      const sock = socketRef.current;
      if (sock?.readyState !== 1) return;
      pendingSendRef.current = json;
      if (throttleTimerRef.current === null) {
        throttleTimerRef.current = setTimeout(flushSend, BROADCAST_THROTTLE_MS);
      }
    },
    [flushSend],
  );

  return { connected, peers, liveVersion, sendScene };
}
