import type {
  AgentCommandPolicy,
  EnvironmentTarget,
  MoveAgentsResult,
  RunTerminalInputResult,
  RunTerminalResizeResult,
  RunTerminalStatus,
  SandboxSettings,
} from "@vanr/contract";
import { RUNNER_PROTOCOL, RUNNER_TOOLS, TERMINAL_INPUT_MAX_BYTES } from "@vanr/core/runner-protocol";
import { schema } from "@vanr/engine/db";
import { PRODUCT } from "@vanr/product";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { agentInWorkspace, requireActiveAgent, requireAgentEditor } from "../agents";
import { type AppDeps, type AppEnv, requireUser, type WorkspaceMember } from "../context";
import { conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { log } from "../logger";
import { lockActiveAgent } from "../memory/agent-memory";
import { readableRun } from "../run-access";
import { commandPolicyInput, storedPolicy, workspaceRequiresApproval } from "../runners/approval";
import { endLiveView, endLiveViewsOf, updateRunnerAccess } from "../runners/browser-live";
import {
  closeCloud,
  cloudUsageOf,
  reconcileCloudNetwork,
  reconcileWorkspaceCloudNetwork,
} from "../runners/cloud";
import { mintSession, revokeRunner } from "../runners/credentials";
import {
  RunnerCallError,
  type TerminalLiveChunk,
  type TerminalLiveCloseReason,
  type TerminalSessionStatus,
} from "../runners/hub";
import { installPowerShellScript, installScript, runnerBundle } from "../runners/install";
import { decideNetwork, toNetworkRequest } from "../runners/network";
import {
  canPair,
  confirmPairing,
  denyPairing,
  describePairing,
  pairingStartInput,
  pollPairing,
  startPairing,
} from "../runners/pairing";
import { cancelRunnerRequests, publishRunnerRequests } from "../runners/requests";
import {
  canManageRunner,
  canUseRunner,
  emitEnvironment,
  environmentOf,
  pushAgents,
  requireRunnerUse,
  runnerInWorkspace,
  targetOf,
  toRunner,
  toRunners,
} from "../runners/runners";
import { inScope } from "../runners/sector-scope";
import { latestManifest } from "../runners/update";
import { type SectorAccess, sectorAccess, sectorIn } from "../sectors";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const {
  runners,
  agents,
  agentEnvironments,
  agentCommandPolicies,
  sandboxPolicies,
  runnerJobs,
  networkRequests,
  messages,
} = schema;

const offline = () => conflict("runner.offline", "The runner is offline");

const notClosed = (how: "paused" | "deleted") =>
  new HttpError(
    502,
    "sandbox.not_closed",
    `Saved, but the cloud machine could not be ${how}. Try again in a moment.`,
  );
export async function sectorOfMember(
  deps: AppDeps,
  me: WorkspaceMember,
  sectorId: string,
): Promise<SectorAccess | null> {
  if (!(await sectorIn(deps.db, me.workspaceId, sectorId))) return null;
  const access = await sectorAccess(deps.db, me, sectorId);
  return access.member ? access : null;
}

export const sectorQuery = z.object({ sectorId: z.string().min(1).max(64).optional() });

export async function listScope(deps: AppDeps, me: WorkspaceMember, sectorId: string | undefined) {
  if (sectorId === undefined) return null;
  if (!(await sectorOfMember(deps, me, sectorId))) throw notFound("Sector not found");
  return sectorId;
}

export function runnerError(err: unknown): never {
  if (err instanceof RunnerCallError) {
    if (err.code === "offline") throw offline();
    throw new HttpError(err.code === "timeout" ? 504 : 409, `runner.${err.code}`, err.message);
  }
  throw err;
}

const MAX_TIMEOUT_S = 3600;

/** Atomically updates runner binding and cancels open requests; lending checks archival under the agent lock. */
async function setAgentRunner(deps: AppDeps, agentId: string, runnerId: string | null, cloud = false) {
  const { previous, closed } = await deps.db.transaction(async (tx) => {
    // `FOR NO KEY UPDATE` avoids deadlocking with `agent_environments` FK key-share inserts.
    const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("no key update");
    if (runnerId || cloud) {
      if (!agent) throw notFound("Agent not found");
      requireActiveAgent(agent);
    }
    const previous = agent?.environmentId ?? null;
    await tx
      .update(agents)
      .set({ environmentId: runnerId, updatedAt: deps.now() })
      .where(eq(agents.id, agentId));
    const closed = await cancelRunnerRequests(
      tx,
      deps.now(),
      previous ?? "",
      previous && previous !== runnerId ? [agentId] : [],
    );
    if ((runnerId || cloud) && agent) {
      // The same runner again (a retry of a swap whose cloud cleanup failed) keeps its state: a stop holds.
      if (cloud || runnerId !== previous)
        await tx
          .insert(agentEnvironments)
          .values({
            agentId,
            workspaceId: agent.workspaceId,
            status: "running",
            cloud,
            lastUsedAt: deps.now(),
          })
          .onConflictDoUpdate({
            target: agentEnvironments.agentId,
            set: { status: "running", cloud, stoppedBy: null, updatedAt: deps.now() },
          });
    } else
      await tx
        .update(agentEnvironments)
        .set({ cloud: false, updatedAt: deps.now() })
        .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloud, true)));
    return { previous, closed };
  });
  if (previous && previous !== runnerId) {
    deps.runners.cancelPending(previous, agentId);
    endLiveView(deps, agentId);
  }
  await publishRunnerRequests(deps, closed);
  return previous;
}

async function sandboxOf(deps: AppDeps, workspaceId: string): Promise<SandboxSettings> {
  const [row] = await deps.db
    .select()
    .from(sandboxPolicies)
    .where(eq(sandboxPolicies.workspaceId, workspaceId));
  return {
    enabled: row?.enabled ?? false,
    available: deps.cloud !== null,
    network: row?.network ?? "allowlist",
    permittedDomains: row?.permittedDomains ?? [],
    minutesPerDay: row?.minutesPerDay ?? 120,
    cloudIdleMinutes: row?.cloudIdleMinutes ?? 10,
    cloudMonthlyMinutes: row?.cloudMonthlyMinutes ?? 600,
    screenAvailable: deps.cloud?.hasScreen ?? false,
    cloudScreen: row?.cloudScreen ?? false,
    commandTimeoutSec: row?.commandTimeoutSec ?? 120,
    timeoutCeilingSec: MAX_TIMEOUT_S,
    requireApproval: row?.requireApproval ?? false,
  };
}

const DOMAIN = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/;

async function commandPolicyView(
  deps: AppDeps,
  workspaceId: string,
  agent: { id: string; environmentId: string | null },
): Promise<AgentCommandPolicy> {
  const stored = await storedPolicy(deps, agent.id);
  const [runner] = agent.environmentId
    ? await deps.db
        .select({ sandbox: runners.sandbox })
        .from(runners)
        .where(eq(runners.id, agent.environmentId))
    : [];
  const [state] = await deps.db
    .select({ cloud: agentEnvironments.cloud })
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, agent.id));
  return {
    mode: stored.mode,
    rules: stored.rules,
    workspaceRequires: await workspaceRequiresApproval(deps, workspaceId),
    sandbox: runner ? (runner.sandbox?.state ?? null) : state?.cloud ? "on" : null,
    updatedBy: stored.updatedBy,
    updatedAt: stored.updatedAt?.toISOString() ?? null,
  };
}

export function registerRunners(app: Hono<AppEnv>) {
  app.get("/api/v1/runners/install.sh", async (c) => {
    const deps = c.get("deps");
    const bundle = await runnerBundle();
    return c.body(installScript({ server: deps.config.publicUrl, sha256: bundle.sha256 }), 200, {
      "content-type": "text/x-shellscript; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  app.get("/api/v1/runners/install.ps1", async (c) => {
    const deps = c.get("deps");
    const bundle = await runnerBundle();
    return c.body(installPowerShellScript({ server: deps.config.publicUrl, sha256: bundle.sha256 }), 200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  app.get(`/runner/${PRODUCT.runnerName}.mjs`, async (c) => {
    const bundle = await runnerBundle();
    return c.body(bundle.bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "x-content-sha256": bundle.sha256,
      "cache-control": "no-store",
    });
  });

  // The signed manifest of the served version (the runner checks it with the public key pinned in it).
  app.get("/api/v1/runners/runner/latest", async (c) => {
    const manifest = await latestManifest(c.get("deps"));
    if (!manifest) throw notFound("This server does not sign runner updates");
    return c.json(manifest, 200, { "cache-control": "no-store" });
  });

  app.post("/api/v1/runners/session", async (c) => {
    const input = await readJson(
      c,
      z.object({
        runnerId: z.string().max(64).optional(),
        protocol: z.number().int(),
        version: z.string().max(40).optional(),
      }),
    );
    // Version before the credential, as in the `hello`: an old runner rotates nothing.
    if (input.protocol !== RUNNER_PROTOCOL)
      throw new HttpError(426, "runner.outdated", "This runner is out of date; update it");
    const auth = c.req.header("authorization") ?? "";
    const credential = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    return c.json(await mintSession(c.get("deps"), credential), 200, { "cache-control": "no-store" });
  });

  app.post("/api/v1/runner-pairings", async (c) => {
    const input = await readJson(c, pairingStartInput);
    return c.json(await startPairing(c.get("deps"), input));
  });

  app.post("/api/v1/runner-pairings/token", async (c) => {
    const { deviceCode } = await readJson(c, z.object({ deviceCode: z.string().min(16).max(200) }));
    const res = await pollPairing(c.get("deps"), deviceCode);
    return c.json(res.body, res.status);
  });

  app.get("/api/v1/runner-pairings/:pairingCode", async (c) => {
    const user = requireUser(c);
    return c.json(await describePairing(c.get("deps"), param(c, "pairingCode"), user.id));
  });

  app.post("/api/v1/runner-pairings/:pairingCode/deny", async (c) => {
    const user = requireUser(c);
    await denyPairing(c.get("deps"), param(c, "pairingCode"), user.id);
    return c.body(null, 204);
  });

  app.post(`${WORKSPACE}/runner-pairings/:pairingCode/confirm`, async (c) => {
    const me = requireMember(c);
    if (!canPair(me)) throw forbidden();
    const input = await readJson(c, z.object({ name: z.string().trim().max(80).optional() }));
    return c.json(await confirmPairing(c.get("deps"), me, param(c, "pairingCode"), input));
  });

  app.get(`${WORKSPACE}/runners`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const rows = await deps.db
      .select()
      .from(runners)
      .where(and(eq(runners.workspaceId, me.workspaceId), isNull(runners.removedAt)))
      .orderBy(runners.createdAt);
    return c.json({ runners: await toRunners(deps, rows, me) });
  });

  app.get(`${WORKSPACE}/runners/outages`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const rows = await deps.db
      .select()
      .from(runners)
      .where(and(eq(runners.workspaceId, me.workspaceId), isNull(runners.removedAt)));
    const down = rows.filter((r) => !deps.runners.isOnline(r.id));
    const using = down.length
      ? await deps.db
          .select({ id: agents.id, runnerId: agents.environmentId })
          .from(agents)
          .where(
            and(
              inArray(
                agents.environmentId,
                down.map((d) => d.id),
              ),
              isNull(agents.archivedAt),
            ),
          )
      : [];
    const waiting = down.length
      ? await deps.db
          .select({ runnerId: runnerJobs.runnerId })
          .from(runnerJobs)
          .where(
            and(
              inArray(
                runnerJobs.runnerId,
                down.map((d) => d.id),
              ),
              inArray(runnerJobs.status, ["queued", "running"]),
            ),
          )
      : [];
    return c.json({
      outages: down
        .map((d) => ({
          runnerId: d.id,
          name: d.name,
          since: (d.disconnectedAt ?? d.lastOnlineAt ?? d.createdAt).toISOString(),
          agentIds: using.filter((u) => u.runnerId === d.id).map((u) => u.id),
          waitingJobs: waiting.filter((w) => w.runnerId === d.id).length,
        }))
        .filter((o) => o.agentIds.length > 0),
      targets: rows
        .filter((r) => canUseRunner(me, r))
        .map((r) => ({ runnerId: r.id, name: r.name, online: deps.runners.isOnline(r.id) })),
    });
  });

  app.patch(`${WORKSPACE}/runners/:runnerId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await runnerInWorkspace(deps.db, me.workspaceId, param(c, "runnerId"));
    if (!canManageRunner(me, row)) throw forbidden();
    const { name } = await readJson(c, z.object({ name: z.string().trim().min(1).max(80) }));
    await deps.db.update(runners).set({ name, updatedAt: deps.now() }).where(eq(runners.id, row.id));
    deps.hub.toWorkspace(me.workspaceId, { type: "runner.updated", runnerId: row.id, name });
    return c.json({ id: row.id, name });
  });

  app.delete(`${WORKSPACE}/runners/:runnerId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await runnerInWorkspace(deps.db, me.workspaceId, param(c, "runnerId"));
    if (!canManageRunner(me, row)) throw forbidden();
    const { moved, closed } = await deps.db.transaction(async (tx) => {
      await tx.update(runners).set({ removedAt: deps.now() }).where(eq(runners.id, row.id));
      const moved = await tx
        .update(agents)
        .set({ environmentId: null, updatedAt: deps.now() })
        .where(eq(agents.environmentId, row.id))
        .returning({ id: agents.id });
      const closed = await cancelRunnerRequests(tx, deps.now(), row.id);
      return { moved, closed };
    });
    deps.runners.close(row.id, {
      type: "rejected",
      reason: "revoked",
      message: "Removed from the workspace",
    });
    endLiveViewsOf(deps, row.id);
    await publishRunnerRequests(deps, closed);
    deps.hub.toWorkspace(me.workspaceId, { type: "runner.deleted", runnerId: row.id });
    for (const a of moved) await emitEnvironment(deps, me.workspaceId, a.id);
    return c.body(null, 204);
  });

  app.post(`${WORKSPACE}/runners/:runnerId/revoke`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await runnerInWorkspace(deps.db, me.workspaceId, param(c, "runnerId"));
    if (!canManageRunner(me, row)) throw forbidden();
    await revokeRunner(deps, row, "manual");
    return c.json(await toRunner(deps, await runnerInWorkspace(deps.db, me.workspaceId, row.id), me));
  });

  app.post(`${WORKSPACE}/runners/:runnerId/access/reduce`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await runnerInWorkspace(deps.db, me.workspaceId, param(c, "runnerId"));
    if (!canManageRunner(me, row)) throw forbidden();
    const input = await readJson(
      c,
      z.union([
        z.object({
          removeFolder: z.object({
            path: z.string().min(1).max(1024),
            agentId: z.string().max(64).optional(),
          }),
        }),
        z.object({ disableTool: z.enum(RUNNER_TOOLS) }),
      ]),
    );
    const res = await deps.runners
      .call<"access.reduce", { access: typeof row.access }>(row.id, "access.reduce", input, {
        timeoutMs: 15_000,
      })
      .catch(runnerError);
    await updateRunnerAccess(deps, row.id, res.access);
    return c.json({ access: res.access });
  });

  app.post(`${WORKSPACE}/runners/:runnerId/move-agents`, async (c) => {
    const me = requirePermission(c, "manage_agents");
    const deps = c.get("deps");
    const from = await runnerInWorkspace(deps.db, me.workspaceId, param(c, "runnerId"));
    const input = await readJson(
      c,
      z.object({
        toRunnerId: z.string().min(1).max(64),
        agentIds: z.array(z.string().max(64)).max(200).optional(),
      }),
    );
    const to = await runnerInWorkspace(deps.db, me.workspaceId, input.toRunnerId);
    const candidates = await deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.environmentId, from.id), isNull(agents.archivedAt)));
    const wanted = input.agentIds ? new Set(input.agentIds) : null;
    const picked = candidates.filter((a) => !wanted || wanted.has(a.id)).map((a) => a.id);
    // Moved only while still on this runner: an agent another change took elsewhere meanwhile stays there.
    const { moved, closed } = await deps.db.transaction(async (tx) => {
      const moved = picked.length
        ? (
            await tx
              .update(agents)
              .set({ environmentId: to.id, updatedAt: deps.now() })
              .where(and(inArray(agents.id, picked), eq(agents.environmentId, from.id)))
              .returning({ id: agents.id })
          ).map((a) => a.id)
        : [];
      const closed = await cancelRunnerRequests(tx, deps.now(), from.id, to.id !== from.id ? moved : []);
      return { moved, closed };
    });
    if (to.id !== from.id)
      for (const id of moved) {
        deps.runners.cancelPending(from.id, id);
        endLiveView(deps, id);
      }
    await publishRunnerRequests(deps, closed);
    const skipped = [...(wanted ?? [])].filter((id) => !moved.includes(id));
    const queued = (
      await deps.db
        .select({ id: runnerJobs.id })
        .from(runnerJobs)
        .where(and(eq(runnerJobs.runnerId, from.id), inArray(runnerJobs.status, ["queued", "running"])))
    ).length;
    deps.hub.toWorkspace(me.workspaceId, {
      type: "runner.agents_moved",
      runnerId: from.id,
      toRunnerId: to.id,
      agentIds: moved,
    });
    for (const id of moved) {
      await emitEnvironment(deps, me.workspaceId, id);
    }
    await pushAgents(deps, to.id);
    const result: MoveAgentsResult = { moved, skipped, restarted: 0, queued };
    return c.json(result);
  });

  app.get("/api/v1/desktop/releases/latest", (c) =>
    c.json({ error: { code: "not_found", message: "No desktop app for this platform" } }, 404),
  );

  app.get(`${WORKSPACE}/agents/:agentId/environment`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    return c.json(await environmentOf(deps, agent.id));
  });

  const setStatus = async (
    deps: AppDeps,
    workspaceId: string,
    agentId: string,
    status: "running" | "stopped" | "none",
    stoppedBy: string | null = null,
  ) => {
    await deps.db.transaction(async (tx) => {
      // Starting is a write an archived agent refuses, read under its row lock; stopping and clearing stay open.
      if (status === "running") {
        const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("share");
        if (!agent) throw notFound("Agent not found");
        requireActiveAgent(agent);
      }
      await tx
        .insert(agentEnvironments)
        .values({ agentId, workspaceId, status, stoppedBy, lastUsedAt: deps.now() })
        .onConflictDoUpdate({
          target: agentEnvironments.agentId,
          set: {
            status,
            stoppedBy,
            updatedAt: deps.now(),
            ...(status === "running" ? { lastUsedAt: deps.now() } : {}),
          },
        });
    });
    await emitEnvironment(deps, workspaceId, agentId);
    return environmentOf(deps, agentId);
  };

  app.post(`${WORKSPACE}/agents/:agentId/environment/start`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    requireActiveAgent(agent);
    if (!agent.environmentId) {
      const [state] = await deps.db
        .select({ cloud: agentEnvironments.cloud })
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, agent.id));
      if (!state?.cloud || !deps.cloud)
        throw conflict("sandbox.not_set_up", "This installation has no cloud sandbox; pair a runner");
      return c.json(await setStatus(deps, me.workspaceId, agent.id, "running"));
    }
    requireRunnerUse(me, await runnerInWorkspace(deps.db, me.workspaceId, agent.environmentId));
    if (!deps.runners.isOnline(agent.environmentId)) throw offline();
    return c.json(await setStatus(deps, me.workspaceId, agent.id, "running"));
  });

  app.post(`${WORKSPACE}/agents/:agentId/environment/stop`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    if (agent.environmentId) {
      const [runner] = await deps.db.select().from(runners).where(eq(runners.id, agent.environmentId));
      if (runner && !runner.removedAt) requireRunnerUse(me, runner);
      const running = await deps.db
        .select({ id: runnerJobs.id })
        .from(runnerJobs)
        .where(and(eq(runnerJobs.agentId, agent.id), eq(runnerJobs.status, "running")));
      for (const t of running)
        await deps.runners
          .call(
            agent.environmentId,
            "job.cancel",
            { jobId: t.id },
            { agent: { id: agent.id, handle: agent.handle } },
          )
          .catch(() => {});
    }
    // Stop first so queued ops refuse before pausing the cloud machine.
    const stopped = await setStatus(deps, me.workspaceId, agent.id, "stopped", me.userId);
    if (!(await closeCloud(deps, agent.id, "pause"))) throw notClosed("paused");
    return c.json(stopped);
  });

  app.delete(`${WORKSPACE}/agents/:agentId/environment`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    const previous = await setAgentRunner(deps, agent.id, null);
    const closed = await closeCloud(deps, agent.id, "kill");
    await setStatus(deps, me.workspaceId, agent.id, "none");
    if (previous) {
      await pushAgents(deps, previous);
    }
    if (!closed) throw notClosed("deleted");
    return c.body(null, 204);
  });

  app.put(`${WORKSPACE}/agents/:agentId/environment/target`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    const { runnerId, cloud } = await readJson(
      c,
      z.object({ runnerId: z.string().max(64).nullable(), cloud: z.boolean().optional() }),
    );
    if (cloud) {
      if (runnerId) throw new HttpError(400, "bad_request", "Choose a paired runner or the cloud, not both");
      requireActiveAgent(agent);
      if (!deps.cloud)
        throw conflict("sandbox.not_set_up", "This installation has no cloud sandbox; pair a runner");
      if (!(await sandboxOf(deps, me.workspaceId)).enabled)
        throw conflict("sandbox.disabled", "Cloud environments are turned off in this workspace");
      const previous = await setAgentRunner(deps, agent.id, null, true);
      await emitEnvironment(deps, me.workspaceId, agent.id);
      if (previous) await pushAgents(deps, previous);
      const target: EnvironmentTarget = { kind: "cloud", runnerId: null, name: null, online: true };
      return c.json(target);
    }
    if (runnerId) requireActiveAgent(agent);
    if (runnerId) {
      const runner = await runnerInWorkspace(deps.db, me.workspaceId, runnerId);
      requireRunnerUse(me, runner);
    }
    const previous = await setAgentRunner(deps, agent.id, runnerId);
    const closed = await closeCloud(deps, agent.id, "kill");
    const target = await targetOf(deps, runnerId);
    await emitEnvironment(deps, me.workspaceId, agent.id);
    for (const id of new Set([previous, runnerId])) if (id) await pushAgents(deps, id);
    if (!closed) throw notClosed("deleted");
    const out: EnvironmentTarget = target ?? { kind: "cloud", runnerId: null, name: null, online: false };
    return c.json(out);
  });

  app.get(`${WORKSPACE}/agents/:agentId/environment/cloud`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    return c.json(await cloudUsageOf(deps, me.workspaceId, agent.id));
  });

  app.put(`${WORKSPACE}/agents/:agentId/environment/cloud`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    requireActiveAgent(agent);
    const { monthlyMinutes } = await readJson(
      c,
      z.object({ monthlyMinutes: z.number().int().min(0).max(44_640).nullable() }),
    );
    await deps.db
      .insert(agentEnvironments)
      .values({ agentId: agent.id, workspaceId: me.workspaceId, monthlyMinutes })
      .onConflictDoUpdate({
        target: agentEnvironments.agentId,
        set: { monthlyMinutes, updatedAt: deps.now() },
      });
    return c.json(await cloudUsageOf(deps, me.workspaceId, agent.id));
  });

  app.get(`${WORKSPACE}/agents/:agentId/environment/approval`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    return c.json(await commandPolicyView(deps, me.workspaceId, agent));
  });

  app.put(`${WORKSPACE}/agents/:agentId/environment/approval`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, agent);
    requireActiveAgent(agent);
    const body = await readJson(c, commandPolicyInput);
    const seen = new Set<string>();
    const rules = body.rules.filter((r) => {
      // Collapse command whitespace; action is part of the key so allow and deny coexist (deny wins).
      const prefix = r.kind === "command" ? r.prefix.replace(/\s+/g, " ") : r.prefix;
      const key = `${r.kind}\n${r.action}\n${prefix}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const values = { mode: body.mode, rules, updatedBy: me.userId, updatedAt: deps.now() };
    await deps.db
      .insert(agentCommandPolicies)
      .values({ agentId: agent.id, workspaceId: me.workspaceId, ...values })
      .onConflictDoUpdate({ target: agentCommandPolicies.agentId, set: values });
    return c.json(await commandPolicyView(deps, me.workspaceId, agent));
  });

  app.get(`${WORKSPACE}/agents/:agentId/environment/domains`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    const sectorId = await listScope(deps, me, readQuery(c, sectorQuery).sectorId);
    const rows = await deps.db
      .select()
      .from(networkRequests)
      .where(
        and(
          eq(networkRequests.agentId, agent.id),
          inScope(networkRequests.sectorId, sectorId),
          inArray(networkRequests.status, ["pending", "allowed", "denied"]),
        ),
      )
      .orderBy(networkRequests.domain);
    return c.json({ domains: rows.map((r) => ({ ...toNetworkRequest(r), context: "" })) });
  });

  const decide = (decision: "allowed" | "denied" | "removed") => async (c: Context<AppEnv>) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const [row] = await deps.db
      .select()
      .from(networkRequests)
      .where(
        and(
          eq(networkRequests.id, param(c, "networkRequestId")),
          eq(networkRequests.workspaceId, me.workspaceId),
        ),
      );
    if (!row) throw notFound("Request not found");
    const agent = await agentInWorkspace(deps.db, me.workspaceId, row.agentId);
    if (row.sectorId === null) requireAgentEditor(me, agent);
    else {
      // Sector domains are scoped to that sector's lead or workspace admins.
      const access = await sectorOfMember(deps, me, row.sectorId);
      if (!access) throw notFound("Request not found");
      if (!access.manage) throw forbidden("Only the sector's lead or an admin decides its domains");
    }
    if (decision === "allowed") requireActiveAgent(agent);
    const updated = await decideNetwork(deps, row, decision, me.userId);
    if (!updated) throw conflict("network.decided", "Someone already decided this request");
    if (decision === "removed" && row.status === "allowed" && row.sectorId === null) {
      if (!(await reconcileCloudNetwork(deps, me.workspaceId, row.agentId))) throw notClosed("paused");
    }
    return c.json(toNetworkRequest(updated));
  };
  app.post(`${WORKSPACE}/network-requests/:networkRequestId/allow`, decide("allowed"));
  app.post(`${WORKSPACE}/network-requests/:networkRequestId/deny`, decide("denied"));
  app.delete(`${WORKSPACE}/network-requests/:networkRequestId`, decide("removed"));

  app.get(`${WORKSPACE}/sandbox-settings`, async (c) => {
    const me = requireMember(c);
    return c.json(await sandboxOf(c.get("deps"), me.workspaceId));
  });

  app.put(`${WORKSPACE}/sandbox-settings`, async (c) => {
    const me = requirePermission(c, "configure");
    const deps = c.get("deps");
    const input = await readJson(
      c,
      z.object({
        enabled: z.boolean().optional(),
        network: z.enum(["off", "allowlist", "open"]).optional(),
        permittedDomains: z
          .array(z.string().trim().toLowerCase().regex(DOMAIN, "Use a domain like example.com"))
          .max(100)
          .optional(),
        minutesPerDay: z.number().int().min(0).max(1440).optional(),
        cloudIdleMinutes: z.number().int().min(1).max(120).optional(),
        cloudMonthlyMinutes: z.number().int().min(0).max(44_640).optional(),
        cloudScreen: z.boolean().optional(),
        commandTimeoutSec: z.number().int().min(5).max(MAX_TIMEOUT_S).optional(),
        requireApproval: z.boolean().optional(),
      }),
    );
    // Merge under workspace lock; an empty allowlist still restricts commands to per-agent grants.
    await deps.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`sandbox:${me.workspaceId}`}, 0))`,
      );
      const current = await sandboxOf({ ...deps, db: tx }, me.workspaceId);
      const next = { ...current, ...input };
      const values = {
        enabled: next.enabled,
        network: next.network,
        permittedDomains: next.permittedDomains,
        minutesPerDay: next.minutesPerDay,
        cloudIdleMinutes: next.cloudIdleMinutes,
        cloudMonthlyMinutes: next.cloudMonthlyMinutes,
        cloudScreen: next.cloudScreen,
        commandTimeoutSec: next.commandTimeoutSec,
        requireApproval: next.requireApproval,
      };
      await tx
        .insert(sandboxPolicies)
        .values({ workspaceId: me.workspaceId, ...values })
        .onConflictDoUpdate({
          target: sandboxPolicies.workspaceId,
          set: { ...values, updatedAt: deps.now() },
        });
    });
    if (input.network !== undefined || input.permittedDomains !== undefined) {
      if (!(await reconcileWorkspaceCloudNetwork(deps, me.workspaceId))) throw notClosed("paused");
    }
    return c.json(await sandboxOf(deps, me.workspaceId));
  });

  /** Terminal operator access: readable run, initiator or workspace admin/owner, and runner-use permission. */
  const resolveTerminalAccess = async (
    deps: AppDeps,
    me: ReturnType<typeof requireMember>,
    runId: string,
    expectedRunnerId?: string | null,
  ): Promise<{
    runId: string;
    agentId: string;
    agentArchived: boolean;
    session: TerminalSessionStatus;
    isAuthorized: boolean;
  }> => {
    const run = await readableRun(me.workspaceId, me.userId, runId, deps.db);
    const agentId = run.agentId;
    if (!agentId) throw notFound("Run not found");
    const nowMs = deps.now().getTime();
    const session = deps.runners.getTerminalStatus(me.workspaceId, run.id, nowMs);
    const live = deps.runtime.liveInfo(run.id);
    let initiatedBy = live?.initiatedBy ?? session.initiatedBy;
    if (initiatedBy === null && run.sourceMessageId) {
      const [source] = await deps.db
        .select({ authorKind: messages.authorKind, authorId: messages.authorId })
        .from(messages)
        .where(eq(messages.id, run.sourceMessageId));
      if (source?.authorKind === "person") initiatedBy = source.authorId;
    }
    const isOperator =
      me.role === "admin" || me.role === "owner" || (initiatedBy !== null && initiatedBy === me.userId);
    const runnerIdToCheck = expectedRunnerId ?? session.runnerId;
    let runnerAllowed = true;
    if (isOperator && runnerIdToCheck) {
      const [runner] = await deps.db
        .select({
          pairedByUserId: runners.pairedByUserId,
          removedAt: runners.removedAt,
          revokedAt: runners.revokedAt,
        })
        .from(runners)
        .where(and(eq(runners.id, runnerIdToCheck), eq(runners.workspaceId, me.workspaceId)));
      runnerAllowed = !!runner && !runner.removedAt && !runner.revokedAt && canUseRunner(me, runner);
    }
    const [agentRow] = await deps.db
      .select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, me.workspaceId)));
    const agentArchived = !agentRow || agentRow.archivedAt !== null;
    return {
      runId: run.id,
      agentId,
      agentArchived,
      session,
      isAuthorized: isOperator && runnerAllowed,
    };
  };

  const withActiveTerminalAgent = async <T>(
    deps: AppDeps,
    workspaceId: string,
    runId: string,
    agentId: string,
    userId: string,
    target: { attemptId: string | null; runnerId: string | null; leaseId?: string | null },
    fn: () => T,
  ): Promise<T> => {
    try {
      return await deps.db.transaction(async (tx) => {
        await lockActiveAgent(tx, agentId);
        return fn();
      });
    } catch (err) {
      deps.runners.releaseTerminalIfHeldBy(workspaceId, runId, userId, deps.now().getTime(), target);
      throw err;
    }
  };

  const toTerminalStatus = (
    session: TerminalSessionStatus,
    userId: string,
    canTakeover: boolean,
    callerLeaseId: string | null = null,
  ): RunTerminalStatus => ({
    active: session.active,
    attemptId: session.attemptId,
    canTakeover,
    controllerUserId: session.controllerUserId,
    expiresAt: session.expiresAt,
    heldByMe:
      session.controllerUserId === userId &&
      callerLeaseId !== null &&
      callerLeaseId.length > 0 &&
      session.leaseId === callerLeaseId,
    interactive: session.interactive,
    reason: session.reason,
  });

  const terminalLeaseFields = {
    attemptId: z.string().min(1).max(128),
    leaseId: z.string().min(1).max(128),
  };

  app.get(`${WORKSPACE}/runs/:runId/terminal`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { session, isAuthorized, agentArchived } = await resolveTerminalAccess(deps, me, param(c, "runId"));
    const callerLeaseId = c.req.header("x-terminal-lease-id")?.trim() || null;
    return c.json(toTerminalStatus(session, me.userId, isAuthorized && !agentArchived, callerLeaseId), 200, {
      "cache-control": "no-store",
    });
  });

  app.post(`${WORKSPACE}/runs/:runId/terminal/status`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { session, isAuthorized, agentArchived } = await resolveTerminalAccess(deps, me, param(c, "runId"));
    const input = await readJson(
      c,
      z.object({
        leaseId: z.string().min(1).max(128).optional(),
      }),
    );
    const callerLeaseId = input.leaseId ?? c.req.header("x-terminal-lease-id")?.trim() ?? null;
    return c.json(toTerminalStatus(session, me.userId, isAuthorized && !agentArchived, callerLeaseId), 200, {
      "cache-control": "no-store",
    });
  });

  app.post(`${WORKSPACE}/runs/:runId/terminal/takeover`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { runId, agentId, agentArchived, session, isAuthorized } = await resolveTerminalAccess(
      deps,
      me,
      param(c, "runId"),
    );
    if (!isAuthorized) {
      deps.runners.releaseTerminalIfHeldBy(me.workspaceId, runId, me.userId, deps.now().getTime(), {
        attemptId: session.attemptId,
        runnerId: session.runnerId,
        leaseId: session.leaseId,
      });
      throw forbidden();
    }
    const input = await readJson(
      c,
      z.object({
        action: z.enum(["acquire", "release"]),
        ...terminalLeaseFields,
      }),
    );
    const target = { attemptId: input.attemptId, runnerId: session.runnerId };
    const releaseTarget = { ...target, leaseId: input.leaseId };
    // Hold agent row lock across acquire dispatch to block archived agents; release stays open.
    const res =
      input.action === "acquire"
        ? await withActiveTerminalAgent(deps, me.workspaceId, runId, agentId, me.userId, releaseTarget, () =>
            deps.runners.takeoverTerminal(
              me.workspaceId,
              runId,
              me.userId,
              input.action,
              input.attemptId,
              input.leaseId,
              deps.now().getTime(),
              target,
            ),
          )
        : deps.runners.takeoverTerminal(
            me.workspaceId,
            runId,
            me.userId,
            input.action,
            input.attemptId,
            input.leaseId,
            deps.now().getTime(),
            target,
          );
    if (!res.ok) throw conflict(res.code, res.message);
    log.info("runner.terminal_takeover", {
      workspaceId: me.workspaceId,
      runId,
      operatorId: me.userId,
      event: input.action,
      attemptId: res.status.attemptId,
    });
    return c.json(
      toTerminalStatus(
        res.status,
        me.userId,
        input.action === "acquire" || !agentArchived,
        input.action === "acquire" ? input.leaseId : null,
      ),
      200,
      { "cache-control": "no-store" },
    );
  });

  app.post(`${WORKSPACE}/runs/:runId/terminal/input`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { runId, agentId, session, isAuthorized } = await resolveTerminalAccess(
      deps,
      me,
      param(c, "runId"),
    );
    if (!isAuthorized) {
      deps.runners.releaseTerminalIfHeldBy(me.workspaceId, runId, me.userId, deps.now().getTime(), {
        attemptId: session.attemptId,
        runnerId: session.runnerId,
        leaseId: session.leaseId,
      });
      throw forbidden();
    }
    const input = await readJson(
      c,
      z.object({
        ...terminalLeaseFields,
        data: z.string().min(1).max(TERMINAL_INPUT_MAX_BYTES),
      }),
    );
    const bytes = Buffer.byteLength(input.data, "utf8");
    if (bytes > TERMINAL_INPUT_MAX_BYTES) {
      throw new HttpError(
        400,
        "bad_request",
        `Terminal input exceeds ${TERMINAL_INPUT_MAX_BYTES} UTF-8 bytes`,
      );
    }
    const target = { attemptId: input.attemptId, runnerId: session.runnerId };
    const releaseTarget = { ...target, leaseId: input.leaseId };
    const res = await withActiveTerminalAgent(
      deps,
      me.workspaceId,
      runId,
      agentId,
      me.userId,
      releaseTarget,
      () =>
        deps.runners.sendTerminalInput(
          me.workspaceId,
          runId,
          me.userId,
          input.attemptId,
          input.leaseId,
          input.data,
          deps.now().getTime(),
          target,
        ),
    );
    if (!res.ok) throw new HttpError(res.status, res.code, res.message);
    const body: RunTerminalInputResult = { ok: true, expiresAt: res.expiresAt };
    return c.json(body);
  });

  app.post(`${WORKSPACE}/runs/:runId/terminal/resize`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { runId, agentId, session, isAuthorized } = await resolveTerminalAccess(
      deps,
      me,
      param(c, "runId"),
    );
    if (!isAuthorized) {
      deps.runners.releaseTerminalIfHeldBy(me.workspaceId, runId, me.userId, deps.now().getTime(), {
        attemptId: session.attemptId,
        runnerId: session.runnerId,
        leaseId: session.leaseId,
      });
      throw forbidden();
    }
    const input = await readJson(
      c,
      z.object({
        ...terminalLeaseFields,
        cols: z.number().int().min(1).max(1000),
        rows: z.number().int().min(1).max(1000),
      }),
    );
    const target = { attemptId: input.attemptId, runnerId: session.runnerId };
    const releaseTarget = { ...target, leaseId: input.leaseId };
    const res = await withActiveTerminalAgent(
      deps,
      me.workspaceId,
      runId,
      agentId,
      me.userId,
      releaseTarget,
      () =>
        deps.runners.resizeTerminal(
          me.workspaceId,
          runId,
          me.userId,
          input.attemptId,
          input.leaseId,
          input.cols,
          input.rows,
          deps.now().getTime(),
          target,
        ),
    );
    if (!res.ok) throw conflict(res.code, res.message);
    const body: RunTerminalResizeResult = { cols: res.cols, rows: res.rows, expiresAt: res.expiresAt };
    return c.json(body);
  });

  const STREAM_HEARTBEAT_MS = 2_000;

  /** Ephemeral live-only SSE stream for post-input PTY output; revalidates access and archival on every chunk and heartbeat (never persisted). */
  const openTerminalLiveStream = async (
    c: Context<AppEnv>,
    parseParams: () => Promise<{ attemptId: string; leaseId: string; afterOffset: number }>,
  ) => {
    const me = requireMember(c);
    const sessionId = c.get("sessionId");
    const deps = c.get("deps");
    const { runId, agentId, session, isAuthorized } = await resolveTerminalAccess(
      deps,
      me,
      param(c, "runId"),
    );
    if (!isAuthorized) {
      deps.runners.releaseTerminalIfHeldBy(me.workspaceId, runId, me.userId, deps.now().getTime(), {
        attemptId: session.attemptId,
        runnerId: session.runnerId,
        leaseId: session.leaseId,
      });
      throw forbidden();
    }
    const params = await parseParams();
    const originalRunnerId = session.runnerId;
    const target = { attemptId: params.attemptId, runnerId: originalRunnerId };
    const releaseTarget = { ...target, leaseId: params.leaseId };
    const encoder = new TextEncoder();
    const formatSseEvent = (chunk: TerminalLiveChunk) =>
      `id: ${chunk.offset}\nevent: output\ndata: ${JSON.stringify(chunk)}\n\n`;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let started = false;
    let closed = false;
    let normalEnded = false;
    let pendingNormalEnd = false;
    const queued: TerminalLiveChunk[] = [];
    let deliveryChain: Promise<void> = Promise.resolve();
    let unsubscribe = () => {};
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    const reqSignal = c.req.raw.signal;

    const stopTimers = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (expiryTimer) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
      }
    };

    const onRequestAbort = () => closeStreamNow("abort");

    const closeStreamNow = (mode: "normal" | "abort" = "abort") => {
      if (closed) return;
      closed = true;
      stopTimers();
      reqSignal.removeEventListener("abort", onRequestAbort);
      unsubscribe();
      try {
        // Close strictly on normal EOF; error on abnormal close so ReadableStream discards buffered chunks.
        if (mode === "normal") controller?.close();
        else controller?.error(new Error("terminal stream revoked"));
      } catch {}
    };

    const revalidateStreamAccess = async (requireActiveLease: boolean): Promise<boolean> => {
      if (closed) return false;
      try {
        const nowMs = deps.now().getTime();
        if (sessionId) {
          const [sess] = await deps.db
            .select({ id: schema.sessions.id, expiresAt: schema.sessions.expiresAt })
            .from(schema.sessions)
            .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, me.userId)));
          if (!sess || sess.expiresAt.getTime() <= nowMs) return false;
        }
        const [memberRow] = await deps.db
          .select({ role: schema.members.role, handle: schema.members.handle })
          .from(schema.members)
          .where(and(eq(schema.members.workspaceId, me.workspaceId), eq(schema.members.userId, me.userId)));
        if (!memberRow) return false;
        const freshMe = {
          workspaceId: me.workspaceId,
          userId: me.userId,
          role: memberRow.role,
          handle: memberRow.handle,
        };
        const access = await resolveTerminalAccess(deps, freshMe, runId, originalRunnerId);
        if (!access.isAuthorized || access.agentArchived) return false;
        if (requireActiveLease) {
          return (
            access.session.interactive &&
            access.session.attemptId === params.attemptId &&
            access.session.runnerId === originalRunnerId &&
            access.session.controllerUserId === me.userId &&
            access.session.leaseId === params.leaseId
          );
        }
        return (
          access.session.attemptId === null ||
          (access.session.attemptId === params.attemptId && access.session.runnerId === originalRunnerId)
        );
      } catch {
        return false;
      }
    };

    const revokeAndClose = () => {
      deps.runners.releaseTerminalIfHeldBy(
        me.workspaceId,
        runId,
        me.userId,
        deps.now().getTime(),
        releaseTarget,
      );
      closeStreamNow();
    };

    const queueDelivery = (step: () => Promise<void> | void) => {
      deliveryChain = deliveryChain.then(step).catch(() => {
        revokeAndClose();
      });
    };

    const enqueueChunk = (chunk: TerminalLiveChunk) => {
      if (closed) return;
      if (!started) {
        queued.push(chunk);
        return;
      }
      queueDelivery(async () => {
        if (closed) return;
        const ok = await revalidateStreamAccess(false);
        if (closed) return;
        if (!ok) {
          revokeAndClose();
          return;
        }
        try {
          controller?.enqueue(encoder.encode(formatSseEvent(chunk)));
        } catch {
          closeStreamNow();
        }
      });
    };

    const handleHubClose = (reason: TerminalLiveCloseReason) => {
      if (reason === "lease_ended") {
        closeStreamNow();
        return;
      }
      // Stop timers on normal exit so an in-flight heartbeat cannot abort draining final chunks.
      normalEnded = true;
      stopTimers();
      if (!started) {
        pendingNormalEnd = true;
        return;
      }
      queueDelivery(() => {
        closeStreamNow("normal");
      });
    };

    const sub = await withActiveTerminalAgent(
      deps,
      me.workspaceId,
      runId,
      agentId,
      me.userId,
      releaseTarget,
      () =>
        deps.runners.subscribeTerminalLiveOutput(
          me.workspaceId,
          runId,
          params.attemptId,
          me.userId,
          params.leaseId,
          params.afterOffset,
          { onChunk: enqueueChunk, onClose: handleHubClose },
          deps.now().getTime(),
          target,
        ),
    );
    if (!sub.ok) throw conflict(sub.code, sub.message);
    unsubscribe = sub.unsubscribe;

    const scheduleExpiryCheck = (expiresAtIso: string | null) => {
      if (closed || normalEnded || !expiresAtIso) return;
      const ms = Math.max(50, Date.parse(expiresAtIso) - deps.now().getTime() + 50);
      expiryTimer = setTimeout(() => {
        if (closed || normalEnded) return;
        const st = deps.runners.getTerminalStatus(me.workspaceId, runId, deps.now().getTime());
        if (
          st.interactive &&
          st.attemptId === params.attemptId &&
          st.controllerUserId === me.userId &&
          st.leaseId === params.leaseId &&
          st.expiresAt
        ) {
          scheduleExpiryCheck(st.expiresAt);
        } else {
          closeStreamNow();
        }
      }, ms);
    };

    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        controller = ctrl;
        started = true;
        if (closed || reqSignal.aborted) {
          closeStreamNow("abort");
          try {
            ctrl.error(new Error("terminal stream revoked"));
          } catch {}
          return;
        }
        reqSignal.addEventListener("abort", onRequestAbort, { once: true });
        try {
          ctrl.enqueue(encoder.encode(": connected\n\n"));
        } catch {
          closeStreamNow();
          return;
        }
        // Gate initial replay chunks through serialized revalidation so revocation emits zero bytes.
        for (const chunk of sub.initialChunks) {
          enqueueChunk(chunk);
        }
        for (const chunk of queued.splice(0)) {
          enqueueChunk(chunk);
        }
        if (pendingNormalEnd) {
          queueDelivery(() => {
            closeStreamNow("normal");
          });
          return;
        }
        scheduleExpiryCheck(sub.expiresAt);
        heartbeatTimer = setInterval(() => {
          if (closed || normalEnded) return;
          queueDelivery(async () => {
            if (closed || normalEnded) return;
            const ok = await revalidateStreamAccess(true);
            if (closed) return;
            if (!ok) {
              if (normalEnded) return;
              revokeAndClose();
              return;
            }
            if (normalEnded) return;
            try {
              controller?.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              closeStreamNow();
            }
          });
        }, STREAM_HEARTBEAT_MS);
      },
      cancel() {
        closeStreamNow();
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  };

  const streamSchema = z.object({
    ...terminalLeaseFields,
    afterOffset: z.number().int().min(0).max(10_000_000).optional().default(0),
  });

  const parseOffsetParam = (raw: string | undefined | null): number => {
    if (raw === undefined || raw === null || raw.trim() === "") return 0;
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : -1;
  };

  app.get(`${WORKSPACE}/runs/:runId/terminal/stream`, async (c) =>
    openTerminalLiveStream(c, async () => {
      const rawAttempt = c.req.query("attemptId")?.trim() ?? "";
      const rawLease = c.req.header("x-terminal-lease-id")?.trim() || "";
      const rawAfter = c.req.query("afterOffset") ?? c.req.query("afterSeq") ?? c.req.header("last-event-id");
      const parsed = streamSchema.safeParse({
        attemptId: rawAttempt,
        leaseId: rawLease,
        afterOffset: parseOffsetParam(rawAfter),
      });
      if (!parsed.success) {
        throw new HttpError(400, "bad_request", "Valid attemptId, leaseId, and afterOffset are required");
      }
      return parsed.data;
    }),
  );

  app.post(`${WORKSPACE}/runs/:runId/terminal/stream`, async (c) =>
    openTerminalLiveStream(c, async () => {
      const headerLease = c.req.header("x-terminal-lease-id")?.trim();
      const headerLastEventId = c.req.header("last-event-id");
      const raw = await readJson(
        c,
        z.object({
          attemptId: terminalLeaseFields.attemptId,
          leaseId: terminalLeaseFields.leaseId.optional(),
          afterOffset: z.number().int().min(0).max(10_000_000).optional(),
          afterSeq: z.number().int().min(0).max(10_000_000).optional(),
        }),
      );
      const leaseId = raw.leaseId ?? headerLease ?? "";
      const afterOffset = raw.afterOffset ?? raw.afterSeq ?? parseOffsetParam(headerLastEventId);
      const parsed = streamSchema.safeParse({
        attemptId: raw.attemptId,
        leaseId,
        afterOffset,
      });
      if (!parsed.success) {
        throw new HttpError(400, "bad_request", "Valid attemptId, leaseId, and afterOffset are required");
      }
      return parsed.data;
    }),
  );
}
