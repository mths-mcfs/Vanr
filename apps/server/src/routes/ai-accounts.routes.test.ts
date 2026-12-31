import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { Browser, body, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { createWorkspace, joinWorkspace } from "../members";
import type { AiAccountAccessRefusal } from "../runners/ai-accounts";
import type { RunningServer } from "../server";
import { mapAiAccountRefusal } from "./ai-accounts";

let server: RunningServer;
let wsId = "";
let otherWsId = "";
let ownerBrowser: Browser;
let adminBrowser: Browser;
let memberBrowser: Browser;
let outsiderBrowser: Browser;
let ownerId = "";
let adminId = "";
let memberId = "";
let credId = "";
let memberPersonalRunnerId = "";
let workspaceRunnerId = "";
let sectorId = "";

const base = (workspaceId = wsId) => `/api/v1/workspaces/${workspaceId}/ai-accounts`;

beforeAll(async () => {
  server = await startTestServer();
  const owner = await signedIn(server, "Owner One", "owner-aia@example.com");
  const admin = await signedIn(server, "Admin One", "admin-aia@example.com");
  const member = await signedIn(server, "Member One", "member-aia@example.com");
  const outsider = await signedIn(server, "Outsider One", "outsider-aia@example.com");

  ownerBrowser = owner.browser;
  adminBrowser = admin.browser;
  memberBrowser = member.browser;
  outsiderBrowser = outsider.browser;
  ownerId = owner.user.id;
  adminId = admin.user.id;
  memberId = member.user.id;

  wsId = (
    await createWorkspace(server.deps.db, {
      name: "AI Accounts WS",
      context: "",
      user: { id: ownerId, name: owner.user.name },
    })
  ).workspaceId;
  await joinWorkspace(server.deps.db, {
    workspaceId: wsId,
    userId: adminId,
    name: admin.user.name,
    role: "admin",
  });
  await joinWorkspace(server.deps.db, {
    workspaceId: wsId,
    userId: memberId,
    name: member.user.name,
    role: "member",
  });
  otherWsId = (
    await createWorkspace(server.deps.db, {
      name: "Other WS",
      context: "",
      user: { id: outsider.user.id, name: outsider.user.name },
    })
  ).workspaceId;

  credId = "crd_route_1";
  await server.deps.db.insert(schema.credentials).values({
    id: credId,
    workspaceId: wsId,
    label: "Anthropic Main",
    provider: "anthropic",
    secret: "enc-secret",
    keyPreview: "sk-a...1234",
  });

  memberPersonalRunnerId = "rnr_member_personal";
  workspaceRunnerId = "rnr_workspace_fleet";
  await server.deps.db.insert(schema.runners).values([
    {
      id: memberPersonalRunnerId,
      workspaceId: wsId,
      name: "Member Laptop",
      tokenHash: "tok_member_personal",
      storeKey: "key_member_personal",
      pairedByUserId: memberId,
      scope: "personal",
      maxConcurrentHarnesses: 2,
      executors: ["claude_code", "codex"],
      access: {
        folders: [],
        tools: { browser: false, claude: true, codex: true, commands: true },
      },
    },
    {
      id: workspaceRunnerId,
      workspaceId: wsId,
      name: "Shared Build Box",
      tokenHash: "tok_workspace_fleet",
      storeKey: "key_workspace_fleet",
      pairedByUserId: adminId,
      scope: "workspace",
      maxConcurrentHarnesses: 6,
      executors: ["claude_code"],
      access: {
        folders: [],
        tools: { browser: false, claude: true, codex: true, commands: true },
      },
    },
  ]);

  sectorId = "sec_route_1";
  await server.deps.db.insert(schema.sectors).values({
    id: sectorId,
    workspaceId: wsId,
    name: "Operations",
    slug: "operations",
    status: "active",
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server.stop();
});

describe("AI execution accounts HTTP routes", () => {
  test("rejects unauthenticated requests with 401 and non-members with 404", async () => {
    const anon = new Browser(server.url);
    expect((await anon.fetch(base())).status).toBe(401);
    expect((await outsiderBrowser.fetch(base())).status).toBe(404);
    expect((await outsiderBrowser.fetch(`${base()}/eligible?purpose=principal`)).status).toBe(404);
    expect((await memberBrowser.fetch(base(otherWsId))).status).toBe(404);
  });

  test("enforces role and input validation on POST /ai-accounts", async () => {
    const badBinding = await adminBrowser.json(base(), "POST", {
      label: "Broken",
      kind: "api_credential",
      runnerId: workspaceRunnerId,
    });
    expect(badBinding.status).toBe(400);

    const extraField = await adminBrowser.json(base(), "POST", {
      label: "Strict check",
      kind: "api_credential",
      credentialId: credId,
      unexpected: true,
    });
    expect(extraField.status).toBe(400);

    const memberApi = await memberBrowser.json(base(), "POST", {
      label: "Member API",
      kind: "api_credential",
      credentialId: credId,
    });
    expect(memberApi.status).toBe(403);

    const memberForOther = await memberBrowser.json(base(), "POST", {
      label: "Spoofed owner",
      kind: "runner_harness",
      ownerUserId: adminId,
      runnerId: memberPersonalRunnerId,
      executor: "claude_code",
    });
    expect(memberForOther.status).toBe(403);

    const missingCred = await adminBrowser.json(base(), "POST", {
      label: "Ghost cred",
      kind: "api_credential",
      credentialId: "crd_missing",
    });
    expect(missingCred.status).toBe(404);

    const adminDelegatedPersonalImplicit = await adminBrowser.json(base(), "POST", {
      label: "Delegated implicit personal",
      kind: "api_credential",
      ownerUserId: memberId,
      credentialId: credId,
    });
    expect(adminDelegatedPersonalImplicit.status).toBe(403);

    const adminDelegatedPersonalExplicit = await adminBrowser.json(base(), "POST", {
      label: "Delegated explicit personal",
      kind: "api_credential",
      sharing: "personal",
      ownerUserId: memberId,
      credentialId: credId,
    });
    expect(adminDelegatedPersonalExplicit.status).toBe(403);

    const adminDelegatedWorkspace = await adminBrowser.json(base(), "POST", {
      label: "Delegated workspace API",
      kind: "api_credential",
      sharing: "workspace",
      ownerUserId: memberId,
      credentialId: credId,
    });
    expect(adminDelegatedWorkspace.status).toBe(201);
    const delegated = (await body(adminDelegatedWorkspace)).account;
    expect(delegated.ownerUserId).toBe(memberId);
    expect(delegated.sharing).toBe("workspace");
    expect(delegated.ownerConsentAt).toBeNull();
  });

  test("drops personal runner visibility from admin fleet when a workspace runner becomes personal", async () => {
    const scopeFlipRunnerId = "rnr_scope_flip";
    await server.deps.db.insert(schema.runners).values({
      id: scopeFlipRunnerId,
      workspaceId: wsId,
      name: "Flip Runner",
      tokenHash: "tok_scope_flip",
      storeKey: "key_scope_flip",
      pairedByUserId: memberId,
      scope: "workspace",
      maxConcurrentHarnesses: 3,
      executors: ["claude_code"],
      access: {
        folders: [],
        tools: { browser: false, claude: true, codex: false, commands: true },
      },
    });
    const adminPersonalOnFlip = await adminBrowser.json(base(), "POST", {
      label: "Admin Personal On Flip",
      kind: "runner_harness",
      sharing: "personal",
      runnerId: scopeFlipRunnerId,
      executor: "claude_code",
    });
    expect(adminPersonalOnFlip.status).toBe(201);

    const adminWorkspaceOnFlip = await adminBrowser.json(base(), "POST", {
      label: "Admin Workspace On Flip",
      kind: "runner_harness",
      sharing: "workspace",
      runnerId: scopeFlipRunnerId,
      executor: "claude_code",
    });
    expect(adminWorkspaceOnFlip.status).toBe(201);

    await server.deps.db
      .update(schema.runners)
      .set({ scope: "personal" })
      .where(eq(schema.runners.id, scopeFlipRunnerId));

    const adminAfterFlip = await body(await adminBrowser.fetch(base()));
    expect(adminAfterFlip.runners.map((r: { id: string }) => r.id)).not.toContain(scopeFlipRunnerId);

    const memberSharedOnFlip = await memberBrowser.json(base(), "POST", {
      label: "Member Shared On Flip",
      kind: "runner_harness",
      sharing: "workspace",
      runnerId: scopeFlipRunnerId,
      executor: "claude_code",
    });
    expect(memberSharedOnFlip.status).toBe(201);

    const adminAfterOwnerShared = await body(await adminBrowser.fetch(base()));
    expect(adminAfterOwnerShared.runners.map((r: { id: string }) => r.id)).toContain(scopeFlipRunnerId);
  });

  test("full two-key lifecycle, strict personal isolation, fleet summary, and independent revocation", async () => {
    const memberCreate = await memberBrowser.json(base(), "POST", {
      label: "Member Claude Personal",
      kind: "runner_harness",
      sharing: "personal",
      runnerId: memberPersonalRunnerId,
      executor: "claude_code",
      maxConcurrency: 2,
    });
    expect(memberCreate.status).toBe(201);
    const memberAccount = (await body(memberCreate)).account;
    expect(memberAccount.sharing).toBe("personal");
    expect(memberAccount.ownerUserId).toBe(memberId);

    const adminCreate = await adminBrowser.json(base(), "POST", {
      label: "Workspace Anthropic API",
      kind: "api_credential",
      sharing: "workspace",
      credentialId: credId,
      model: "claude-sonnet-4-6",
      maxConcurrency: 4,
    });
    expect(adminCreate.status).toBe(201);
    const adminAccount = (await body(adminCreate)).account;
    expect(adminAccount.sharing).toBe("workspace");
    expect(adminAccount.ownerConsentAt).toBeNull();

    const ownerPersonalCreate = await ownerBrowser.json(base(), "POST", {
      label: "Owner Private Harness",
      kind: "runner_harness",
      sharing: "personal",
      runnerId: workspaceRunnerId,
      executor: "claude_code",
    });
    expect(ownerPersonalCreate.status).toBe(201);
    const ownerPersonalAccount = (await body(ownerPersonalCreate)).account;

    const adminListRes = await adminBrowser.fetch(base());
    expect(adminListRes.status).toBe(200);
    const adminList = await body(adminListRes);
    expect(adminList.policy).toEqual({ allowPaidFallbackByDefault: false });
    const adminVisibleIds = adminList.accounts.map((entry: { account: { id: string } }) => entry.account.id);
    expect(adminVisibleIds).toContain(adminAccount.id);
    expect(adminVisibleIds).not.toContain(memberAccount.id);
    expect(adminVisibleIds).not.toContain(ownerPersonalAccount.id);
    const adminRunnerIds = adminList.runners.map((runner: { id: string }) => runner.id);
    expect(adminRunnerIds).toContain(workspaceRunnerId);
    expect(adminRunnerIds).not.toContain(memberPersonalRunnerId);
    expect(adminList.runners.find((r: { id: string }) => r.id === workspaceRunnerId)).toMatchObject({
      scope: "workspace",
      maxConcurrentHarnesses: 6,
      executors: ["claude_code"],
    });

    const memberListRes = await memberBrowser.fetch(base());
    expect(memberListRes.status).toBe(200);
    const memberList = await body(memberListRes);
    const memberVisibleIds = memberList.accounts.map(
      (entry: { account: { id: string } }) => entry.account.id,
    );
    expect(memberVisibleIds).toContain(memberAccount.id);
    expect(memberVisibleIds).not.toContain(adminAccount.id);
    expect(memberVisibleIds).not.toContain(ownerPersonalAccount.id);
    expect(memberList.runners.find((r: { id: string }) => r.id === memberPersonalRunnerId)).toMatchObject({
      scope: "personal",
      maxConcurrentHarnesses: 2,
      executors: ["claude_code", "codex"],
    });

    const grantBeforeOffer = await adminBrowser.json(`${base()}/${memberAccount.id}/grants`, "POST", {
      purposes: ["sector"],
      sectorId,
    });
    expect(grantBeforeOffer.status).toBe(409);
    expect((await body(grantBeforeOffer)).error.code).toBe("ai_account.not_shared");

    const grantWithoutConsent = await adminBrowser.json(`${base()}/${adminAccount.id}/grants`, "POST", {
      purposes: ["sector"],
      sectorId,
    });
    expect(grantWithoutConsent.status).toBe(409);
    expect((await body(grantWithoutConsent)).error.code).toBe("ai_account.owner_consent_required");

    const adminConsentForMember = await adminBrowser.json(`${base()}/${memberAccount.id}/consent`, "POST");
    expect(adminConsentForMember.status).toBe(403);

    const memberConsentRes = await memberBrowser.json(`${base()}/${memberAccount.id}/consent`, "POST");
    expect(memberConsentRes.status).toBe(200);
    const consentedMemberAccount = (await body(memberConsentRes)).account;
    expect(consentedMemberAccount.sharing).toBe("workspace");
    expect(consentedMemberAccount.ownerConsentAt).not.toBeNull();
    expect(consentedMemberAccount.ownerRevokedAt).toBeNull();

    const memberTryGrant = await memberBrowser.json(`${base()}/${memberAccount.id}/grants`, "POST", {
      purposes: ["sector"],
      sectorId,
    });
    expect(memberTryGrant.status).toBe(403);

    const adminGrantRes = await adminBrowser.json(`${base()}/${memberAccount.id}/grants`, "POST", {
      purposes: ["sector", "principal"],
      sectorId,
      maxConcurrency: 2,
      maxDailyRuns: 25,
      maxMonthlyUsd: 40,
    });
    expect(adminGrantRes.status).toBe(201);
    const grant = (await body(adminGrantRes)).grant;
    expect(grant.accountId).toBe(memberAccount.id);
    expect(grant.sectorId).toBe(sectorId);
    expect(grant.purposes).toEqual(["principal", "sector"]);
    expect(grant.maxMonthlyUsd).toBe(40);

    const invalidEligible = await memberBrowser.fetch(`${base()}/eligible?purpose=bogus`);
    expect(invalidEligible.status).toBe(400);

    const eligibleSector = await adminBrowser.fetch(
      `${base()}/eligible?purpose=sector&sectorId=${encodeURIComponent(sectorId)}`,
    );
    expect(eligibleSector.status).toBe(200);
    expect(
      (await body(eligibleSector)).accounts.map((item: { account: { id: string } }) => item.account.id),
    ).toEqual([memberAccount.id]);

    const ownerPersonalEligible = await ownerBrowser.fetch(`${base()}/eligible?purpose=principal`);
    expect(ownerPersonalEligible.status).toBe(200);
    expect(
      (await body(ownerPersonalEligible)).accounts.map(
        (item: { account: { id: string } }) => item.account.id,
      ),
    ).toEqual([ownerPersonalAccount.id]);

    const adminCannotSeeOwnerPersonalEligible = await adminBrowser.fetch(
      `${base()}/eligible?purpose=principal`,
    );
    expect(adminCannotSeeOwnerPersonalEligible.status).toBe(200);
    expect((await body(adminCannotSeeOwnerPersonalEligible)).accounts).toEqual([]);

    const memberRevokeGrantDenied = await memberBrowser.fetch(
      `${base()}/${adminAccount.id}/grants/${grant.id}`,
      { method: "DELETE" },
    );
    expect(memberRevokeGrantDenied.status).toBe(403);

    const wrongAccountGrantRevoke = await adminBrowser.fetch(
      `${base()}/${adminAccount.id}/grants/${grant.id}`,
      { method: "DELETE" },
    );
    expect(wrongAccountGrantRevoke.status).toBe(404);

    const ownerRevokeConsentRes = await memberBrowser.fetch(`${base()}/${memberAccount.id}/consent`, {
      method: "DELETE",
    });
    expect(ownerRevokeConsentRes.status).toBe(200);
    expect((await body(ownerRevokeConsentRes)).account.ownerRevokedAt).not.toBeNull();

    const afterOwnerRevokeEligible = await adminBrowser.fetch(
      `${base()}/eligible?purpose=sector&sectorId=${encodeURIComponent(sectorId)}`,
    );
    expect(afterOwnerRevokeEligible.status).toBe(200);
    expect((await body(afterOwnerRevokeEligible)).accounts).toEqual([]);

    const grantAfterRevoke = await adminBrowser.json(`${base()}/${memberAccount.id}/grants`, "POST", {
      purposes: ["utility"],
    });
    expect(grantAfterRevoke.status).toBe(409);
    expect((await body(grantAfterRevoke)).error.code).toBe("ai_account.owner_consent_revoked");

    const revokeGrantRes = await adminBrowser.fetch(`${base()}/${memberAccount.id}/grants/${grant.id}`, {
      method: "DELETE",
    });
    expect(revokeGrantRes.status).toBe(200);
    expect((await body(revokeGrantRes)).grant.revokedAt).not.toBeNull();

    const adminListAfter = await body(await adminBrowser.fetch(base()));
    const memberEntry = adminListAfter.accounts.find(
      (entry: { account: { id: string } }) => entry.account.id === memberAccount.id,
    );
    expect(memberEntry.grants).toHaveLength(1);
    expect(memberEntry.grants[0].revokedAt).not.toBeNull();
  });

  test("maps every AiAccountAccessRefusal exhaustively to expected HTTP status codes", () => {
    const cases: readonly [AiAccountAccessRefusal, 400 | 403 | 404 | 409][] = [
      ["invalid_input", 400],
      ["not_found", 404],
      ["sector_unavailable", 404],
      ["actor_not_member", 403],
      ["personal_sector_forbidden", 403],
      ["personal_purpose_forbidden", 403],
      ["personal_owner_mismatch", 403],
      ["account_inactive", 409],
      ["backing_resource_unavailable", 409],
      ["owner_consent_missing", 409],
      ["owner_consent_revoked", 409],
      ["no_active_grant", 409],
    ];
    for (const [reason, expectedStatus] of cases) {
      const err = mapAiAccountRefusal(reason);
      expect(err.status).toBe(expectedStatus);
    }
  });
});
