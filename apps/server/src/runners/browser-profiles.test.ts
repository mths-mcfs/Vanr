import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BrowserInterventionDecisionPayload } from "@vanr/contract";
import { SITES_MAX } from "@vanr/core/browser-policy";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import { testDatabaseUrl } from "../../test/postgres";
import { HttpError } from "../http";
import { createWorkspace, joinWorkspace } from "../members";
import { verifyBrowserResumeState } from "../processes/browser-step";
import {
  acquireBrowserSessionLease,
  archiveBrowserProfile,
  BROWSER_PROFILE_KEY_RE,
  createBrowserProfile,
  DEFAULT_HUMAN_WAIT_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_CONCURRENT_BROWSERS,
  enterBrowserHumanWait,
  expireStaleBrowserSessions,
  getBrowserProfile,
  listBrowserProfiles,
  releaseBrowserSessionLease,
  resumeBrowserSessionLease,
  updateBrowserProfile,
} from "./browser-profiles";

let opened: OpenDb;
let wsA = "";
let wsB = "";
let seq = 0;

const ownerId = "u_bp_owner";
const memberId = "u_bp_member";
const outsiderId = "u_bp_outsider";

const baseTime = new Date("2026-02-01T10:00:00.000Z");
const at = (offsetMs: number) => new Date(baseTime.getTime() + offsetMs);

async function expectHttpError(promise: Promise<unknown>, status: HttpError["status"], code: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const http = caught as HttpError;
  expect(http.status).toBe(status);
  expect(http.code).toBe(code);
}

async function seedRunner(
  workspaceId: string,
  pairedByUserId: string,
  overrides: Partial<typeof schema.runners.$inferInsert> = {},
) {
  const id = `rnr_bp_${++seq}`;
  await opened.db.insert(schema.runners).values({
    id,
    workspaceId,
    name: `runner-${id}`,
    tokenHash: `tok_${id}`,
    storeKey: `key_${id}`,
    pairedByUserId,
    ...overrides,
  });
  return id;
}

async function seedSector(workspaceId: string, overrides: Partial<typeof schema.sectors.$inferInsert> = {}) {
  const id = `sec_bp_${++seq}`;
  await opened.db.insert(schema.sectors).values({
    id,
    workspaceId,
    name: `sector-${id}`,
    slug: `sector-${id}`,
    ...overrides,
  });
  return id;
}

async function seedRunnerGrant(
  workspaceId: string,
  sectorId: string,
  runnerId: string,
  mode: "read" | "use" | "write" = "use",
  revokedAt: Date | null = null,
) {
  const id = `sg_bp_${++seq}`;
  await opened.db.insert(schema.sectorGrants).values({
    id,
    workspaceId,
    sectorId,
    resourceKind: "runner",
    resourceId: runnerId,
    mode,
    revokedAt,
  });
  return id;
}

async function seedFixture(workspaceId = wsA) {
  const runnerOwner = workspaceId === wsA ? ownerId : outsiderId;
  const runnerId = await seedRunner(workspaceId, runnerOwner);
  const sectorId = await seedSector(workspaceId);
  const grantId = await seedRunnerGrant(workspaceId, sectorId, runnerId, "use");
  return { workspaceId, runnerId, sectorId, grantId };
}

async function createSampleProfile(
  fixture: { workspaceId: string; runnerId: string; sectorId: string },
  overrides: Partial<Parameters<typeof createBrowserProfile>[1]> = {},
) {
  return createBrowserProfile(opened.db, {
    workspaceId: fixture.workspaceId,
    sectorId: fixture.sectorId,
    runnerId: fixture.runnerId,
    profileKey: `prof_${++seq}`,
    label: "Portal Profile",
    now: at(seq * 1000),
    ...overrides,
  });
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values([
    { id: ownerId, name: "Owner", email: "bp-owner@example.com" },
    { id: memberId, name: "Member", email: "bp-member@example.com" },
    { id: outsiderId, name: "Outsider", email: "bp-outsider@example.com" },
  ]);
  wsA = (
    await createWorkspace(opened.db, {
      name: "BP Workspace A",
      context: "",
      user: { id: ownerId, name: "Owner" },
    })
  ).workspaceId;
  await joinWorkspace(opened.db, { workspaceId: wsA, userId: memberId, name: "Member", role: "member" });
  wsB = (
    await createWorkspace(opened.db, {
      name: "BP Workspace B",
      context: "",
      user: { id: outsiderId, name: "Outsider" },
    })
  ).workspaceId;
}, 30_000);

afterAll(() => opened?.close());

describe("browser profile CRUD and fail-closed governance", () => {
  test("exports canonical defaults and normalizes portal domains on create", async () => {
    expect(BROWSER_PROFILE_KEY_RE.test("erp_main-01")).toBe(true);
    expect(DEFAULT_MAX_CONCURRENT_BROWSERS).toBe(2);
    expect(DEFAULT_LEASE_TTL_MS).toBe(600_000);
    expect(DEFAULT_HUMAN_WAIT_TTL_MS).toBe(900_000);

    const fix = await seedFixture();
    const created = await createSampleProfile(fix, {
      profileKey: "erp_main-01",
      label: "  ERP Principal  ",
      portalDomains: ["  ERP.Example.COM ", "erp.example.com", "*.Portal.Example.org", "localhost"],
      headed: true,
      createdBy: memberId,
      now: at(0),
    });

    expect(created.id.startsWith("bp_")).toBe(true);
    expect(created.profileKey).toBe("erp_main-01");
    expect(created.label).toBe("ERP Principal");
    expect(created.portalDomains).toEqual(["erp.example.com", "*.portal.example.org", "localhost"]);
    expect(created.headed).toBe(true);
    expect(created.status).toBe("active");
    expect(created.lastUsedAt).toBeNull();
    expect(created.createdBy).toBe(memberId);
    expect(created.createdAt).toBe(at(0).toISOString());
    expect(created.updatedAt).toBe(at(0).toISOString());
  });

  test.each([
    ["empty key", { profileKey: "" }],
    ["space in key", { profileKey: "bad key" }],
    ["dot in key", { profileKey: "bad.key" }],
    ["overlong key", { profileKey: "a".repeat(65) }],
    ["blank label", { label: "   " }],
    ["url instead of domain", { portalDomains: ["https://example.com"] }],
    ["domain with path", { portalDomains: ["example.com/login"] }],
    ["overlong domain", { portalDomains: [`${"a".repeat(250)}.com`] }],
    [
      "too many domains",
      { portalDomains: Array.from({ length: SITES_MAX + 1 }, (_, i) => `d${i}.example.com`) },
    ],
  ])("rejects invalid create input: %s", async (_name, patch) => {
    const fix = await seedFixture();
    await expectHttpError(createSampleProfile(fix, patch), 400, "invalid_request");
  });

  test.each([
    [
      "non-member creator",
      async () => ({ ...(await seedFixture()), createdBy: outsiderId }),
      403,
      "forbidden",
    ],
    ["missing runner", async () => ({ ...(await seedFixture()), runnerId: "rnr_missing" }), 404, "not_found"],
    [
      "revoked runner",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId, { revokedAt: at(0) });
        const sectorId = await seedSector(wsA);
        await seedRunnerGrant(wsA, sectorId, runnerId, "use");
        return { workspaceId: wsA, runnerId, sectorId };
      },
      404,
      "not_found",
    ],
    [
      "removed runner",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId, { removedAt: at(0) });
        const sectorId = await seedSector(wsA);
        await seedRunnerGrant(wsA, sectorId, runnerId, "write");
        return { workspaceId: wsA, runnerId, sectorId };
      },
      404,
      "not_found",
    ],
    [
      "cross-workspace runner",
      async () => {
        const runnerB = await seedRunner(wsB, outsiderId);
        const sectorA = await seedSector(wsA);
        await seedRunnerGrant(wsA, sectorA, runnerB, "use");
        return { workspaceId: wsA, runnerId: runnerB, sectorId: sectorA };
      },
      404,
      "not_found",
    ],
    ["missing sector", async () => ({ ...(await seedFixture()), sectorId: "sec_missing" }), 404, "not_found"],
    [
      "archived sector",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId);
        const sectorId = await seedSector(wsA, { archivedAt: at(0) });
        await seedRunnerGrant(wsA, sectorId, runnerId, "use");
        return { workspaceId: wsA, runnerId, sectorId };
      },
      404,
      "not_found",
    ],
    [
      "paused sector",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId);
        const sectorId = await seedSector(wsA, { status: "paused" });
        await seedRunnerGrant(wsA, sectorId, runnerId, "use");
        return { workspaceId: wsA, runnerId, sectorId };
      },
      409,
      "browser_profile.sector_paused",
    ],
    [
      "missing runner grant",
      async () => ({
        workspaceId: wsA,
        runnerId: await seedRunner(wsA, ownerId),
        sectorId: await seedSector(wsA),
      }),
      403,
      "forbidden",
    ],
    [
      "revoked runner grant",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId);
        const sectorId = await seedSector(wsA);
        await seedRunnerGrant(wsA, sectorId, runnerId, "write", at(0));
        return { workspaceId: wsA, runnerId, sectorId };
      },
      403,
      "forbidden",
    ],
    [
      "read-only runner grant",
      async () => {
        const runnerId = await seedRunner(wsA, ownerId);
        const sectorId = await seedSector(wsA);
        await seedRunnerGrant(wsA, sectorId, runnerId, "read");
        return { workspaceId: wsA, runnerId, sectorId };
      },
      403,
      "forbidden",
    ],
  ])("enforces fail-closed governance on create: %s", async (_name, setup, status, code) => {
    const args = await setup();
    await expectHttpError(
      createBrowserProfile(opened.db, {
        workspaceId: args.workspaceId,
        sectorId: args.sectorId,
        runnerId: args.runnerId,
        profileKey: `gov_${++seq}`,
        label: "Governed",
        createdBy: "createdBy" in args ? String(args.createdBy) : ownerId,
      }),
      status as HttpError["status"],
      code,
    );
  });

  test("allows same profileKey across sectors, rejects duplicate in same sector, and isolates workspaces", async () => {
    const fixA1 = await seedFixture(wsA);
    const fixA2 = await seedFixture(wsA);
    const fixB = await seedFixture(wsB);

    const p1 = await createSampleProfile(fixA1, { profileKey: "shared_key", now: at(100) });
    const p2 = await createSampleProfile(fixA2, { profileKey: "shared_key", now: at(200) });
    const pB = await createSampleProfile(fixB, { profileKey: "shared_key", now: at(300) });

    await expectHttpError(
      createSampleProfile(fixA1, { profileKey: "shared_key" }),
      409,
      "browser_profile.duplicate_key",
    );

    expect(await getBrowserProfile(opened.db, { workspaceId: wsA, profileId: p1.id })).toEqual(p1);
    expect(
      await getBrowserProfile(opened.db, { workspaceId: wsA, profileId: p1.id, sectorId: fixA2.sectorId }),
    ).toBeNull();
    expect(await getBrowserProfile(opened.db, { workspaceId: wsA, profileId: pB.id })).toBeNull();

    const bySector = await listBrowserProfiles(opened.db, { workspaceId: wsA, sectorId: fixA1.sectorId });
    expect(bySector.map((p) => p.id)).toEqual([p1.id]);

    const byRunner = await listBrowserProfiles(opened.db, { workspaceId: wsA, runnerId: fixA2.runnerId });
    expect(byRunner.map((p) => p.id)).toEqual([p2.id]);

    const wsBList = await listBrowserProfiles(opened.db, { workspaceId: wsB });
    expect(wsBList.map((p) => p.id)).toEqual([pB.id]);

    await expectHttpError(
      updateBrowserProfile(opened.db, { workspaceId: wsB, profileId: p1.id, label: "Stolen" }),
      404,
      "not_found",
    );
    await expectHttpError(
      archiveBrowserProfile(opened.db, { workspaceId: wsB, profileId: p1.id }),
      404,
      "not_found",
    );
    await expectHttpError(
      updateBrowserProfile(opened.db, { workspaceId: wsA, profileId: p1.id }),
      400,
      "invalid_request",
    );
  });

  test("handles deterministic list ordering, disable/archive lease checks, stale auto-expiry, and reactivation governance", async () => {
    const fix = await seedFixture();
    const p1 = await createSampleProfile(fix, { profileKey: "ord_1", now: at(500) });
    const p2 = await createSampleProfile(fix, { profileKey: "ord_2", now: at(500) });
    const p3 = await createSampleProfile(fix, { profileKey: "ord_3", now: at(600) });

    const expectedOrder = [p1.id, p2.id].sort();
    const listed = await listBrowserProfiles(opened.db, { workspaceId: wsA, sectorId: fix.sectorId });
    expect(listed.map((p) => p.id)).toEqual([...expectedOrder, p3.id]);

    const leased = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p1.id,
      ttlMs: 5_000,
      now: at(1_000),
    });
    expect(leased.ok).toBe(true);

    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p1.id,
        status: "disabled",
        now: at(2_000),
      }),
      409,
      "browser_profile.lease_active",
    );
    await expectHttpError(
      archiveBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p1.id,
        now: at(2_000),
      }),
      409,
      "browser_profile.lease_active",
    );

    const disabled = await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      label: "Disabled Portal",
      status: "disabled",
      now: at(6_000),
    });
    expect(disabled.status).toBe("disabled");
    expect(disabled.label).toBe("Disabled Portal");

    const relabeledDisabled = await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      label: "Still Disabled",
      now: at(6_500),
    });
    expect(relabeledDisabled.status).toBe("disabled");
    expect(relabeledDisabled.label).toBe("Still Disabled");

    await opened.db
      .update(schema.sectorGrants)
      .set({ revokedAt: at(7_000) })
      .where(eq(schema.sectorGrants.id, fix.grantId));
    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p1.id,
        status: "active",
        now: at(8_000),
      }),
      403,
      "forbidden",
    );

    await seedRunnerGrant(wsA, fix.sectorId, fix.runnerId, "write");
    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, fix.sectorId));
    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p1.id,
        status: "active",
        now: at(8_500),
      }),
      409,
      "browser_profile.sector_paused",
    );

    await opened.db
      .update(schema.sectors)
      .set({ status: "active" })
      .where(eq(schema.sectors.id, fix.sectorId));
    const reactivated = await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      status: "active",
      now: at(9_000),
    });
    expect(reactivated.status).toBe("active");

    await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      status: "disabled",
      now: at(9_100),
    });
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: at(9_200) })
      .where(eq(schema.runners.id, fix.runnerId));
    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p1.id,
        status: "active",
        now: at(9_300),
      }),
      404,
      "not_found",
    );
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: null })
      .where(eq(schema.runners.id, fix.runnerId));
    await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      status: "active",
      now: at(9_400),
    });

    const leaseForArchive = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p2.id,
      ttlMs: 3_000,
      now: at(10_000),
    });
    expect(leaseForArchive.ok).toBe(true);
    const archived = await archiveBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p2.id,
      now: at(13_000),
    });
    expect(archived.status).toBe("archived");
    const archivedAgain = await archiveBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p2.id,
      now: at(14_000),
    });
    expect(archivedAgain).toEqual(archived);
    const noOpUpdate = await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: p2.id,
      status: "archived",
      now: at(15_000),
    });
    expect(noOpUpdate).toEqual(archived);

    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p2.id,
        status: "active",
        now: at(15_000),
      }),
      409,
      "browser_profile.archived",
    );
    await expectHttpError(
      updateBrowserProfile(opened.db, {
        workspaceId: wsA,
        profileId: p2.id,
        label: "Rename archived",
        now: at(15_000),
      }),
      409,
      "browser_profile.archived",
    );

    const activeOnly = await listBrowserProfiles(opened.db, { workspaceId: wsA, sectorId: fix.sectorId });
    expect(activeOnly.map((p) => p.id)).toEqual([p1.id, p3.id]);
    const withArchived = await listBrowserProfiles(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      includeArchived: true,
    });
    expect(withArchived.length).toBe(3);
    const onlyArchived = await listBrowserProfiles(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      status: "archived",
    });
    expect(onlyArchived.map((p) => p.id)).toEqual([p2.id]);
  });
});

describe("browser session lease concurrency and lifecycle", () => {
  test("enforces runner slot cap, profile exclusivity, waiting_human occupancy, and stale wait expiry", async () => {
    const fix = await seedFixture();
    const p1 = await createSampleProfile(fix, { profileKey: "slot_1", headed: false });
    const p2 = await createSampleProfile(fix, { profileKey: "slot_2", headed: true });
    const p3 = await createSampleProfile(fix, { profileKey: "slot_3" });
    const p4 = await createSampleProfile(fix, { profileKey: "slot_4" });

    const a1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p1.id,
      holderRunId: "run_1",
      headed: true,
      ttlMs: 60_000,
      now: at(1_000),
    });
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;
    expect(a1.lease.id.startsWith("bsl_")).toBe(true);
    expect(a1.lease.generation).toBe(1);
    expect(a1.lease.headed).toBe(true);
    expect(a1.lease.holderRunId).toBe("run_1");
    expect(a1.profile.lastUsedAt).toBe(at(1_000).toISOString());

    const busy = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p1.id,
      now: at(2_000),
    });
    expect(busy).toEqual({ ok: false, reason: "profile_busy", lease: a1.lease });

    const oneSlotCap = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p2.id,
      maxConcurrentBrowsers: 1,
      now: at(2_000),
    });
    expect(oneSlotCap).toEqual({
      ok: false,
      reason: "no_slot",
      activeCount: 1,
      maxConcurrentBrowsers: 1,
    });

    const a2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p2.id,
      ttlMs: 60_000,
      now: at(2_000),
    });
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    expect(a2.lease.generation).toBe(1);
    expect(a2.lease.headed).toBe(true);

    const noSlot = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p3.id,
      now: at(3_000),
    });
    expect(noSlot).toEqual({
      ok: false,
      reason: "no_slot",
      activeCount: 2,
      maxConcurrentBrowsers: 2,
    });

    const waited = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      humanWaitMs: 10_000,
      pageFingerprint: "fp_wait",
      now: at(4_000),
    });
    expect(waited.ok).toBe(true);

    const stillBlocked = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p3.id,
      now: at(5_000),
    });
    expect(stillBlocked).toEqual({
      ok: false,
      reason: "no_slot",
      activeCount: 2,
      maxConcurrentBrowsers: 2,
    });

    const a3Custom = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p3.id,
      maxConcurrentBrowsers: 3,
      ttlMs: 60_000,
      now: at(6_000),
    });
    expect(a3Custom.ok).toBe(true);

    const a4AfterExpiry = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p4.id,
      maxConcurrentBrowsers: 3,
      ttlMs: 60_000,
      now: at(14_000),
    });
    expect(a4AfterExpiry.ok).toBe(true);

    const [expiredRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, a1.lease.id));
    expect(expiredRow?.state).toBe("expired");
    expect(expiredRow?.releasedAt?.toISOString()).toBe(at(14_000).toISOString());

    const waitToRelease = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a2.lease.id,
      expectedGeneration: 1,
      humanWaitMs: 30_000,
      now: at(15_000),
    });
    expect(waitToRelease.ok).toBe(true);
    const releasedWait = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a2.lease.id,
      expectedGeneration: 1,
      now: at(16_000),
    });
    expect(releasedWait.ok).toBe(true);
    if (releasedWait.ok) expect(releasedWait.releasedNow).toBe(true);
    const reusedSlot = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p1.id,
      maxConcurrentBrowsers: 3,
      ttlMs: 60_000,
      now: at(17_000),
    });
    expect(reusedSlot.ok).toBe(true);
    if (reusedSlot.ok) expect(reusedSlot.lease.generation).toBe(2);
  });

  test("returns typed refusals when acquiring against unavailable profile, sector, runner, or grant", async () => {
    const fix = await seedFixture();
    const otherSector = await seedSector(wsA);
    const activeProfile = await createSampleProfile(fix, { profileKey: "acq_active" });
    const disabledProfile = await createSampleProfile(fix, { profileKey: "acq_disabled" });
    await updateBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: disabledProfile.id,
      status: "disabled",
    });

    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: otherSector,
        profileId: activeProfile.id,
      }),
    ).toEqual({ ok: false, reason: "profile_not_found" });

    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        profileId: disabledProfile.id,
      }),
    ).toEqual({ ok: false, reason: "profile_inactive", status: "disabled" });

    await opened.db
      .update(schema.sectorGrants)
      .set({ mode: "read" })
      .where(eq(schema.sectorGrants.id, fix.grantId));
    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        profileId: activeProfile.id,
      }),
    ).toEqual({ ok: false, reason: "no_runner_grant" });

    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, fix.sectorId));
    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        profileId: activeProfile.id,
      }),
    ).toEqual({ ok: false, reason: "sector_unavailable" });

    await opened.db
      .update(schema.runners)
      .set({ revokedAt: at(100) })
      .where(eq(schema.runners.id, fix.runnerId));
    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        profileId: activeProfile.id,
      }),
    ).toEqual({ ok: false, reason: "runner_unavailable" });
  });

  test("runs human-wait, verifyBrowserResumeState, fenced generation resume, and monotonic next acquire", async () => {
    const fix = await seedFixture();
    const profile = await createSampleProfile(fix, { profileKey: "resume_flow" });

    const acquired = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      holderRunId: "pr_1",
      ttlMs: 10_000,
      now: at(0),
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    expect(acquired.lease.generation).toBe(1);

    const wrongWaitGen = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: acquired.lease.id,
      expectedGeneration: 99,
      now: at(1_000),
    });
    expect(wrongWaitGen).toEqual({ ok: false, reason: "stale_generation", lease: acquired.lease });

    const waiting = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: acquired.lease.id,
      expectedGeneration: 1,
      humanWaitMs: 30_000,
      pageFingerprint: "fp_1",
      now: at(2_000),
    });
    expect(waiting.ok).toBe(true);
    if (!waiting.ok) return;
    expect(waiting.lease.state).toBe("waiting_human");
    expect(waiting.lease.generation).toBe(1);
    expect(waiting.lease.humanWaitUntil).toBe(at(32_000).toISOString());
    expect(waiting.lease.expiresAt).toBe(at(32_000).toISOString());
    expect(waiting.lease.pageFingerprint).toBe("fp_1");

    const duplicateWait = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: acquired.lease.id,
      expectedGeneration: 1,
      now: at(3_000),
    });
    expect(duplicateWait).toEqual({ ok: false, reason: "invalid_state", lease: waiting.lease });

    const payload: BrowserInterventionDecisionPayload = {
      generation: waiting.lease.generation,
      instructions: "Complete MFA",
      interventionId: "bi_1",
      kind: "login",
      leaseId: waiting.lease.id,
      pageFingerprint: waiting.lease.pageFingerprint,
      processRunId: "pr_1",
      profileId: profile.id,
      runnerId: fix.runnerId,
      stepId: "step_1",
      url: "https://erp.example.com/mfa",
    };
    expect(
      verifyBrowserResumeState({
        lease: waiting.lease,
        payload,
        expectedSectorId: fix.sectorId,
        currentUrl: "https://erp.example.com/mfa",
        currentPageFingerprint: "fp_1",
        now: at(4_000).getTime(),
      }),
    ).toEqual({ ok: true });

    const wrongResumeGen = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: 0,
      now: at(4_000),
    });
    expect(wrongResumeGen).toEqual({ ok: false, reason: "stale_generation", lease: waiting.lease });

    const resumed = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: payload.generation,
      ttlMs: 20_000,
      now: at(5_000),
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.lease.state).toBe("active");
    expect(resumed.lease.generation).toBe(2);
    expect(resumed.lease.humanWaitUntil).toBeNull();
    expect(resumed.lease.expiresAt).toBe(at(25_000).toISOString());
    expect(resumed.lease.pageFingerprint).toBe("fp_1");

    const rewait = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: 2,
      humanWaitMs: 30_000,
      now: at(5_100),
    });
    expect(rewait.ok).toBe(true);
    if (!rewait.ok) return;
    expect(rewait.lease.pageFingerprint).toBe("fp_1");

    const resumedCleared = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: 2,
      ttlMs: 20_000,
      pageFingerprint: null,
      now: at(5_200),
    });
    expect(resumedCleared.ok).toBe(true);
    if (!resumedCleared.ok) return;
    expect(resumedCleared.lease.generation).toBe(3);
    expect(resumedCleared.lease.pageFingerprint).toBeNull();

    const updatedProfile = await getBrowserProfile(opened.db, {
      workspaceId: wsA,
      profileId: profile.id,
    });
    expect(updatedProfile?.lastUsedAt).toBe(at(5_200).toISOString());

    const duplicateResume = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: 1,
      now: at(6_000),
    });
    expect(duplicateResume).toEqual({ ok: false, reason: "stale_generation", lease: resumedCleared.lease });

    const resumeWhileActive = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: waiting.lease.id,
      expectedGeneration: 3,
      now: at(6_000),
    });
    expect(resumeWhileActive).toEqual({ ok: false, reason: "invalid_state", lease: resumedCleared.lease });

    const badRelease = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: resumedCleared.lease.id,
      expectedGeneration: 2,
      now: at(7_000),
    });
    expect(badRelease).toEqual({ ok: false, reason: "stale_generation", lease: resumedCleared.lease });

    const released = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: resumedCleared.lease.id,
      expectedGeneration: 3,
      now: at(7_000),
    });
    expect(released.ok).toBe(true);
    if (!released.ok) return;
    expect(released.releasedNow).toBe(true);
    expect(released.lease.state).toBe("released");
    expect(released.lease.releasedAt).toBe(at(7_000).toISOString());

    const releasedAgain = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: resumedCleared.lease.id,
      expectedGeneration: 99,
      now: at(8_000),
    });
    expect(releasedAgain).toEqual({ ok: true, lease: released.lease, releasedNow: false });

    const nextAcquire = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      now: at(9_000),
    });
    expect(nextAcquire.ok).toBe(true);
    if (!nextAcquire.ok) return;
    expect(nextAcquire.lease.generation).toBe(4);
  });

  test("expires waiting_human on humanWaitUntil, blocks resume on governance loss, and makes release of expired idempotent", async () => {
    const fix = await seedFixture();
    const profile = await createSampleProfile(fix, { profileKey: "resume_guards" });
    const a1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      ttlMs: 120_000,
      now: at(0),
    });
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;

    const w1 = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      humanWaitMs: 5_000,
      now: at(1_000),
    });
    expect(w1.ok).toBe(true);
    if (!w1.ok) return;
    expect(w1.lease.expiresAt).toBe(at(120_000).toISOString());
    expect(w1.lease.humanWaitUntil).toBe(at(6_000).toISOString());

    const expiredResume = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(6_000),
    });
    expect(expiredResume.ok).toBe(false);
    if (expiredResume.ok) return;
    expect(expiredResume.reason).toBe("lease_expired");
    if (expiredResume.reason !== "lease_expired") return;
    expect(expiredResume.lease.state).toBe("expired");
    expect(expiredResume.lease.releasedAt).toBe(at(6_000).toISOString());

    const releaseExpired = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(7_000),
    });
    expect(releaseExpired).toEqual({ ok: true, lease: expiredResume.lease, releasedNow: false });

    const a2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      now: at(8_000),
    });
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a2.lease.id,
      expectedGeneration: 2,
      humanWaitMs: 60_000,
      now: at(9_000),
    });

    await opened.db
      .update(schema.sectorGrants)
      .set({ revokedAt: at(10_000) })
      .where(eq(schema.sectorGrants.id, fix.grantId));
    expect(
      await resumeBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        leaseId: a2.lease.id,
        expectedGeneration: 2,
        now: at(11_000),
      }),
    ).toEqual({ ok: false, reason: "no_runner_grant" });

    await seedRunnerGrant(wsA, fix.sectorId, fix.runnerId, "use");
    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, fix.sectorId));
    expect(
      await resumeBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        leaseId: a2.lease.id,
        expectedGeneration: 2,
        now: at(11_000),
      }),
    ).toEqual({ ok: false, reason: "sector_unavailable" });

    await opened.db
      .update(schema.sectors)
      .set({ status: "active" })
      .where(eq(schema.sectors.id, fix.sectorId));
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: at(12_000) })
      .where(eq(schema.runners.id, fix.runnerId));
    expect(
      await resumeBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        leaseId: a2.lease.id,
        expectedGeneration: 2,
        now: at(13_000),
      }),
    ).toEqual({ ok: false, reason: "runner_unavailable" });
  });

  test("supports scoped and global expireStaleBrowserSessions sweeps without touching fresh leases", async () => {
    const fix1 = await seedFixture(wsA);
    const fix2 = await seedFixture(wsA);
    const p1 = await createSampleProfile(fix1, { profileKey: "sweep_1" });
    const p2 = await createSampleProfile(fix1, { profileKey: "sweep_2" });
    const p3 = await createSampleProfile(fix2, { profileKey: "sweep_3" });
    const p4 = await createSampleProfile(fix2, { profileKey: "sweep_4" });

    const s1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix1.sectorId,
      profileId: p1.id,
      ttlMs: 1_000,
      now: at(0),
    });
    const s2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix1.sectorId,
      profileId: p2.id,
      ttlMs: 2_000,
      now: at(0),
    });
    const s3 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix2.sectorId,
      profileId: p3.id,
      ttlMs: 3_000,
      now: at(0),
    });
    const s4 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix2.sectorId,
      profileId: p4.id,
      ttlMs: 30_000,
      now: at(0),
    });
    if (!s1.ok || !s2.ok || !s3.ok || !s4.ok) throw new Error("expected leases");

    const byProfile = await expireStaleBrowserSessions(opened.db, {
      workspaceId: wsA,
      profileId: p1.id,
      now: at(5_000),
    });
    expect(byProfile.map((l) => l.id)).toEqual([s1.lease.id]);

    const byRunner = await expireStaleBrowserSessions(opened.db, {
      workspaceId: wsA,
      runnerId: fix1.runnerId,
      now: at(5_000),
    });
    expect(byRunner.map((l) => l.id)).toEqual([s2.lease.id]);

    const globalSweep = await expireStaleBrowserSessions(opened.db, { now: at(5_000) });
    expect(globalSweep.map((l) => l.id)).toEqual([s3.lease.id]);

    const fresh = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, s4.lease.id));
    expect(fresh[0]?.state).toBe("active");
    expect(fresh[0]?.releasedAt).toBeNull();

    const expiredOnWait = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix2.sectorId,
      leaseId: s4.lease.id,
      expectedGeneration: 1,
      now: at(30_000),
    });
    expect(expiredOnWait.ok).toBe(false);
    if (expiredOnWait.ok) return;
    expect(expiredOnWait.reason).toBe("lease_expired");
    if (expiredOnWait.reason !== "lease_expired") return;
    expect(expiredOnWait.lease.state).toBe("expired");

    const archivedProfile = await createSampleProfile(fix2, { profileKey: "sweep_arch" });
    await archiveBrowserProfile(opened.db, { workspaceId: wsA, profileId: archivedProfile.id });
    expect(
      await acquireBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix2.sectorId,
        profileId: archivedProfile.id,
      }),
    ).toEqual({ ok: false, reason: "profile_inactive", status: "archived" });
  });

  test("requires expectedGeneration on releaseBrowserSessionLease while keeping terminal releases idempotent", async () => {
    const fix = await seedFixture();
    const profile = await createSampleProfile(fix, { profileKey: "fence_release" });
    const a1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      now: at(0),
    });
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;
    const w1 = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(1_000),
    });
    expect(w1.ok).toBe(true);
    if (!w1.ok) return;
    const resumed = await resumeBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(2_000),
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.lease.generation).toBe(2);

    await expectHttpError(
      releaseBrowserSessionLease(opened.db, {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        leaseId: a1.lease.id,
        now: at(3_000),
      } as unknown as Parameters<typeof releaseBrowserSessionLease>[1]),
      400,
      "invalid_request",
    );

    const stale = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(3_000),
    });
    expect(stale).toEqual({ ok: false, reason: "stale_generation", lease: resumed.lease });

    const [stillActive] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, a1.lease.id));
    expect(stillActive?.state).toBe("active");
    expect(stillActive?.generation).toBe(2);
    expect(stillActive?.releasedAt).toBeNull();

    const released = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 2,
      now: at(4_000),
    });
    expect(released.ok).toBe(true);
    if (!released.ok) return;
    expect(released.releasedNow).toBe(true);

    const repeatedReleased = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      now: at(5_000),
    });
    expect(repeatedReleased).toEqual({ ok: true, lease: released.lease, releasedNow: false });

    const a2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: profile.id,
      ttlMs: 1_000,
      now: at(6_000),
    });
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    const [expired] = await expireStaleBrowserSessions(opened.db, {
      workspaceId: wsA,
      profileId: profile.id,
      now: at(8_000),
    });
    expect(expired?.state).toBe("expired");
    if (!expired) return;

    const repeatedExpired = await releaseBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a2.lease.id,
      expectedGeneration: 99,
      now: at(9_000),
    });
    expect(repeatedExpired).toEqual({ ok: true, lease: expired, releasedNow: false });
  });

  test("evaluates implicit now inside transactions after lock waits", async () => {
    const withDelayedTransaction = (db: OpenDb["db"], delayMs: number, onEntered?: (ms: number) => void) =>
      new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return (...args: Parameters<typeof target.transaction>) => {
              const [fn, config] = args;
              return target.transaction(async (tx) => {
                await Bun.sleep(delayMs);
                onEntered?.(Date.now());
                return fn(tx);
              }, config);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

    const fix = await seedFixture();
    const p1 = await createSampleProfile(fix, { profileKey: "clock_resume" });
    const p2 = await createSampleProfile(fix, { profileKey: "clock_acquire" });

    const a1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p1.id,
      ttlMs: 10_000,
    });
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;

    const w1 = await enterBrowserHumanWait(opened.db, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
      humanWaitMs: 60,
    });
    expect(w1.ok).toBe(true);
    if (!w1.ok) return;

    const expiredResume = await resumeBrowserSessionLease(withDelayedTransaction(opened.db, 120), {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      leaseId: a1.lease.id,
      expectedGeneration: 1,
    });
    expect(expiredResume.ok).toBe(false);
    if (expiredResume.ok) return;
    expect(expiredResume.reason).toBe("lease_expired");
    if (expiredResume.reason !== "lease_expired") return;
    expect(expiredResume.lease.state).toBe("expired");
    expect(expiredResume.lease.generation).toBe(1);

    let acquireTxEnteredAt = 0;
    const delayedAcquire = await acquireBrowserSessionLease(
      withDelayedTransaction(opened.db, 100, (ms) => {
        acquireTxEnteredAt = ms;
      }),
      {
        workspaceId: wsA,
        sectorId: fix.sectorId,
        profileId: p2.id,
      },
    );
    expect(delayedAcquire.ok).toBe(true);
    if (!delayedAcquire.ok) return;
    expect(acquireTxEnteredAt).toBeGreaterThan(0);
    expect(new Date(delayedAcquire.lease.acquiredAt).getTime()).toBeGreaterThanOrEqual(acquireTxEnteredAt);

    let sessionLockFinishedAt = 0;
    const dbWithDelayedSessionLock = new Proxy(opened.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (cb: (tx: Parameters<Parameters<OpenDb["db"]["transaction"]>[0]>[0]) => Promise<unknown>) =>
            target.transaction((tx) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "select") {
                    return (...selectArgs: unknown[]) => {
                      const builder = (
                        txTarget.select as unknown as (...a: unknown[]) => Record<string, unknown>
                      )(...selectArgs);
                      const origFrom = builder.from as (tbl: unknown) => Record<string, unknown>;
                      builder.from = (tbl: unknown) => {
                        const q = origFrom.call(builder, tbl);
                        if (tbl === schema.browserSessions && typeof q.for === "function") {
                          const origFor = q.for as (...fArgs: unknown[]) => PromiseLike<unknown>;
                          q.for = (...fArgs: unknown[]) => {
                            const p = origFor.apply(q, fArgs);
                            return Promise.resolve(p).then(async (rows) => {
                              await Bun.sleep(120);
                              sessionLockFinishedAt = Date.now();
                              return rows;
                            });
                          };
                        }
                        return q;
                      };
                      return builder;
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return cb(wrappedTx);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const p3 = await createSampleProfile(fix);
    const delayedOnSessionLock = await acquireBrowserSessionLease(dbWithDelayedSessionLock, {
      workspaceId: wsA,
      sectorId: fix.sectorId,
      profileId: p3.id,
      ttlMs: 80,
      maxConcurrentBrowsers: 4,
    });
    expect(delayedOnSessionLock.ok).toBe(true);
    if (!delayedOnSessionLock.ok) return;
    expect(sessionLockFinishedAt).toBeGreaterThan(0);
    expect(new Date(delayedOnSessionLock.lease.acquiredAt).getTime()).toBeGreaterThanOrEqual(
      sessionLockFinishedAt,
    );
    expect(new Date(delayedOnSessionLock.lease.expiresAt).getTime()).toBeGreaterThan(sessionLockFinishedAt);
  });

  test.skipIf(!process.env.VANR_TEST_POSTGRES_URL)(
    "does not deadlock between sector deletion and browser profile/lease locks on Postgres",
    async () => {
      const url = await testDatabaseUrl("bp_sector_lock");
      const pgA = await openDb({ kind: "postgres", url });
      const pgB = await openDb({ kind: "postgres", url });
      try {
        const userId = "u_bp_pg_owner";
        await pgA.db
          .insert(schema.users)
          .values({ id: userId, name: "PG Owner", email: "bp-pg-owner@example.com" });
        const { workspaceId } = await createWorkspace(pgA.db, {
          name: "PG Deadlock WS",
          context: "",
          user: { id: userId, name: "PG Owner" },
        });
        const runnerId = "rnr_bp_pg_1";
        await pgA.db.insert(schema.runners).values({
          id: runnerId,
          workspaceId,
          name: "pg-runner",
          tokenHash: "tok_pg_1",
          storeKey: "key_pg_1",
          pairedByUserId: userId,
        });

        const raceDeleteSector = async <T>(sectorId: string, op: () => Promise<T>): Promise<T> => {
          const where = and(eq(schema.sectors.workspaceId, workspaceId), eq(schema.sectors.id, sectorId));
          let markLocked!: () => void;
          let markLockFailed!: (err: unknown) => void;
          const sectorLocked = new Promise<void>((resolve, reject) => {
            markLocked = resolve;
            markLockFailed = reject;
          });
          let opDone = false;
          let opPromise: Promise<T> | undefined;
          const deletePromise = pgB.db.transaction(async (tx) => {
            try {
              await tx.select({ id: schema.sectors.id }).from(schema.sectors).where(where).for("update");
              markLocked();
            } catch (err) {
              markLockFailed(err);
              throw err;
            }
            const deadline = Date.now() + 5_000;
            while (!opDone && Date.now() < deadline) {
              const rows = await tx.execute(sql`
                select pid
                from pg_stat_activity
                where datname = current_database()
                  and pid <> pg_backend_pid()
                  and wait_event_type = 'Lock'
              `);
              if (Array.isArray(rows) && rows.length > 0) break;
              await Bun.sleep(10);
            }
            await tx.delete(schema.sectors).where(where);
          });
          try {
            await sectorLocked;
            opPromise = op().finally(() => {
              opDone = true;
            });
            const [opResult] = await Promise.all([opPromise, deletePromise]);
            return opResult;
          } finally {
            await Promise.allSettled([deletePromise, opPromise]);
          }
        };

        const seedScenario = async (key: string) => {
          const sectorId = `sec_pg_${key}`;
          await pgA.db.insert(schema.sectors).values({
            id: sectorId,
            workspaceId,
            name: `sector-${key}`,
            slug: `sector-${key}`,
          });
          await pgA.db.insert(schema.sectorGrants).values({
            id: `sg_pg_${key}`,
            workspaceId,
            sectorId,
            resourceKind: "runner",
            resourceId: runnerId,
            mode: "use",
          });
          const profile = await createBrowserProfile(pgA.db, {
            workspaceId,
            sectorId,
            runnerId,
            profileKey: `pg_${key}`,
            label: `PG ${key}`,
          });
          return { sectorId, profile };
        };

        const acq = await seedScenario("acq");
        const acqResult = await raceDeleteSector(acq.sectorId, () =>
          acquireBrowserSessionLease(pgA.db, {
            workspaceId,
            sectorId: acq.sectorId,
            profileId: acq.profile.id,
          }),
        );
        expect(acqResult).toEqual({ ok: false, reason: "profile_not_found" });

        const res = await seedScenario("res");
        const leased = await acquireBrowserSessionLease(pgA.db, {
          workspaceId,
          sectorId: res.sectorId,
          profileId: res.profile.id,
          ttlMs: 60_000,
        });
        expect(leased.ok).toBe(true);
        if (!leased.ok) return;
        const waited = await enterBrowserHumanWait(pgA.db, {
          workspaceId,
          sectorId: res.sectorId,
          leaseId: leased.lease.id,
          expectedGeneration: 1,
          humanWaitMs: 60_000,
        });
        expect(waited.ok).toBe(true);
        const resResult = await raceDeleteSector(res.sectorId, () =>
          resumeBrowserSessionLease(pgA.db, {
            workspaceId,
            sectorId: res.sectorId,
            leaseId: leased.lease.id,
            expectedGeneration: 1,
          }),
        );
        expect(resResult).toEqual({ ok: false, reason: "not_found" });

        const upd = await seedScenario("upd");
        await updateBrowserProfile(pgA.db, {
          workspaceId,
          profileId: upd.profile.id,
          status: "disabled",
        });
        await expectHttpError(
          raceDeleteSector(upd.sectorId, () =>
            updateBrowserProfile(pgA.db, {
              workspaceId,
              profileId: upd.profile.id,
              status: "active",
            }),
          ),
          404,
          "not_found",
        );

        const sweepRace = await seedScenario("sweep_race");
        const sweepP2 = await createBrowserProfile(pgA.db, {
          workspaceId,
          sectorId: sweepRace.sectorId,
          runnerId,
          profileKey: "pg_sweep_race_2",
          label: "PG sweep race 2",
        });
        const oldAcquire = await acquireBrowserSessionLease(pgA.db, {
          workspaceId,
          sectorId: sweepRace.sectorId,
          profileId: sweepRace.profile.id,
          ttlMs: 40,
          now: new Date(Date.now() - 10_000),
        });
        expect(oldAcquire.ok).toBe(true);
        if (!oldAcquire.ok) return;
        let markSessionLocked!: () => void;
        let markSessionLockFailed!: (err: unknown) => void;
        const sessionLocked = new Promise<void>((resolve, reject) => {
          markSessionLocked = resolve;
          markSessionLockFailed = reject;
        });
        let acqAfterSweepDone = false;
        let sweepCommittedAt = 0;
        let acqAfterSweepPromise: Promise<Awaited<ReturnType<typeof acquireBrowserSessionLease>>> | undefined;
        const sweepHoldPromise = pgB.db.transaction(async (tx) => {
          try {
            await tx
              .select({ id: schema.browserSessions.id })
              .from(schema.browserSessions)
              .where(eq(schema.browserSessions.id, oldAcquire.lease.id))
              .for("update");
            markSessionLocked();
          } catch (err) {
            markSessionLockFailed(err);
            throw err;
          }
          const deadline = Date.now() + 5_000;
          while (!acqAfterSweepDone && Date.now() < deadline) {
            const rows = await tx.execute(sql`
              select pid
              from pg_stat_activity
              where datname = current_database()
                and pid <> pg_backend_pid()
                and wait_event_type = 'Lock'
            `);
            if (Array.isArray(rows) && rows.length > 0) break;
            await Bun.sleep(10);
          }
          await Bun.sleep(200);
          await tx
            .update(schema.browserSessions)
            .set({ state: "expired", releasedAt: new Date() })
            .where(eq(schema.browserSessions.id, oldAcquire.lease.id));
          sweepCommittedAt = Date.now();
        });
        try {
          await sessionLocked;
          acqAfterSweepPromise = acquireBrowserSessionLease(pgA.db, {
            workspaceId,
            sectorId: sweepRace.sectorId,
            profileId: sweepP2.id,
            ttlMs: 120,
          }).finally(() => {
            acqAfterSweepDone = true;
          });
          const [sweepAcqResult] = await Promise.all([acqAfterSweepPromise, sweepHoldPromise]);
          expect(sweepAcqResult.ok).toBe(true);
          if (sweepAcqResult.ok) {
            expect(new Date(sweepAcqResult.lease.acquiredAt).getTime()).toBeGreaterThanOrEqual(
              sweepCommittedAt - 5,
            );
            expect(new Date(sweepAcqResult.lease.expiresAt).getTime()).toBeGreaterThan(Date.now() - 5);
          }
        } finally {
          await Promise.allSettled([sweepHoldPromise, acqAfterSweepPromise]);
        }

        const wsDel = await seedScenario("ws_del");
        let markWsLocked!: () => void;
        let markWsLockFailed!: (err: unknown) => void;
        const wsLocked = new Promise<void>((resolve, reject) => {
          markWsLocked = resolve;
          markWsLockFailed = reject;
        });
        let wsOpDone = false;
        let wsOpPromise: Promise<Awaited<ReturnType<typeof acquireBrowserSessionLease>>> | undefined;
        const wsDeletePromise = pgB.db.transaction(async (tx) => {
          try {
            await tx
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, workspaceId))
              .for("update");
            markWsLocked();
          } catch (err) {
            markWsLockFailed(err);
            throw err;
          }
          const deadline = Date.now() + 5_000;
          while (!wsOpDone && Date.now() < deadline) {
            const rows = await tx.execute(sql`
              select pid
              from pg_stat_activity
              where datname = current_database()
                and pid <> pg_backend_pid()
                and wait_event_type = 'Lock'
            `);
            if (Array.isArray(rows) && rows.length > 0) break;
            await Bun.sleep(10);
          }
          await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
        });
        try {
          await wsLocked;
          wsOpPromise = acquireBrowserSessionLease(pgA.db, {
            workspaceId,
            sectorId: wsDel.sectorId,
            profileId: wsDel.profile.id,
          }).finally(() => {
            wsOpDone = true;
          });
          const [wsAcqResult] = await Promise.all([wsOpPromise, wsDeletePromise]);
          expect(wsAcqResult).toEqual({ ok: false, reason: "profile_not_found" });
        } finally {
          await Promise.allSettled([wsDeletePromise, wsOpPromise]);
        }
      } finally {
        await pgA.close();
        await pgB.close();
      }
    },
    30_000,
  );
});
