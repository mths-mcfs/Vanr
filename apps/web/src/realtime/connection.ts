// The web only says which server (and test socket) the client's RealtimeClient opens its workspace socket to.
import type { SocketLike } from "@vanr/client";

export type SocketSource = {
  /** Origin of the server the socket connects to. */
  baseUrl: string;
  createSocket?: (url: string) => SocketLike;
  random?: () => number;
  /** Separate WebSocket class for wiki live collaboration (Yjs). */
  wikiSocket?: new (
    url: string,
  ) => WebSocket;
  whiteboardSocket?: (url: string) => SocketLike;
};

/** The browser's own WebSocket, against this origin. */
export function browserSocketOpener(origin: string): SocketSource {
  return { baseUrl: origin };
}
