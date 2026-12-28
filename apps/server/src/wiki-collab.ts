// Live wiki CRDT sessions (Hocuspocus/Yjs): rechecks auth/locks per batch and in save tx; rejects updates exceeding MAX_BODY.

import type { Document } from "@hocuspocus/server";
import { Hocuspocus } from "@hocuspocus/server";
import type { ActorRef } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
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
  governedText,
  hasActiveOfficial,
  MAX_BODY,
  mayWriteText,
  pageBySlug,
  pageLock,
  pinnedOfficialMeta,
  readProvenanceSidecar,
  requirePageGovernor,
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
export const MAX_UPDATE = 2 * 1024 * 1024;
export const MAX_FRAME = MAX_UPDATE + 64 * 1024;
const AGENT_PRESENCE_MS = 10_000;
const AGENT_COLOR = "#2f6fed";
/** Auth cache TTL; route changes invalidate immediately, session expiry checks clock per message. */
export const RIGHT_TTL_MS = 5_000;
export const LIVE_LIMITS = {
  pendingUpdates: 256,
  stateBytes: 8 * 1024 * 1024,
  inBytes: 4 * MAX_UPDATE,
  inMessages: 512,
  connectionsPerPage: 8,
  connectionsPerPerson: 32,
};
export const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const ACK_MS = 30_000;
export const CLOSE_MS = 10_000;

const CLOSE = {
  sessionEnded: [4401, "session-ended"],
  revoked: [4403, "access-revoked"],
  readOnly: [4409, "reconnect-read-only"],
  malformed: [4400, "malformed-message"],
  // 4412/4413 signal client divergence so it drops local state and reloads.
  tooLarge: [4413, "content-too-large"],
  outOfSync: [4412, "out-of-sync"],
  // Legacy v1 tabs omit schemaVersion and stop retrying only on 4403; newer clients use 4414.
  legacySchema: [4403, "outdated-schema"],
  outdatedSchema: [4414, "outdated-schema"],
  tooMany: [4429, "too-many-messages"],
} as const satisfies Record<string, readonly [number, string]>;

export interface WikiLive {
  pageSaved(row: WikiRow): void;
  pageClosed(row: Pick<WikiRow, "workspaceId" | "slug">): void;
  annotationsChanged(
    row: Pick<WikiRow, "workspaceId" | "slug">,
    detail: { action: string; annotationId?: string },
  ): void;
  recheckPage(row: Pick<WikiRow, "workspaceId" | "slug">): Promise<void>;
  recheckUser(workspaceId: string, userId: string): Promise<void>;
  sessionEnded(sessionId: string): void;
  publish(row: WikiRow, by: Author, opts?: { force?: boolean; canBypassLock?: boolean }): Promise<WikiRow>;
  discard(row: WikiRow, by: ActorRef, canBypassLock: boolean): Promise<void>;
  settled(): Promise<void>;
  liveProvenance(
    row: Pick<WikiRow, "id" | "workspaceId" | "slug" | "version" | "body">,
    db?: Db,
  ): Promise<{ parentVersion: number; steps: LiveProvenanceStep[] } | null>;
  /** Runs `fn` through page queue, rejecting dirty drafts and reconciling into live doc. */
  runOnClean(row: Pick<WikiRow, "id" | "workspaceId" | "slug">, fn: () => Promise<WikiRow>): Promise<WikiRow>;
  loaded(): number;
  close(): Promise<void>;
}

export interface CollabSocketData {
  kind: "wiki";
  workspaceId: string;
  userId: string;
  name: string;
  sessionId: string;
  sessionExpiresAt: number;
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
  baseBody: string;
  dirty: boolean;
  edits: number;
  editors: ActorRef[];
  editedAt: Date | null;
  liveSteps: TrackedProvenanceStep[];
  conflictVersion: number | null;
  legacyOverflow?: boolean;
  closed: boolean;
  idle?: ReturnType<typeof setTimeout>;
  agentPresence?: ReturnType<typeof setTimeout>;
}

class DraftRejected extends Error {
  constructor(readonly reason: "gone" | "too_large") {
    super(`draft rejected: ${reason}`);
  }
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

function liveContent(type: { _start: Y.Item | null; _map: Map<string, Y.Item> }): boolean {
  for (let item = type._start; item; item = item.right) if (!item.deleted) return true;
  for (const item of type._map.values()) if (!item.deleted) return true;
  return false;
}
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

const MSG_SYNC = 0;
const MSG_SYNC_REPLY = 4;
const MSG_CLOSE = 7;
const MSG_SYNC_STATUS = 8;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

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
  update: Uint8Array | null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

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

function colorFor(id: string): string {
  const palette = ["#862e9c", "#c2255c", "#5f3dc4", "#0b7285", "#a61e4d", "#6b4f3a", "#495057"];
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length] as string;
}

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

export class Peer {
  readonly docs = new Map<string, { slug: string; readOnly: boolean }>();
  private readonly out: Uint8Array[] = [];
  private readonly in: Uint8Array[] = [];
  private inBytes = 0;
  private inCount = 0;
  private pumping = false;
  closed = false;
  rightReadAt: number | null = null;
  rightGeneration = 0;
  readonly acks = new Map<string, () => void>();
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
    // Clear auth and pending acks when server closes a document connection.
    if (head?.type === MSG_CLOSE) {
      this.docs.delete(head.documentName);
      this.acks.get(head.rawKey)?.();
    }
    this.out.push(bytes);
    void this.pump();
  }

  receive(bytes: Uint8Array) {
    if (this.closed) return;
    // Close fast senders before incoming buffer exceeds LIVE_LIMITS.
    if (this.inCount + 1 > LIVE_LIMITS.inMessages || this.inBytes + bytes.byteLength > LIVE_LIMITS.inBytes)
      return this.close(CLOSE.tooMany);
    this.inCount++;
    this.inBytes += bytes.byteLength;
    this.in.push(bytes);
    void this.pump();
  }

  sendNow(bytes: Uint8Array) {
    if (!this.closed) this.ws.send(bytes);
  }

  close([code, reason]: readonly [number, string]) {
    if (this.closed) return;
    this.ended();
    this.ws.close(code, reason);
  }

  ended() {
    this.closed = true;
    this.out.length = 0;
    this.in.length = 0;
    this.inBytes = 0;
    this.inCount = 0;
    for (const release of [...this.acks.values()]) release();
    this.acks.clear();
  }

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
  const depth = new Map<string, number>();
  const peers = new Set<Peer>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  const loading = new Map<string, Set<(s: Session | null) => void>>();
  let stopped = false;
  let md: WikiMarkdown | null = null;
  const markdown = async () => {
    md ??= await wikiMarkdown();
    return md;
  };

  /** Per-page serial queue; updates wait behind held save/publish/discard transactions. */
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

  function later(ms: number, job: () => void) {
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      job();
    }, ms);
    retryTimers.add(timer);
  }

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
    // Treat pages restricted away from this user as deleted for this connection.
    const pages = await db
      .select({
        id: knowledgePages.id,
        version: knowledgePages.version,
        workspaceId: knowledgePages.workspaceId,
        slug: knowledgePages.slug,
        locked: knowledgePages.locked,
        docKind: knowledgePages.docKind,
        docStatus: knowledgePages.docStatus,
        officialVersion: knowledgePages.officialVersion,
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

  /** Preserves legacy v1 bytes when v2 delimiter escaping alone pushes a dirty draft over MAX_BODY. */
  async function persistDraft(s: Session, doc: Y.Doc) {
    if (s.legacyOverflow) {
      if ((await textOf(s, doc)).length > MAX_BODY) return;
      s.legacyOverflow = false;
    }
    await persist(s, doc);
  }

  /** Trims foreign types/oversized history and upgrades legacy v1 states once on load. */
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
          const targetMd =
            legacyV1 && !s.dirty ? s.baseBody : m.serializePreserving(m.fromYDoc(doc), s.baseBody);
          if (legacyV1 && s.dirty && targetMd.length > MAX_BODY) s.legacyOverflow = true;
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
        const targetMd = !s.dirty ? s.baseBody : m.serializePreserving(m.fromYDoc(doc), s.baseBody);
        if (s.dirty && targetMd.length > MAX_BODY) s.legacyOverflow = true;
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

  async function reconcile(s: Session, doc: Y.Doc, row: WikiRow): Promise<number | null> {
    if (row.version <= s.parentVersion) return null;
    const m = await markdown();
    const before = m.fromYDoc(doc);
    const current = m.serializePreserving(before, s.baseBody);
    let target = row.body;
    if (s.dirty && current !== s.baseBody) {
      let allowDirtyMerge = true;
      const db = getDeps().db;
      const pinned = hasActiveOfficial(row) ? await pinnedOfficialMeta(db, row) : null;
      if (governedText(row, pinned)) {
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
    s.legacyOverflow = false;
    if (!s.dirty) {
      s.editors = [];
      s.liveSteps = [];
    } else {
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

  /** Re-checks page lock and publisher role inside `savePage`'s transaction. */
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
      // Mark clean only after save tx commits.
      const clean = {
        dirty: false,
        editors: [],
        liveSteps: [] as TrackedProvenanceStep[],
        parentVersion: page.version,
        baseBody: page.body,
        conflictVersion: null,
        legacyOverflow: false,
      };
      await persist({ ...s, ...clean }, doc, async (tx, locked) => {
        if (locked.locked && !(opts.canBypassLock && (await bypassesLock(tx, locked.workspaceId, by))))
          throw new HttpError(403, "wiki.page_locked", "This page is locked");
        const pinned = hasActiveOfficial(locked) ? await pinnedOfficialMeta(tx, locked) : null;
        if (governedText(locked, pinned)) await requirePageGovernor(tx, locked, by, pinned);
      });
      // Keep dirty if edits arrived while saving.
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
    // Leave dirty if edits arrived during publish.
    s.dirty = s.edits !== seen;
    if (!s.dirty) {
      s.editors = [];
      s.liveSteps = [];
    } else {
      s.liveSteps = s.liveSteps.filter((st) => st.editSeq > seen);
    }
    s.conflictVersion = null;
    s.legacyOverflow = false;
    await persist(s, doc);
    broadcast(name, { type: "published", version: saved.version });
    return saved;
  }

  async function autoPublish(name: string, s: Session, doc: Y.Doc, note: string, attempt = 0) {
    if (!s.dirty || s.closed || s.conflictVersion !== null) return;
    const author = s.editors.at(-1);
    if (!author) return;
    const others = s.editors.length - 1;
    try {
      await publishSession(name, s, doc, author, others > 0 ? `${note} +${others}` : note, {
        canBypassLock: true,
        automatic: true,
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === "wiki.busy") return retryPublish(name, s, note, attempt);
      log.warn("wiki.autopublish_skipped", { err, pageId: s.pageId });
    }
  }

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
        withDocument(
          { id: s.pageId, workspaceId: s.workspaceId, slug },
          (live, doc) => autoPublish(name, live, doc, note, attempt + 1),
          { persist: false },
        ),
      ).catch((err) => log.warn("wiki.autopublish_skipped", { err, pageId: s.pageId }));
    });
  }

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
        if (open && !s.closed) await persistDraft(s, open);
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
      const page = await pageBySlug(deps.db, { workspaceId, userId: context.userId }, slug).catch(() => null);
      if (closing || !page) throw new Error("not_found");
      if (
        (page.locked && !can(m.role, "configure")) ||
        !(await mayWriteText(deps.db, page, context.userId, m.role))
      )
        connectionConfig.readOnly = true;
      const open = [...peers].filter(
        (o) =>
          o !== context.peer && !o.closed && o.data.userId === context.userId && o.docs.has(documentName),
      ).length;
      if (open >= LIVE_LIMITS.connectionsPerPage) {
        context.peer.close(CLOSE.tooMany);
        throw new Error("too_many_connections");
      }
      context.peer.docs.set(documentName, { slug, readOnly: connectionConfig.readOnly });
      // Bump rightGeneration so cached/in-flight reads from before registration are invalidated.
      context.peer.rightGeneration++;
      context.peer.rightReadAt = null;
    }),
    onLoadDocument: track(async ({ document, documentName }) => {
      const [, workspaceId = "", slug = ""] = documentName.split("/");
      const deps = getDeps();
      const initial = await pageBySlug(deps.db, { workspaceId, system: true }, slug);
      if (closing) throw new Error("wiki live session stopped");
      return serial(initial.id, async () => {
        if (closing) throw new Error("wiki live session stopped");
        const [page] = await deps.db
          .select()
          .from(knowledgePages)
          .where(and(eq(knowledgePages.id, initial.id), eq(knowledgePages.workspaceId, workspaceId)));
        if (!page || page.deletedAt) throw notFound("Page not found");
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
          // Seed first session from markdown and persist so reconnects share common history.
          const m = await markdown();
          Y.applyUpdate(document, Y.encodeStateAsUpdate(m.toYDoc(page.body)));
        }
        await persistDraft(s, document);
        sessions.set(documentName, s);
        for (const done of [...(loading.get(documentName) ?? [])]) done(s);
        loading.delete(documentName);
        return document;
      });
    }),
    async beforeHandleAwareness({ states, context, connection }) {
      // Server overwrites client-declared presence identity.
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
      await serial(s.pageId, () => persistDraft(s, document)).catch((err) => {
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
      await serial(s.pageId, () => autoPublish(documentName, s, document, "session")).catch((err) =>
        log.warn("wiki.session_publish_failed", { err, pageId: s.pageId }),
      );
    },
    async afterUnloadDocument({ documentName }) {
      sessions.delete(documentName);
    },
  });

  async function deliver(p: Peer, bytes: Uint8Array) {
    const conn = p.data.conn;
    if (!conn) return;
    if (bytes.byteLength > MAX_UPDATE) return p.close(CLOSE.tooLarge);
    if (bytes.length === 1) return conn.handleMessage(bytes);
    const head = parseHead(bytes);
    if (!head) return p.close(CLOSE.malformed);
    // Reject Hocuspocus multiplexed keys (`name\0...`) that would stall the page queue.
    if (head.rawKey !== head.documentName) return p.close(CLOSE.malformed);
    const doc = p.docs.get(head.documentName);
    if (!head.update) return conn.handleMessage(bytes);
    // Drop updates for unauthenticated documents before Hocuspocus queues them.
    if (!doc) return;
    if (doc.readOnly) return conn.handleMessage(bytes);
    const update = head.update;
    const loaded = await whenLoaded(head.documentName);
    if (!loaded) return p.close(CLOSE.revoked);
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
      // Close after negative SyncStatus so subsequent dependent updates are never acknowledged.
      if (size === "too_large" || (size > MAX_BODY && !s.legacyOverflow)) {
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
      // Reject updates leaving pendingStructs/pendingDs (missing dependencies).
      if (!pendingBefore && hasPending(document)) {
        p.sendNow(syncStatus(head.rawKey, false));
        p.close(CLOSE.outOfSync);
      } else if (s.legacyOverflow && size <= MAX_BODY) {
        s.legacyOverflow = false;
      }
    }).catch((err) => {
      if (!stopped) throw err;
    });
  }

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

  const foreignContent = (doc: Y.Doc) =>
    [...doc.share].some(([key, type]) => {
      if (key === YFRAGMENT) return false;
      if (key === YMETA) return !validMeta(type);
      return liveContent(type);
    });

  const hasPending = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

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

  async function sizeAfter(
    s: Session,
    document: Y.Doc,
    update: Uint8Array,
  ): Promise<number | "out_of_sync" | "too_large" | null> {
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, Y.encodeStateAsUpdate(document));
      let metaTouched = false;
      let docChanged = false;
      probe.on("afterTransaction", (tr: Y.Transaction) => {
        if (tr.changed.size > 0) docChanged = true;
        const meta = probe.share.get(YMETA);
        if (meta && tr.changed.has(meta)) metaTouched = true;
      });
      Y.applyUpdate(probe, update);
      if (metaTouched) return "too_large";
      // Reject new items under deleted parents (they disappear silently without becoming pending).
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
      if (text.includes("\0")) return null;
      if (text.length > MAX_BODY) {
        if (!s.legacyOverflow) return "too_large";
        const prevLen = (await textOf(s, document)).length;
        if (prevLen <= MAX_BODY) return "too_large";
        const isNoOpSync = !docChanged && decoded.structs.length === 0;
        if (!isNoOpSync && text.length >= prevLen) return "too_large";
      }
      return text.length;
    } catch (err) {
      return err instanceof HttpError && err.code === "wiki.too_many_links" ? "too_large" : null;
    } finally {
      probe.destroy();
    }
  }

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
        await persistDraft(s, loaded).catch((err) => {
          if (err instanceof DraftRejected) abandon(name, s, err);
          throw err;
        });
      return result;
    }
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
      if (save) await persistDraft(offline, doc);
      return result;
    } finally {
      doc.destroy();
    }
  }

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
          id: knowledgePages.id,
          version: knowledgePages.version,
          workspaceId: knowledgePages.workspaceId,
          locked: knowledgePages.locked,
          docKind: knowledgePages.docKind,
          docStatus: knowledgePages.docStatus,
          officialVersion: knowledgePages.officialVersion,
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
            // Commit reset under lock/role check before mutating shared live document.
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
                legacyOverflow: false,
              };
              await persist(reset, copy, async (tx, page) => {
                await requireWriter(tx, page.workspaceId, by);
                await requireReader(tx, page, by);
                if (page.locked && !(canBypassLock && (await bypassesLock(tx, page.workspaceId, by))))
                  throw new HttpError(403, "wiki.page_locked", "This page is locked");
                const pinned = hasActiveOfficial(page) ? await pinnedOfficialMeta(tx, page) : null;
                if (governedText(page, pinned)) await requirePageGovernor(tx, page, by, pinned);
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
    async runOnClean(row, fn) {
      return serial(row.id, async () => {
        const name = docName(row.workspaceId, row.slug);
        const s = sessions.get(name);
        if (s && !s.closed && s.dirty) {
          throw new HttpError(
            409,
            "wiki.dirty_draft",
            "Cannot apply a template while the page has unsaved live edits",
          );
        }
        const saved = await fn();
        await withDocument(saved, async (session, doc) => {
          await reconcile(session, doc, saved);
          const savedName = docName(saved.workspaceId, saved.slug);
          if (session.conflictVersion !== null)
            broadcast(savedName, { type: "conflict", version: session.conflictVersion });
          else broadcast(savedName, { type: "published", version: saved.version });
        }).catch((err) => log.error("wiki.live_save_failed", { err, pageId: saved.id }));
        return saved;
      });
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
      // Block new reads and wait for in-flight saves/publishes before DB closes.
      closing = true;
      hocuspocus.closeConnections();
      for (const p of peers) p.close(CLOSE.revoked);
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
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
      stopped = true;
    },
  };

  const schemaClose = (version: number | null): readonly [number, string] | null =>
    version === null
      ? CLOSE.legacySchema
      : version < WIKI_EDITOR_SCHEMA_VERSION
        ? CLOSE.outdatedSchema
        : null;

  const socketsOf = (userId: string) =>
    [...peers].filter((p) => !p.closed && p.data.userId === userId).length;

  const socket = {
    open(ws: Bun.ServerWebSocket<CollabSocketData>) {
      if (closing) return ws.close(...CLOSE.revoked);
      const schemaReject = schemaClose(ws.data.schemaVersion);
      if (schemaReject) return ws.close(...schemaReject);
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
