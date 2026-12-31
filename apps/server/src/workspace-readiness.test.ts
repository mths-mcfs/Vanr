import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { memberOf, type Person, principalIn, seedWorkspace } from "../test/seed";
import { DESK_PROVIDER_RECOVERED } from "./desk/notify";
import { WORKSPACE_PRIMARY_CREDENTIAL_KEY } from "./models";
import {
  createAiExecutionAccount,
  grantAiExecutionAccount,
  revokeAiExecutionGrant,
  revokeOwnerConsent,
  setOwnerWorkspaceConsent,
} from "./runners/ai-accounts";
import type { RunnerSocket } from "./runners/hub";
import type { RunningServer } from "./server";
import { resolveWorkspaceReadiness, workspaceReadiness } from "./workspace-readiness";

let server: RunningServer;
let n = 0;

beforeAll(async () => {
  server = await startTestServer({
    realModels: true,
    env: {
      MAIL_PROVIDER: "file",
      ALLOW_PRIVATE_NETWORKS: "true",
      ALLOW_PLAINTEXT_INTEGRATIONS: "true",
    },
  });
}, SERVER_TEST_MS);

afterAll(() => server?.stop(), SERVER_TEST_MS);

const ws = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;

async function call(who: Person, method: string, path: string, payload?: unknown) {
  const res = await who.browser.fetch(path, {
    method,
    ...(payload !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
      : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function setup() {
  const tag = ++n;
  const owner = await signedIn(server, "Owner", `owner-${tag}@readiness.test`);
  const { workspaceId } = await seedWorkspace(server, owner, `Readiness ${tag}`);
  const admin = await memberOf(server, workspaceId, "Admin", `admin-${tag}@readiness.test`, "admin");
  const member = await memberOf(server, workspaceId, "Member", `member-${tag}@readiness.test`, "member");
  const other = await signedIn(server, "Other", `other-${tag}@readiness.test`);
  const { workspaceId: otherWorkspaceId } = await seedWorkspace(server, other, `Other ${tag}`);
  return { owner, admin, member, other, workspaceId, otherWorkspaceId, w: ws(workspaceId) };
}

async function withModelConfig<T>(model: RunningServer["deps"]["config"]["model"], run: () => Promise<T>) {
  const prev = server.deps.config.model;
  server.deps.config.model = model;
  try {
    return await run();
  } finally {
    server.deps.config.model = prev;
  }
}

async function withMailConfig<T>(mail: RunningServer["deps"]["config"]["mail"], run: () => Promise<T>) {
  const prev = server.deps.config.mail;
  server.deps.config.mail = mail;
  try {
    return await run();
  } finally {
    server.deps.config.mail = prev;
  }
}

const TEST_OPENAI_KEY = "test-openai-placeholder";
const TEST_GOOGLE_KEY = "test-google-placeholder";
const TEST_ANTHROPIC_KEY = "test-anthropic-placeholder";
const TEST_SECOND_KEY = "test-second-placeholder";
const TEST_OTHER_KEY = "test-other-placeholder";
const TEST_REPLACE_KEY = "test-replace-placeholder";
const TEST_PLATFORM_KEY = "test-platform-placeholder";
const TEST_MAIL_KEY = "test-mail-placeholder";

describe("workspace readiness and first-credential activation", () => {
  test.each([
    ["openai", { label: "OpenAI", provider: "openai", apiKey: TEST_OPENAI_KEY }, "gpt-6-luna"],
    ["google", { label: "Google", provider: "google", apiKey: TEST_GOOGLE_KEY }, "gemini-3.8-flash"],
    [
      "custom",
      {
        label: "Custom",
        provider: "custom",
        baseUrl: "http://127.0.0.1:11434/v1",
        customModels: [{ id: "llama3.2", label: "Llama 3.2" }],
      },
      "llama3.2",
    ],
  ] as const)(
    "creating the first %s credential promotes it, aligns Principal model and flips aiReady",
    async (_label, payload, expectedModel) => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, member, workspaceId, w } = await setup();
        const principalBefore = await principalIn(server, workspaceId);
        await server.deps.db
          .update(schema.agents)
          .set({ model: "claude-haiku-5-5", advisorModel: "claude-opus-5-5" })
          .where(eq(schema.agents.id, principalBefore.id));

        const beforeOwner = await call(owner, "GET", `${w}/overview`);
        expect(beforeOwner.status).toBe(200);
        expect(beforeOwner.body.readiness).toEqual({
          mailProvider: "file",
          aiReady: false,
          hasActiveCredential: false,
          hasPrimaryCredential: false,
          principalModelCompatible: false,
          issue: "no_credential",
        });

        const beforeMember = await call(member, "GET", `${w}/overview`);
        expect(beforeMember.body.readiness).toEqual({
          mailProvider: null,
          aiReady: false,
          hasActiveCredential: null,
          hasPrimaryCredential: null,
          principalModelCompatible: false,
          issue: "no_credential",
        });

        const created = await call(owner, "POST", `${w}/credentials`, payload);
        expect(created.status).toBe(201);
        const settings = await call(owner, "GET", `${w}/settings`);
        expect(settings.body.primaryCredentialId).toBe(created.body.id);

        const principalAfter = await principalIn(server, workspaceId);
        expect(principalAfter.model).toBe(expectedModel);
        expect(principalAfter.advisorModel).toBeNull();

        const afterOwner = await call(owner, "GET", `${w}/overview`);
        expect(afterOwner.body.readiness).toEqual({
          mailProvider: "file",
          aiReady: true,
          hasActiveCredential: true,
          hasPrimaryCredential: true,
          principalModelCompatible: true,
          issue: null,
        });

        const second = await call(owner, "POST", `${w}/credentials`, {
          label: "Second OpenAI",
          provider: "openai",
          apiKey: TEST_SECOND_KEY,
        });
        expect(second.status).toBe(201);
        expect((await call(owner, "GET", `${w}/settings`)).body.primaryCredentialId).toBe(created.body.id);
        expect((await principalIn(server, workspaceId)).model).toBe(expectedModel);
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "concurrent first POST /credentials calls promote exactly one credential",
    async () => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, workspaceId, w } = await setup();
        const [first, second] = await Promise.all([
          call(owner, "POST", `${w}/credentials`, {
            label: "First",
            provider: "openai",
            apiKey: TEST_OPENAI_KEY,
          }),
          call(owner, "POST", `${w}/credentials`, {
            label: "Second",
            provider: "google",
            apiKey: TEST_GOOGLE_KEY,
          }),
        ]);
        expect(first.status).toBe(201);
        expect(second.status).toBe(201);
        const primaryId = (await call(owner, "GET", `${w}/settings`)).body.primaryCredentialId;
        expect([first.body.id, second.body.id]).toContain(primaryId);
        const expectedModel = primaryId === first.body.id ? "gpt-6-luna" : "gemini-3.8-flash";
        expect((await principalIn(server, workspaceId)).model).toBe(expectedModel);
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "switching primaryCredentialId via PATCH /settings aligns Principal and rejects invalid credentials",
    async () => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, other, workspaceId, otherWorkspaceId, w } = await setup();
        const anthropic = await call(owner, "POST", `${w}/credentials`, {
          label: "Anthropic",
          provider: "anthropic",
          apiKey: TEST_ANTHROPIC_KEY,
        });
        const openai = await call(owner, "POST", `${w}/credentials`, {
          label: "OpenAI",
          provider: "openai",
          apiKey: TEST_OPENAI_KEY,
        });
        const otherCred = await call(other, "POST", `${ws(otherWorkspaceId)}/credentials`, {
          label: "Other",
          provider: "google",
          apiKey: TEST_OTHER_KEY,
        });
        const principal = await principalIn(server, workspaceId);
        await server.deps.db
          .update(schema.agents)
          .set({ model: "claude-haiku-5-5", advisorModel: "claude-opus-5-5" })
          .where(eq(schema.agents.id, principal.id));

        const crossWs = await call(owner, "PATCH", `${w}/settings`, {
          primaryCredentialId: otherCred.body.id,
        });
        expect(crossWs.status).toBe(400);

        const switched = await call(owner, "PATCH", `${w}/settings`, {
          primaryCredentialId: openai.body.id,
        });
        expect(switched.status).toBe(200);
        expect(switched.body.primaryCredentialId).toBe(openai.body.id);
        const afterOpenAi = await principalIn(server, workspaceId);
        expect(afterOpenAi.model).toBe("gpt-6-luna");
        expect(afterOpenAi.advisorModel).toBeNull();

        await server.deps.db
          .update(schema.agents)
          .set({ credentialId: anthropic.body.id, model: "claude-sonnet-5-5" })
          .where(eq(schema.agents.id, principal.id));
        const custom = await call(owner, "POST", `${w}/credentials`, {
          label: "Custom",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
          customModels: [{ id: "qwen2.5-coder" }],
        });
        await call(owner, "PATCH", `${w}/settings`, { primaryCredentialId: custom.body.id });
        const explicitCredPrincipal = await principalIn(server, workspaceId);
        expect(explicitCredPrincipal.model).toBe("claude-sonnet-5-5");

        await server.deps.db
          .update(schema.agents)
          .set({ credentialId: null, harnessKind: "codex", model: "claude-sonnet-5-5" })
          .where(eq(schema.agents.id, principal.id));
        await call(owner, "PATCH", `${w}/settings`, { primaryCredentialId: openai.body.id });
        expect((await principalIn(server, workspaceId)).model).toBe("claude-sonnet-5-5");
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "reports role-scoped mailProvider, masks unpromoted credentials from members, and detects incompatible model",
    async () => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, admin, member, workspaceId, w } = await setup();
        const created = await call(owner, "POST", `${w}/credentials`, {
          label: "OpenAI",
          provider: "openai",
          apiKey: TEST_OPENAI_KEY,
        });
        await call(owner, "PATCH", `${w}/settings`, { primaryCredentialId: null });

        const adminNoPrimary = await call(admin, "GET", `${w}/overview`);
        expect(adminNoPrimary.body.readiness).toEqual({
          mailProvider: "file",
          aiReady: false,
          hasActiveCredential: true,
          hasPrimaryCredential: false,
          principalModelCompatible: false,
          issue: "no_primary_credential",
        });

        const memberNoPrimary = await call(member, "GET", `${w}/overview`);
        expect(memberNoPrimary.body.readiness).toEqual({
          mailProvider: null,
          aiReady: false,
          hasActiveCredential: null,
          hasPrimaryCredential: null,
          principalModelCompatible: false,
          issue: "no_credential",
        });

        const second = await call(owner, "POST", `${w}/credentials`, {
          label: "Second",
          provider: "google",
          apiKey: TEST_SECOND_KEY,
        });
        expect(second.status).toBe(201);
        expect((await call(owner, "GET", `${w}/settings`)).body.primaryCredentialId).toBeNull();

        await call(owner, "PATCH", `${w}/settings`, { primaryCredentialId: created.body.id });
        const principal = await principalIn(server, workspaceId);
        await server.deps.db
          .update(schema.agents)
          .set({ model: "claude-haiku-5-5" })
          .where(eq(schema.agents.id, principal.id));

        const incompatible = await call(admin, "GET", `${w}/overview`);
        expect(incompatible.body.readiness).toEqual({
          mailProvider: "file",
          aiReady: false,
          hasActiveCredential: true,
          hasPrimaryCredential: true,
          principalModelCompatible: false,
          issue: "incompatible_principal_model",
        });

        await server.deps.db
          .update(schema.agents)
          .set({ harnessKind: "codex" })
          .where(eq(schema.agents.id, principal.id));
        expect((await call(admin, "GET", `${w}/overview`)).body.readiness).toEqual({
          mailProvider: "file",
          aiReady: true,
          hasActiveCredential: true,
          hasPrimaryCredential: true,
          principalModelCompatible: true,
          issue: null,
        });

        await withMailConfig(
          { provider: "resend", apiKey: TEST_MAIL_KEY, from: "noreply@vanr.test" },
          async () => {
            expect((await call(owner, "GET", `${w}/overview`)).body.readiness.mailProvider).toBe("resend");
            expect((await call(admin, "GET", `${w}/overview`)).body.readiness.mailProvider).toBe("resend");
            expect((await call(member, "GET", `${w}/overview`)).body.readiness.mailProvider).toBeNull();
          },
        );
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "handles healthy platform key, recovery event on replacement, dangling primary, and forced fake custom model",
    async () => {
      await withModelConfig({ provider: "anthropic", apiKey: TEST_PLATFORM_KEY }, async () => {
        const { owner, member, workspaceId, w } = await setup();
        expect((await call(owner, "GET", `${w}/overview`)).body.readiness).toEqual({
          mailProvider: "file",
          aiReady: true,
          hasActiveCredential: false,
          hasPrimaryCredential: false,
          principalModelCompatible: true,
          issue: null,
        });
        expect((await call(member, "GET", `${w}/overview`)).body.readiness).toEqual({
          mailProvider: null,
          aiReady: true,
          hasActiveCredential: null,
          hasPrimaryCredential: null,
          principalModelCompatible: true,
          issue: null,
        });

        const first = await call(owner, "POST", `${w}/credentials`, {
          label: "First",
          provider: "openai",
          apiKey: TEST_OPENAI_KEY,
        });
        expect((await call(owner, "DELETE", `${w}/credentials/${first.body.id}`)).status).toBe(204);

        const blockedAfterRevoke = await call(owner, "GET", `${w}/overview`);
        expect(blockedAfterRevoke.body.readiness.aiReady).toBe(false);
        expect(blockedAfterRevoke.body.readiness.issue).toBe("no_credential");

        const replacement = await call(owner, "POST", `${w}/credentials`, {
          label: "Replacement",
          provider: "google",
          apiKey: TEST_REPLACE_KEY,
        });
        expect((await call(owner, "GET", `${w}/settings`)).body.primaryCredentialId).toBe(
          replacement.body.id,
        );
        expect((await principalIn(server, workspaceId)).model).toBe("gemini-3.8-flash");
        const [health] = await server.deps.db
          .select()
          .from(schema.deskCredentialHealth)
          .where(
            and(
              eq(schema.deskCredentialHealth.workspaceId, workspaceId),
              eq(schema.deskCredentialHealth.credentialKey, WORKSPACE_PRIMARY_CREDENTIAL_KEY),
            ),
          );
        expect(health?.state).toBe("healthy");
        const events = await server.deps.db
          .select()
          .from(schema.domainEvents)
          .where(
            and(
              eq(schema.domainEvents.workspaceId, workspaceId),
              eq(schema.domainEvents.type, DESK_PROVIDER_RECOVERED),
            ),
          );
        expect(events.length).toBeGreaterThanOrEqual(1);

        await server.deps.db
          .update(schema.workspaces)
          .set({ primaryCredentialId: "crd_missing_dangling" })
          .where(eq(schema.workspaces.id, workspaceId));
        const dangling = await call(owner, "GET", `${w}/overview`);
        expect(dangling.body.readiness.aiReady).toBe(false);
        expect(dangling.body.readiness.issue).toBe("no_primary_credential");
      });

      await withModelConfig({ provider: "fake", delayMs: 0, forced: true }, async () => {
        const { owner, w } = await setup();
        const custom = await call(owner, "POST", `${w}/credentials`, {
          label: "Custom",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
          customModels: [{ id: "llama3.2" }],
        });
        expect(custom.status).toBe(201);
        expect((await call(owner, "GET", `${w}/overview`)).body.readiness).toEqual({
          mailProvider: "file",
          aiReady: true,
          hasActiveCredential: true,
          hasPrimaryCredential: true,
          principalModelCompatible: true,
          issue: null,
        });
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "supports Mode A/B route classification and pluggable harness route without breaking overview schema",
    async () => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, member, workspaceId, w } = await setup();
        const ownerMember = {
          workspaceId,
          userId: owner.user.id,
          role: "owner" as const,
          handle: "owner",
        };
        const plainMember = {
          workspaceId,
          userId: member.user.id,
          role: "member" as const,
          handle: "member",
        };

        const noRoute = await resolveWorkspaceReadiness(server.deps, ownerMember, {
          hasHarnessRoute: async () => false,
        });
        expect(noRoute).toMatchObject({
          aiReady: false,
          principalModelCompatible: false,
          issue: "no_credential",
          aiRouteKind: "none",
        });

        const modeB = await resolveWorkspaceReadiness(server.deps, ownerMember, {
          hasHarnessRoute: async (wsId) => wsId === workspaceId,
        });
        expect(modeB).toMatchObject({
          aiReady: true,
          hasActiveCredential: false,
          hasPrimaryCredential: false,
          principalModelCompatible: true,
          issue: null,
          aiRouteKind: "harness",
        });

        const modeBMember = await workspaceReadiness(server.deps, plainMember, {
          hasHarnessRoute: () => true,
        });
        expect(modeBMember).toEqual({
          mailProvider: null,
          aiReady: true,
          hasActiveCredential: null,
          hasPrimaryCredential: null,
          principalModelCompatible: true,
          issue: null,
        });

        const created = await call(owner, "POST", `${w}/credentials`, {
          label: "Mode A OpenAI",
          provider: "openai",
          apiKey: TEST_OPENAI_KEY,
        });
        expect(created.status).toBe(201);
        const modeA = await resolveWorkspaceReadiness(server.deps, ownerMember, {
          hasHarnessRoute: () => true,
        });
        expect(modeA).toMatchObject({
          aiReady: true,
          issue: null,
          aiRouteKind: "api_key",
        });
      });

      await withModelConfig({ provider: "anthropic", apiKey: TEST_PLATFORM_KEY }, async () => {
        const { owner, workspaceId } = await setup();
        const detail = await resolveWorkspaceReadiness(server.deps, {
          workspaceId,
          userId: owner.user.id,
          role: "owner",
          handle: "owner",
        });
        expect(detail.aiRouteKind).toBe("platform");
      });

      await withModelConfig({ provider: "fake", delayMs: 0, forced: true }, async () => {
        const { owner, workspaceId } = await setup();
        const detail = await resolveWorkspaceReadiness(server.deps, {
          workspaceId,
          userId: owner.user.id,
          role: "owner",
          handle: "owner",
        });
        expect(detail.aiRouteKind).toBe("test");
      });

      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, workspaceId, w } = await setup();
        const created = await call(owner, "POST", `${w}/credentials`, {
          label: "Active OpenAI under any target",
          provider: "openai",
          apiKey: TEST_OPENAI_KEY,
        });
        expect(created.status).toBe(201);
        const detail = await resolveWorkspaceReadiness(
          { ...server.deps, testModelFor: async () => () => true },
          {
            workspaceId,
            userId: owner.user.id,
            role: "owner",
            handle: "owner",
          },
        );
        expect(detail.aiRouteKind).toBe("test");
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "evaluates live Mode A/B readiness via eligible workspace harness accounts and runner presence",
    async () => {
      await withModelConfig({ provider: "workspace_only" }, async () => {
        const { owner, workspaceId, w } = await setup();
        const ownerMember = {
          workspaceId,
          userId: owner.user.id,
          role: "owner" as const,
          handle: "owner",
        };
        const runnerId = newId("rnr");
        const usableAccess = {
          folders: [],
          tools: { claude: true, codex: false, commands: false, browser: false },
        };
        const usableCli = {
          claude_code: { version: "1.0.0", login: "subscription" as const, plan: "max" },
        };
        await server.deps.db.insert(schema.runners).values({
          id: runnerId,
          workspaceId,
          name: "Mode B Runner",
          tokenHash: `hash_${runnerId}`,
          storeKey: `key_${runnerId}`,
          pairedByUserId: owner.user.id,
          scope: "workspace",
          paused: false,
          executors: ["claude_code"],
          access: usableAccess,
          cli: usableCli,
        });

        const fakeSocket = {
          data: {
            kind: "runner",
            runnerId,
            workspaceId,
            lastFrameAt: Date.now(),
            helloTimer: null,
            pingTimer: null,
            closed: false,
          },
          send: () => 1,
          close: () => {},
        } as unknown as RunnerSocket;

        const account = await createAiExecutionAccount(server.deps.db, {
          workspaceId,
          actorUserId: owner.user.id,
          label: "Shared Claude",
          kind: "runner_harness",
          sharing: "personal",
          runnerId,
          executor: "claude_code",
        });

        try {
          server.deps.runners.register(runnerId, fakeSocket, []);
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          await setOwnerWorkspaceConsent(server.deps.db, {
            workspaceId,
            actorUserId: owner.user.id,
            accountId: account.id,
          });
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          const grant = await grantAiExecutionAccount(server.deps.db, {
            workspaceId,
            actorUserId: owner.user.id,
            accountId: account.id,
            purposes: ["principal"],
          });

          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: true,
            issue: null,
            principalModelCompatible: true,
            aiRouteKind: "harness",
          });
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness).toEqual({
            mailProvider: "file",
            aiReady: true,
            hasActiveCredential: false,
            hasPrimaryCredential: false,
            principalModelCompatible: true,
            issue: null,
          });

          server.deps.runners.unregister(fakeSocket);
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness).toMatchObject({
            aiReady: false,
            issue: "no_credential",
          });

          server.deps.runners.register(runnerId, fakeSocket, []);
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness.aiReady).toBe(true);

          await server.deps.db
            .update(schema.runners)
            .set({ paused: true })
            .where(eq(schema.runners.id, runnerId));
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          await server.deps.db
            .update(schema.runners)
            .set({
              paused: false,
              access: {
                folders: [],
                tools: { claude: false, codex: false, commands: false, browser: false },
              },
            })
            .where(eq(schema.runners.id, runnerId));
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          await server.deps.db
            .update(schema.runners)
            .set({ access: usableAccess, executors: [] })
            .where(eq(schema.runners.id, runnerId));
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          await server.deps.db
            .update(schema.runners)
            .set({
              executors: ["claude_code"],
              cli: { claude_code: { version: "1.0.0", login: "none", plan: null } },
            })
            .where(eq(schema.runners.id, runnerId));
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });

          await server.deps.db
            .update(schema.runners)
            .set({ cli: usableCli })
            .where(eq(schema.runners.id, runnerId));
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness.aiReady).toBe(true);

          await revokeAiExecutionGrant(server.deps.db, {
            workspaceId,
            actorUserId: owner.user.id,
            grantId: grant.id,
          });
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness.aiReady).toBe(false);

          await grantAiExecutionAccount(server.deps.db, {
            workspaceId,
            actorUserId: owner.user.id,
            accountId: account.id,
            purposes: ["principal"],
          });
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness.aiReady).toBe(true);

          await revokeOwnerConsent(server.deps.db, {
            workspaceId,
            actorUserId: owner.user.id,
            accountId: account.id,
          });
          expect(await resolveWorkspaceReadiness(server.deps, ownerMember)).toMatchObject({
            aiReady: false,
            issue: "no_credential",
            aiRouteKind: "none",
          });
          expect((await call(owner, "GET", `${w}/overview`)).body.readiness.aiReady).toBe(false);
        } finally {
          server.deps.runners.unregister(fakeSocket);
        }
      });
    },
    SERVER_TEST_MS,
  );
});
