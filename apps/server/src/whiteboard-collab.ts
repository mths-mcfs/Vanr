// Authenticated live Excalidraw whiteboard co-editing rooms mounted at `/api/v1/wiki/whiteboard/collab`.
// Enforces session cookie, Origin, workspace membership, and Drive file read/write ACLs (`canSeeFile`)
// on upgrade AND on every incoming scene update, broadcasts validated `.excalidraw` scene snapshots
// between co-editors on the same Drive file, and coordinates persisted version bumps from `addVersion`.
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "./context";
import { canSeeFile, type FileRow, fileFor, versionOf } from "./drive";
import { errorBody } from "./http";
import { log } from "./logger";

const { files, members, sessions: authSessions } = schema;

export const WHITEBOARD_COLLAB_PATH = "/api/v1/wiki/whiteboard/collab";
export const WHITEBOARD_MAX_FRAME = 2 * 1024 * 1024 + 64 * 1024;
const WHITEBOARD_MAX_SCENE_BYTES = 2 * 1024 * 1024;
const RIGHT_TTL_MS = 5_000;
const MAX_CONNECTIONS_PER_ROOM = 16;
const MAX_CONNECTIONS_PER_USER = 32;

const CLOSE = {
  sessionEnded: [4401, "session-ended"],
  revoked: [4403, "access-revoked"],
  malformed: [4400, "malformed-message"],
  tooLarge: [4413, "content-too-large"],
  tooMany: [4429, "too-many-connections"],
} as const satisfies Record<string, readonly [number, string]>;

export interface WhiteboardSocketData {
  kind: "whiteboard";
  workspaceId: string;
  fileId: string;
  userId: string;
  name: string;
  sessionId: string;
  sessionExpiresAt: number;
  rightReadAt: number;
}

export interface WhiteboardLive {
  /** Called after `addVersion` persists a new file version so co-editors advance their base version. */
  fileSaved(row: Pick<FileRow, "id" | "workspaceId" | "version" | "title">, sceneText: string | null): void;
  /** Called when a file is trashed or deleted: disconnects all co-editors on that room. */
  fileClosed(row: Pick<FileRow, "id" | "workspaceId">): void;
  /** Called when a sign-in session ends: disconnects sockets belonging to that session. */
  sessionEnded(sessionId: string): void;
  /** Closes all whiteboard rooms cleanly during server shutdown. */
  close(): void;
}

interface RoomState {
  key: string;
  workspaceId: string;
  fileId: string;
  baseVersion: number;
  scene: string | null;
  sockets: Set<Bun.ServerWebSocket<WhiteboardSocketData>>;
}

const roomKey = (workspaceId: string, fileId: string) => `${workspaceId}:${fileId}`;

function isExcalidrawFileName(name: string | null | undefined): boolean {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".excalidraw");
}

function isValidExcalidrawEnvelope(raw: string): boolean {
  if (!raw || Buffer.byteLength(raw, "utf8") > WHITEBOARD_MAX_SCENE_BYTES || raw.includes("\0")) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return (parsed as { type?: unknown }).type === "excalidraw";
  } catch {
    return false;
  }
}

export function createWhiteboardCollab(getDeps: () => AppDeps) {
  const rooms = new Map<string, RoomState>();
  const allSockets = new Set<Bun.ServerWebSocket<WhiteboardSocketData>>();
  let closing = false;

  const peerList = (room: RoomState) => {
    const unique = new Map<string, { userId: string; name: string }>();
    for (const ws of room.sockets) {
      unique.set(ws.data.userId, { userId: ws.data.userId, name: ws.data.name });
    }
    return [...unique.values()];
  };

  const broadcast = (
    room: RoomState,
    payload: Record<string, unknown>,
    except?: Bun.ServerWebSocket<WhiteboardSocketData>,
  ) => {
    const text = JSON.stringify(payload);
    for (const ws of room.sockets) {
      if (ws === except) continue;
      try {
        ws.send(text);
      } catch {
        // Socket closing; cleaned up in `close`.
      }
    }
  };

  async function verifyLiveAccess(ws: Bun.ServerWebSocket<WhiteboardSocketData>): Promise<boolean> {
    if (closing) return false;
    const deps = getDeps();
    const nowMs = deps.now().getTime();
    if (nowMs >= ws.data.sessionExpiresAt) {
      ws.close(...CLOSE.sessionEnded);
      return false;
    }
    if (nowMs - ws.data.rightReadAt < RIGHT_TTL_MS) return true;

    const [sess] = await deps.db
      .select({ expiresAt: authSessions.expiresAt })
      .from(authSessions)
      .where(eq(authSessions.id, ws.data.sessionId));
    if (!sess || sess.expiresAt.getTime() <= nowMs) {
      ws.close(...CLOSE.sessionEnded);
      return false;
    }
    ws.data.sessionExpiresAt = sess.expiresAt.getTime();

    const [m] = await deps.db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, ws.data.workspaceId), eq(members.userId, ws.data.userId)));
    if (!m) {
      ws.close(...CLOSE.revoked);
      return false;
    }

    const [row] = await deps.db
      .select()
      .from(files)
      .where(and(eq(files.id, ws.data.fileId), eq(files.workspaceId, ws.data.workspaceId)));
    if (
      !row ||
      row.deletedAt !== null ||
      !(await canSeeFile(deps.db, row, { type: "person", id: ws.data.userId }))
    ) {
      ws.close(...CLOSE.revoked);
      return false;
    }

    ws.data.rightReadAt = nowMs;
    return true;
  }

  async function upgrade(
    req: Request,
    trustedOrigins: string[],
  ): Promise<{ ok: true; data: WhiteboardSocketData } | { ok: false; response: Response }> {
    const fail = (status: number, code: string, message: string) => ({
      ok: false as const,
      response: Response.json(errorBody(code, message), { status }),
    });
    if (closing) return fail(503, "unavailable", "Server is stopping");
    const origin = req.headers.get("origin");
    if (origin && !trustedOrigins.includes(origin)) return fail(403, "forbidden", "Origin not allowed");

    const url = new URL(req.url);
    const workspaceId = url.searchParams.get("workspaceId")?.trim();
    const fileId = url.searchParams.get("fileId")?.trim();
    if (!workspaceId || !fileId) return fail(400, "invalid_request", "Missing workspaceId or fileId");

    const deps = getDeps();
    const session = await deps.auth.api.getSession({ headers: req.headers });
    if (closing) return fail(503, "unavailable", "Server is stopping");
    if (!session) return fail(401, "unauthorized", "Sign in to continue");

    const [m] = await deps.db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, session.user.id)));
    if (!m) return fail(404, "not_found", "Workspace not found");

    const actor = { type: "person" as const, id: session.user.id };
    let row: FileRow;
    try {
      row = await fileFor(deps.db, workspaceId, fileId, actor);
    } catch {
      return fail(404, "not_found", "File not found");
    }

    const latest = await versionOf(deps.db, row).catch(() => null);
    if (!latest || (!isExcalidrawFileName(latest.fileName) && !isExcalidrawFileName(row.title))) {
      return fail(400, "invalid_request", "Only .excalidraw whiteboards support live co-editing");
    }

    let userTotal = 0;
    let userInRoom = 0;
    for (const sock of allSockets) {
      if (sock.data.userId === session.user.id) {
        userTotal++;
        if (sock.data.workspaceId === workspaceId && sock.data.fileId === fileId) userInRoom++;
      }
    }
    if (userTotal >= MAX_CONNECTIONS_PER_USER || userInRoom >= MAX_CONNECTIONS_PER_ROOM) {
      return fail(429, "too_many_connections", "Too many whiteboard connections open");
    }

    // Seed room state if not yet loaded.
    const key = roomKey(workspaceId, fileId);
    if (!rooms.has(key)) {
      let initialScene = latest.text;
      if (!initialScene && latest.blobKey) {
        const blob = await deps.blobs.get(latest.blobKey).catch(() => null);
        if (blob && blob.bytes.byteLength <= WHITEBOARD_MAX_SCENE_BYTES) {
          initialScene = new TextDecoder("utf-8").decode(blob.bytes);
        }
      }
      rooms.set(key, {
        key,
        workspaceId,
        fileId,
        baseVersion: row.version,
        scene: initialScene && isValidExcalidrawEnvelope(initialScene) ? initialScene : null,
        sockets: new Set(),
      });
    }

    const expiresAt =
      session.session.expiresAt instanceof Date
        ? session.session.expiresAt.getTime()
        : Date.parse(String(session.session.expiresAt));

    return {
      ok: true,
      data: {
        kind: "whiteboard",
        workspaceId,
        fileId,
        userId: session.user.id,
        name: session.user.name || session.user.email || "Member",
        sessionId: session.session.id,
        sessionExpiresAt: Number.isFinite(expiresAt) ? expiresAt : deps.now().getTime() + 3600_000,
        rightReadAt: deps.now().getTime(),
      },
    };
  }

  const socket = {
    open(ws: Bun.ServerWebSocket<WhiteboardSocketData>) {
      if (closing) {
        ws.close(...CLOSE.revoked);
        return;
      }
      allSockets.add(ws);
      const key = roomKey(ws.data.workspaceId, ws.data.fileId);
      let room = rooms.get(key);
      if (!room) {
        room = {
          key,
          workspaceId: ws.data.workspaceId,
          fileId: ws.data.fileId,
          baseVersion: 1,
          scene: null,
          sockets: new Set(),
        };
        rooms.set(key, room);
      }
      room.sockets.add(ws);
      const peers = peerList(room);
      ws.send(
        JSON.stringify({
          type: "welcome",
          baseVersion: room.baseVersion,
          scene: room.scene,
          peers,
        }),
      );
      broadcast(room, { type: "peers", peers }, ws);
    },

    async message(ws: Bun.ServerWebSocket<WhiteboardSocketData>, raw: string | Buffer) {
      const byteLen = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
      if (byteLen > WHITEBOARD_MAX_FRAME) {
        ws.close(...CLOSE.tooLarge);
        return;
      }
      if (!(await verifyLiveAccess(ws))) return;

      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        ws.close(...CLOSE.malformed);
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        ws.close(...CLOSE.malformed);
        return;
      }
      const { type, scene } = msg as { type?: unknown; scene?: unknown };
      if (type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (type !== "scene" || typeof scene !== "string") {
        return;
      }
      if (!isValidExcalidrawEnvelope(scene)) {
        ws.send(JSON.stringify({ type: "error", code: "invalid_scene" }));
        return;
      }

      const key = roomKey(ws.data.workspaceId, ws.data.fileId);
      const room = rooms.get(key);
      if (!room) return;
      room.scene = scene;
      broadcast(
        room,
        {
          type: "scene",
          scene,
          baseVersion: room.baseVersion,
          senderId: ws.data.userId,
          senderName: ws.data.name,
        },
        ws,
      );
    },

    close(ws: Bun.ServerWebSocket<WhiteboardSocketData>) {
      allSockets.delete(ws);
      const key = roomKey(ws.data.workspaceId, ws.data.fileId);
      const room = rooms.get(key);
      if (!room) return;
      room.sockets.delete(ws);
      if (room.sockets.size === 0) {
        rooms.delete(key);
      } else {
        broadcast(room, { type: "peers", peers: peerList(room) });
      }
    },
  };

  const live: WhiteboardLive = {
    fileSaved(row, sceneText) {
      const room = rooms.get(roomKey(row.workspaceId, row.id));
      if (!room) return;
      room.baseVersion = row.version;
      if (sceneText && isValidExcalidrawEnvelope(sceneText)) {
        room.scene = sceneText;
      }
      broadcast(room, {
        type: "saved",
        version: row.version,
        scene: room.scene,
      });
    },

    fileClosed(row) {
      const key = roomKey(row.workspaceId, row.id);
      const room = rooms.get(key);
      if (!room) return;
      for (const ws of [...room.sockets]) {
        try {
          ws.close(...CLOSE.revoked);
        } catch {
          // ignore
        }
      }
      rooms.delete(key);
    },

    sessionEnded(sessionId) {
      for (const ws of [...allSockets]) {
        if (ws.data.sessionId === sessionId) {
          try {
            ws.close(...CLOSE.sessionEnded);
          } catch {
            // ignore
          }
        }
      }
    },

    close() {
      closing = true;
      for (const ws of [...allSockets]) {
        try {
          ws.close(...CLOSE.revoked);
        } catch (err) {
          log.warn("whiteboard.close_failed", { err });
        }
      }
      allSockets.clear();
      rooms.clear();
    },
  };

  return { upgrade, socket, live };
}
