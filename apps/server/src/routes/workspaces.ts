import type { UsageReport, Workspace, WorkspaceOverview, WorkspaceSettings } from "@vanr/contract";
import { can } from "@vanr/contract";
import { ROLES } from "@vanr/core/roles";
import { HANDLE_RE } from "@vanr/core/text";
import { type Db, schema } from "@vanr/engine/db";
import { randomId } from "@vanr/engine/ids";
import { and, count, eq, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import {
  budgetOf,
  lockPrincipal,
  monthStart,
  seesSpend,
  usageSince,
  workspaceBudgetDefaults,
  workspaceBudgetScope,
  workspaceCallsSince,
} from "../agents";
import { googleForget } from "../calendar/google";
import { type AppEnv, type Ctx, requireUser } from "../context";
import { approvalsWaitingFor } from "../control";
import { isUniqueViolation } from "../db-errors";
import { releaseSeats } from "../debates";
import {
  clearWorkspacePrimaryRevokedInTx,
  emitCredentialRecoveredAlert,
  WORKSPACE_PRIMARY_CREDENTIAL_KEY,
  WORKSPACE_PRIMARY_LABEL,
} from "../desk/health";
import { nudgeDeskBridgeTurns } from "../desk/turn-worker";
import { badRequest, conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { decodeImage, imageResponse } from "../images";
import {
  avatarUrl,
  changeRole,
  createWorkspace,
  logoUrl,
  memberRows,
  removeMember,
  takenHandles,
  toMember,
  toPerson,
} from "../members";
import { holdWorkspaceKeys } from "../models";
import { recheckLiveViews } from "../runners/browser-live";
import { alignPrincipalModelInTx, type WorkspaceReadiness, workspaceReadiness } from "../workspace-readiness";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const { workspaces, members, users, agents, credentials } = schema;

const name = z.string().trim().min(1).max(80);
const context = z.string().max(20_000);
const timezone = z.string().min(1).max(64).refine(isTimeZone, "Unknown time zone");
const image = z.object({ imageBase64: z.string().min(1), contentType: z.string() });

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

async function loadWorkspace(c: Ctx) {
  const { workspaceId } = requireMember(c);
  const [workspace] = await c.get("deps").db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) throw notFound("Workspace not found");
  return workspace;
}

const hasChanges = (input: Record<string, unknown>) => Object.values(input).some((v) => v !== undefined);

const toSettings = (o: typeof workspaces.$inferSelect, showBudget: boolean): WorkspaceSettings => ({
  name: o.name,
  context: o.context,
  timezone: o.timezone,
  primaryCredentialId: o.primaryCredentialId,
  agentBudgetDefaultUsd: showBudget ? o.agentBudgetDefaultUsd : null,
  approvalReviewer: o.approvalReviewer,
});

const toWorkspace = (o: typeof workspaces.$inferSelect): Workspace => ({
  id: o.id,
  name: o.name,
  context: o.context,
  logo: logoUrl(o.id, o.logoKey),
});

export function registerWorkspaces(app: Hono<AppEnv>) {
  app.post("/api/v1/workspaces", async (c) => {
    const user = requireUser(c);
    const input = await readJson(
      c,
      z.object({ name, context: context.optional(), timezone: timezone.optional() }),
    );
    const { db } = c.get("deps");
    const { workspaceId, defaultChannelId } = await createWorkspace(db, {
      name: input.name,
      context: input.context ?? "",
      timezone: input.timezone,
      user,
    });
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!workspace) throw new HttpError(500, "internal", "Workspace not created");
    return c.json({ workspace: toWorkspace(workspace), defaultChannelId }, 201);
  });

  app.get(WORKSPACE, async (c) => c.json(toWorkspace(await loadWorkspace(c))));

  app.patch(WORKSPACE, async (c) => {
    const { workspaceId } = requirePermission(c, "configure");
    const input = await readJson(c, z.object({ name: name.optional(), context: context.optional() }));
    if (hasChanges(input)) {
      await c.get("deps").db.update(workspaces).set(input).where(eq(workspaces.id, workspaceId));
    }
    return c.body(null, 204);
  });

  app.get(`${WORKSPACE}/settings`, async (c) => {
    const me = requireMember(c);
    return c.json(toSettings(await loadWorkspace(c), seesSpend(me)), 200, { "cache-control": "no-store" });
  });

  app.patch(`${WORKSPACE}/settings`, async (c) => {
    const me = requirePermission(c, "configure");
    const { workspaceId } = me;
    const input = await readJson(
      c,
      z.object({
        name: name.optional(),
        context: context.optional(),
        timezone: timezone.optional(),
        primaryCredentialId: z.string().nullable().optional(),
        agentBudgetDefaultUsd: z.number().min(0).max(100_000).optional(),
        approvalReviewer: z.boolean().optional(),
      }),
    );
    const deps = c.get("deps");
    const { db, now } = deps;
    if (hasChanges(input)) {
      const recoveredPrimary = await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        let nextPrimary: typeof credentials.$inferSelect | null = null;
        if (input.primaryCredentialId !== undefined) {
          await holdWorkspaceKeys(tx, workspaceId, "no key update");
          await lockPrincipal(tx, workspaceId);
          if (input.primaryCredentialId !== null) {
            const [cred] = await tx
              .select()
              .from(credentials)
              .where(
                and(
                  eq(credentials.id, input.primaryCredentialId),
                  eq(credentials.workspaceId, workspaceId),
                  isNull(credentials.revokedAt),
                ),
              );
            if (!cred) throw badRequest("Unknown credential", { field: "credentialId" });
            nextPrimary = cred;
          }
        }
        await tx.update(workspaces).set(input).where(eq(workspaces.id, workspaceId));
        if (nextPrimary) {
          await alignPrincipalModelInTx(tx, workspaceId, nextPrimary, now());
        }
        if (input.primaryCredentialId !== undefined) {
          return clearWorkspacePrimaryRevokedInTx(tx, workspaceId);
        }
        return null;
      });
      if (recoveredPrimary) {
        await emitCredentialRecoveredAlert(deps, {
          workspaceId,
          credentialKey: WORKSPACE_PRIMARY_CREDENTIAL_KEY,
          credentialId: null,
          incidentId: recoveredPrimary.incidentId,
          label: WORKSPACE_PRIMARY_LABEL,
        });
        nudgeDeskBridgeTurns(deps);
      }
    }
    return c.json(toSettings(await loadWorkspace(c), seesSpend(me)), 200, { "cache-control": "no-store" });
  });

  app.get(`${WORKSPACE}/overview`, async (c) => {
    const me = requireMember(c);
    const { workspaceId } = me;
    const deps = c.get("deps");
    const { db, now, ledger } = deps;
    const [people] = await db
      .select({ n: count() })
      .from(members)
      .where(eq(members.workspaceId, workspaceId));
    const active = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)));
    const scope = await workspaceBudgetScope(db, workspaceId);
    const budget = scope.limitUsd;
    const spent = await ledger.spent(scope, now());
    const overview: WorkspaceOverview & { readiness: WorkspaceReadiness } = {
      myApprovalQueue: (await approvalsWaitingFor(db, me)).length,
      budgetSpentPct: seesSpend(me) ? (budget > 0 ? Math.round((spent / budget) * 1000) / 10 : 0) : null,
      agents: active.length,
      people: people?.n ?? 0,
      readiness: await workspaceReadiness(deps, me),
    };
    return c.json(overview, 200, { "cache-control": "no-store" });
  });

  app.get(`${WORKSPACE}/members`, async (c) => {
    const { workspaceId } = requireMember(c);
    const rows = await memberRows(c.get("deps").db, workspaceId);
    return c.json({ members: rows.map((r) => toMember(workspaceId, r)) });
  });

  app.get(`${WORKSPACE}/people`, async (c) => {
    const { workspaceId } = requireMember(c);
    const { db, now, hub } = c.get("deps");
    const rows = await memberRows(db, workspaceId);
    const at = now();
    return c.json({
      people: rows.map((r) => toPerson(workspaceId, r, at, (id) => hub.isOnline(workspaceId, id))),
    });
  });

  app.patch(`${WORKSPACE}/members/:memberId`, async (c) => {
    const me = requirePermission(c, "manage_members");
    const target = param(c, "memberId");
    const { role } = await readJson(c, z.object({ role: z.enum(ROLES) }));
    const { db, wikiLive } = c.get("deps");
    await changeRole(db, { workspaceId: me.workspaceId, actorId: me.userId, target, role });
    await wikiLive.recheckUser(me.workspaceId, target);
    await recheckLiveViews(c.get("deps"));
    return c.body(null, 204);
  });

  app.delete(`${WORKSPACE}/members/:memberId`, async (c) => {
    const me = requireMember(c);
    const target = param(c, "memberId");
    if (target !== me.userId && !can(me.role, "manage_members")) throw forbidden();
    const { db, now, hub, wikiLive } = c.get("deps");
    await removeMember(db, { workspaceId: me.workspaceId, actorId: me.userId, target, at: now() });
    await hub.dropUser(me.workspaceId, target);
    try {
      await wikiLive.recheckUser(me.workspaceId, target);
    } finally {
      // Unlink Google Calendar before anything below can return 404 on retry.
      const deps = c.get("deps");
      deps.runtime.track(googleForget(deps, me.workspaceId, target), "google_calendar.member_removed");
      // The debates whose round waited on them go on without them, also when the recheck failed.
      await releaseSeats(deps, { workspaceId: me.workspaceId, userId: target });
    }
    return c.body(null, 204);
  });

  app.patch(`${WORKSPACE}/me`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(
      c,
      z.object({
        name: name.optional(),
        handle: z.string().trim().toLowerCase().regex(HANDLE_RE).optional(),
        timezone: timezone.nullable().optional(),
      }),
    );
    const { db, now } = c.get("deps");
    await db.transaction(async (tx) => {
      if (input.name !== undefined) {
        await tx.update(users).set({ name: input.name, updatedAt: now() }).where(eq(users.id, me.userId));
      }
      if (input.handle !== undefined && input.handle !== me.handle) {
        const taken = await takenHandles(tx, me.workspaceId);
        if (taken.has(input.handle))
          throw conflict("handle.taken", "This handle is taken", { handle: input.handle });
        try {
          await tx
            .update(members)
            .set({ handle: input.handle })
            .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
        } catch (err) {
          if (isUniqueViolation(err))
            throw conflict("handle.taken", "This handle is taken", { handle: input.handle });
          throw err;
        }
      }
      if (input.timezone !== undefined) {
        await tx
          .update(members)
          .set({ timezone: input.timezone })
          .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
      }
    });
    const [row] = await memberRows(db, me.workspaceId, me.userId);
    if (!row) throw notFound("Member not found");
    return c.json(
      toPerson(me.workspaceId, row, now(), (id) => c.get("deps").hub.isOnline(me.workspaceId, id)),
    );
  });

  app.put(`${WORKSPACE}/me/avatar`, async (c) => {
    const me = requireMember(c);
    const img = decodeImage(await readJson(c, image));
    const { db, blobs } = c.get("deps");
    const key = `workspaces/${me.workspaceId}/avatars/${me.userId}-${randomId(10)}`;
    await blobs.put(key, img.bytes, img.contentType);
    const [old] = await db
      .select({ key: members.avatarKey })
      .from(members)
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    await db
      .update(members)
      .set({ avatarKey: key })
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    if (old?.key) await blobs.delete(old.key);
    return c.json({ avatarUrl: avatarUrl(me.workspaceId, me.userId, key) ?? "" });
  });

  app.delete(`${WORKSPACE}/me/avatar`, async (c) => {
    const me = requireMember(c);
    const { db, blobs } = c.get("deps");
    const [old] = await db
      .select({ key: members.avatarKey })
      .from(members)
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    await db
      .update(members)
      .set({ avatarKey: null })
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    if (old?.key) await blobs.delete(old.key);
    return c.body(null, 204);
  });

  app.get(`${WORKSPACE}/people/:personId/avatar`, async (c) => {
    const me = requireMember(c);
    const { db, blobs } = c.get("deps");
    const [row] = await db
      .select({ key: members.avatarKey })
      .from(members)
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, param(c, "personId"))));
    const blob = row?.key ? await blobs.get(row.key) : null;
    if (!blob) throw notFound("No avatar");
    return imageResponse(blob, c.req.header("if-none-match"));
  });

  app.put(`${WORKSPACE}/logo`, async (c) => {
    const me = requirePermission(c, "configure");
    const img = decodeImage(await readJson(c, image));
    const { db, blobs } = c.get("deps");
    const workspace = await loadWorkspace(c);
    const key = `workspaces/${me.workspaceId}/logo-${randomId(10)}`;
    await blobs.put(key, img.bytes, img.contentType);
    await db.update(workspaces).set({ logoKey: key }).where(eq(workspaces.id, me.workspaceId));
    if (workspace.logoKey) await blobs.delete(workspace.logoKey);
    return c.json({ logo: logoUrl(me.workspaceId, key) ?? "" });
  });

  app.delete(`${WORKSPACE}/logo`, async (c) => {
    const me = requirePermission(c, "configure");
    const { db, blobs } = c.get("deps");
    const workspace = await loadWorkspace(c);
    await db.update(workspaces).set({ logoKey: null }).where(eq(workspaces.id, me.workspaceId));
    if (workspace.logoKey) await blobs.delete(workspace.logoKey);
    return c.body(null, 204);
  });

  app.get(`${WORKSPACE}/logo`, async (c) => {
    const workspace = await loadWorkspace(c);
    const blob = workspace.logoKey ? await c.get("deps").blobs.get(workspace.logoKey) : null;
    if (!blob) throw notFound("No logo");
    return imageResponse(blob, c.req.header("if-none-match"));
  });

  app.get(`${WORKSPACE}/usage/report`, async (c) => {
    requirePermission(c, "view_usage");
    const { since } = readQuery(
      c,
      z.object({ since: z.iso.datetime({ offset: true }).or(z.iso.date()).optional() }),
    );
    const { db, now, ledger } = c.get("deps");
    const from = since ? new Date(since) : monthStart(now());
    if (Number.isNaN(from.getTime())) throw badRequest("Invalid since");
    const { workspaceId } = requireMember(c);
    const usage = await usageSince(db, workspaceId, from);
    const { defaultBudget } = await workspaceBudgetDefaults(db, workspaceId);
    const rows = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)))
      .orderBy(agents.name);
    const runsUsd = [...usage.values()].reduce((sum, u) => sum + u.costUsd, 0);
    const calls = [...usage.values()].reduce((sum, u) => sum + u.calls, 0);
    const unowned = await workspaceCallsSince(db, workspaceId, from);
    const scope = await workspaceBudgetScope(db, workspaceId);
    const counted = await ledger.spent(scope, now());
    const micros = (usd: number) => Math.round(usd * 1_000_000);
    const report: UsageReport = {
      budget: {
        capUsd: scope.limitUsd,
        countedUsd: counted,
        exhausted: micros(counted) >= micros(scope.limitUsd),
      },
      spendUsd: runsUsd + unowned.reduce((sum, k) => sum + k.costUsd, 0),
      since: from.toISOString(),
      perKind: [...(calls > 0 ? [{ kind: "model", calls, costUsd: runsUsd }] : []), ...unowned],
      agents: rows.map((a) => {
        const costUsd = usage.get(a.id)?.costUsd ?? 0;
        const budgetPerMonthUsd = budgetOf(a, defaultBudget);
        return {
          agentId: a.id,
          name: a.name,
          costUsd,
          budgetPerMonthUsd,
          budgetInherited: a.budgetPerMonthUsd === null,
          budgetSpentPct: budgetPerMonthUsd > 0 ? Math.round((costUsd / budgetPerMonthUsd) * 1000) / 10 : 0,
        };
      }),
    };
    return c.json(report);
  });
}
