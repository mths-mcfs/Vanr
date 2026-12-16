// Sectors over HTTP: CRUD, the kill switch, members, grants and the month's budget. The rules of who may do what
// live in sectors.ts; a sector of another workspace answers 404, like one that doesn't exist. The cap, the spend and
// the holds are for whoever may `view_usage` (admins), as with agents: anyone else reads the cap as null.
import type { SectorExecutionProfile, SectorInput, SectorPatch, SectorPolicy } from "@vanr/contract";
import { can } from "@vanr/contract";
import { BROWSER_LEVELS, SITES_MAX, siteRule } from "@vanr/engine/browser-policy";
import type { Db } from "@vanr/engine/db";
import { findModel } from "@vanr/engine/models/catalog";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "../context";
import { badRequest, forbidden, param, readJson, readQuery } from "../http";
import { credentialOf } from "../models";
import { sectorChanged } from "../realtime/signals";
import { commandPolicyInput } from "../runners/approval";
import {
  archiveSector,
  createSector,
  deleteSector,
  grantsOf,
  grantToSector,
  membersOf,
  pauseSector,
  removeSectorMember,
  resumeSector,
  revokeSectorGrant,
  type SectorRow,
  sectorAccess,
  sectorBudget,
  sectorsOf,
  setSectorGrantPolicy,
  setSectorMember,
  toSector,
  toSectorGrant,
  toSectorMember,
  updateSector,
} from "../sectors";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const SECTOR = `${WORKSPACE}/sectors/:sectorId`;

/** A monthly cap: a finite amount of at least 0, or null for none. */
const budget = z.number().finite().min(0).max(1_000_000).nullable();

const policy = z
  .object({
    browser: z
      .object({ level: z.enum(BROWSER_LEVELS), sites: z.array(siteRule).max(SITES_MAX * 2) })
      .strict()
      .optional(),
    commands: commandPolicyInput.strict().optional(),
    requireSandbox: z.boolean().optional(),
    secretAllowlist: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  })
  .strict() satisfies z.ZodType<SectorPolicy>;

const modelId = z.string().trim().min(1).max(120);

async function validateSectorProfileModels(
  db: Db,
  workspaceId: string,
  credentialId: string | null,
  profile: SectorExecutionProfile | undefined,
): Promise<void> {
  if (!profile) return;
  const entries = (
    [
      ["model", profile.model],
      ["fastModel", profile.fastModel],
    ] as const
  ).filter((entry): entry is readonly ["model" | "fastModel", string] => entry[1] !== undefined);
  if (entries.length === 0) return;
  const cred = await credentialOf(db, { workspaceId, credentialId });
  if (cred && !cred.revokedAt && cred.provider === "custom") {
    const customIds = new Set((cred.extra.customModels ?? []).map((m) => m.id));
    for (const [field, id] of entries) {
      if (!customIds.has(id)) {
        throw badRequest("The sector's credential does not run this model", { field, provider: "custom" });
      }
    }
    return;
  }
  for (const [field, id] of entries) {
    if (findModel(id) === null) throw badRequest("Unknown model", { field });
  }
}

/** How the sector's own calls run. Strict: harness fields are refused, not dropped. */
const executionProfile = z
  .object({
    model: modelId.optional(),
    fastModel: modelId.optional(),
    effort: z.enum(["low", "medium", "high"]).optional(),
    maxTokens: z.number().int().min(1).max(64_000).optional(),
    maxConcurrency: z.number().int().min(1).max(50).nullable().optional(),
    credentialId: z.string().min(1).max(64).nullable().optional(),
    runnerId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict() satisfies z.ZodType<SectorExecutionProfile>;

/** A grant's limits (quotas, allowed operations): a JSON object of at most 8 KB. */
const grantPolicy = z
  .record(z.string(), z.unknown())
  .refine((p) => JSON.stringify(p).length <= 8192, "The grant's limits are too large");

const name = z.string().trim().min(1).max(80);
const description = z.string().max(2000);

const access = (c: Ctx) => sectorAccess(c.get("deps").db, requireMember(c), param(c, "sectorId"));

/** Tells the workspace's browsers the sector changed (its row, members or grants), and hands the row on. */
function changed(c: Ctx, row: SectorRow): SectorRow {
  sectorChanged(c.get("deps"), row.workspaceId, row.id);
  return row;
}

/** The sector as the caller may see it. */
const shown = (c: Ctx, row: SectorRow) => ({
  sector: toSector(row, can(requireMember(c).role, "view_usage")),
});

export function registerSectors(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/sectors`, async (c) => {
    const me = requireMember(c);
    const { archived } = readQuery(c, z.object({ archived: z.enum(["0", "1"]).optional() }));
    const rows = await sectorsOf(c.get("deps").db, me.workspaceId, { archived: archived === "1" });
    const money = can(me.role, "view_usage");
    return c.json({ sectors: rows.map((row) => toSector(row, money)) });
  });

  app.post(`${WORKSPACE}/sectors`, async (c) => {
    const me = requirePermission(c, "configure");
    const input = await readJson(
      c,
      z
        .object({
          name,
          slug: z.string().optional(),
          description: description.optional(),
          budgetPerMonthUsd: budget.optional(),
          policy: policy.optional(),
          executionProfile: executionProfile.optional(),
        })
        .strict() satisfies z.ZodType<SectorInput>,
    );
    const { db, now } = c.get("deps");
    await validateSectorProfileModels(
      db,
      me.workspaceId,
      input.executionProfile?.credentialId ?? null,
      input.executionProfile,
    );
    const row = await createSector(db, { ...input, workspaceId: me.workspaceId, by: me.userId, at: now() });
    sectorChanged(c.get("deps"), row.workspaceId, row.id);
    return c.json(shown(c, row), 201);
  });

  app.get(SECTOR, async (c) => {
    const { sector } = await access(c);
    return c.json(shown(c, sector));
  });

  app.patch(SECTOR, async (c) => {
    const a = await access(c);
    const patch = await readJson(
      c,
      z
        .object({
          name: name.optional(),
          description: description.optional(),
          budgetPerMonthUsd: budget.optional(),
          policy: policy.optional(),
          executionProfile: executionProfile.optional(),
        })
        .strict() satisfies z.ZodType<SectorPatch>,
    );
    const { db, now } = c.get("deps");
    if (patch.executionProfile) {
      if (!a.manage) throw forbidden();
      if (patch.executionProfile.credentialId !== undefined && !a.admin) {
        throw forbidden("Only an admin sets a sector's credential, runner and concurrency limit");
      }
      const effectiveCredentialId =
        patch.executionProfile.credentialId === undefined
          ? (a.sector.executionProfile.credentialId ?? null)
          : patch.executionProfile.credentialId;
      await validateSectorProfileModels(
        db,
        a.sector.workspaceId,
        effectiveCredentialId,
        patch.executionProfile,
      );
    }
    return c.json(shown(c, changed(c, await updateSector(db, a, patch, now()))));
  });

  // Delete only works for a sector with no history (409 `sector.has_history`): archive keeps it.
  app.delete(SECTOR, async (c) => {
    const a = await access(c);
    await deleteSector(c.get("deps").db, a);
    changed(c, a.sector);
    return c.body(null, 204);
  });

  app.post(`${SECTOR}/archive`, async (c) => {
    const a = await access(c);
    const { db, now } = c.get("deps");
    return c.json(shown(c, changed(c, await archiveSector(db, a, now()))));
  });

  app.post(`${SECTOR}/pause`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    const { reason } = await readJson(
      c,
      z.object({ reason: z.string().trim().max(500).nullable().optional() }).strict(),
    );
    const { db, now } = c.get("deps");
    const row = await pauseSector(db, a, { by: me.userId, reason: reason || null, at: now() });
    return c.json(shown(c, changed(c, row)));
  });

  app.post(`${SECTOR}/resume`, async (c) => {
    const a = await access(c);
    const deps = c.get("deps");
    const row = await resumeSector(deps.db, a, deps.now());
    // Committed: the sector's paused process runs look again now, not at their next check.
    await deps.processes?.resumeSectorPaused(row.workspaceId, row.id);
    return c.json(shown(c, changed(c, row)));
  });

  // The month's spend and holds: whoever sees the workspace's usage.
  app.get(`${SECTOR}/budget`, async (c) => {
    const a = await access(c);
    const me = requirePermission(c, "view_usage");
    const { db, now } = c.get("deps");
    const status = await sectorBudget(db).status({
      workspaceId: me.workspaceId,
      sectorId: a.sector.id,
      at: now(),
    });
    return c.json({ budget: status });
  });

  app.get(`${SECTOR}/members`, async (c) => {
    const a = await access(c);
    if (!a.member) throw forbidden();
    return c.json({ members: (await membersOf(c.get("deps").db, a.sector)).map(toSectorMember) });
  });

  app.put(`${SECTOR}/members/:userId`, async (c) => {
    const a = await access(c);
    const { role } = await readJson(c, z.object({ role: z.enum(["lead", "member"]) }).strict());
    const { db, now, wikiLive } = c.get("deps");
    const targetUserId = param(c, "userId");
    const row = await setSectorMember(db, a, { userId: targetUserId, role, at: now() });
    await wikiLive.recheckUser(a.sector.workspaceId, targetUserId);
    changed(c, a.sector);
    return c.json({ member: toSectorMember(row) });
  });

  app.delete(`${SECTOR}/members/:userId`, async (c) => {
    const a = await access(c);
    const { db, wikiLive } = c.get("deps");
    const targetUserId = param(c, "userId");
    await removeSectorMember(db, a, targetUserId);
    await wikiLive.recheckUser(a.sector.workspaceId, targetUserId);
    changed(c, a.sector);
    return c.body(null, 204);
  });

  app.get(`${SECTOR}/grants`, async (c) => {
    const a = await access(c);
    if (!a.member) throw forbidden();
    const { revoked } = readQuery(c, z.object({ revoked: z.enum(["0", "1"]).optional() }));
    const rows = await grantsOf(c.get("deps").db, a.sector, { revoked: revoked === "1" });
    return c.json({ grants: rows.map(toSectorGrant) });
  });

  app.post(`${SECTOR}/grants`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    const input = await readJson(
      c,
      z
        .object({
          resourceKind: z.enum([
            "connection",
            "credential",
            "data_source",
            "database",
            "mail_connection",
            "runner",
            "runner_folder",
          ]),
          resourceId: z.string().min(1).max(1024),
          mode: z.enum(["read", "use", "write"]).default("use"),
          policy: grantPolicy.optional(),
        })
        .strict(),
    );
    const { db, now } = c.get("deps");
    const row = await grantToSector(db, a, { ...input, by: me.userId, at: now() });
    changed(c, a.sector);
    return c.json({ grant: toSectorGrant(row) }, 201);
  });

  app.patch(`${SECTOR}/grants/:grantId`, async (c) => {
    const a = await access(c);
    const { policy } = await readJson(c, z.object({ policy: grantPolicy }).strict());
    const row = await setSectorGrantPolicy(c.get("deps").db, a, { grantId: param(c, "grantId"), policy });
    changed(c, a.sector);
    return c.json({ grant: toSectorGrant(row) });
  });

  app.delete(`${SECTOR}/grants/:grantId`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    const { db, now } = c.get("deps");
    const row = await revokeSectorGrant(db, a, { grantId: param(c, "grantId"), by: me.userId, at: now() });
    changed(c, a.sector);
    return c.json({ grant: toSectorGrant(row) });
  });
}

// The same checks for the Principal Agent's sector tools (runtime/coordinator/sectors.ts).
export {
  budget as sectorBudgetInput,
  executionProfile as sectorProfileInput,
  grantPolicy as sectorGrantPolicyInput,
  policy as sectorPolicyInput,
};
