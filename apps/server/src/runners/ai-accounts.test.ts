import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ExecutionPurpose } from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { TEST_POSTGRES_URL, testDatabaseUrl } from "../../test/postgres";
import { HttpError } from "../http";
import { changeRole, createWorkspace, joinWorkspace } from "../members";
import {
  canUseAiExecutionAccount,
  createAiExecutionAccount,
  grantAiExecutionAccount,
  listEligibleAccountsForPurpose,
  revokeAiExecutionGrant,
  revokeOwnerConsent,
  setOwnerWorkspaceConsent,
} from "./ai-accounts";

let opened: OpenDb;
let wsA = "";
let wsB = "";
let seq = 0;

const ownerId = "u_owner";
const adminId = "u_admin";
const memberId = "u_member";
const outsiderId = "u_outsider";

const t0 = new Date("2026-01-10T10:00:00.000Z");
const t1 = new Date("2026-01-10T11:00:00.000Z");
const t2 = new Date("2026-01-10T12:00:00.000Z");
const t3 = new Date("2026-01-10T13:00:00.000Z");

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

async function seedCredential(
  workspaceId: string,
  overrides: Partial<typeof schema.credentials.$inferInsert> = {},
) {
  const id = `crd_${++seq}`;
  await opened.db.insert(schema.credentials).values({
    id,
    workspaceId,
    label: `cred-${id}`,
    provider: "anthropic",
    secret: "enc",
    keyPreview: "sk-...123",
    ...overrides,
  });
  return id;
}

async function seedRunner(
  workspaceId: string,
  pairedByUserId: string,
  overrides: Partial<typeof schema.runners.$inferInsert> = {},
) {
  const id = `rnr_${++seq}`;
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
  const id = `sec_${++seq}`;
  await opened.db.insert(schema.sectors).values({
    id,
    workspaceId,
    name: `sector-${id}`,
    slug: `sector-${id}`,
    ...overrides,
  });
  return id;
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values([
    { id: ownerId, name: "Owner", email: "owner@example.com" },
    { id: adminId, name: "Admin", email: "admin@example.com" },
    { id: memberId, name: "Member", email: "member@example.com" },
    { id: outsiderId, name: "Outsider", email: "outsider@example.com" },
  ]);
  wsA = (
    await createWorkspace(opened.db, {
      name: "Workspace A",
      context: "",
      user: { id: ownerId, name: "Owner" },
    })
  ).workspaceId;
  await joinWorkspace(opened.db, { workspaceId: wsA, userId: adminId, name: "Admin", role: "admin" });
  await joinWorkspace(opened.db, { workspaceId: wsA, userId: memberId, name: "Member", role: "member" });
  wsB = (
    await createWorkspace(opened.db, {
      name: "Workspace B",
      context: "",
      user: { id: outsiderId, name: "Outsider" },
    })
  ).workspaceId;
});

afterAll(() => opened.close());

describe("two-key AI execution account lifecycle", () => {
  test("requires explicit owner Key 1 and admin Key 2, prefers sector grant, and supports independent revocation", async () => {
    const runnerId = await seedRunner(wsA, memberId);
    const sectorId = await seedSector(wsA);
    const otherSectorId = await seedSector(wsA);

    const created = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: memberId,
      label: "Member Harness",
      kind: "runner_harness",
      sharing: "workspace",
      runnerId,
      executor: "claude_code",
      model: "claude-sonnet-4-5",
      maxConcurrency: 2,
    });
    expect(created.sharing).toBe("workspace");
    expect(created.status).toBe("active");
    expect(created.ownerUserId).toBe(memberId);
    expect(created.ownerConsentAt).toBeNull();
    expect(created.ownerRevokedAt).toBeNull();

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: adminId,
        purposes: ["sector"],
        now: t0,
      }),
      409,
      "ai_account.owner_consent_required",
    );
    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "sector",
        sectorId,
        actorUserId: adminId,
      }),
    ).toEqual({ ok: false, reason: "owner_consent_missing" });

    await expectHttpError(
      setOwnerWorkspaceConsent(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: adminId,
        now: t0,
      }),
      403,
      "forbidden",
    );
    await expectHttpError(
      setOwnerWorkspaceConsent(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: ownerId,
        now: t0,
      }),
      403,
      "forbidden",
    );

    const consented = await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: memberId,
      now: t0,
    });
    expect(consented.ownerConsentAt).toBe(t0.toISOString());
    expect(consented.ownerRevokedAt).toBeNull();

    const consentedAgain = await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: memberId,
      now: t1,
    });
    expect(consentedAgain.ownerConsentAt).toBe(t0.toISOString());
    expect(consentedAgain.ownerRevokedAt).toBeNull();

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "sector",
        sectorId,
        actorUserId: memberId,
      }),
    ).toEqual({ ok: false, reason: "no_active_grant" });
    const afterKey1List = await listEligibleAccountsForPurpose(opened.db, {
      workspaceId: wsA,
      purpose: "sector",
      sectorId,
      actorUserId: memberId,
    });
    expect(afterKey1List.some((entry) => entry.account.id === created.id)).toBe(false);

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: memberId,
        purposes: ["sector"],
        now: t1,
      }),
      403,
      "forbidden",
    );

    const wideGrant = await grantAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: adminId,
      purposes: ["sector", "sector", "utility"],
      maxConcurrency: 3,
      maxDailyRuns: 50,
      maxMonthlyUsd: 25.5,
      now: t1,
    });
    expect(wideGrant.purposes).toEqual(["sector", "utility"]);
    expect(wideGrant.sectorId).toBeNull();

    const repeatedWideGrant = await grantAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: ownerId,
      purposes: ["utility", "sector"],
      maxConcurrency: 3,
      maxDailyRuns: 50,
      maxMonthlyUsd: 25.5,
      now: t2,
    });
    expect(repeatedWideGrant.id).toBe(wideGrant.id);

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: ownerId,
        purposes: ["utility"],
        maxConcurrency: 3,
        maxDailyRuns: 50,
        maxMonthlyUsd: 25.5,
        now: t2,
      }),
      409,
      "ai_account.grant_exists",
    );

    const sectorGrant = await grantAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: ownerId,
      sectorId,
      purposes: ["sector"],
      maxConcurrency: 1,
      now: t1,
    });
    expect(sectorGrant.sectorId).toBe(sectorId);

    await expectHttpError(
      revokeAiExecutionGrant(opened.db, {
        workspaceId: wsA,
        grantId: wideGrant.id,
        actorUserId: memberId,
        now: t2,
      }),
      403,
      "forbidden",
    );

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "sector",
        sectorId,
        actorUserId: outsiderId,
      }),
    ).toEqual({ ok: false, reason: "actor_not_member" });
    expect(
      await listEligibleAccountsForPurpose(opened.db, {
        workspaceId: wsA,
        purpose: "sector",
        sectorId,
        actorUserId: outsiderId,
      }),
    ).toEqual([]);

    const backgroundSectorCheck = await canUseAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      purpose: "sector",
      sectorId,
      actorUserId: null,
    });
    expect(backgroundSectorCheck.ok).toBe(true);
    if (backgroundSectorCheck.ok) {
      expect(backgroundSectorCheck.grant?.id).toBe(sectorGrant.id);
    }

    const sectorCheck = await canUseAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      purpose: "sector",
      sectorId,
      actorUserId: adminId,
    });
    expect(sectorCheck.ok).toBe(true);
    if (sectorCheck.ok) {
      expect(sectorCheck.grant?.id).toBe(sectorGrant.id);
    }

    const otherSectorCheck = await canUseAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      purpose: "sector",
      sectorId: otherSectorId,
      actorUserId: ownerId,
    });
    expect(otherSectorCheck.ok).toBe(true);
    if (otherSectorCheck.ok) {
      expect(otherSectorCheck.grant?.id).toBe(wideGrant.id);
    }

    const nullSectorCheck = await canUseAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      purpose: "utility",
      sectorId: null,
      actorUserId: null,
    });
    expect(nullSectorCheck.ok).toBe(true);
    if (nullSectorCheck.ok) {
      expect(nullSectorCheck.grant?.id).toBe(wideGrant.id);
    }

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "debate",
        sectorId,
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "no_active_grant" });

    const eligibleSector = await listEligibleAccountsForPurpose(opened.db, {
      workspaceId: wsA,
      purpose: "sector",
      sectorId,
      actorUserId: null,
    });
    expect(eligibleSector.find((entry) => entry.account.id === created.id)?.grant?.id).toBe(sectorGrant.id);

    await expectHttpError(
      revokeOwnerConsent(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: adminId,
        now: t2,
      }),
      403,
      "forbidden",
    );

    const revoked = await revokeOwnerConsent(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: memberId,
      now: t2,
    });
    expect(revoked.ownerConsentAt).toBe(t0.toISOString());
    expect(revoked.ownerRevokedAt).toBe(t2.toISOString());

    const revokedAgain = await revokeOwnerConsent(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: memberId,
      now: t3,
    });
    expect(revokedAgain.ownerRevokedAt).toBe(t2.toISOString());

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "sector",
        sectorId,
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "owner_consent_revoked" });
    expect(
      (
        await listEligibleAccountsForPurpose(opened.db, {
          workspaceId: wsA,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        })
      ).some((entry) => entry.account.id === created.id),
    ).toBe(false);

    const persistedGrants = await opened.db
      .select()
      .from(schema.aiExecutionGrants)
      .where(eq(schema.aiExecutionGrants.accountId, created.id));
    expect(persistedGrants.length).toBe(2);
    expect(persistedGrants.every((row) => row.revokedAt === null)).toBe(true);

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        actorUserId: adminId,
        purposes: ["utility"],
        now: t2,
      }),
      409,
      "ai_account.owner_consent_revoked",
    );

    const reconsented = await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: created.id,
      actorUserId: memberId,
      now: t3,
    });
    expect(reconsented.ownerConsentAt).toBe(t3.toISOString());
    expect(reconsented.ownerRevokedAt).toBeNull();
    expect(
      (
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: created.id,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        })
      ).ok,
    ).toBe(true);

    const revokedSectorGrant = await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsA,
      grantId: sectorGrant.id,
      actorUserId: adminId,
      now: t3,
    });
    expect(revokedSectorGrant.revokedAt).toBe(t3.toISOString());
    expect(revokedSectorGrant.revokedByUserId).toBe(adminId);

    const revokedSectorGrantAgain = await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsA,
      grantId: sectorGrant.id,
      actorUserId: ownerId,
      now: new Date("2026-01-10T14:00:00.000Z"),
    });
    expect(revokedSectorGrantAgain.revokedAt).toBe(t3.toISOString());
    expect(revokedSectorGrantAgain.revokedByUserId).toBe(adminId);

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsA,
      grantId: wideGrant.id,
      actorUserId: adminId,
      now: t3,
    });

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: created.id,
        purpose: "sector",
        sectorId,
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "no_active_grant" });
    const [afterKey2Revoke] = await opened.db
      .select()
      .from(schema.aiExecutionAccounts)
      .where(eq(schema.aiExecutionAccounts.id, created.id));
    expect(afterKey2Revoke?.ownerConsentAt?.toISOString()).toBe(t3.toISOString());
    expect(afterKey2Revoke?.ownerRevokedAt).toBeNull();
  });

  test("sorts eligible accounts deterministically: sector grant, workspace grant, personal, createdAt, id", async () => {
    const sortWs = (
      await createWorkspace(opened.db, {
        name: "Sort WS",
        context: "",
        user: { id: ownerId, name: "Owner" },
      })
    ).workspaceId;
    const secId = await seedSector(sortWs);
    const credId = await seedCredential(sortWs);

    const personal = await createAiExecutionAccount(opened.db, {
      workspaceId: sortWs,
      actorUserId: ownerId,
      label: "Personal",
      kind: "api_credential",
      credentialId: credId,
      sharing: "personal",
    });
    const wide = await createAiExecutionAccount(opened.db, {
      workspaceId: sortWs,
      actorUserId: ownerId,
      label: "Wide",
      kind: "api_credential",
      credentialId: credId,
      sharing: "workspace",
    });
    const specific = await createAiExecutionAccount(opened.db, {
      workspaceId: sortWs,
      actorUserId: ownerId,
      label: "Specific",
      kind: "api_credential",
      credentialId: credId,
      sharing: "workspace",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: sortWs,
      accountId: wide.id,
      actorUserId: ownerId,
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: sortWs,
      accountId: specific.id,
      actorUserId: ownerId,
    });
    await grantAiExecutionAccount(opened.db, {
      workspaceId: sortWs,
      accountId: wide.id,
      actorUserId: ownerId,
      purposes: ["utility"],
    });
    await grantAiExecutionAccount(opened.db, {
      workspaceId: sortWs,
      accountId: specific.id,
      actorUserId: ownerId,
      sectorId: secId,
      purposes: ["utility"],
    });

    const forSector = await listEligibleAccountsForPurpose(opened.db, {
      workspaceId: sortWs,
      purpose: "utility",
      sectorId: secId,
      actorUserId: ownerId,
    });
    expect(forSector.map((entry) => entry.account.id)).toEqual([specific.id, wide.id]);

    const forPersonal = await listEligibleAccountsForPurpose(opened.db, {
      workspaceId: sortWs,
      purpose: "utility",
      sectorId: null,
      actorUserId: ownerId,
    });
    expect(forPersonal.map((entry) => entry.account.id)).toEqual([wide.id, personal.id]);
  });

  test("enforces permission checks when creating accounts", async () => {
    const credId = await seedCredential(wsA);
    const ownerRunnerId = await seedRunner(wsA, ownerId);

    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: memberId,
        label: "No Admin Cred",
        kind: "api_credential",
        credentialId: credId,
      }),
      403,
      "forbidden",
    );
    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: memberId,
        label: "Not My Runner",
        kind: "runner_harness",
        runnerId: ownerRunnerId,
        executor: "codex",
      }),
      403,
      "forbidden",
    );
    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: memberId,
        ownerUserId: ownerId,
        label: "For Someone Else",
        kind: "runner_harness",
        runnerId: await seedRunner(wsA, memberId),
        executor: "codex",
      }),
      403,
      "forbidden",
    );
    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: outsiderId,
        label: "Outsider",
        kind: "api_credential",
        credentialId: credId,
      }),
      403,
      "forbidden",
    );
    const memberPersonalRunnerId = await seedRunner(wsA, memberId, { scope: "personal" });
    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: adminId,
        ownerUserId: adminId,
        label: "Hijack Personal Runner Owner",
        kind: "runner_harness",
        runnerId: memberPersonalRunnerId,
        executor: "codex",
      }),
      403,
      "forbidden",
    );
    const workspaceRunnerId = await seedRunner(wsA, memberId, { scope: "workspace" });
    const workspaceAccount = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: adminId,
      ownerUserId: adminId,
      label: "Shared Workspace Runner Account",
      kind: "runner_harness",
      runnerId: workspaceRunnerId,
      executor: "codex",
    });
    expect(workspaceAccount.ownerUserId).toBe(adminId);
  });
});

describe("strict personal account isolation", () => {
  test.each(["principal", "debate", "utility"] as ExecutionPurpose[])(
    "allows owner on personal account for %s with null sector",
    async (purpose) => {
      const runnerId = await seedRunner(wsA, memberId);
      const account = await createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: memberId,
        label: `Personal ${purpose}`,
        kind: "runner_harness",
        runnerId,
        executor: "claude_code",
      });
      const res = await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: account.id,
        purpose,
        sectorId: null,
        actorUserId: memberId,
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.grant).toBeNull();
    },
  );

  test.each(["sector", "process", "desk"] as ExecutionPurpose[])(
    "denies owner on personal account for shared purpose %s",
    async (purpose) => {
      const runnerId = await seedRunner(wsA, memberId);
      const account = await createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: memberId,
        label: `Denied ${purpose}`,
        kind: "runner_harness",
        runnerId,
        executor: "codex",
      });
      expect(
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: account.id,
          purpose,
          sectorId: null,
          actorUserId: memberId,
        }),
      ).toEqual({ ok: false, reason: "personal_purpose_forbidden" });
    },
  );

  test("denies other members, admins, owner, background actor, sector scope, granting, and removed owner", async () => {
    const tempWs = (
      await createWorkspace(opened.db, {
        name: "Personal WS",
        context: "",
        user: { id: ownerId, name: "Owner" },
      })
    ).workspaceId;
    await joinWorkspace(opened.db, { workspaceId: tempWs, userId: adminId, name: "Admin", role: "admin" });
    await joinWorkspace(opened.db, { workspaceId: tempWs, userId: memberId, name: "Member", role: "member" });
    const runnerId = await seedRunner(tempWs, memberId);
    const sectorId = await seedSector(tempWs);
    const account = await createAiExecutionAccount(opened.db, {
      workspaceId: tempWs,
      actorUserId: memberId,
      label: "Private Harness",
      kind: "runner_harness",
      runnerId,
      executor: "antigravity",
    });

    for (const actorUserId of [adminId, ownerId, outsiderId, null]) {
      expect(
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: tempWs,
          accountId: account.id,
          purpose: "principal",
          sectorId: null,
          actorUserId,
        }),
      ).toEqual({ ok: false, reason: "personal_owner_mismatch" });
    }

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: tempWs,
        accountId: account.id,
        purpose: "principal",
        sectorId,
        actorUserId: memberId,
      }),
    ).toEqual({ ok: false, reason: "personal_sector_forbidden" });

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: tempWs,
        accountId: account.id,
        actorUserId: adminId,
        purposes: ["principal"],
      }),
      409,
      "ai_account.not_shared",
    );

    await opened.db
      .delete(schema.members)
      .where(and(eq(schema.members.workspaceId, tempWs), eq(schema.members.userId, memberId)));

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: tempWs,
        accountId: account.id,
        purpose: "principal",
        sectorId: null,
        actorUserId: memberId,
      }),
    ).toEqual({ ok: false, reason: "personal_owner_mismatch" });
  });
});

describe("cross-workspace isolation and resource liveness", () => {
  test("rejects cross-workspace bindings, grants, and access checks", async () => {
    const credB = await seedCredential(wsB);
    const runnerB = await seedRunner(wsB, outsiderId);
    const sectorB = await seedSector(wsB);

    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Cross Cred",
        kind: "api_credential",
        credentialId: credB,
      }),
      404,
      "not_found",
    );
    await expectHttpError(
      createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Cross Runner",
        kind: "runner_harness",
        runnerId: runnerB,
        executor: "claude_code",
      }),
      404,
      "not_found",
    );

    const credA = await seedCredential(wsA);
    const accountA = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Shared A",
      kind: "api_credential",
      credentialId: credA,
      sharing: "workspace",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: accountA.id,
      actorUserId: ownerId,
      now: t0,
    });

    await expectHttpError(
      grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: accountA.id,
        actorUserId: ownerId,
        sectorId: sectorB,
        purposes: ["sector"],
      }),
      404,
      "not_found",
    );

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsB,
        accountId: accountA.id,
        purpose: "utility",
        sectorId: null,
        actorUserId: outsiderId,
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: accountA.id,
        purpose: "sector",
        sectorId: sectorB,
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "sector_unavailable" });

    expect(
      await listEligibleAccountsForPurpose(opened.db, {
        workspaceId: wsA,
        purpose: "sector",
        sectorId: sectorB,
        actorUserId: ownerId,
      }),
    ).toEqual([]);
  });

  test("blocks revoked credential, revoked/removed runner, paused/archived sector, and inactive accounts", async () => {
    const credId = await seedCredential(wsA);
    const credAccount = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Revoked Cred Account",
      kind: "api_credential",
      credentialId: credId,
    });
    await opened.db
      .update(schema.credentials)
      .set({ revokedAt: t1 })
      .where(eq(schema.credentials.id, credId));
    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: credAccount.id,
        purpose: "utility",
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "backing_resource_unavailable" });

    const revokedRunnerId = await seedRunner(wsA, ownerId);
    const revokedRunnerAccount = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Revoked Runner Account",
      kind: "runner_harness",
      runnerId: revokedRunnerId,
      executor: "codex",
    });
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: t1 })
      .where(eq(schema.runners.id, revokedRunnerId));
    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: revokedRunnerAccount.id,
        purpose: "utility",
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "backing_resource_unavailable" });

    const removedRunnerId = await seedRunner(wsA, ownerId);
    const removedRunnerAccount = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Removed Runner Account",
      kind: "runner_harness",
      runnerId: removedRunnerId,
      executor: "codex",
    });
    await opened.db
      .update(schema.runners)
      .set({ removedAt: t1 })
      .where(eq(schema.runners.id, removedRunnerId));
    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: removedRunnerAccount.id,
        purpose: "utility",
        actorUserId: ownerId,
      }),
    ).toEqual({ ok: false, reason: "backing_resource_unavailable" });

    const liveCred = await seedCredential(wsA);
    const shared = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Sector State Account",
      kind: "api_credential",
      credentialId: liveCred,
      sharing: "workspace",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: shared.id,
      actorUserId: ownerId,
      now: t0,
    });
    const pausedSector = await seedSector(wsA, { status: "paused" });
    const archivedSector = await seedSector(wsA, { archivedAt: t1 });
    await grantAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: shared.id,
      actorUserId: ownerId,
      purposes: ["sector"],
      now: t0,
    });

    for (const sectorId of [pausedSector, archivedSector]) {
      expect(
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: shared.id,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        }),
      ).toEqual({ ok: false, reason: "sector_unavailable" });
    }

    for (const status of ["paused", "revoked"] as const) {
      await opened.db
        .update(schema.aiExecutionAccounts)
        .set({ status })
        .where(eq(schema.aiExecutionAccounts.id, shared.id));
      expect(
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: shared.id,
          purpose: "sector",
          actorUserId: ownerId,
        }),
      ).toEqual({ ok: false, reason: "account_inactive" });
      await expectHttpError(
        setOwnerWorkspaceConsent(opened.db, {
          workspaceId: wsA,
          accountId: shared.id,
          actorUserId: ownerId,
          now: t1,
        }),
        409,
        "ai_account.inactive",
      );
      await expectHttpError(
        grantAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: shared.id,
          actorUserId: ownerId,
          purposes: ["sector"],
          now: t1,
        }),
        409,
        "ai_account.inactive",
      );
    }
  });
});

describe("fail-closed input validation", () => {
  test("rejects invalid create, grant, access, and list inputs", async () => {
    const credId = await seedCredential(wsA);
    const runnerId = await seedRunner(wsA, ownerId);

    const invalidCreates = [
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "   ",
        kind: "api_credential",
        credentialId: credId,
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Bad Kind",
        kind: "unknown",
        credentialId: credId,
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Mixed Binding",
        kind: "api_credential",
        credentialId: credId,
        runnerId,
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Bad Executor",
        kind: "runner_harness",
        runnerId,
        executor: "invalid_exec",
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Missing Executor",
        kind: "runner_harness",
        runnerId,
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Zero Concurrency",
        kind: "api_credential",
        credentialId: credId,
        maxConcurrency: 0,
      },
      {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: "Overflow Concurrency",
        kind: "api_credential",
        credentialId: credId,
        maxConcurrency: 2_147_483_648,
      },
    ];
    for (const payload of invalidCreates) {
      await expectHttpError(createAiExecutionAccount(opened.db, payload as never), 400, "invalid_request");
    }

    const account = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: ownerId,
      label: "Validation Shared",
      kind: "api_credential",
      credentialId: credId,
      sharing: "workspace",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: account.id,
      actorUserId: ownerId,
      now: t0,
    });

    const invalidGrants = [
      { purposes: [] },
      { purposes: ["bogus"] },
      { purposes: ["utility"], maxConcurrency: 0 },
      { purposes: ["utility"], maxConcurrency: 2_147_483_648 },
      { purposes: ["utility"], maxDailyRuns: -1 },
      { purposes: ["utility"], maxDailyRuns: 2_147_483_648 },
      { purposes: ["utility"], maxMonthlyUsd: 0 },
      { purposes: ["utility"], maxMonthlyUsd: Number.NaN },
    ];
    for (const override of invalidGrants) {
      await expectHttpError(
        grantAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: account.id,
          actorUserId: ownerId,
          ...override,
        } as never),
        400,
        "invalid_request",
      );
    }

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: "",
        accountId: account.id,
        purpose: "utility",
      }),
    ).toEqual({ ok: false, reason: "invalid_input" });
    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: account.id,
        purpose: "invalid" as ExecutionPurpose,
      }),
    ).toEqual({ ok: false, reason: "invalid_input" });
    expect(
      await listEligibleAccountsForPurpose(opened.db, {
        workspaceId: wsA,
        purpose: "invalid" as ExecutionPurpose,
      }),
    ).toEqual([]);
  });
});

describe("runner scope drift and postgres concurrency", () => {
  test("revokes eligibility immediately when a workspace runner transitions to personal owned by another user", async () => {
    const runnerId = await seedRunner(wsA, memberId, { scope: "workspace" });
    const sectorId = await seedSector(wsA);
    const account = await createAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      actorUserId: adminId,
      ownerUserId: adminId,
      label: "Workspace Runner Bound To Admin",
      kind: "runner_harness",
      runnerId,
      executor: "codex",
      sharing: "workspace",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsA,
      accountId: account.id,
      actorUserId: adminId,
      now: t0,
    });
    await grantAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: account.id,
      actorUserId: ownerId,
      sectorId,
      purposes: ["sector"],
      now: t1,
    });

    const before = await canUseAiExecutionAccount(opened.db, {
      workspaceId: wsA,
      accountId: account.id,
      purpose: "sector",
      sectorId,
      actorUserId: adminId,
    });
    expect(before.ok).toBe(true);

    await opened.db
      .update(schema.runners)
      .set({ scope: "personal" })
      .where(and(eq(schema.runners.id, runnerId), eq(schema.runners.workspaceId, wsA)));

    expect(
      await canUseAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: account.id,
        purpose: "sector",
        sectorId,
        actorUserId: adminId,
      }),
    ).toEqual({ ok: false, reason: "backing_resource_unavailable" });
    const afterList = await listEligibleAccountsForPurpose(opened.db, {
      workspaceId: wsA,
      purpose: "sector",
      sectorId,
      actorUserId: adminId,
    });
    expect(afterList.some((entry) => entry.account.id === account.id)).toBe(false);
  });

  test("evaluates both eligibility APIs in one repeatable-read read-only snapshot without torn reads", async () => {
    for (const mode of ["single", "list"] as const) {
      const credId = await seedCredential(wsA);
      const sectorId = await seedSector(wsA, { status: "paused" });
      const account = await createAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        actorUserId: ownerId,
        label: `Snapshot-${mode}`,
        kind: "api_credential",
        credentialId: credId,
        sharing: "workspace",
      });
      await setOwnerWorkspaceConsent(opened.db, {
        workspaceId: wsA,
        accountId: account.id,
        actorUserId: ownerId,
        now: t0,
      });
      await grantAiExecutionAccount(opened.db, {
        workspaceId: wsA,
        accountId: account.id,
        actorUserId: ownerId,
        sectorId,
        purposes: ["sector"],
        now: t1,
      });

      let txConfig: unknown = null;
      let rawSelects = 0;
      let interleaved: Promise<void> | null = null;
      const runConcurrentMutation = async () => {
        await revokeOwnerConsent(opened.db, {
          workspaceId: wsA,
          accountId: account.id,
          actorUserId: ownerId,
          now: t2,
        });
        await opened.db
          .update(schema.sectors)
          .set({ status: "active" })
          .where(and(eq(schema.sectors.id, sectorId), eq(schema.sectors.workspaceId, wsA)));
      };

      const rawDb = opened.db;
      const dbProxy = new Proxy(rawDb, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) => {
              txConfig = config;
              return target.transaction(async (tx) => {
                let txSelects = 0;
                const txProxy = new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === "select") {
                      return (...args: unknown[]) => {
                        txSelects += 1;
                        const builder = (txTarget.select as (...a: unknown[]) => unknown)(...args);
                        if (txSelects === 1 && !interleaved) {
                          interleaved = runConcurrentMutation();
                        }
                        return builder;
                      };
                    }
                    const value = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof value === "function" ? value.bind(txTarget) : value;
                  },
                });
                return cb(txProxy);
              }, config as never);
            };
          }
          if (prop === "select") {
            return (...args: unknown[]) => {
              rawSelects += 1;
              const builder = (target.select as (...a: unknown[]) => unknown)(...args) as {
                from: (...a: unknown[]) => { where: (...w: unknown[]) => Promise<unknown> };
              };
              if (rawSelects === 1) {
                return {
                  from: (...fromArgs: unknown[]) => {
                    const fromRes = builder.from(...fromArgs);
                    return {
                      where: async (...whereArgs: unknown[]) => {
                        const rows = await fromRes.where(...whereArgs);
                        await runConcurrentMutation();
                        return rows;
                      },
                    };
                  },
                };
              }
              return builder;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      if (mode === "single") {
        const res = await canUseAiExecutionAccount(dbProxy, {
          workspaceId: wsA,
          accountId: account.id,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        });
        expect(res).toEqual({ ok: false, reason: "sector_unavailable" });
      } else {
        const res = await listEligibleAccountsForPurpose(dbProxy, {
          workspaceId: wsA,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        });
        expect(res.some((entry) => entry.account.id === account.id)).toBe(false);
      }

      if (interleaved) await interleaved;
      expect(rawSelects).toBe(0);
      expect(txConfig).toEqual({ isolationLevel: "repeatable read", accessMode: "read only" });

      expect(
        await canUseAiExecutionAccount(opened.db, {
          workspaceId: wsA,
          accountId: account.id,
          purpose: "sector",
          sectorId,
          actorUserId: ownerId,
        }),
      ).toEqual({ ok: false, reason: "owner_consent_revoked" });
    }
  });

  test.skipIf(!TEST_POSTGRES_URL)(
    "serializes concurrent grants idempotently and avoids deadlocks against membership mutations on Postgres",
    async () => {
      const url = await testDatabaseUrl("ai_accounts");
      const pgDb = await openDb({ kind: "postgres", url });
      try {
        await pgDb.db.insert(schema.users).values([
          { id: "pg_owner", name: "PG Owner", email: "pg-owner@example.com" },
          { id: "pg_admin", name: "PG Admin", email: "pg-admin@example.com" },
          { id: "pg_member", name: "PG Member", email: "pg-member@example.com" },
        ]);
        const { workspaceId } = await createWorkspace(pgDb.db, {
          name: "PG WS",
          context: "",
          user: { id: "pg_owner", name: "PG Owner" },
        });
        await joinWorkspace(pgDb.db, {
          workspaceId,
          userId: "pg_admin",
          name: "PG Admin",
          role: "admin",
        });
        await joinWorkspace(pgDb.db, {
          workspaceId,
          userId: "pg_member",
          name: "PG Member",
          role: "member",
        });
        await pgDb.db.insert(schema.credentials).values({
          id: "pg_cred",
          workspaceId,
          label: "PG Cred",
          provider: "openai",
          secret: "enc",
          keyPreview: "sk-...pg",
        });
        const account = await createAiExecutionAccount(pgDb.db, {
          workspaceId,
          actorUserId: "pg_owner",
          label: "PG Shared",
          kind: "api_credential",
          credentialId: "pg_cred",
          sharing: "workspace",
        });
        await setOwnerWorkspaceConsent(pgDb.db, {
          workspaceId,
          accountId: account.id,
          actorUserId: "pg_owner",
          now: t0,
        });

        const concurrentGrants = await Promise.all(
          Array.from({ length: 6 }, () =>
            grantAiExecutionAccount(pgDb.db, {
              workspaceId,
              accountId: account.id,
              actorUserId: "pg_owner",
              purposes: ["utility", "sector"],
              maxConcurrency: 2,
              now: t1,
            }),
          ),
        );
        expect(new Set(concurrentGrants.map((g) => g.id)).size).toBe(1);
        const persistedGrants = await pgDb.db
          .select({ id: schema.aiExecutionGrants.id })
          .from(schema.aiExecutionGrants)
          .where(eq(schema.aiExecutionGrants.accountId, account.id));
        expect(persistedGrants.length).toBe(1);

        await Promise.all([
          ...Array.from({ length: 6 }, (_, i) =>
            changeRole(pgDb.db, {
              workspaceId,
              actorId: "pg_owner",
              target: "pg_member",
              role: i % 2 === 0 ? "admin" : "member",
            }),
          ),
          ...Array.from({ length: 6 }, (_, i) =>
            createAiExecutionAccount(pgDb.db, {
              workspaceId,
              actorUserId: "pg_owner",
              label: `Concurrent-${i}`,
              kind: "api_credential",
              credentialId: "pg_cred",
            }),
          ),
        ]);
      } finally {
        await pgDb.close();
      }
    },
    30_000,
  );
});
