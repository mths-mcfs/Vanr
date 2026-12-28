// Live browser view relay: 1 fps viewers, 15 fps active controller, with rate limiting and slow-watcher frame skipping.

import { encodeLiveFrame, type Role, type RunnerAccess } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { RUNNER_TOOLS, type RunnerFrame } from "@vanr/engine/runner-protocol";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import type { BrowserSocket } from "../realtime/hub";
import { canTalkTo } from "../runtime/route";
import { openIntervention, policyFor } from "./browser-guard";
import { withPlanOwner } from "./plans";
import { expireRunnerRequests, interventionSession, revalidateInterventions } from "./requests";
import { canUseRunner, personMayUseRunner } from "./runners";
import { inScope } from "./sector-scope";

const { agents, browserInterventions, runners } = schema;
const WATCH_FPS = 1;
const CONTROL_FPS = 15;
const UNWATCH_GRACE_MS = 1500;
const INPUT_RATE = 30;
const WATCHER_BACKLOG = 1024 * 1024;
const CATCH_UP_MS = 250;
let lastView = Date.now();

type LiveDialog = NonNullable<Extract<RunnerFrame, { type: "live_view.dialog" }>["dialog"]>;

interface Bucket {
  tokens: number;
  at: number;
}

const bucket = (burst: number, at: number): Bucket => ({ tokens: burst, at });

function take(b: Bucket, now: number, rate: number, burst: number): boolean {
  b.tokens = Math.min(burst, b.tokens + (Math.max(0, now - b.at) / 1000) * rate);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

const frameBurst = (fps: number) => fps + 1;

interface Stream {
  view: number;
  runnerId: string;
  workspaceId: string;
  watchers: Set<BrowserSocket>;
  fps: number | null;
  seq: number;
  stopTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The last frame sent. The screencast only sends a frame when the page changes: who starts watching a page
   * that stands still gets this one, or they would have no image.
   */
  lastFrame: Uint8Array | null;
  behind: Set<BrowserSocket>;
  catchUp: ReturnType<typeof setTimeout> | null;
  dialog: LiveDialog | null;
  frames: Bucket;
  /**
   * The newest frame dropped by the rate, sent once the rate allows: the page may stand still after it, and the
   * watchers would keep an older image.
   */
  held: LiveFrame | null;
  heldTimer: ReturnType<typeof setTimeout> | null;
  inputs: WeakMap<BrowserSocket, Bucket>;
}

const streams = new Map<string, Stream>();

const send = (ws: BrowserSocket, frame: Record<string, unknown>) => {
  try {
    ws.send(
      JSON.stringify(String(frame.type).startsWith("live_view.") ? { type: "event", event: frame } : frame),
    );
  } catch {}
};

function sendFrame(s: Stream, ws: BrowserSocket, frame: Uint8Array) {
  if (ws.getBufferedAmount() > WATCHER_BACKLOG) {
    s.behind.add(ws);
    if (!s.catchUp) s.catchUp = setTimeout(() => catchUp(s), CATCH_UP_MS);
    return;
  }
  s.behind.delete(ws);
  try {
    ws.sendBinary(frame);
  } catch {}
}

function catchUp(s: Stream) {
  s.catchUp = null;
  const frame = s.lastFrame;
  for (const ws of [...s.behind]) {
    if (!s.watchers.has(ws) || !frame) s.behind.delete(ws);
    else sendFrame(s, ws, frame);
  }
}

function clearCatchUp(s: Stream) {
  if (s.catchUp) clearTimeout(s.catchUp);
  s.catchUp = null;
  s.behind.clear();
}

async function controllerOf(db: Db, agentId: string, now: Date): Promise<string | null> {
  const h = await openIntervention(db, agentId, null, now);
  return h?.status === "active" ? h.controllingUserId : null;
}

async function status(deps: AppDeps, agentId: string) {
  const h = await openIntervention(deps.db, agentId, null, deps.now());
  return {
    type: "live_view.status",
    agentId,
    mode: h?.status === "active" ? "control" : "watch",
    controllingUserId: h?.status === "active" ? h.controllingUserId : null,
    intervention: h ? { id: h.id, status: h.status } : null,
  };
}

export async function liveViewSubscribe(deps: AppDeps, ws: BrowserSocket, agentId: string) {
  const [agent] = await deps.db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, ws.data.workspaceId)));
  if (!agent || !canTalkTo(await withPlanOwner(deps.db, agent), ws.data.userId))
    return send(ws, { type: "live_view.unavailable", agentId, reason: "forbidden" });
  if (!agent.environmentId)
    return send(ws, { type: "live_view.unavailable", agentId, reason: "no_environment" });
  const [runner] = await deps.db.select().from(runners).where(eq(runners.id, agent.environmentId));
  if (!runner || runner.removedAt)
    return send(ws, { type: "live_view.unavailable", agentId, reason: "no_environment" });
  if (!(await personMayUseRunner(deps.db, ws.data, runner)))
    return send(ws, { type: "live_view.unavailable", agentId, reason: "forbidden" });
  if (!deps.runners.isOnline(runner.id))
    return send(ws, { type: "live_view.unavailable", agentId, reason: "offline" });
  if (!runner.browser || !runner.access.tools.browser)
    return send(ws, { type: "live_view.unavailable", agentId, reason: "unavailable" });
  let s = streams.get(agentId);
  // The checks above awaited: a stream opened meanwhile on another runner (the agent moved) isn't the one allowed.
  if (s && s.runnerId !== runner.id)
    return send(ws, { type: "live_view.unavailable", agentId, reason: "no_environment" });
  if (!s) {
    s = {
      view: ++lastView,
      runnerId: runner.id,
      workspaceId: runner.workspaceId,
      watchers: new Set(),
      fps: 0,
      seq: 0,
      stopTimer: null,
      lastFrame: null,
      behind: new Set(),
      catchUp: null,
      dialog: null,
      frames: bucket(frameBurst(WATCH_FPS), deps.now().getTime()),
      held: null,
      heldTimer: null,
      inputs: new WeakMap(),
    };
    streams.set(agentId, s);
  }
  if (s.stopTimer) {
    clearTimeout(s.stopTimer);
    s.stopTimer = null;
  }
  s.watchers.add(ws);
  send(ws, await status(deps, agentId));
  if (s.lastFrame) sendFrame(s, ws, s.lastFrame);
  if (s.dialog) send(ws, waiting(agentId, s.dialog));
  await refreshStream(deps, agentId);
}

export function liveViewUnsubscribe(deps: AppDeps, ws: BrowserSocket, agentId: string) {
  const s = streams.get(agentId);
  if (!s) return;
  s.watchers.delete(ws);
  s.behind.delete(ws);
  if (s.watchers.size > 0 || s.stopTimer) return;
  s.stopTimer = setTimeout(() => {
    if (s.watchers.size > 0) return;
    dropHeld(s);
    clearCatchUp(s);
    streams.delete(agentId);
    stop(deps, agentId, s);
  }, UNWATCH_GRACE_MS);
}

function stop(deps: AppDeps, agentId: string, s: Stream) {
  const opts = { agent: { id: agentId, handle: "" }, timeoutMs: 10_000 };
  void deps.runners.call(s.runnerId, "live_view.stop", { view: s.view }, opts).catch(() => {});
}

export function liveViewDetach(deps: AppDeps, ws: BrowserSocket) {
  for (const [agentId, s] of streams) if (s.watchers.has(ws)) liveViewUnsubscribe(deps, ws, agentId);
}

export async function refreshStream(deps: AppDeps, agentId: string) {
  const s = streams.get(agentId);
  if (!s || s.watchers.size === 0) return;
  const fps = (await controllerOf(deps.db, agentId, deps.now())) ? CONTROL_FPS : WATCH_FPS;
  const st = await status(deps, agentId);
  for (const w of s.watchers) send(w, st);
  if (fps === s.fps) return;
  s.fps = fps;
  s.frames = bucket(frameBurst(fps), deps.now().getTime());
  const [agent] = await deps.db.select({ handle: agents.handle }).from(agents).where(eq(agents.id, agentId));
  try {
    const policy = await policyFor(
      deps,
      { workspaceId: s.workspaceId, agentId, sectorId: null },
      s.runnerId,
      fps === CONTROL_FPS ? "person" : "agent",
    );
    await deps.runners.call(
      s.runnerId,
      "live_view.start",
      { fps, policy, view: s.view },
      { agent: { id: agentId, handle: agent?.handle ?? "" }, timeoutMs: 20_000 },
    );
  } catch (err) {
    if (s.fps === fps) s.fps = 0;
    for (const w of s.watchers) send(w, { type: "live_view.unavailable", agentId, reason: "unavailable" });
    log.warn("live_view.stream_failed", { err, agentId });
  }
}

export async function liveViewInput(
  deps: AppDeps,
  ws: BrowserSocket,
  agentId: string,
  events: Record<string, unknown>[],
  role?: Role,
) {
  let verifiedStream: Stream | null = null;
  const expiredIds = new Set<string>();
  for (const [watchedId, s] of [...streams]) {
    if (!s.watchers.has(ws)) continue;
    if (await recheckStream(deps, watchedId, s, ws, role)) expiredIds.add(watchedId);
    else if (watchedId === agentId && streams.get(agentId) === s && s.watchers.has(ws)) verifiedStream = s;
  }
  const watching =
    verifiedStream !== null && streams.get(agentId) === verifiedStream && verifiedStream.watchers.has(ws);
  if (!watching) expiredIds.add(agentId);
  if (expiredIds.size > 0) {
    for (const id of expiredIds) await expireRunnerRequests(deps, id);
    await revalidateInterventions(deps);
  }
  if (!watching || streams.get(agentId) !== verifiedStream || !verifiedStream.watchers.has(ws)) {
    return send(ws, { type: "error", code: "not_watching", agentId });
  }
  const open = await deps.db
    .select()
    .from(browserInterventions)
    .where(
      and(
        eq(browserInterventions.agentId, agentId),
        inScope(browserInterventions.sectorId, null),
        inArray(browserInterventions.status, ["pending", "active"]),
      ),
    );
  let now = deps.now();
  if (streams.get(agentId) !== verifiedStream || !verifiedStream.watchers.has(ws)) {
    await expireRunnerRequests(deps, agentId);
    await revalidateInterventions(deps);
    return send(ws, { type: "error", code: "not_watching", agentId });
  }
  if (open.some((row) => row.expiresAt.getTime() <= now.getTime())) {
    await expireRunnerRequests(deps, agentId);
    now = deps.now();
    if (streams.get(agentId) !== verifiedStream || !verifiedStream.watchers.has(ws)) {
      return send(ws, { type: "error", code: "not_watching", agentId });
    }
  }
  const active = open.find((row) => row.status === "active" && row.expiresAt.getTime() > now.getTime());
  if (!active) return send(ws, { type: "error", code: "not_in_control", agentId });
  const controlSessionId = interventionSession(deps, active.id);
  if (
    active.runnerId !== verifiedStream.runnerId ||
    !controlSessionId ||
    active.workspaceId !== ws.data.workspaceId ||
    active.controllingUserId !== ws.data.userId ||
    controlSessionId !== ws.data.sessionId
  ) {
    await revalidateInterventions(deps);
    return send(ws, { type: "error", code: "not_in_control", agentId });
  }
  const nowMs = now.getTime();
  let b = verifiedStream.inputs.get(ws);
  if (!b) {
    b = bucket(INPUT_RATE, nowMs);
    verifiedStream.inputs.set(ws, b);
  }
  if (!take(b, nowMs, INPUT_RATE, INPUT_RATE)) {
    return send(ws, { type: "error", code: "rate_limit", agentId });
  }
  // Runner enforces the driver role; input arriving after hand-back is ignored.
  void deps.runners
    .call(
      verifiedStream.runnerId,
      "live_view.input",
      { events: events.slice(0, 100) },
      { agent: { id: agentId, handle: "" }, timeoutMs: 10_000 },
    )
    .catch(() => {});
}

type LiveFrame = { agentId: string; data: string; width: number; height: number; url?: string };

function emitFrame(s: Stream, frame: LiveFrame) {
  s.seq += 1;
  const out = encodeLiveFrame(
    {
      type: "live_view.frame",
      agentId: frame.agentId,
      seq: s.seq,
      metadata: { deviceWidth: frame.width, deviceHeight: frame.height, url: frame.url ?? null },
    },
    Buffer.from(frame.data, "base64"),
  );
  s.lastFrame = out;
  for (const w of s.watchers) sendFrame(s, w, out);
}

function dropHeld(s: Stream) {
  if (s.heldTimer) clearTimeout(s.heldTimer);
  s.heldTimer = null;
  s.held = null;
}

export function onLiveViewFrame(deps: AppDeps, runnerId: string, frame: LiveFrame) {
  const s = streams.get(frame.agentId);
  if (!s || s.runnerId !== runnerId) return;
  const fps = s.fps || WATCH_FPS;
  if (take(s.frames, deps.now().getTime(), fps, frameBurst(fps))) {
    dropHeld(s);
    return emitFrame(s, frame);
  }
  s.held = frame;
  if (s.heldTimer) return;
  const wait = Math.ceil(((1 - s.frames.tokens) / fps) * 1000);
  s.heldTimer = setTimeout(() => {
    s.heldTimer = null;
    const held = s.held;
    if (!held || streams.get(held.agentId) !== s) return;
    onLiveViewFrame(deps, runnerId, held);
  }, wait);
}

const waiting = (agentId: string, dialog: LiveDialog | null) => ({
  type: "live_view.dialog_waiting",
  agentId,
  dialogId: dialog?.id ?? null,
});

export function onLiveViewDialog(
  _deps: AppDeps,
  runnerId: string,
  frame: { agentId: string; dialog: LiveDialog | null },
) {
  const s = streams.get(frame.agentId);
  if (!s || s.runnerId !== runnerId || s.fps === 0) return;
  s.dialog = frame.dialog;
  for (const w of s.watchers) send(w, waiting(frame.agentId, frame.dialog));
}

/**
 * A watcher asks for the dialog's text: it goes to them only if a check of them that started after they asked
 * keeps them, and only if it is still the dialog that waited when they asked (a newer one has its own signal).
 */
export async function liveViewDialog(deps: AppDeps, ws: BrowserSocket, agentId: string) {
  const s = streams.get(agentId);
  if (!s?.watchers.has(ws)) return send(ws, { type: "error", code: "not_watching", agentId });
  const dialog = s.dialog;
  try {
    await recheckStream(deps, agentId, s, ws);
  } catch (err) {
    log.warn("live_view.dialog_check_failed", { err, agentId });
    return send(ws, { type: "live_view.unavailable", agentId, reason: "unavailable" });
  }
  if (streams.get(agentId) === s && s.watchers.has(ws) && s.dialog === dialog)
    send(ws, { type: "live_view.dialog", agentId, dialog });
}

export function onLiveViewStreamEnded(
  _deps: AppDeps,
  runnerId: string,
  frame: { agentId: string; reason: "stopped" | "closed" | "error" },
) {
  const s = streams.get(frame.agentId);
  // The server asks for a stop only after dropping the stream: a `stopped` here answers an older one.
  if (!s || s.runnerId !== runnerId || frame.reason === "stopped") return;
  s.fps = 0;
  s.lastFrame = null;
  dropHeld(s);
  clearCatchUp(s);
  s.dialog = null;
  for (const w of s.watchers)
    send(w, { type: "live_view.ended", agentId: frame.agentId, reason: frame.reason });
}

export function dropAllLiveViews() {
  for (const s of streams.values()) {
    if (s.stopTimer) clearTimeout(s.stopTimer);
    dropHeld(s);
    clearCatchUp(s);
  }
  streams.clear();
}

export function endLiveView(deps: AppDeps, agentId: string) {
  const s = streams.get(agentId);
  if (!s) return;
  if (s.stopTimer) clearTimeout(s.stopTimer);
  dropHeld(s);
  clearCatchUp(s);
  streams.delete(agentId);
  for (const w of s.watchers) send(w, { type: "live_view.ended", agentId, reason: "closed" });
  if (deps.runners.isOnline(s.runnerId)) stop(deps, agentId, s);
}

export function endLiveViewsOf(deps: AppDeps, runnerId: string) {
  for (const [agentId, s] of [...streams]) if (s.runnerId === runnerId) endLiveView(deps, agentId);
}

export function resetLiveViewsOf(runnerId: string) {
  for (const [agentId, s] of streams)
    if (s.runnerId === runnerId) {
      if (s.fps !== 0) s.fps = null;
      s.lastFrame = null;
      dropHeld(s);
      clearCatchUp(s);
      if (s.dialog !== null) {
        s.dialog = null;
        for (const w of s.watchers) send(w, waiting(agentId, null));
      }
    }
}

export async function updateRunnerAccess(deps: AppDeps, runnerId: string, access: RunnerAccess) {
  const workspaceId = await deps.db.transaction(async (tx) => {
    const [runner] = await tx.select().from(runners).where(eq(runners.id, runnerId)).for("update");
    if (!runner) return null;
    const toolsReduced = RUNNER_TOOLS.some(
      (tool) => Boolean(runner.access.tools[tool]) && !access.tools[tool],
    );
    const foldersReduced = runner.access.folders.some((folder) => {
      const grants = access.folders.filter((grant) => grant.path === folder.path);
      if (folder.agents.length === 0) return !grants.some((grant) => grant.agents.length === 0);
      return folder.agents.some(
        (id) => !grants.some((grant) => grant.agents.length === 0 || grant.agents.includes(id)),
      );
    });
    await tx.update(runners).set({ access, updatedAt: deps.now() }).where(eq(runners.id, runnerId));
    if (toolsReduced || foldersReduced) {
      // The runner announces the change before answering the access.reduce that made it.
      deps.runners.cancelPending(runnerId, undefined, "access.reduce");
      if (!access.tools.browser) endLiveViewsOf(deps, runnerId);
    }
    return runner.workspaceId;
  });
  if (workspaceId) deps.hub.toWorkspace(workspaceId, { type: "runner.access", runnerId, access });
}

export async function recheckLiveViews(deps: AppDeps, only?: BrowserSocket) {
  for (const [agentId, s] of [...streams])
    if (!only || s.watchers.has(only)) await recheckStream(deps, agentId, s, only);
}

async function recheckStream(
  deps: AppDeps,
  agentId: string,
  s: Stream,
  only?: BrowserSocket,
  knownRole?: Role,
): Promise<boolean> {
  const current = () => streams.get(agentId) === s;
  const [row] = await deps.db
    .select({ agent: agents, runner: runners })
    .from(agents)
    .leftJoin(runners, eq(runners.id, s.runnerId))
    .where(eq(agents.id, agentId));
  if (!current()) return false;
  const agent = row?.agent;
  const runner = row?.runner;
  if (!agent || agent.environmentId !== s.runnerId) {
    endLiveView(deps, agentId);
    return true;
  }
  if (!runner || runner.removedAt || runner.revokedAt || !runner.browser || !runner.access.tools.browser) {
    endLiveView(deps, agentId);
    return true;
  }
  const talker = {
    ...agent,
    planOwnerUserId: agent.harnessKind !== "model" ? runner.pairedByUserId : null,
  };
  let revoked = false;
  for (const w of [...s.watchers]) {
    if (only && w !== only) continue;
    const allowed =
      w.data.workspaceId === agent.workspaceId &&
      canTalkTo(talker, w.data.userId) &&
      (knownRole !== undefined && w === only
        ? canUseRunner({ userId: w.data.userId, role: knownRole }, runner)
        : await personMayUseRunner(deps.db, w.data, runner));
    if (!current()) return revoked;
    if (allowed) continue;
    liveViewUnsubscribe(deps, w, agentId);
    send(w, { type: "live_view.unavailable", agentId, reason: "forbidden" });
    revoked = true;
  }
  if (s.fps === null && deps.runners.isOnline(s.runnerId)) await refreshStream(deps, agentId);
  return revoked;
}
