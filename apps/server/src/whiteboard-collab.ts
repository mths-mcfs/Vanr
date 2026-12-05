// Authenticated live Excalidraw whiteboard co-editing rooms mounted at `/api/v1/wiki/whiteboard/collab`.
// Enforces session cookie, Origin, workspace membership, and live Drive file ACLs (`canSeeFile`)
// on upgrade AND on EVERY incoming message AND EVERY outgoing recipient broadcast (zero stale cache),
// validates every scene through `@vanr/engine/wiki/whiteboard`, reconciles concurrent disjoint edits
// deterministically at element/file level, and enforces per-socket and per-room rate limits.
import { schema } from "@vanr/engine/db";
import {
  EXCALIDRAW_MAX_BYTES,
  parseExcalidraw,
  reconcileExcalidrawDocuments,
  type SafeExcalidrawDocument,
} from "@vanr/engine/wiki/whiteboard";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "./context";
import { canSeeFile, type FileRow, fileFor, versionOf } from "./drive";
import { errorBody } from "./http";
import { log } from "./logger";

const { files, members, sessions: authSessions } = schema;

export const WHITEBOARD_COLLAB_PATH = "/api/v1/wiki/whiteboard/collab";
export const WHITEBOARD_MAX_FRAME = EXCALIDRAW_MAX_BYTES + 64 * 1024;
const MAX_CONNECTIONS_PER_ROOM = 16;
const MAX_CONNECTIONS_PER_USER = 32;

export interface WhiteboardRateLimitOptions {
  windowMs: number;
  socketMaxMessages: number;
  socketMaxBytes: number;
  roomMaxMessages: number;
  roomMaxBytes: number;
  maxViolationsBeforeClose: number;
}

export const DEFAULT_WHITEBOARD_RATE_LIMITS: WhiteboardRateLimitOptions = {
  windowMs: 10_000,
  socketMaxMessages: 60,
  socketMaxBytes: 8 * 1024 * 1024,
  roomMaxMessages: 240,
  roomMaxBytes: 24 * 1024 * 1024,
  maxViolationsBeforeClose: 3,
};

const CLOSE = {
  sessionEnded: [4401, "session-ended"],
  revoked: [4403, "access-revoked"],
  malformed: [4400, "malformed-message"],
  tooLarge: [4413, "content-too-large"],
  tooMany: [4429, "too-many-connections"],
  rateLimited: [4429, "rate-limited"],
} as const satisfies Record<string, readonly [number, string]>;

interface RateEntry {
  at: number;
  bytes: number;
}

interface RateBucket {
  entries: RateEntry[];
  totalBytes: number;
  violations: number;
}

function createRateBucket(): RateBucket {
  return { entries: [], totalBytes: 0, violations: 0 };
}

function consumeRate(
  bucket: RateBucket,
  nowMs: number,
  bytes: number,
  windowMs: number,
  maxMessages: number,
  maxBytes: number,
): boolean {
  const cutoff = nowMs - windowMs;
  while (bucket.entries.length > 0 && (bucket.entries[0]?.at ?? 0) <= cutoff) {
    const expired = bucket.entries.shift();
    if (expired) bucket.totalBytes -= expired.bytes;
  }
  if (bucket.entries.length + 1 > maxMessages || bucket.totalBytes + bytes > maxBytes) {
    bucket.violations += 1;
    return false;
  }
  bucket.entries.push({ at: nowMs, bytes });
  bucket.totalBytes += bytes;
  return true;
}

export interface WhiteboardSocketData {
  kind: "whiteboard";
  workspaceId: string;
  fileId: string;
  userId: string;
  name: string;
  sessionId: string;
  sessionExpiresAt: number;
  rate: RateBucket;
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
  /** Latest persisted Drive snapshot for `baseVersion` (kept separate from reconciled live room state). */
  persistedDoc: SafeExcalidrawDocument | null;
  /** Reconciled live room document combining persisted Drive baseline + in-flight/live peer drawings. */
  liveDoc: SafeExcalidrawDocument | null;
  liveScene: string | null;
  sockets: Set<Bun.ServerWebSocket<WhiteboardSocketData>>;
  rate: RateBucket;
}

const roomKey = (workspaceId: string, fileId: string) => `${workspaceId}:${fileId}`;

function isExcalidrawFileName(name: string | null | undefined): boolean {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".excalidraw");
}

function parseValidatedScene(raw: string | null | undefined): {
  doc: SafeExcalidrawDocument;
  json: string;
} | null {
  if (!raw) return null;
  const parsed = parseExcalidraw(raw);
  if (!parsed.ok) return null;
  return { doc: parsed.document, json: JSON.stringify(parsed.document, null, 2) };
}

export function createWhiteboardCollab(
  getDeps: () => AppDeps,
  rateOverrides?: Partial<WhiteboardRateLimitOptions>,
) {
  const limits: WhiteboardRateLimitOptions = { ...DEFAULT_WHITEBOARD_RATE_LIMITS, ...rateOverrides };
  const rooms = new Map<string, RoomState>();
  const roomQueues = new Map<string, Promise<void>>();
  const allSockets = new Set<Bun.ServerWebSocket<WhiteboardSocketData>>();
  let closing = false;

  const serialRoom = (key: string, fn: () => Promise<void>): Promise<void> => {
    const prev = roomQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        if (roomQueues.get(key) === next) roomQueues.delete(key);
      });
    roomQueues.set(key, next);
    return next;
  };

  const detachSocket = (
    ws: Bun.ServerWebSocket<WhiteboardSocketData>,
    closeArgs?: readonly [number, string],
  ) => {
    allSockets.delete(ws);
    const room = rooms.get(roomKey(ws.data.workspaceId, ws.data.fileId));
    if (room) {
      room.sockets.delete(ws);
      if (room.sockets.size === 0) rooms.delete(room.key);
    }
    if (closeArgs) {
      try {
        ws.close(closeArgs[0], closeArgs[1]);
      } catch {
        // Socket already closing.
      }
    }
  };

  const peerList = (room: RoomState) => {
    const unique = new Map<string, { userId: string; name: string }>();
    for (const ws of room.sockets) {
      unique.set(ws.data.userId, { userId: ws.data.userId, name: ws.data.name });
    }
    return [...unique.values()];
  };

  /**
   * Live DB verification (zero TTL cache) checking session validity, workspace membership,
   * non-trashed file row, and Drive `canSeeFile` ACL. Revoked sockets are closed immediately.
   */
  async function verifyLiveAccess(ws: Bun.ServerWebSocket<WhiteboardSocketData>): Promise<boolean> {
    if (closing) {
      detachSocket(ws, CLOSE.revoked);
      return false;
    }
    const deps = getDeps();
    const nowMs = deps.now().getTime();
    if (nowMs >= ws.data.sessionExpiresAt) {
      detachSocket(ws, CLOSE.sessionEnded);
      return false;
    }

    const [sess] = await deps.db
      .select({ expiresAt: authSessions.expiresAt })
      .from(authSessions)
      .where(eq(authSessions.id, ws.data.sessionId));
    if (!sess || sess.expiresAt.getTime() <= nowMs) {
      detachSocket(ws, CLOSE.sessionEnded);
      return false;
    }
    ws.data.sessionExpiresAt = sess.expiresAt.getTime();

    const [m] = await deps.db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, ws.data.workspaceId), eq(members.userId, ws.data.userId)));
    if (!m) {
      detachSocket(ws, CLOSE.revoked);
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
      detachSocket(ws, CLOSE.revoked);
      return false;
    }

    return true;
  }

  /**
   * Re-verifies live ACLs for EVERY recipient before delivering a broadcast.
   * Any passive recipient whose access was revoked is immediately disconnected and receives nothing.
   */
  async function broadcastAuthorized(
    room: RoomState,
    payload: Record<string, unknown>,
    except?: Bun.ServerWebSocket<WhiteboardSocketData>,
  ): Promise<void> {
    const text = JSON.stringify(payload);
    const targets = [...room.sockets].filter((ws) => ws !== except);
    let evicted = false;
    const allowed: Bun.ServerWebSocket<WhiteboardSocketData>[] = [];
    for (const target of targets) {
      if (await verifyLiveAccess(target)) {
        allowed.push(target);
      } else {
        evicted = true;
      }
    }
    for (const target of allowed) {
      if (!room.sockets.has(target)) continue;
      try {
        target.send(text);
      } catch {
        // Socket closing; cleaned up in `close`.
      }
    }
    if (evicted && rooms.get(room.key) === room && room.sockets.size > 0) {
      const peersMsg = JSON.stringify({ type: "peers", peers: peerList(room) });
      for (const remaining of [...room.sockets]) {
        try {
          remaining.send(peersMsg);
        } catch {
          // ignore
        }
      }
    }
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

    // Seed room state if not yet loaded, validating through the full Excalidraw allowlist.
    const key = roomKey(workspaceId, fileId);
    if (!rooms.has(key)) {
      let initialRaw = latest.text;
      if (!initialRaw && latest.blobKey) {
        const blob = await deps.blobs.get(latest.blobKey).catch(() => null);
        if (blob && blob.bytes.byteLength <= EXCALIDRAW_MAX_BYTES) {
          initialRaw = new TextDecoder("utf-8").decode(blob.bytes);
        }
      }
      const validated = parseValidatedScene(initialRaw);
      rooms.set(key, {
        key,
        workspaceId,
        fileId,
        baseVersion: row.version,
        persistedDoc: validated?.doc ?? null,
        liveDoc: validated?.doc ?? null,
        liveScene: validated?.json ?? null,
        sockets: new Set(),
        rate: createRateBucket(),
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
        rate: createRateBucket(),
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
          persistedDoc: null,
          liveDoc: null,
          liveScene: null,
          sockets: new Set(),
          rate: createRateBucket(),
        };
        rooms.set(key, room);
      }
      room.sockets.add(ws);
      const peers = peerList(room);
      ws.send(
        JSON.stringify({
          type: "welcome",
          baseVersion: room.baseVersion,
          scene: room.liveScene,
          peers,
        }),
      );
      void serialRoom(key, async () => {
        const liveRoom = rooms.get(key);
        if (!liveRoom) return;
        await broadcastAuthorized(liveRoom, { type: "peers", peers: peerList(liveRoom) }, ws);
      });
    },

    async message(ws: Bun.ServerWebSocket<WhiteboardSocketData>, raw: string | Buffer) {
      const byteLen = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
      if (byteLen > WHITEBOARD_MAX_FRAME) {
        detachSocket(ws, CLOSE.tooLarge);
        return;
      }

      const key = roomKey(ws.data.workspaceId, ws.data.fileId);
      await serialRoom(key, async () => {
        const room = rooms.get(key);
        if (!room || !room.sockets.has(ws)) return;

        // Enforce per-socket and per-room message & byte rate limits BEFORE heavy parsing or DB work.
        const nowMs = getDeps().now().getTime();
        const socketAllowed = consumeRate(
          ws.data.rate,
          nowMs,
          byteLen,
          limits.windowMs,
          limits.socketMaxMessages,
          limits.socketMaxBytes,
        );
        const roomAllowed = socketAllowed
          ? consumeRate(
              room.rate,
              nowMs,
              byteLen,
              limits.windowMs,
              limits.roomMaxMessages,
              limits.roomMaxBytes,
            )
          : false;
        if (!socketAllowed || !roomAllowed) {
          // Charge room-only limit violations against the offending socket too so repeated room spam closes with 4429.
          if (socketAllowed && !roomAllowed) {
            ws.data.rate.violations += 1;
          }
          try {
            ws.send(JSON.stringify({ type: "error", code: "rate_limited" }));
          } catch {
            // ignore
          }
          if (ws.data.rate.violations >= limits.maxViolationsBeforeClose) {
            detachSocket(ws, CLOSE.rateLimited);
          }
          return;
        }

        // Revalidate sender's live session, membership, and Drive ACL with zero caching.
        if (!(await verifyLiveAccess(ws))) return;

        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        let msg: unknown;
        try {
          msg = JSON.parse(text);
        } catch {
          detachSocket(ws, CLOSE.malformed);
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
          detachSocket(ws, CLOSE.malformed);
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

        // Validate full Excalidraw element/file schema (not envelope-only!).
        const parsed = parseExcalidraw(scene);
        if (!parsed.ok) {
          ws.send(JSON.stringify({ type: "error", code: parsed.error }));
          return;
        }

        // Reconcile deterministically against current live room document so disjoint drawings merge cleanly!
        let nextDoc: SafeExcalidrawDocument;
        let nextJson: string;
        const incomingNormalized = JSON.stringify(parsed.document, null, 2);
        if (room.liveDoc) {
          const reconciled = reconcileExcalidrawDocuments(room.liveDoc, parsed.document);
          if (!reconciled.ok) {
            ws.send(JSON.stringify({ type: "error", code: reconciled.error }));
            return;
          }
          nextDoc = reconciled.document;
          nextJson = reconciled.json;
        } else {
          nextDoc = parsed.document;
          nextJson = incomingNormalized;
        }

        room.liveDoc = nextDoc;
        room.liveScene = nextJson;

        const payload = {
          type: "scene",
          scene: nextJson,
          baseVersion: room.baseVersion,
          senderId: ws.data.userId,
          senderName: ws.data.name,
        };
        // Broadcast reconciled scene to EVERY authorized peer (revalidating each recipient's ACL!).
        await broadcastAuthorized(room, payload, ws);
        // If reconciliation merged concurrent edits from other peers that the sender lacked,
        // also echo the reconciled snapshot back to the sender so all peers converge immediately.
        if (nextJson !== incomingNormalized && room.sockets.has(ws)) {
          try {
            ws.send(JSON.stringify(payload));
          } catch {
            // ignore
          }
        }
      });
    },

    close(ws: Bun.ServerWebSocket<WhiteboardSocketData>) {
      const key = roomKey(ws.data.workspaceId, ws.data.fileId);
      detachSocket(ws);
      const room = rooms.get(key);
      if (room && room.sockets.size > 0) {
        void serialRoom(key, async () => {
          const liveRoom = rooms.get(key);
          if (!liveRoom) return;
          await broadcastAuthorized(liveRoom, { type: "peers", peers: peerList(liveRoom) });
        });
      }
    },
  };

  const live: WhiteboardLive = {
    fileSaved(row, sceneText) {
      const key = roomKey(row.workspaceId, row.id);
      if (!rooms.has(key)) return;
      void serialRoom(key, async () => {
        const room = rooms.get(key);
        if (!room) return;
        room.baseVersion = row.version;
        const validated = parseValidatedScene(sceneText);
        if (validated) {
          // Keep persisted Drive snapshot separate from live room state: reconcile into `liveDoc`
          // so another peer's concurrent live drawing is NEVER erased by an in-flight save snapshot!
          room.persistedDoc = validated.doc;
          if (room.liveDoc) {
            const reconciled = reconcileExcalidrawDocuments(room.liveDoc, validated.doc);
            if (reconciled.ok) {
              room.liveDoc = reconciled.document;
              room.liveScene = reconciled.json;
            } else {
              room.liveDoc = validated.doc;
              room.liveScene = validated.json;
            }
          } else {
            room.liveDoc = validated.doc;
            room.liveScene = validated.json;
          }
        }
        await broadcastAuthorized(room, {
          type: "saved",
          version: row.version,
          scene: room.liveScene,
          persistedScene: validated?.json ?? null,
        });
      });
    },

    fileClosed(row) {
      const key = roomKey(row.workspaceId, row.id);
      const room = rooms.get(key);
      if (!room) return;
      for (const ws of [...room.sockets]) {
        detachSocket(ws, CLOSE.revoked);
      }
      rooms.delete(key);
    },

    sessionEnded(sessionId) {
      for (const ws of [...allSockets]) {
        if (ws.data.sessionId === sessionId) {
          detachSocket(ws, CLOSE.sessionEnded);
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
