// The wiki's live session: Hocuspocus (Yjs) inside Bun.serve, at /api/v1/wiki/collab?workspaceId=. One
// document per page (`wiki/<workspace>/<slug>`). The Yjs state is the draft: it lives in wiki_page_docs
// (debounced autosave) and becomes a version on publish (the button), after 5 min without an edit or when
// the last person leaves. A write through the API (agent, another tab, restore) enters the session with the
// smallest change; with a dirty draft it merges three ways against the parent version (parentVersion) and,
// if the changes cross, the draft stays put with a conflict notice.
//
// A connection doesn't outlive the right that opened it. Every message to it and from it goes through its
// gate (`Peer`): the session, the membership and the page's lock are read again first, and a connection
// that lost them is closed instead (a member on a page locked since then is closed too, and reconnects read
// only). Every draft save and every publish reads the page locked and checks again, in its own
// transaction, everyone whose edits it carries. An update that would take the page past MAX_BODY is
// answered with SyncStatus false and never applied, stored or relayed.

import type { Document } from "@hocuspocus/server";
import { Hocuspocus } from "@hocuspocus/server";
import type { ActorRef } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { codeRanges } from "@vanr/engine/wiki/links";
import { matchWikiMentionAt } from "@vanr/engine/wiki/mentions";
import { merge3 } from "@vanr/engine/wiki/merge";
import { WIKI_EDITOR_SCHEMA_VERSION } from "@vanr/engine/wiki/milkdown";
import type { LiveProvenanceStep } from "@vanr/engine/wiki/provenance";
import { and, eq, inArray } from "drizzle-orm";
import * as Y from "yjs";
import type { AppDeps } from "./context";
import { errorBody, HttpError, notFound } from "./http";
import { log } from "./logger";
import {
  type Author,
  bypassesLock,
  MAX_BODY,
  mayWriteText,
  pageBySlug,
  pageLock,
  readProvenanceSidecar,
  requireReader,
  requireWriter,
  type SaveOrigin,
  savePage,
  type WikiRow,
  wikiProvDraftKey,
  wikiProvRevKey,
  writeProvenanceSidecar,
  writeTx,
} from "./wiki";
import { readablePagesSql } from "./wiki-access";
import { checkLinks } from "./wiki-links";
import { readSchemaVersion, type WikiMarkdown, wikiMarkdown, YFRAGMENT, YMETA } from "./wiki-md";

const { knowledgePages, pageRevisions, wikiPageDocs, members, agents, sessions: authSessions } = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const COLLAB_PATH = "/api/v1/wiki/collab";
const docName = (workspaceId: string, slug: string) => `wiki/${workspaceId}/${slug}`;
/**
 * The largest message accepted from a client. The page body is capped at 500 thousand characters (MAX_BODY),
 * at most 3 bytes each in UTF-8 for one UTF-16 unit, so a whole page pasted at once (1.5 MB plus the Yjs
 * structure) fits; anything larger is closed before it is decoded.
 */
export const MAX_UPDATE = 2 * 1024 * 1024;
/** The socket's own frame cap, just above MAX_UPDATE: a larger frame never reaches the server's code. */
export const MAX_FRAME = MAX_UPDATE + 64 * 1024;
const AGENT_PRESENCE_MS = 10_000;
const AGENT_COLOR = "#2f6fed";
/**
 * How long a connection's right (session, membership, the pages' lock), once read from the database, stands
 * without reading it again, by the injected clock. Within it no message reads the database. What changes
 * through the server's own paths takes effect at once: a deleted session (the auth hook), a lock or unlock
 * and a membership or role change (recheckPage, recheckUser); the session's expiry is checked against the
 * clock on every message. Only a change made outside the server's routes waits up to this long.
 */
export const RIGHT_TTL_MS = 5_000;
/**
 * The most operations one page's queue holds (`pendingUpdates`): past it an incoming update is rejected
 * (SyncStatus false) and its connection closes (4412), like any other rejected update. A mutable object so a
 * test can lower it.
 */
export const LIVE_LIMITS = {
  pendingUpdates: 256,
  /**
   * The live document's encoded Yjs state (text, structure and the history Yjs keeps), checked before an
   * update is applied and before the draft is saved. The body is capped at MAX_BODY characters (up to 1.5
   * MB in UTF-8); the rest is room for the structure and for what a long session deletes.
   */
  stateBytes: 8 * 1024 * 1024,
  /**
   * What waits in one connection's incoming buffer (it fills while its updates wait for the page's queue):
   * past either cap that connection closes. Four whole-page pastes, or minutes of typing.
   */
  inBytes: 4 * MAX_UPDATE,
  inMessages: 512,
  /** Sockets one person keeps open on one page (tabs) and in all: past either, the next one is rejected. */
  connectionsPerPage: 8,
  connectionsPerPerson: 32,
};
/** The waits before each new try of an automatic publish or draft save the database aborted (wiki.busy). */
export const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
/** How long the gate waits for the server to answer an update it forwarded (it always does, or closes). */
const ACK_MS = 30_000;
/** How long a stop waits for the live documents to save and unload before it stops writing. */
export const CLOSE_MS = 10_000;

/** Close codes of a connection the server drops. */
const CLOSE = {
  sessionEnded: [4401, "session-ended"],
  revoked: [4403, "access-revoked"],
  readOnly: [4409, "reconnect-read-only"],
  malformed: [4400, "malformed-message"],
  // The client contract for 4413 and 4412: the local document diverged from the server's (an update of it
  // was rejected), so the client drops its local document and loads the page again from the server.
  tooLarge: [4413, "content-too-large"],
  outOfSync: [4412, "out-of-sync"],
  // The client's editor schema is older than the server's: reject before syncing so old nodes cannot strip new ones.
  // Legacy v1 tabs omit `schemaVersion` and only stop retrying on 4403 (`WIKI_CLOSE.revoked`); explicit older
  // versions know 4414 (`WIKI_CLOSE.OUTDATED_SCHEMA`) and show the reload prompt.
  legacySchema: [4403, "outdated-schema"],
  outdatedSchema: [4414, "outdated-schema"],
  // Too much at once from one person: incoming buffer full or too many sockets on the page.
  tooMany: [4429, "too-many-messages"],
} as const satisfies Record<string, readonly [number, string]>;

export interface WikiLive {
  /** A version was saved outside the live session (API, agent, restore). */
  pageSaved(row: WikiRow): void;
  /** The page went to the trash or was deleted: closes the session without publishing. */
  pageClosed(row: Pick<WikiRow, "workspaceId" | "slug">): void;
  /** A page's comments or proposals changed after commit: notifies connected readers of its room. */
  annotationsChanged(
    row: Pick<WikiRow, "workspaceId" | "slug">,
    detail: { action: string; annotationId?: string },
  ): void;
  /**
   * The page's access changed (lock, unlock): its connections are checked again now; a member on a locked
   * page is closed (it reconnects read only) and a read-only one on an unlocked page reconnects to write.
   */
  recheckPage(row: Pick<WikiRow, "workspaceId" | "slug">): Promise<void>;
  /** A person's membership or role changed: their connections in the workspace are checked again now. */
  recheckUser(workspaceId: string, userId: string): Promise<void>;
  /** A sign-in session ended (sign-out, revoked): its connections close now. */
  sessionEnded(sessionId: string): void;
  /** Publishes the draft now (the button). `force` goes over a newer version (conflict). */
  publish(row: WikiRow, by: Author, opts?: { force?: boolean; canBypassLock?: boolean }): Promise<WikiRow>;
  /** Throws the draft away: the session goes back to the published version. */
  discard(row: WikiRow, by: ActorRef, canBypassLock: boolean): Promise<void>;
  /** Waits for the queued work (tests and shutdown). */
  settled(): Promise<void>;
  /** Live Hocuspocus draft provenance overlay for an authorized page (null when clean). */
  liveProvenance(
    row: Pick<WikiRow, "id" | "workspaceId" | "slug" | "version" | "body">,
    db?: Db,
  ): Promise<{ parentVersion: number; steps: LiveProvenanceStep[] } | null>;
  /** Pages held in memory now (a live document with its session). */
  loaded(): number;
  close(): Promise<void>;
}

/** The wiki socket's data, filled in at the upgrade. */
export interface CollabSocketData {
  kind: "wiki";
  workspaceId: string;
  userId: string;
  name: string;
  /** The sign-in session that opened the socket: it must stay valid for the socket to stay open. */
  sessionId: string;
  /** When that session expires (ms): checked against the clock on every message, without the database. */
  sessionExpiresAt: number;
  /** Editor schema version negotiated via `schemaVersion` (`null` when omitted by legacy tabs, `0` when malformed). */
  schemaVersion: number | null;
  req: Request;
  peer?: Peer;
  conn?: ReturnType<Hocuspocus["handleConnection"]>;
}

interface Ctx {
  workspaceId: string;
  userId: string;
  name: string;
  peer: Peer;
}

interface TrackedProvenanceStep extends LiveProvenanceStep {
  editSeq: number;
}

interface Session {
  pageId: string;
  workspaceId: string;
  parentVersion: number;
  /** Body of the parent version: the reference of the text-preserving serialization and of the merge. */
  baseBody: string;
  dirty: boolean;
  /** Counts the people's changes: whoever publishes knows whether someone typed while the version was saved. */
  edits: number;
  editors: ActorRef[];
  editedAt: Date | null;
  /** Recent Hocuspocus live update snapshots with their human author, for provenance attribution. */
  liveSteps: TrackedProvenanceStep[];
  /** A newer version that couldn't be merged into the draft (the changes cross). */
  conflictVersion: number | null;
  closed: boolean;
  idle?: ReturnType<typeof setTimeout>;
  agentPresence?: ReturnType<typeof setTimeout>;
}

/** Why a draft save was rejected: nothing is written and the session closes without publishing. */
class DraftRejected extends Error {
  constructor(readonly reason: "gone" | "too_large") {
    super(`draft rejected: ${reason}`);
  }
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

/** Whether a shared type holds anything not deleted (Yjs keeps deleted items as small tombstones). */
function liveContent(type: { _start: Y.Item | null; _map: Map<string, Y.Item> }): boolean {
  for (let item = type._start; item; item = item.right) if (!item.deleted) return true;
  for (const item of type._map.values()) if (!item.deleted) return true;
  return false;
}
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

// ---- The wire format of a Hocuspocus message: varString(document key), varUint(type), then the payload.

const MSG_SYNC = 0;
const MSG_SYNC_REPLY = 4;
const MSG_CLOSE = 7;
const MSG_SYNC_STATUS = 8;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

/** A lib0 varUint at `at` and the position after it, or null past the end. */
function varUint(bytes: Uint8Array, at: number): [number, number] | null {
  let num = 0;
  let mult = 1;
  for (let i = at; i < bytes.length && i < at + 8; i++) {
    const b = bytes[i] ?? 0;
    num += (b & 0x7f) * mult;
    mult *= 128;
    if (b < 0x80) return [num, i + 1];
  }
  return null;
}

interface Head {
  rawKey: string;
  documentName: string;
  type: number;
  /** For a sync message that carries a document update (step 2 or update): the Yjs update. */
  update: Uint8Array | null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The message's head; null when it doesn't parse (a malformed message). */
function parseHead(bytes: Uint8Array): Head | null {
  const len = varUint(bytes, 0);
  if (!len || len[1] + len[0] > bytes.length) return null;
  let rawKey: string;
  try {
    rawKey = utf8.decode(bytes.subarray(len[1], len[1] + len[0]));
  } catch {
    return null;
  }
  const type = varUint(bytes, len[1] + len[0]);
  if (!type) return null;
  const sep = rawKey.indexOf("\0");
  const head: Head = {
    rawKey,
    documentName: sep < 0 ? rawKey : rawKey.slice(0, sep),
    type: type[0],
    update: null,
  };
  if (head.type === MSG_SYNC || head.type === MSG_SYNC_REPLY) {
    const sync = varUint(bytes, type[1]);
    if (!sync) return null;
    if (sync[0] === SYNC_STEP2 || sync[0] === SYNC_UPDATE) {
      const size = varUint(bytes, sync[1]);
      if (!size || size[1] + size[0] > bytes.length) return null;
      head.update = bytes.subarray(size[1], size[1] + size[0]);
    }
  }
  return head;
}

/** The SyncStatus a server answers to an update (false: rejected, nothing was applied). */
function syncStatus(rawKey: string, applied: boolean): Uint8Array {
  const key = new TextEncoder().encode(rawKey);
  const out: number[] = [];
  for (let n = key.length; ; ) {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n = Math.floor(n / 128);
    if (!n) break;
  }
  return new Uint8Array([...out, ...key, MSG_SYNC_STATUS, applied ? 1 : 0]);
}

/**
 * A stable color per person. It stays away from the product's role colors: blue is an agent, amber is
 * "waiting for you", green is done and red is failed.
 */
function colorFor(id: string): string {
  const palette = ["#862e9c", "#c2255c", "#5f3dc4", "#0b7285", "#a61e4d", "#6b4f3a", "#495057"];
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length] as string;
}

/** Checks origin, session and membership before opening the socket (the same rule as the realtime socket). */
export async function checkCollabUpgrade(
  deps: AppDeps,
  req: Request,
  trustedOrigins: string[],
  isClosing = () => false,
): Promise<{ ok: true; data: CollabSocketData } | { ok: false; response: Response }> {
  const fail = (status: number, code: string, message: string) => ({
    ok: false as const,
    response: Response.json(errorBody(code, message), { status }),
  });
  const unavailable = () => fail(503, "unavailable", "Server is stopping");
  if (isClosing()) return unavailable();
  const origin = req.headers.get("origin");
  if (origin && !trustedOrigins.includes(origin)) return fail(403, "forbidden", "Origin not allowed");
  const url = new URL(req.url);
  const workspaceId = url.searchParams.get("workspaceId");
  if (!workspaceId) return fail(400, "invalid_request", "Missing workspaceId");
  const rawSchemaVersion = url.searchParams.get("schemaVersion");
  const schemaVersion =
    rawSchemaVersion === null
      ? null
      : /^[1-9]\d*$/.test(rawSchemaVersion)
        ? Number.parseInt(rawSchemaVersion, 10)
        : 0;
  const session = await deps.auth.api.getSession({ headers: req.headers });
  if (isClosing()) return unavailable();
  if (!session) return fail(401, "unauthorized", "Sign in to continue");
  const [m] = await deps.db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, session.user.id)));
  if (isClosing()) return unavailable();
  if (!m) return fail(404, "not_found", "Workspace not found");
  return {
    ok: true,
    data: {
      kind: "wiki",
      workspaceId,
      userId: session.user.id,
      name: session.user.name,
      sessionId: session.session.id,
      sessionExpiresAt: new Date(session.session.expiresAt).getTime(),
      schemaVersion,
      req,
    },
  };
}

type Verdict = "ok" | "revoked" | "session_ended" | "read_only";

/**
 * One socket: the gate every message to it and from it waits at. Messages queue in order; before a batch
 * goes out or in, the connection's right is read again (`verdict`); a connection that lost it is closed and
 * its queue dropped.
 */
export class Peer {
  /** Documents this socket authenticated to, and whether it got them read only. */
  readonly docs = new Map<string, { slug: string; readOnly: boolean }>();
  private readonly out: Uint8Array[] = [];
  private readonly in: Uint8Array[] = [];
  /** Messages received and not yet delivered (waiting in `in` or in the batch being delivered). */
  private inBytes = 0;
  private inCount = 0;
  private pumping = false;
  closed = false;
  /** When this connection's right was last read from the database (ms, by the injected clock). */
  rightReadAt: number | null = null;
  rightGeneration = 0;
  /** Waiters for the server's SyncStatus on a document key (the answer to a forwarded update). */
  readonly acks = new Map<string, () => void>();
  /** What Hocuspocus sees as the socket: its sends go through the gate. */
  readonly socket: {
    readonly readyState: number;
    send(bytes: Uint8Array): void;
    close(code?: number, reason?: string): void;
  };

  constructor(
    readonly data: CollabSocketData,
    private readonly ws: Bun.ServerWebSocket<CollabSocketData>,
    private readonly hooks: {
      verdict: (p: Peer) => Promise<Verdict>;
      deliver: (p: Peer, bytes: Uint8Array) => Promise<void>;
    },
  ) {
    this.socket = {
      get readyState() {
        return ws.readyState;
      },
      send: (bytes) => this.send(bytes),
      close: (code, reason) => ws.close(code, reason),
    };
  }

  send(bytes: Uint8Array) {
    if (this.closed) return;
    const head = bytes.length > 1 ? parseHead(bytes) : null;
    if (head?.type === MSG_SYNC_STATUS) this.acks.get(head.rawKey)?.();
    // The server closed this document's connection (an error in one of its messages): the socket is no
    // longer authenticated to it, and an update waiting for its answer won't get one.
    if (head?.type === MSG_CLOSE) {
      this.docs.delete(head.documentName);
      this.acks.get(head.rawKey)?.();
    }
    this.out.push(bytes);
    void this.pump();
  }

  receive(bytes: Uint8Array) {
    if (this.closed) return;
    // A client that sends faster than its updates get through the page's queue closes here, before its
    // buffer holds more than LIVE_LIMITS allows.
    if (this.inCount + 1 > LIVE_LIMITS.inMessages || this.inBytes + bytes.byteLength > LIVE_LIMITS.inBytes)
      return this.close(CLOSE.tooMany);
    this.inCount++;
    this.inBytes += bytes.byteLength;
    this.in.push(bytes);
    void this.pump();
  }

  /** Sends now, past the queue: only an answer to a message of this connection, right after its verdict. */
  sendNow(bytes: Uint8Array) {
    if (!this.closed) this.ws.send(bytes);
  }

  close([code, reason]: readonly [number, string]) {
    if (this.closed) return;
    this.ended();
    this.ws.close(code, reason);
  }

  /** The socket closed (or is closing): nothing more goes out or in. */
  ended() {
    this.closed = true;
    this.out.length = 0;
    this.in.length = 0;
    this.inBytes = 0;
    this.inCount = 0;
    for (const release of [...this.acks.values()]) release();
    this.acks.clear();
  }

  /** Closes the connection for a verdict other than ok; true when it is still open. */
  apply(verdict: Verdict): boolean {
    if (verdict === "ok") return true;
    this.close(
      verdict === "session_ended"
        ? CLOSE.sessionEnded
        : verdict === "read_only"
          ? CLOSE.readOnly
          : CLOSE.revoked,
    );
    return false;
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && (this.out.length || this.in.length)) {
        const outs = this.out.splice(0);
        const ins = this.in.splice(0);
        if (!this.apply(await this.hooks.verdict(this))) return;
        for (const bytes of outs) this.ws.send(bytes);
        for (const bytes of ins) {
          if (this.closed) return;
          await this.hooks.deliver(this, bytes);
          this.inCount--;
          this.inBytes -= bytes.byteLength;
        }
      }
    } catch (err) {
      log.error("wiki.peer_failed", { err });
      this.close(CLOSE.revoked);
    } finally {
      this.pumping = false;
    }
  }
}

export function createWikiCollab(
  getDeps: () => AppDeps,
  opts: { idlePublishMs?: number; debounceMs?: number } = {},
) {
  const idleMs = opts.idlePublishMs ?? 5 * 60_000;
  const sessions = new Map<string, Session>();
  const queues = new Map<string, Promise<unknown>>();
  /** How many operations wait in (or run at the head of) each page's queue. */
  const depth = new Map<string, number>();
  const peers = new Set<Peer>();
  /** Timers of the automatic publish and draft save's next try: a stop clears them. */
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Updates waiting for their document to load. */
  const loading = new Map<string, Set<(s: Session | null) => void>>();
  /** Set once a stop finished: nothing reads or writes the database after it. */
  let stopped = false;
  let md: WikiMarkdown | null = null;
  const markdown = async () => {
    md ??= await wikiMarkdown();
    return md;
  };

  /**
   * The page's queue: everything that changes its document in memory runs here, one at a time (an update
   * from the socket, a load, a version saved elsewhere, a discard, a publish, a draft save). An operation that
   * holds it through its own transaction (discard, publish) makes the updates that arrive meanwhile wait, so
   * they are applied after it, on top of its result, and only then acknowledged.
   */
  function serial<T>(key: string, job: () => Promise<T>): Promise<T> {
    const prev = queues.get(key) ?? Promise.resolve();
    depth.set(key, (depth.get(key) ?? 0) + 1);
    const run = () => (stopped ? Promise.reject(new Error("wiki live session stopped")) : job());
    const next = prev.then(run, run);
    const tail = next.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => {
      const left = (depth.get(key) ?? 1) - 1;
      if (left) depth.set(key, left);
      else depth.delete(key);
      if (queues.get(key) === tail) queues.delete(key);
    });
    return next;
  }

  /** Runs `job` after `ms`, as the next try of an automatic step; a stop cancels it. */
  function later(ms: number, job: () => void) {
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      job();
    }, ms);
    retryTimers.add(timer);
  }

  // ---- Who may stay connected, and who may have their edits saved.

  /** Access reads, authentication, loads and upgrades: a stop drains them and rejects new work. */
  const reading = new Set<Promise<unknown>>();
  let closing = false;

  function track<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
    return (...args: A): Promise<T> => {
      if (closing || stopped) return Promise.reject(new Error("wiki live session stopped"));
      const job = fn(...args);
      reading.add(job);
      void job.finally(() => reading.delete(job)).catch(() => undefined);
      return job;
    };
  }

  function verdict(p: Peer, opts: { force?: boolean } = {}): Promise<Verdict> {
    if (closing || stopped) return Promise.resolve("revoked");
    const generation = p.rightGeneration;
    return track(async () => {
      const result = await readRight(p, opts, generation);
      return generation === p.rightGeneration ? result : verdict(p, { force: true });
    })();
  }

  async function readRight(p: Peer, opts: { force?: boolean }, generation: number): Promise<Verdict> {
    const { db, now } = getDeps();
    const at = now().getTime();
    const fresh = p.rightReadAt !== null && at - p.rightReadAt < RIGHT_TTL_MS;
    if (!opts.force && fresh && at < p.data.sessionExpiresAt) return "ok";
    const { workspaceId, userId, sessionId } = p.data;
    const [sess] = await db
      .select({ expiresAt: authSessions.expiresAt })
      .from(authSessions)
      .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)));
    if (closing) return "revoked";
    if (!sess || sess.expiresAt.getTime() <= at) return "session_ended";
    // The session may have been extended since the upgrade: the clock checks against the stored expiry.
    p.data.sessionExpiresAt = sess.expiresAt.getTime();
    const [m] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
    if (closing || !m) return "revoked";
    if (!p.docs.size) {
      if (generation === p.rightGeneration) p.rightReadAt = at;
      return "ok";
    }
    const slugs = [...p.docs.values()].map((d) => d.slug);
    // Only the pages the person still reads: one restricted away from them (or to a channel they left)
    // is gone for this connection, like a deleted one.
    const pages = await db
      .select({
        workspaceId: knowledgePages.workspaceId,
        slug: knowledgePages.slug,
        locked: knowledgePages.locked,
        docKind: knowledgePages.docKind,
        docStatus: knowledgePages.docStatus,
        sectorId: knowledgePages.sectorId,
        deletedAt: knowledgePages.deletedAt,
      })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, workspaceId),
          inArray(knowledgePages.slug, slugs),
          readablePagesSql({ workspaceId, userId }),
        ),
      );
    if (closing) return "revoked";
    for (const doc of p.docs.values()) {
      const page = pages.find((x) => x.slug === doc.slug);
      if (!page || page.deletedAt) return "revoked";
      if (!doc.readOnly) {
        if (page.locked && !can(m.role, "configure")) return "read_only";
        if (!(await mayWriteText(db, page, userId, m.role))) return "read_only";
        if (closing) return "revoked";
      }
    }
    if (generation === p.rightGeneration) p.rightReadAt = at;
    return "ok";
  }

  async function versionBody(pageId: string, version: number, current: WikiRow): Promise<string> {
    if (version === current.version) return current.body;
    const [v] = await getDeps()
      .db.select({ body: pageRevisions.body })
      .from(pageRevisions)
      .where(and(eq(pageRevisions.pageId, pageId), eq(pageRevisions.version, version)));
    return v?.body ?? current.body;
  }

  const stripStepSeq = (steps: readonly TrackedProvenanceStep[]): LiveProvenanceStep[] =>
    steps.map(({ body, author, at }) => ({ body, author, at }));

  const recordStep = (s: Session, step: TrackedProvenanceStep) => {
    const prev = s.liveSteps.at(-1);
    if (prev && prev.author.type === step.author.type && prev.author.id === step.author.id) {
      s.liveSteps[s.liveSteps.length - 1] = step;
    } else {
      s.liveSteps.push(step);
      if (s.liveSteps.length > 64) s.liveSteps.shift();
    }
  };

  /** The page's markdown the document holds now (what a publish would save). */
  async function textOf(s: Session, doc: Y.Doc) {
    const m = await markdown();
    return m.serializePreserving(m.fromYDoc(doc), s.baseBody);
  }

  /** Synchronous serialization when Milkdown is already warm (avoids dropping overlapping live updates). */
  function textOfSync(s: Session, doc: Y.Doc): string | null {
    if (!md) return null;
    try {
      return md.serializePreserving(md.fromYDoc(doc), s.baseBody);
    } catch {
      return null;
    }
  }

  /**
   * Saves the draft: everything the session accepted while each editor had the right is legitimate and is
   * kept, like an HTTP save made a second before a removal. The page is read locked in the same transaction
   * (it must exist outside the trash); `extra` adds the check of whoever asked for this save (discard).
   */
  async function persist(s: Session, doc: Y.Doc, extra?: (tx: Tx, page: WikiRow) => Promise<void>) {
    if (stopped) throw new Error("wiki live session stopped");
    const deps = getDeps();
    await writeTx(deps.db, async (tx) => {
      const page = await pageLock.row(tx, s.pageId);
      if (!page || page.deletedAt) throw new DraftRejected("gone");
      await extra?.(tx, page);
      if ((await textOf(s, doc)).length > MAX_BODY) throw new DraftRejected("too_large");
      const state = Y.encodeStateAsUpdate(doc);
      if (state.byteLength > LIVE_LIMITS.stateBytes || foreignContent(doc))
        throw new DraftRejected("too_large");
      const values = {
        state: b64(state),
        parentVersion: s.parentVersion,
        dirty: s.dirty,
        editors: s.editors,
        editedAt: s.editedAt,
        updatedAt: deps.now(),
      };
      await tx
        .insert(wikiPageDocs)
        .values({ pageId: s.pageId, ...values })
        .onConflictDoUpdate({ target: wikiPageDocs.pageId, set: values });
    });
    await writeProvenanceSidecar(
      deps.blobs,
      wikiProvDraftKey(s.workspaceId, s.pageId),
      {
        parentVersion: s.parentVersion,
        steps: s.dirty ? stripStepSeq(s.liveSteps) : [],
      },
      deps.db,
    );
  }

  /**
   * Prepares a persisted Yjs state for the current editor schema and live limits: trims foreign shared
   * types and oversized history, and upgrades legacy v1 states (lacking `wiki_meta.schemaVersion >= 2`)
   * once on load without touching v2 CRDT history or attributing an edit to the reader.
   */
  async function loadableState(s: Session, state: Uint8Array): Promise<Uint8Array> {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      const legacyV1 = readSchemaVersion(doc) < WIKI_EDITOR_SCHEMA_VERSION;
      let out = state;
      let reseeded = false;
      if (state.byteLength > LIVE_LIMITS.stateBytes || foreignContent(doc)) {
        doc.transact((tr) => {
          for (const [key, type] of doc.share) {
            if (key === YFRAGMENT) continue;
            if (key === YMETA) {
              for (let item = type._start; item; item = item.right) if (!item.deleted) item.delete(tr);
              for (const [k, item] of type._map) {
                if (item.deleted) continue;
                if (k !== "schemaVersion") {
                  item.delete(tr);
                } else {
                  const vals = item.content.getContent();
                  const v = vals[vals.length - 1];
                  if (vals.length !== 1 || typeof v !== "number" || !Number.isInteger(v) || v < 1) {
                    item.delete(tr);
                  }
                }
              }
              continue;
            }
            for (let item = type._start; item; item = item.right) if (!item.deleted) item.delete(tr);
            for (const item of type._map.values()) if (!item.deleted) item.delete(tr);
          }
        });
        out = Y.encodeStateAsUpdate(doc);
        if (out.byteLength > LIVE_LIMITS.stateBytes) {
          const m = await markdown();
          const targetMd = !legacyV1
            ? await textOf(s, doc)
            : !s.dirty
              ? s.baseBody
              : upgradeLegacyDraftMarkdown(m.serializePreserving(m.fromYDoc(doc), s.baseBody), s.baseBody);
          const fresh = m.toYDoc(targetMd);
          out = Y.encodeStateAsUpdate(fresh);
          fresh.destroy();
          reseeded = true;
        }
        log.warn("wiki.draft_state_trimmed", {
          pageId: s.pageId,
          bytes: state.byteLength,
          now: out.byteLength,
        });
      }
      if (!reseeded && legacyV1) {
        const m = await markdown();
        const targetMd = !s.dirty
          ? s.baseBody
          : upgradeLegacyDraftMarkdown(m.serializePreserving(m.fromYDoc(doc), s.baseBody), s.baseBody);
        const upgraded = m.toYDoc(targetMd);
        try {
          out = Y.encodeStateAsUpdate(upgraded);
          log.info("wiki.draft_state_upgraded", {
            pageId: s.pageId,
            schemaVersion: WIKI_EDITOR_SCHEMA_VERSION,
          });
        } finally {
          upgraded.destroy();
        }
      }
      return out;
    } finally {
      doc.destroy();
    }
  }

  /** A draft that can't be saved: the session closes without publishing and its memory is let go. */
  function abandon(name: string, s: Session, err: unknown) {
    log.warn("wiki.draft_rejected", { err, pageId: s.pageId });
    s.closed = true;
    clearTimeout(s.idle);
    hocuspocus.closeConnections(name);
  }

  async function freshPage(s: Session): Promise<WikiRow | null> {
    const [row] = await getDeps().db.select().from(knowledgePages).where(eq(knowledgePages.id, s.pageId));
    return row && !row.deletedAt ? row : null;
  }

  /**
   * Brings version `row` into the document. Without a draft it becomes the version. With a draft, a
   * three-way merge; if the changes cross (or the merge would pass MAX_BODY), nothing changes and the
   * conflict is marked. Returns the block where the change began (for the agent's presence) or null.
   */
  async function reconcile(s: Session, doc: Y.Doc, row: WikiRow): Promise<number | null> {
    if (row.version <= s.parentVersion) return null;
    const m = await markdown();
    const before = m.fromYDoc(doc);
    const current = m.serializePreserving(before, s.baseBody);
    let target = row.body;
    if (s.dirty && current !== s.baseBody) {
      let allowDirtyMerge = true;
      if (row.docKind === "policy" && row.docStatus !== "draft") {
        const db = getDeps().db;
        if (s.editors.length === 0) allowDirtyMerge = false;
        else {
          for (const editor of s.editors) {
            if (editor.type !== "person") {
              allowDirtyMerge = false;
              break;
            }
            const [em] = await db
              .select({ role: members.role })
              .from(members)
              .where(and(eq(members.workspaceId, row.workspaceId), eq(members.userId, editor.id)));
            if (!em || !(await mayWriteText(db, row, editor.id, em.role))) {
              allowDirtyMerge = false;
              break;
            }
          }
        }
      }
      if (allowDirtyMerge) {
        const merged = merge3(s.baseBody, current, row.body);
        if (!merged.ok || merged.text.length > MAX_BODY) {
          s.conflictVersion = row.version;
          return null;
        }
        target = merged.text;
      }
    }
    const oldBaseBody = s.baseBody;
    const oldSteps = [...s.liveSteps];
    m.replaceYContent(doc, target, "wiki-server");
    s.parentVersion = row.version;
    s.baseBody = row.body;
    s.dirty = target !== row.body;
    s.conflictVersion = null;
    if (!s.dirty) {
      s.editors = [];
      s.liveSteps = [];
    } else {
      // Rebase each recorded live step onto the new base body so earlier authors retain attribution.
      const rebasedSteps: TrackedProvenanceStep[] = [];
      for (const step of oldSteps) {
        const mergedStep = merge3(oldBaseBody, step.body, row.body);
        if (mergedStep.ok && mergedStep.text !== row.body && mergedStep.text.length <= MAX_BODY) {
          rebasedSteps.push({ ...step, body: mergedStep.text });
        }
      }
      const lastRebased = rebasedSteps.at(-1);
      if (!lastRebased || lastRebased.body !== target) {
        const lastEditor = s.editors.at(-1);
        if (lastEditor) {
          rebasedSteps.push({
            body: target,
            author: lastEditor,
            at: (s.editedAt ?? getDeps().now()).toISOString(),
            editSeq: s.edits,
          });
        }
      }
      s.liveSteps = rebasedSteps.slice(-64);
    }
    const after = m.fromYDoc(doc);
    for (let i = 0; i < after.childCount; i++)
      if (i >= before.childCount || !after.child(i).eq(before.child(i))) return i;
    return null;
  }

  function broadcast(name: string, payload: Record<string, unknown>) {
    hocuspocus.documents.get(name)?.broadcastStateless(JSON.stringify(payload));
  }

  /** The blue ghost: the agent's presence on the block it changed, for a few seconds. */
  async function agentPresence(
    name: string,
    s: Session,
    document: Document,
    author: ActorRef,
    block: number,
  ) {
    const [agent] = await getDeps()
      .db.select({ name: agents.name })
      .from(agents)
      .where(eq(agents.id, author.id));
    const el = document.getXmlFragment(YFRAGMENT).get(block);
    const at = el instanceof Y.XmlElement ? Y.createRelativePositionFromTypeIndex(el, 0) : null;
    document.awareness.setLocalState({
      user: { id: author.id, name: agent?.name ?? "Agent", color: AGENT_COLOR, kind: "agent" },
      ...(at ? { cursor: { anchor: Y.relativePositionToJSON(at), head: Y.relativePositionToJSON(at) } } : {}),
    });
    clearTimeout(s.agentPresence);
    s.agentPresence = setTimeout(() => {
      if (hocuspocus.documents.get(name) === document) document.awareness.setLocalState(null);
    }, AGENT_PRESENCE_MS);
  }

  /**
   * Publishes the document as a version. The save's transaction reads the page locked (savePage): it must
   * exist outside the trash and, if locked, the publisher must still be an admin there. The button's
   * publisher is the person who asked; the automatic publisher is whoever edited last. Their current role
   * is read in the transaction.
   */
  async function publishSession(
    name: string,
    s: Session,
    doc: Y.Doc,
    by: Author,
    note: string,
    opts: { force?: boolean; canBypassLock?: boolean; origin?: SaveOrigin; automatic?: boolean },
  ): Promise<WikiRow | null> {
    const deps = getDeps();
    const page = await freshPage(s);
    if (!page) return null;
    const seen = s.edits;
    const text = await textOf(s, doc);
    if (text.length > MAX_BODY) throw new HttpError(400, "wiki.too_large", "The page is too long");
    if (s.parentVersion !== page.version && !opts.force)
      throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version", {
        currentVersion: page.version,
      });
    if (text === page.body) {
      // Nothing to publish, but the draft is saved clean: by someone who may write the page, checked in the
      // save's transaction; only once it committed does the session take the new state.
      const clean = {
        dirty: false,
        editors: [],
        liveSteps: [] as TrackedProvenanceStep[],
        parentVersion: page.version,
        baseBody: page.body,
        conflictVersion: null,
      };
      await persist({ ...s, ...clean }, doc, async (tx, locked) => {
        if (locked.locked && !(opts.canBypassLock && (await bypassesLock(tx, locked.workspaceId, by))))
          throw new HttpError(403, "wiki.page_locked", "This page is locked");
      });
      // Clean only if nothing changed since the snapshot saved (the change counter); otherwise the draft
      // stays dirty with what came after, on the published version.
      if (s.edits === seen) Object.assign(s, clean);
      else Object.assign(s, { parentVersion: page.version, baseBody: page.body, conflictVersion: null });
      return page;
    }
    const publishedSteps = s.liveSteps.filter((st) => st.editSeq <= seen);
    const saved = await savePage(deps, {
      row: page,
      author: by,
      canBypassLock: opts.canBypassLock ?? false,
      parentVersion: page.version,
      body: text,
      note,
      origin: "live",
      attributionOnly: opts.automatic === true,
    });
    // Retain per-author attribution for multi-author collaborative drafts across publish.
    if (
      publishedSteps.length > 0 &&
      publishedSteps.some((st) => st.author.type !== by.type || st.author.id !== by.id)
    ) {
      await writeProvenanceSidecar(
        deps.blobs,
        wikiProvRevKey(s.workspaceId, s.pageId, saved.version),
        {
          steps: stripStepSeq(publishedSteps),
        },
        deps.db,
      );
    }
    s.parentVersion = saved.version;
    s.baseBody = saved.body;
    // What was typed while saving didn't go into the version: the draft stays dirty, with who edited, and
    // goes out on the next publish (or into the merge of a version that comes from outside).
    s.dirty = s.edits !== seen;
    if (!s.dirty) {
      s.editors = [];
      s.liveSteps = [];
    } else {
      s.liveSteps = s.liveSteps.filter((st) => st.editSeq > seen);
    }
    s.conflictVersion = null;
    await persist(s, doc);
    broadcast(name, { type: "published", version: saved.version });
    return saved;
  }

  /** Automatic publish (quiet or end of the session): the author is whoever edited last. */
  async function autoPublish(name: string, s: Session, doc: Y.Doc, note: string, attempt = 0) {
    if (!s.dirty || s.closed || s.conflictVersion !== null) return;
    const author = s.editors.at(-1);
    if (!author) return;
    const others = s.editors.length - 1;
    try {
      await publishSession(name, s, doc, author, others > 0 ? `${note} +${others}` : note, {
        // The role is read again in the save's transaction (savePage); this is only the ceiling.
        canBypassLock: true,
        automatic: true,
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === "wiki.busy") return retryPublish(name, s, note, attempt);
      // Conflict or lock: the draft stays saved and the page shows the notice.
      log.warn("wiki.autopublish_skipped", { err, pageId: s.pageId });
    }
  }

  /**
   * The database aborted an automatic publish (a deadlock): it tries again after RETRY_MS, on the page's
   * document if it is still open or on its saved draft. Out of tries, the draft stays dirty and whoever is
   * connected hears that the page wasn't published.
   */
  function retryPublish(name: string, s: Session, note: string, attempt: number) {
    const wait = RETRY_MS[attempt];
    if (wait === undefined) {
      log.error("wiki.autopublish_failed", { pageId: s.pageId, attempts: attempt + 1 });
      broadcast(name, { type: "publish_failed" });
      return;
    }
    log.warn("wiki.autopublish_retry", { pageId: s.pageId, attempt: attempt + 1, waitMs: wait });
    const slug = name.split("/")[2] ?? "";
    later(wait, () => {
      void serial(s.pageId, () =>
        // No draft save on the way: a publish saves its own, and a failed one leaves the draft as it was.
        withDocument(
          { id: s.pageId, workspaceId: s.workspaceId, slug },
          (live, doc) => autoPublish(name, live, doc, note, attempt + 1),
          { persist: false },
        ),
      ).catch((err) => log.warn("wiki.autopublish_skipped", { err, pageId: s.pageId }));
    });
  }

  /**
   * The database aborted a draft save (a deadlock): it tries again after RETRY_MS, with the document as it
   * is then if the same session is still open. Out of tries, whoever is connected hears it.
   */
  function retrySave(name: string, s: Session, attempt: number) {
    const wait = RETRY_MS[attempt];
    if (wait === undefined) {
      log.error("wiki.draft_save_failed", { pageId: s.pageId, attempts: attempt + 1 });
      broadcast(name, { type: "draft_save_failed" });
      return;
    }
    log.warn("wiki.draft_save_retry", { pageId: s.pageId, attempt: attempt + 1, waitMs: wait });
    later(wait, () => {
      void serial(s.pageId, async () => {
        const open = sessions.get(name) === s ? hocuspocus.documents.get(name) : undefined;
        if (open && !s.closed) await persist(s, open);
      }).catch((err) => {
        if (err instanceof HttpError && err.code === "wiki.busy") retrySave(name, s, attempt + 1);
        else log.error("wiki.draft_save_failed", { err, pageId: s.pageId });
      });
    });
  }

  function armIdle(name: string, s: Session, doc: Y.Doc) {
    clearTimeout(s.idle);
    s.idle = setTimeout(() => {
      void serial(s.pageId, () => autoPublish(name, s, doc, "idle")).catch(() => undefined);
    }, idleMs);
  }

  const hocuspocus = new Hocuspocus<Ctx>({
    name: "wiki",
    debounce: opts.debounceMs ?? 2000,
    maxDebounce: 10_000,
    quiet: true,
    onAuthenticate: track(async ({ documentName, context, connectionConfig }) => {
      const schemaReject = schemaClose(context.peer.data.schemaVersion);
      if (schemaReject) {
        context.peer.close(schemaReject);
        throw new Error("outdated_schema");
      }
      const [kind, workspaceId, slug, ...rest] = documentName.split("/");
      if (kind !== "wiki" || !workspaceId || !slug || rest.length || workspaceId !== context.workspaceId)
        throw new Error("forbidden");
      const deps = getDeps();
      const [m] = await deps.db
        .select({ role: members.role })
        .from(members)
        .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, context.userId)));
      if (closing || !m) throw new Error("forbidden");
      // The page must be one the person reads; one they don't is gone, like one that doesn't exist.
      const page = await pageBySlug(deps.db, { workspaceId, userId: context.userId }, slug).catch(() => null);
      if (closing || !page) throw new Error("not_found");
      if (
        (page.locked && !can(m.role, "configure")) ||
        !(await mayWriteText(deps.db, page, context.userId, m.role))
      )
        connectionConfig.readOnly = true;
      // One person's sockets on one page (tabs): past the cap the newest one closes.
      const open = [...peers].filter(
        (o) =>
          o !== context.peer && !o.closed && o.data.userId === context.userId && o.docs.has(documentName),
      ).length;
      if (open >= LIVE_LIMITS.connectionsPerPage) {
        context.peer.close(CLOSE.tooMany);
        throw new Error("too_many_connections");
      }
      context.peer.docs.set(documentName, { slug, readOnly: connectionConfig.readOnly });
      // A read cached before the page was registered missed any recheck in between: the next one goes to the
      // database, and a read still in flight from before doesn't store its answer.
      context.peer.rightGeneration++;
      context.peer.rightReadAt = null;
    }),
    onLoadDocument: track(async ({ document, documentName }) => {
      const [, workspaceId = "", slug = ""] = documentName.split("/");
      const deps = getDeps();
      const page = await pageBySlug(deps.db, { workspaceId, system: true }, slug);
      if (closing) throw new Error("wiki live session stopped");
      return serial(page.id, async () => {
        if (closing) throw new Error("wiki live session stopped");
        const [saved] = await deps.db.select().from(wikiPageDocs).where(eq(wikiPageDocs.pageId, page.id));
        const s: Session = {
          pageId: page.id,
          workspaceId,
          parentVersion: page.version,
          baseBody: page.body,
          dirty: false,
          edits: 0,
          editors: [],
          editedAt: null,
          liveSteps: [],
          conflictVersion: null,
          closed: false,
        };
        if (saved) {
          const persistedSteps = saved.dirty
            ? await readProvenanceSidecar(
                deps.blobs,
                wikiProvDraftKey(workspaceId, page.id),
                saved.parentVersion,
              )
            : null;
          const restoredSteps: TrackedProvenanceStep[] = (persistedSteps ?? []).map((st, idx) => ({
            ...st,
            editSeq: idx + 1,
          }));
          Object.assign(s, {
            parentVersion: saved.parentVersion,
            baseBody: await versionBody(page.id, saved.parentVersion, page),
            dirty: saved.dirty,
            edits: restoredSteps.length,
            editors: saved.editors,
            editedAt: saved.editedAt,
            liveSteps: restoredSteps,
          });
          await markdown();
          Y.applyUpdate(document, await loadableState(s, unb64(saved.state)));
          await reconcile(s, document, page);
        } else {
          // The page's first session: seed it from the markdown and save it at once, so whoever reconnects
          // later merges with the same history (and doesn't duplicate the text).
          const m = await markdown();
          Y.applyUpdate(document, Y.encodeStateAsUpdate(m.toYDoc(page.body)));
        }
        await persist(s, document);
        sessions.set(documentName, s);
        for (const done of [...(loading.get(documentName) ?? [])]) done(s);
        loading.delete(documentName);
        return document;
      });
    }),
    async beforeHandleAwareness({ states, context, connection }) {
      // Presence is declared by the client: the server stamps who it is (nobody passes for another person
      // or for the agent).
      if (!connection || !context) return;
      for (const [id, state] of states) {
        if (!state || typeof state !== "object") {
          states.delete(id);
          continue;
        }
        states.set(id, {
          ...(state.cursor ? { cursor: state.cursor } : {}),
          user: { id: context.userId, name: context.name, color: colorFor(context.userId), kind: "person" },
        });
      }
    },
    async onChange({ documentName, connection, context }) {
      if (!connection || !context?.userId) return;
      const s = sessions.get(documentName);
      const document = hocuspocus.documents.get(documentName);
      if (!s || !document || s.closed) return;
      const at = getDeps().now();
      s.dirty = true;
      const editSeq = ++s.edits;
      s.editedAt = at;
      const actor: ActorRef = { type: "person", id: context.userId };
      s.editors = [...s.editors.filter((e) => e.id !== context.userId), actor];
      armIdle(documentName, s, document);
      // Capture snapshot synchronously from warm Milkdown instance so overlapping edits never drop steps.
      const syncSnapshot = textOfSync(s, document);
      if (syncSnapshot !== null) {
        recordStep(s, { body: syncSnapshot, author: actor, at: at.toISOString(), editSeq });
        return;
      }
      const snapshot = await textOf(s, document).catch(() => null);
      if (snapshot !== null && !s.closed) {
        recordStep(s, { body: snapshot, author: actor, at: at.toISOString(), editSeq });
      }
    },
    async onStoreDocument({ documentName, document }) {
      const s = sessions.get(documentName);
      if (!s || s.closed) return;
      await serial(s.pageId, () => persist(s, document)).catch((err) => {
        if (err instanceof DraftRejected) abandon(documentName, s, err);
        else if (err instanceof HttpError && err.code === "wiki.busy") retrySave(documentName, s, 0);
        else log.error("wiki.draft_save_failed", { err, pageId: s.pageId });
      });
    },
    async beforeUnloadDocument({ documentName, document }) {
      const s = sessions.get(documentName);
      if (!s) return;
      clearTimeout(s.idle);
      clearTimeout(s.agentPresence);
      // End of the session: the draft becomes a version. An error here can't hold the document in memory.
      await serial(s.pageId, () => autoPublish(documentName, s, document, "session")).catch((err) =>
        log.warn("wiki.session_publish_failed", { err, pageId: s.pageId }),
      );
    },
    async afterUnloadDocument({ documentName }) {
      sessions.delete(documentName);
    },
  });

  /**
   * A message from a socket that passed its gate. An update to a document is checked against the document
   * as it is (one update per document at a time, until the server acknowledges it): an invalid one closes
   * the connection; one that would take the page past MAX_BODY is answered with SyncStatus false and
   * dropped.
   */
  async function deliver(p: Peer, bytes: Uint8Array) {
    const conn = p.data.conn;
    if (!conn) return;
    if (bytes.byteLength > MAX_UPDATE) return p.close(CLOSE.tooLarge);
    // A ping or pong is one byte; Hocuspocus answers it.
    if (bytes.length === 1) return conn.handleMessage(bytes);
    const head = parseHead(bytes);
    if (!head) return p.close(CLOSE.malformed);
    // Only the plain document name is spoken here: a key with a suffix (`name\0…`, Hocuspocus's multiplexing,
    // which the editor doesn't use) would be answered under the plain name, and the wait for that answer
    // would hold the page's queue.
    if (head.rawKey !== head.documentName) return p.close(CLOSE.malformed);
    const doc = p.docs.get(head.documentName);
    if (!head.update) return conn.handleMessage(bytes);
    // An update for a document this socket hasn't authenticated to is dropped: Hocuspocus would queue it and
    // apply it after the authentication, past the checks below.
    if (!doc) return;
    if (doc.readOnly) return conn.handleMessage(bytes);
    const update = head.update;
    const loaded = await whenLoaded(head.documentName);
    if (!loaded) return p.close(CLOSE.revoked);
    // A page whose queue is full rejects the update like any other rejection: the sender diverged.
    if ((depth.get(loaded.pageId) ?? 0) >= LIVE_LIMITS.pendingUpdates) {
      p.sendNow(syncStatus(head.rawKey, false));
      return p.close(CLOSE.outOfSync);
    }
    await serial(loaded.pageId, async () => {
      if (p.closed || !p.apply(await verdict(p))) return;
      const s = sessions.get(head.documentName);
      const document = hocuspocus.documents.get(head.documentName);
      if (!s || !document) return p.close(CLOSE.revoked);
      const size = await sizeAfter(s, document, update);
      if (size === null) return p.close(CLOSE.malformed);
      if (size === "out_of_sync") {
        p.sendNow(syncStatus(head.rawKey, false));
        return p.close(CLOSE.outOfSync);
      }
      // Rejected: the client's document now differs from the server's and every later update of it depends
      // on this one, so the connection closes after the rejection instead of acknowledging what can't apply.
      // Over a limit: the page's length or links, the encoded state, or content outside the editor's fragment.
      if (size === "too_large" || size > MAX_BODY) {
        p.sendNow(syncStatus(head.rawKey, false));
        return p.close(CLOSE.tooLarge);
      }
      if (p.closed || !p.apply(await verdict(p))) return;
      const pendingBefore = hasPending(document);
      const acked = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ACK_MS);
        p.acks.set(head.rawKey, () => {
          clearTimeout(timer);
          p.acks.delete(head.rawKey);
          resolve();
        });
      });
      conn.handleMessage(bytes);
      await acked;
      // An update that depends on something the server never got stays pending: it was not applied, so the
      // positive answer still in this connection's queue is dropped with the connection, after a negative one.
      if (!pendingBefore && hasPending(document)) {
        p.sendNow(syncStatus(head.rawKey, false));
        p.close(CLOSE.outOfSync);
      }
    }).catch((err) => {
      if (!stopped) throw err;
    });
  }

  /** Whether `wiki_meta` contains only the server-stamped integer `schemaVersion` key. */
  const validMeta = (type: { _start: Y.Item | null; _map: Map<string, Y.Item> }) => {
    for (let item = type._start; item; item = item.right) if (!item.deleted) return false;
    for (const [key, item] of type._map) {
      if (item.deleted) continue;
      if (key !== "schemaVersion") return false;
      const values = item.content.getContent();
      const value = values[values.length - 1];
      if (values.length !== 1 || typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        return false;
      }
    }
    return true;
  };

  /** Whether a shared type other than the editor's fragment (or valid `wiki_meta`) holds anything not deleted. */
  const foreignContent = (doc: Y.Doc) =>
    [...doc.share].some(([key, type]) => {
      if (key === YFRAGMENT) return false;
      if (key === YMETA) return !validMeta(type);
      return liveContent(type);
    });

  /** Whether the document holds updates Yjs couldn't apply yet (they miss what they depend on). */
  const hasPending = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

  /** The document's session once it loaded (an update waits for it, to be checked against it); null if it didn't. */
  function whenLoaded(name: string): Promise<Session | null> {
    const s = sessions.get(name);
    if (s) return Promise.resolve(s);
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(null), ACK_MS);
      const done = (value: Session | null) => {
        clearTimeout(timer);
        loading.get(name)?.delete(done);
        resolve(value);
      };
      const waiting = loading.get(name) ?? new Set();
      waiting.add(done);
      loading.set(name, waiting);
    });
  }

  /**
   * The page's length once `update` is applied to a copy of the document; null for an invalid update,
   * "too_large" past the link or state cap, or with content in a shared type other than the editor's fragment
   * (which the page's text doesn't count, so it would grow the saved state unseen).
   */
  async function sizeAfter(
    s: Session,
    document: Y.Doc,
    update: Uint8Array,
  ): Promise<number | "out_of_sync" | "too_large" | null> {
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, Y.encodeStateAsUpdate(document));
      let metaTouched = false;
      probe.on("afterTransaction", (tr: Y.Transaction) => {
        const meta = probe.share.get(YMETA);
        if (meta && tr.changed.has(meta)) metaTouched = true;
      });
      Y.applyUpdate(probe, update);
      if (metaTouched) return "too_large";
      // A new item integrated under a deleted parent disappears without becoming pending. Reject it
      // before Hocuspocus can confirm it, excluding deletions the update itself intentionally carries.
      const decoded = Y.decodeUpdate(update);
      const meta = probe.share.get(YMETA);
      for (const item of decoded.structs) {
        if (!(item instanceof Y.Item)) continue;
        const clock = Math.max(item.id.clock, Y.getState(document.store, item.id.client));
        if (clock >= item.id.clock + item.length || clock >= Y.getState(probe.store, item.id.client))
          continue;
        const id = Y.createID(item.id.client, clock);
        const integrated = Y.getItem(probe.store, id);
        // Clients may not mutate the server-owned `wiki_meta` map (even with the same value).
        if ((meta && integrated.parent === meta) || (item.parent as unknown) === YMETA) return "too_large";
        if (item.content instanceof Y.ContentDeleted) continue;
        if (integrated.deleted && !Y.isDeleted(decoded.ds, id)) return "out_of_sync";
      }
      if (
        foreignContent(probe) ||
        readSchemaVersion(probe) !== readSchemaVersion(document) ||
        Y.encodeStateAsUpdate(probe).byteLength > LIVE_LIMITS.stateBytes
      )
        return "too_large";
      const text = await textOf(s, probe);
      checkLinks(text);
      // A NUL can't be published (Postgres text can't hold it): an update that brings one is invalid.
      return text.includes("\0") ? null : text.length;
    } catch (err) {
      return err instanceof HttpError && err.code === "wiki.too_many_links" ? "too_large" : null;
    } finally {
      probe.destroy();
    }
  }

  /** Opens the loaded document (or the saved one) for a change made by the server. */
  async function withDocument<T>(
    row: Pick<WikiRow, "id" | "workspaceId" | "slug">,
    fn: (s: Session, doc: Y.Doc, live: Document | null) => Promise<T>,
    opts: { persist?: boolean } = {},
  ): Promise<T | null> {
    const save = opts.persist ?? true;
    const name = docName(row.workspaceId, row.slug);
    const loaded = hocuspocus.documents.get(name);
    const s = sessions.get(name);
    if (loaded && s) {
      const result = await fn(s, loaded, loaded);
      if (save)
        await persist(s, loaded).catch((err) => {
          if (err instanceof DraftRejected) abandon(name, s, err);
          throw err;
        });
      return result;
    }
    // No open session: works on the saved state, if the page already had a session.
    const deps = getDeps();
    const [saved] = await deps.db.select().from(wikiPageDocs).where(eq(wikiPageDocs.pageId, row.id));
    if (!saved) return null;
    const [page] = await deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, row.id));
    if (!page) return null;
    const doc = new Y.Doc();
    const persistedSteps = saved.dirty
      ? await readProvenanceSidecar(
          deps.blobs,
          wikiProvDraftKey(row.workspaceId, row.id),
          saved.parentVersion,
        )
      : null;
    const restoredSteps: TrackedProvenanceStep[] = (persistedSteps ?? []).map((st, idx) => ({
      ...st,
      editSeq: idx + 1,
    }));
    const offline: Session = {
      pageId: row.id,
      workspaceId: row.workspaceId,
      parentVersion: saved.parentVersion,
      baseBody: await versionBody(row.id, saved.parentVersion, page),
      dirty: saved.dirty,
      edits: restoredSteps.length,
      editors: saved.editors,
      editedAt: saved.editedAt,
      liveSteps: restoredSteps,
      conflictVersion: null,
      closed: false,
    };
    try {
      Y.applyUpdate(doc, await loadableState(offline, unb64(saved.state)));
      const result = await fn(offline, doc, null);
      if (save) await persist(offline, doc);
      return result;
    } finally {
      doc.destroy();
    }
  }

  /** Checks a socket's right now, outside a message: closes it, or makes a read-only one reconnect to write. */
  async function recheck(p: Peer, slug?: string) {
    if (closing || p.closed) return;
    p.rightReadAt = null;
    p.rightGeneration++;
    return track(async () => {
      if (p.closed || !p.apply(await verdict(p, { force: true }))) return;
      if (closing) return;
      const readOnlySlugs = slug
        ? [...p.docs.values()].filter((d) => d.slug === slug && d.readOnly).map((d) => d.slug)
        : [...p.docs.values()].filter((d) => d.readOnly).map((d) => d.slug);
      if (readOnlySlugs.length === 0) return;
      const db = getDeps().db;
      const [m] = await db
        .select({ role: members.role })
        .from(members)
        .where(and(eq(members.workspaceId, p.data.workspaceId), eq(members.userId, p.data.userId)));
      if (closing || !m) return;
      const pages = await db
        .select({
          workspaceId: knowledgePages.workspaceId,
          locked: knowledgePages.locked,
          docKind: knowledgePages.docKind,
          docStatus: knowledgePages.docStatus,
          sectorId: knowledgePages.sectorId,
        })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, p.data.workspaceId),
            inArray(knowledgePages.slug, readOnlySlugs),
          ),
        );
      for (const page of pages) {
        if (closing || p.closed) return;
        const unlockedForUser = !page.locked || can(m.role, "configure");
        if (unlockedForUser && (await mayWriteText(db, page, p.data.userId, m.role))) {
          p.close(CLOSE.readOnly);
          return;
        }
      }
    })();
  }

  const toHttp = (err: unknown) => {
    if (err instanceof DraftRejected)
      return err.reason === "too_large"
        ? new HttpError(400, "wiki.too_large", "The page is too long")
        : notFound("Page not found");
    return err;
  };

  const live: WikiLive = {
    pageSaved(row) {
      void serial(row.id, () =>
        withDocument(row, async (s, doc, document) => {
          const block = await reconcile(s, doc, row);
          const name = docName(row.workspaceId, row.slug);
          if (s.conflictVersion !== null) broadcast(name, { type: "conflict", version: s.conflictVersion });
          else broadcast(name, { type: "published", version: row.version });
          if (document && block !== null && row.updatedBy.type === "agent")
            await agentPresence(name, s, document, row.updatedBy, block);
        }),
      ).catch((err) => log.error("wiki.live_save_failed", { err, pageId: row.id }));
    },
    pageClosed(row) {
      const name = docName(row.workspaceId, row.slug);
      const s = sessions.get(name);
      if (s) {
        s.closed = true;
        clearTimeout(s.idle);
      }
      hocuspocus.closeConnections(name);
    },
    annotationsChanged(row, detail) {
      broadcast(docName(row.workspaceId, row.slug), {
        type: "annotations_changed",
        action: detail.action,
        ...(detail.annotationId !== undefined ? { annotationId: detail.annotationId } : {}),
      });
    },
    async recheckPage(row) {
      const name = docName(row.workspaceId, row.slug);
      await Promise.all([...peers].filter((p) => p.docs.has(name)).map((p) => recheck(p, row.slug)));
    },
    async recheckUser(workspaceId, userId) {
      await Promise.all(
        [...peers]
          .filter((p) => p.data.workspaceId === workspaceId && p.data.userId === userId)
          .map((p) => recheck(p)),
      );
    },
    sessionEnded(sessionId) {
      for (const p of peers) if (p.data.sessionId === sessionId) p.close(CLOSE.sessionEnded);
    },
    async publish(row, by, opts = {}) {
      const saved = await serial(row.id, () =>
        withDocument(row, (s, doc) =>
          s.dirty || opts.force
            ? publishSession(docName(row.workspaceId, row.slug), s, doc, by, "publish", opts)
            : Promise.resolve(null),
        ),
      ).catch((err) => {
        throw toHttp(err);
      });
      return saved ?? row;
    },
    async discard(row, by, canBypassLock) {
      await serial(row.id, () =>
        withDocument(
          row,
          async (s, doc) => {
            // The reset is built on a copy and saved under the transaction that authorizes it (the lock, by
            // the role read there); only once that committed does the shared document change and hear of it.
            const m = await markdown();
            const copy = new Y.Doc();
            try {
              Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
              const reset = {
                ...s,
                dirty: false,
                editors: [],
                liveSteps: [] as TrackedProvenanceStep[],
                conflictVersion: null,
              };
              await persist(reset, copy, async (tx, page) => {
                await requireWriter(tx, page.workspaceId, by);
                await requireReader(tx, page, by);
                if (page.locked && !(canBypassLock && (await bypassesLock(tx, page.workspaceId, by))))
                  throw new HttpError(403, "wiki.page_locked", "This page is locked");
                m.replaceYContent(copy, page.body, "wiki-server");
                reset.parentVersion = page.version;
                reset.baseBody = page.body;
              });
              Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy), "wiki-server");
              Object.assign(s, reset);
            } finally {
              copy.destroy();
            }
            clearTimeout(s.idle);
            broadcast(docName(row.workspaceId, row.slug), { type: "discarded", version: s.parentVersion });
          },
          { persist: false },
        ),
      ).catch((err) => {
        throw toHttp(err);
      });
    },
    async settled() {
      while (queues.size) await Promise.all([...queues.values()]);
    },
    async liveProvenance(row, db) {
      if (stopped) return null;
      const name = docName(row.workspaceId, row.slug);
      const loaded = hocuspocus.documents.get(name);
      const s = sessions.get(name);
      if (loaded && s && !s.closed) {
        if (!s.dirty) return null;
        if (s.liveSteps.length > 0)
          return { parentVersion: s.parentVersion, steps: stripStepSeq(s.liveSteps) };
        const lastEditor = s.editors.at(-1);
        if (!lastEditor) return null;
        const body = await textOf(s, loaded).catch(() => null);
        if (body === null) return null;
        return {
          parentVersion: s.parentVersion,
          steps: [{ body, author: lastEditor, at: (s.editedAt ?? getDeps().now()).toISOString() }],
        };
      }
      const deps = getDeps();
      const reader = db ?? deps.db;
      const [saved] = await reader.select().from(wikiPageDocs).where(eq(wikiPageDocs.pageId, row.id));
      if (!saved?.dirty || saved.editors.length === 0) return null;
      const persistedSteps = await readProvenanceSidecar(
        deps.blobs,
        wikiProvDraftKey(row.workspaceId, row.id),
        saved.parentVersion,
      );
      if (persistedSteps && persistedSteps.length > 0) {
        return { parentVersion: saved.parentVersion, steps: persistedSteps };
      }
      const lastEditor = saved.editors.at(-1);
      if (!lastEditor) return null;
      const baseBody =
        saved.parentVersion === row.version
          ? row.body
          : ((
              await reader
                .select({ body: pageRevisions.body })
                .from(pageRevisions)
                .where(and(eq(pageRevisions.pageId, row.id), eq(pageRevisions.version, saved.parentVersion)))
            )[0]?.body ?? row.body);
      const doc = new Y.Doc();
      try {
        const offline: Session = {
          pageId: row.id,
          workspaceId: row.workspaceId,
          parentVersion: saved.parentVersion,
          baseBody,
          dirty: true,
          edits: 0,
          editors: saved.editors,
          editedAt: saved.editedAt,
          liveSteps: [],
          conflictVersion: null,
          closed: false,
        };
        Y.applyUpdate(doc, await loadableState(offline, unb64(saved.state)));
        const body = await textOf(offline, doc);
        return {
          parentVersion: saved.parentVersion,
          steps: [{ body, author: lastEditor, at: (saved.editedAt ?? saved.updatedAt).toISOString() }],
        };
      } catch {
        return null;
      } finally {
        doc.destroy();
      }
    },
    loaded() {
      return hocuspocus.documents.size;
    },
    async close() {
      if (stopped) return;
      // No new right read starts; the ones in flight, the draft saves and the publishes are waited for (the
      // database closes right after), the sessions saving their drafts on the way out.
      closing = true;
      hocuspocus.closeConnections();
      for (const p of peers) p.close(CLOSE.revoked);
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
      // The warning is its own timer: the wait below can be held by an operation that never ends.
      const slow = setTimeout(
        () =>
          log.error("wiki.close_slow", {
            documents: hocuspocus.documents.size,
            queues: queues.size,
            reads: reading.size,
          }),
        CLOSE_MS,
      );
      try {
        while (hocuspocus.documents.size || hocuspocus.loadingDocuments.size || queues.size || reading.size) {
          await Promise.allSettled([...queues.values(), ...reading, ...hocuspocus.loadingDocuments.values()]);
          await Bun.sleep(10);
        }
      } finally {
        clearTimeout(slow);
      }
      // From here nothing touches the database: a late job is dropped.
      stopped = true;
    },
  };

  /** Close code for an outdated or legacy-unversioned client, or `null` when compatible. */
  const schemaClose = (version: number | null): readonly [number, string] | null =>
    version === null
      ? CLOSE.legacySchema
      : version < WIKI_EDITOR_SCHEMA_VERSION
        ? CLOSE.outdatedSchema
        : null;

  /** The person's open sockets, all pages. */
  const socketsOf = (userId: string) =>
    [...peers].filter((p) => !p.closed && p.data.userId === userId).length;

  const socket = {
    open(ws: Bun.ServerWebSocket<CollabSocketData>) {
      if (closing) return ws.close(...CLOSE.revoked);
      const schemaReject = schemaClose(ws.data.schemaVersion);
      if (schemaReject) return ws.close(...schemaReject);
      // Upgrades checked at the same time can all pass the cap at the upgrade; the extra ones close here.
      if (socketsOf(ws.data.userId) >= LIVE_LIMITS.connectionsPerPerson) return ws.close(...CLOSE.tooMany);
      const peer = new Peer(ws.data, ws, { verdict, deliver });
      ws.data.peer = peer;
      peers.add(peer);
      const { workspaceId, userId, name } = ws.data;
      ws.data.conn = hocuspocus.handleConnection(peer.socket as never, ws.data.req, {
        workspaceId,
        userId,
        name,
        peer,
      });
    },
    message(ws: Bun.ServerWebSocket<CollabSocketData>, raw: string | Buffer) {
      const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw);
      ws.data.peer?.receive(bytes);
    },
    close(ws: Bun.ServerWebSocket<CollabSocketData>, code: number, reason: string) {
      const peer = ws.data.peer;
      if (peer) {
        peer.ended();
        peers.delete(peer);
      }
      ws.data.conn?.handleClose({ code, reason });
    },
  };

  const upgrade = async (req: Request, origins: string[]) => {
    if (closing) return { ok: false as const, response: new Response("Server is stopping", { status: 503 }) };
    const checked = await track(() => checkCollabUpgrade(getDeps(), req, origins, () => closing))();
    if (checked.ok && socketsOf(checked.data.userId) >= LIVE_LIMITS.connectionsPerPerson)
      return {
        ok: false as const,
        response: Response.json(errorBody("wiki.too_many_connections", "Too many open wiki connections"), {
          status: 429,
        }),
      };
    return checked;
  };
  return { live, socket, upgrade };
}

function isBackslashEscaped(text: string, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) slashes++;
  return (slashes & 1) === 1;
}

const isWs = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
type LineSlice = { start: number; end: number; raw: string; key: string; crossCode: boolean };
type TokenOccurrence = [key: string, a: number, aEsc: boolean, b: number, bEsc: boolean];

/** Returns disjoint, sorted code ranges so a single monotonic cursor handles nested ranges cleanly. */
function mergedCodeRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of codeRanges(text)) {
    if (a >= b) continue;
    const prev = out[out.length - 1];
    if (prev && a <= prev[1]) {
      if (b > prev[1]) prev[1] = b;
    } else out.push([a, b]);
  }
  return out;
}

function dropChars(text: string, start: number, end: number, drops: number[]): string {
  if (drops.length === 0) return text.slice(start, end);
  if (drops.length > 1) drops.sort((a, b) => a - b);
  const out: string[] = [];
  let p = start;
  for (const at of drops) {
    if (at >= p) {
      out.push(text.slice(p, at));
      p = at + 1;
    }
  }
  return out.concat(text.slice(p, end)).join("");
}

/** Scans `text[start..end)` strictly outside `ranges` (monotonic `cur`) for `@(vanr:...)` and non-triple `==`. */
function scanLineV2Tokens(
  text: string,
  start: number,
  end: number,
  ranges: readonly [number, number][],
  cur: { idx: number },
  onTok: (raw: string | null, pos: number, esc: boolean) => void,
): void {
  for (let i = start; i < end; ) {
    while (cur.idx < ranges.length && (ranges[cur.idx]?.[1] ?? 0) <= i) cur.idx++;
    const r = ranges[cur.idx];
    if (r && i >= r[0] && i < r[1]) {
      i = r[1] < end ? r[1] : end;
      continue;
    }
    const ch = text.charCodeAt(i);
    if (ch === 64 && text.startsWith("@(vanr:", i)) {
      const m = matchWikiMentionAt(text, i);
      if (m && m.end <= end) {
        onTok(m.raw, i, i > start && isBackslashEscaped(text, i));
        i = m.end;
        continue;
      }
    } else if (ch === 61 && i + 1 < end && text.charCodeAt(i + 1) === 61) {
      const prevEq = i > start && text.charCodeAt(i - 1) === 61 && !isBackslashEscaped(text, i - 1);
      if (prevEq || (i + 2 < end && text.charCodeAt(i + 2) === 61)) {
        while (i < end && text.charCodeAt(i) === 61) i++;
        continue;
      }
      onTok(null, i, i > start && isBackslashEscaped(text, i));
      i += 2;
      continue;
    }
    i++;
  }
}

/**
 * Splits non-blank lines excluding any line fully covered by `ranges` (fenced code blocks, multi-line
 * code spans/comments, full-line code spans), normalizing `\==` / `\@(vanr:...)` strictly outside code.
 */
function splitNonCodeLines(text: string, ranges: readonly [number, number][]): LineSlice[] {
  const lines: LineSlice[] = [];
  const cur = { idx: 0 };
  for (let pos = 0; pos <= text.length; ) {
    const nl = text.indexOf("\n", pos);
    const rawEnd = nl < 0 ? text.length : nl;
    const end = rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const raw = text.slice(pos, end);
    if (raw.trim()) {
      while (cur.idx < ranges.length && (ranges[cur.idx]?.[1] ?? 0) <= pos) cur.idx++;
      const startRange = ranges[cur.idx];
      if (!startRange || startRange[0] > pos || startRange[1] < end) {
        let crossCode = Boolean(startRange && startRange[0] < pos && startRange[1] > pos);
        const drops: number[] = [];
        scanLineV2Tokens(text, pos, end, ranges, cur, (_raw, at, esc) => {
          if (esc) drops.push(at - 1);
        });
        const endRange = ranges[cur.idx];
        if (endRange && endRange[0] < end && endRange[1] > end) crossCode = true;
        lines.push({
          start: pos,
          end,
          raw,
          key: drops.length ? dropChars(text, pos, end, drops) : raw,
          crossCode,
        });
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return lines;
}

/** Visits mentions and paired `==...==` spans outside `ranges` on one line using a monotonic cursor. */
function scanLinePairs(
  text: string,
  line: LineSlice,
  ranges: readonly [number, number][],
  cur: { idx: number },
  onPair: (key: string, a: number, aEsc: boolean, b: number, bEsc: boolean) => void,
): void {
  let open = -1;
  let openEsc = false;
  const innerSlashes: number[] = [];
  scanLineV2Tokens(text, line.start, line.end, ranges, cur, (raw, pos, esc) => {
    if (raw !== null) {
      if (open >= 0 && esc) innerSlashes.push(pos - 1);
      onPair(raw, pos, esc, -1, false);
      return;
    }
    const prev = esc ? pos - 2 : pos - 1;
    if (open >= 0 && prev > open + 1 && !isWs(text.charCodeAt(prev))) {
      const closeStart = esc ? pos - 1 : pos;
      const inner = innerSlashes.length
        ? dropChars(text, open + 2, closeStart, innerSlashes)
        : text.slice(open + 2, closeStart);
      onPair(`==${inner}==`, open, openEsc, pos, esc);
      open = -1;
      innerSlashes.length = 0;
    } else if (pos + 2 < line.end && !isWs(text.charCodeAt(pos + 2))) {
      open = pos;
      openEsc = esc;
      innerSlashes.length = 0;
    }
  });
}

/**
 * Restores v2 syntax (`@(vanr:<kind>:<id>)` and `==...==`) that v2's serializer escaped solely
 * because a legacy v1 draft stored those tokens as plain text. Never touches anything inside
 * `codeRanges(draftMd)`. Layer 1 aligns intact non-code lines verbatim against `baseBody` (O(N));
 * Layer 2 restores exact unescaped tokens from unconsumed base lines inside edited gaps (O(N)).
 */
export function upgradeLegacyDraftMarkdown(draftMd: string, baseBody: string): string {
  if (!draftMd.includes("\\==") && !draftMd.includes("\\@(vanr:")) return draftMd;
  const baseCode = mergedCodeRanges(baseBody);
  const draftCode = mergedCodeRanges(draftMd);
  const baseLines = splitNonCodeLines(baseBody, baseCode);
  const draftLines = splitNonCodeLines(draftMd, draftCode);
  if (!baseLines.length || !draftLines.length) return draftMd;

  // Layer 1: align intact non-code lines (excluding lines intersecting multi-line code spans).
  const matched: (number | null)[] = new Array(draftLines.length).fill(null);
  let [b0, b1, d0, d1] = [0, baseLines.length, 0, draftLines.length];
  while (
    b0 < b1 &&
    d0 < d1 &&
    !baseLines[b0]?.crossCode &&
    !draftLines[d0]?.crossCode &&
    baseLines[b0]?.key === draftLines[d0]?.key
  ) {
    matched[d0++] = b0++;
  }
  while (
    b0 < b1 &&
    d0 < d1 &&
    !baseLines[b1 - 1]?.crossCode &&
    !draftLines[d1 - 1]?.crossCode &&
    baseLines[b1 - 1]?.key === draftLines[d1 - 1]?.key
  ) {
    matched[--d1] = --b1;
  }
  if (b0 < b1 && d0 < d1) {
    const pool = new Map<string, { list: number[]; pos: number }>();
    for (let i = b0; i < b1; i++) {
      const bl = baseLines[i] as LineSlice;
      if (bl.crossCode) continue;
      const e = pool.get(bl.key);
      if (e) e.list.push(i);
      else pool.set(bl.key, { list: [i], pos: 0 });
    }
    let last = b0 - 1;
    for (let j = d0; j < d1; j++) {
      const dl = draftLines[j] as LineSlice;
      if (dl.crossCode) continue;
      const e = pool.get(dl.key);
      if (!e) continue;
      while (e.pos < e.list.length && (e.list[e.pos] as number) <= last) e.pos++;
      if (e.pos < e.list.length) matched[j] = e.list[e.pos++] as number;
      if (matched[j] != null) last = matched[j] as number;
    }
  }

  // Layer 2: for edited non-code lines in each gap, restore tokens unescaped in unconsumed base lines.
  const patched = new Map<number, string>();
  const baseCur = { idx: 0 };
  const draftCur = { idx: 0 };
  const restoreGap = (gb0: number, gb1: number, gd0: number, gd1: number) => {
    if (gb0 >= gb1 || gd0 >= gd1) return;
    const draftToks: { j: number; items: TokenOccurrence[] }[] = [];
    const wanted = new Set<string>();
    for (let j = gd0; j < gd1; j++) {
      const items: TokenOccurrence[] = [];
      scanLinePairs(draftMd, draftLines[j] as LineSlice, draftCode, draftCur, (k, a, ae, b, be) => {
        items.push([k, a, ae, b, be]);
        if (ae || be) wanted.add(k);
      });
      if (items.length) draftToks.push({ j, items });
    }
    if (wanted.size === 0) return;
    const baseEscaped = new Map<string, boolean[]>();
    for (let i = gb0; i < gb1; i++) {
      scanLinePairs(baseBody, baseLines[i] as LineSlice, baseCode, baseCur, (k, _a, ae, _b, be) => {
        if (!wanted.has(k)) return;
        const q = baseEscaped.get(k);
        if (q) q.push(ae || be);
        else baseEscaped.set(k, [ae || be]);
      });
    }
    if (baseEscaped.size === 0) return;
    const seen = new Map<string, number>();
    for (const { j, items } of draftToks) {
      const drops: number[] = [];
      for (const [k, a, ae, b, be] of items) {
        const q = baseEscaped.get(k);
        if (!q) continue;
        const idx = seen.get(k) ?? 0;
        seen.set(k, idx + 1);
        if (q[idx] === false) {
          if (ae) drops.push(a - 1);
          if (be) drops.push(b - 1);
        }
      }
      if (drops.length) {
        const dl = draftLines[j] as LineSlice;
        patched.set(j, dropChars(draftMd, dl.start, dl.end, drops));
      }
    }
  };
  let [prevB, prevD] = [0, 0];
  for (let j = 0; j < draftLines.length; j++) {
    const bi = matched[j];
    if (bi == null) continue;
    restoreGap(prevB, bi, prevD, j);
    prevB = bi + 1;
    prevD = j + 1;
  }
  restoreGap(prevB, baseLines.length, prevD, draftLines.length);

  const parts: string[] = [];
  let pos = 0;
  for (let j = 0; j < draftLines.length; j++) {
    const dl = draftLines[j] as LineSlice;
    const bi = matched[j];
    const next = bi != null ? (baseLines[bi] as LineSlice).raw : patched.get(j);
    if (next === undefined || next === dl.raw) continue;
    parts.push(draftMd.slice(pos, dl.start), next);
    pos = dl.end;
  }
  return parts.length ? parts.concat(draftMd.slice(pos)).join("") : draftMd;
}
