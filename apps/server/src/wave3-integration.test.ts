import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_HEADED_FEATURE,
  SECTOR_BROWSER_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
} from "@vanr/core/runner-protocol";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "../test/harness";
import { memberOf, type Person, seedWorkspace } from "../test/seed";
import {
  createAiExecutionAccount,
  grantAiExecutionAccount,
  setOwnerWorkspaceConsent,
} from "./runners/ai-accounts";
import { createBrowserProfile } from "./runners/browser-profiles";
import type { RunnerSocket } from "./runners/hub";
import type { RunningServer } from "./server";

let currentNow = new Date("2026-04-01T10:00:00.000Z");
let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    realModels: true,
    now: () => currentNow,
    fileServicesMs: 25,
    env: {
      MAIL_PROVIDER: "file",
      ALLOW_PRIVATE_NETWORKS: "true",
      ALLOW_PLAINTEXT_INTEGRATIONS: "true",
    },
  });
}, SERVER_TEST_MS);

afterAll(() => server?.stop(), SERVER_TEST_MS);

async function api(who: Person, method: string, path: string, payload?: unknown) {
  const res = await who.browser.fetch(path, {
    method,
    ...(payload !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
      : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

interface CapturedRequest {
  id: string;
  op: string;
  agent: unknown;
  scope?: { workspaceId: string; sectorId: string };
  args: Record<string, unknown>;
}

function attachFakeRunner(
  runnerId: string,
  workspaceId: string,
  features: readonly string[],
  handler: (req: CapturedRequest) => unknown,
) {
  const requests: CapturedRequest[] = [];
  const socket = {
    data: {
      kind: "runner" as const,
      runnerId,
      workspaceId,
      lastFrameAt: Date.now(),
      helloTimer: null,
      pingTimer: null,
      closed: false,
    },
    send(raw: string) {
      const frame = JSON.parse(raw) as { type: string } & CapturedRequest;
      if (frame.type !== "request") return 1;
      requests.push({
        id: frame.id,
        op: frame.op,
        agent: frame.agent,
        scope: frame.scope,
        args: frame.args,
      });
      queueMicrotask(() => {
        try {
          const data = handler(frame);
          server.deps.runners.onResult(socket, { id: frame.id, ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          server.deps.runners.onResult(socket, {
            id: frame.id,
            ok: false,
            error: {
              code: message.startsWith("no_slot:") ? "no_slot" : "internal",
              message,
            },
          });
        }
      });
      return 1;
    },
    close() {},
  } as unknown as RunnerSocket;

  server.deps.runners.register(runnerId, socket, features);
  return {
    socket,
    requests,
    disconnect: () => server.deps.runners.unregister(socket),
  };
}

describe("Wave 3 end-to-end integration", () => {
  test(
    "wires Mode B readiness, sector browser hub transport, decision resolution, and periodic intervention expiry",
    async () => {
      const prevModel = server.deps.config.model;
      server.deps.config.model = { provider: "workspace_only" };
      const owner = await signedIn(server, "Owner", "wave3-owner@vanr.test");
      const { workspaceId } = await seedWorkspace(server, owner, "Wave 3 Ops");
      const outsider = await memberOf(server, workspaceId, "Outsider", "wave3-outsider@vanr.test", "member");
      const sectorMember = await memberOf(
        server,
        workspaceId,
        "SectorMember",
        "wave3-member@vanr.test",
        "member",
      );
      const base = `/api/v1/workspaces/${workspaceId}`;

      const runnerId = newId("rnr");
      const sectorId = newId("sec");
      const processId = newId("prc");
      const processRunId = newId("prun");
      await server.deps.db.insert(schema.runners).values({
        id: runnerId,
        workspaceId,
        name: "Home Runner",
        tokenHash: `tok_${runnerId}`,
        storeKey: `key_${runnerId}`,
        pairedByUserId: owner.user.id,
        scope: "workspace",
        browser: true,
        paused: false,
        executors: ["claude_code"],
        access: { folders: [], tools: { claude: true, codex: false, commands: false, browser: true } },
        cli: { claude_code: { version: "1.0.0", login: "subscription", plan: "max" } },
      });
      await server.deps.db.insert(schema.sectors).values({
        id: sectorId,
        workspaceId,
        name: "Finance",
        slug: "finance",
        policy: {
          browser: {
            level: "strict",
            sites: [{ pattern: "portal.example.com", access: "write" }],
          },
        },
      });
      await server.deps.db.insert(schema.sectorGrants).values({
        id: newId("sg"),
        workspaceId,
        sectorId,
        resourceKind: "runner",
        resourceId: runnerId,
        mode: "use",
      });
      await server.deps.db.insert(schema.sectorMembers).values({
        workspaceId,
        sectorId,
        userId: sectorMember.user.id,
        role: "member",
      });
      await server.deps.db.insert(schema.processes).values({
        id: processId,
        workspaceId,
        sectorId,
        name: "Portal Flow",
        status: "active",
        version: 1,
      });
      await server.deps.db.insert(schema.processVersions).values({
        id: newId("prv"),
        workspaceId,
        processId,
        n: 1,
        spec: {
          version: 1,
          name: "Portal Flow",
          entry: "wait_portal",
          triggers: [{ kind: "manual" }],
          steps: [
            {
              id: "wait_portal",
              title: "Wait for portal",
              kind: "wait_event",
              config: { event: "portal.done", timeoutMs: 86_400_000 },
            },
          ],
          edges: [],
        },
        specHash: "wave3_hash",
        author: { type: "person", id: owner.user.id },
      });
      await server.deps.db.insert(schema.processRuns).values({
        id: processRunId,
        workspaceId,
        sectorId,
        processId,
        version: 1,
        status: "running",
        trigger: "manual",
      });

      const account = await createAiExecutionAccount(server.deps.db, {
        workspaceId,
        actorUserId: owner.user.id,
        label: "Mode B Harness",
        kind: "runner_harness",
        sharing: "personal",
        runnerId,
        executor: "claude_code",
      });
      await setOwnerWorkspaceConsent(server.deps.db, {
        workspaceId,
        actorUserId: owner.user.id,
        accountId: account.id,
      });
      await grantAiExecutionAccount(server.deps.db, {
        workspaceId,
        actorUserId: owner.user.id,
        accountId: account.id,
        purposes: ["principal"],
      });

      const profile = await createBrowserProfile(server.deps.db, {
        workspaceId,
        sectorId,
        runnerId,
        profileKey: "portal_crm",
        label: "Portal CRM",
        now: currentNow,
      });

      const headlessFeatures = [
        SECTOR_SCOPE_FEATURE,
        SECTOR_PRINCIPAL_FEATURE,
        SECTOR_BROWSER_FEATURE,
        BROWSER_FILL_EXPECT_FEATURE,
      ];

      const inspectUrl = "https://portal.example.com/submit";
      let inspectFingerprint = "fp_confirm_1";
      let onInspect: (() => void) | null = null;
      let failNextClose = false;
      let busyNoSlot = false;
      const profileOwners = new Map<string, string>();
      const keyOf = (req: CapturedRequest) =>
        `${req.scope?.workspaceId}/${req.scope?.sectorId}:${String(req.args.profileId)}`;
      const assertOwner = (key: string, ownerId: string | undefined) => {
        const current = profileOwners.get(key);
        if (current && ownerId && current !== ownerId) {
          throw new Error(`no_slot: Browser profile "${key}" is exclusively locked by another owner`);
        }
      };

      const fakeRunner = attachFakeRunner(runnerId, workspaceId, headlessFeatures, (req) => {
        if (busyNoSlot) throw new Error("no_slot: busy");
        const key = keyOf(req);
        const ownerId = typeof req.args.leaseOwner === "string" ? req.args.leaseOwner : undefined;
        if (req.op === "browser.open") {
          assertOwner(key, ownerId);
          if (ownerId) profileOwners.set(key, ownerId);
          return {
            ok: true,
            url: String(req.args.url ?? inspectUrl),
            title: "Portal",
            text: "Ready",
          };
        }
        if (req.op === "browser.inspect") {
          assertOwner(key, ownerId);
          onInspect?.();
          return {
            url: inspectUrl,
            allowed: true,
            element: {
              tag: "button",
              type: "submit",
              role: "button",
              label: "Confirm payment",
              inForm: true,
              disabled: false,
            },
            fingerprint:
              req.args.selector === "button[type=submit]" ? inspectFingerprint : "fp_untargeted_page",
          };
        }
        if (req.op === "browser.close") {
          if (failNextClose) {
            failNextClose = false;
            throw new Error("transient close timeout");
          }
          assertOwner(key, ownerId);
          profileOwners.delete(key);
          return { closed: true };
        }
        assertOwner(key, ownerId);
        return { ok: true, url: inspectUrl, title: "Portal" };
      });

      try {
        expect(server.deps.sectorBrowser).toBeDefined();
        const port = server.deps.sectorBrowser;
        if (!port) return;

        const readyOverview = await api(owner, "GET", `${base}/overview`);
        expect(readyOverview.status).toBe(200);
        expect(readyOverview.body.readiness).toMatchObject({
          aiReady: true,
          issue: null,
          principalModelCompatible: true,
        });

        const taskCtx = (stepId: string) => ({
          workspaceId,
          sectorId,
          processId,
          runId: processRunId,
          version: 1,
          stepId,
          attempt: 1,
          input: {},
          steps: {},
          trigger: "manual",
          actor: { type: "person" as const, id: owner.user.id },
          untrusted: false,
          risk: { flags: [], reasons: [] },
          signal: new AbortController().signal,
        });

        const headedRefused = await port.executeTask({
          ctx: taskCtx("step_headed"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/dashboard",
          headed: true,
          idempotencyKey: "process:wave3:step_headed",
        });
        expect(headedRefused).toMatchObject({ kind: "refused", code: "missing_headed_feature" });
        expect(fakeRunner.requests).toHaveLength(0);

        const navOk = await port.executeTask({
          ctx: taskCtx("step_nav"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/dashboard",
          idempotencyKey: "process:wave3:step_nav",
        });
        expect(navOk).toMatchObject({
          kind: "completed",
          url: "https://portal.example.com/dashboard",
        });
        expect(fakeRunner.requests[0]).toMatchObject({
          op: "browser.open",
          agent: null,
          scope: { workspaceId, sectorId },
          args: {
            url: "https://portal.example.com/dashboard",
            profileId: "portal_crm",
          },
        });
        expect(fakeRunner.requests[1]).toMatchObject({
          op: "browser.close",
          agent: null,
          scope: { workspaceId, sectorId },
          args: {
            profileId: "portal_crm",
            leaseOwner: fakeRunner.requests[0]?.args.leaseOwner,
          },
        });

        const secondNavOk = await port.executeTask({
          ctx: taskCtx("step_nav_2"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/orders",
          idempotencyKey: "process:wave3:step_nav_2",
        });
        expect(secondNavOk).toMatchObject({
          kind: "completed",
          url: "https://portal.example.com/orders",
        });
        expect(fakeRunner.requests[2]?.args.leaseOwner).not.toBe(fakeRunner.requests[0]?.args.leaseOwner);

        failNextClose = true;
        const strandedNav = await port.executeTask({
          ctx: taskCtx("step_nav_stranded"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/stranded",
          idempotencyKey: "process:wave3:step_nav_stranded",
        });
        expect(strandedNav).toMatchObject({ kind: "completed" });
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(true);

        const recoveredNav = await port.executeTask({
          ctx: taskCtx("step_nav_recovered"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/recovered",
          idempotencyKey: "process:wave3:step_nav_recovered",
        });
        expect(recoveredNav).toMatchObject({
          kind: "completed",
          url: "https://portal.example.com/recovered",
        });
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(false);

        failNextClose = true;
        const satStranded = await port.executeTask({
          ctx: taskCtx("step_sat_stranded"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/sat-stranded",
          idempotencyKey: "process:wave3:step_sat_stranded",
        });
        expect(satStranded).toMatchObject({ kind: "completed" });
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(true);

        busyNoSlot = true;
        for (let i = 0; i < 4; i++) {
          const busyRes = await port.executeTask({
            ctx: taskCtx(`step_sat_busy_${i}`),
            profileId: profile.id,
            action: "navigate",
            url: `https://portal.example.com/sat-busy-${i}`,
            idempotencyKey: `process:wave3:step_sat_busy_${i}`,
          });
          expect(busyRes).toMatchObject({ kind: "refused", code: "no_slot" });
        }
        busyNoSlot = false;

        const satRecovered = await port.executeTask({
          ctx: taskCtx("step_sat_recovered"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/sat-recovered",
          idempotencyKey: "process:wave3:step_sat_recovered",
        });
        expect(satRecovered).toMatchObject({
          kind: "completed",
          url: "https://portal.example.com/sat-recovered",
        });
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(false);

        const confirmPause = await port.executeTask({
          ctx: taskCtx("step_approve"),
          profileId: profile.id,
          action: "click",
          url: "https://portal.example.com/submit",
          selector: "button[type=submit]",
          idempotencyKey: "process:wave3:step_approve",
        });
        expect(confirmPause.kind).toBe("intervention_required");
        if (confirmPause.kind !== "intervention_required") return;

        const [approveDecision] = await server.deps.db
          .select()
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.subjectId, confirmPause.payload.interventionId));
        expect(approveDecision).toBeDefined();
        if (!approveDecision) return;

        const hiddenRes = await api(outsider, "POST", `${base}/decisions/${approveDecision.id}/resolve`, {
          choice: "approve",
        });
        expect(hiddenRes.status).toBe(404);

        const forbiddenRes = await api(
          sectorMember,
          "POST",
          `${base}/decisions/${approveDecision.id}/resolve`,
          { choice: "approve" },
        );
        expect(forbiddenRes.status).toBe(403);

        const closesBeforeApprove = fakeRunner.requests.filter((r) => r.op === "browser.close").length;
        const approvedRes = await api(owner, "POST", `${base}/decisions/${approveDecision.id}/resolve`, {
          choice: "approve",
          note: "Verified on portal",
        });
        expect(approvedRes.status).toBe(200);

        const [doneInt] = await server.deps.db
          .select()
          .from(schema.browserInterventions)
          .where(eq(schema.browserInterventions.id, confirmPause.payload.interventionId));
        expect(doneInt?.status).toBe("done");
        const [settledLease] = await server.deps.db
          .select()
          .from(schema.browserSessions)
          .where(eq(schema.browserSessions.id, confirmPause.payload.leaseId));
        expect(settledLease?.generation).toBe(confirmPause.payload.generation + 1);
        expect(settledLease?.state).toBe("released");
        expect(fakeRunner.requests.filter((r) => r.op === "browser.close").length).toBe(
          closesBeforeApprove + 1,
        );
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(false);

        inspectFingerprint = "fp_confirm_deadline";
        const deadlinePause = await port.executeTask({
          ctx: taskCtx("step_deadline"),
          profileId: profile.id,
          action: "click",
          url: "https://portal.example.com/submit",
          selector: "button[type=submit]",
          idempotencyKey: "process:wave3:step_deadline",
        });
        expect(deadlinePause.kind).toBe("intervention_required");
        if (deadlinePause.kind !== "intervention_required") return;

        const [deadlineDecision] = await server.deps.db
          .select()
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.subjectId, deadlinePause.payload.interventionId));
        expect(deadlineDecision).toBeDefined();
        if (!deadlineDecision) return;

        const closesBeforeLate = fakeRunner.requests.filter((r) => r.op === "browser.close").length;
        onInspect = () => {
          currentNow = new Date(currentNow.getTime() + 20 * 60_000);
          onInspect = null;
        };
        const lateApproveRes = await api(owner, "POST", `${base}/decisions/${deadlineDecision.id}/resolve`, {
          choice: "approve",
        });
        expect(lateApproveRes.status).toBe(200);
        const [lateLeaseImmediate] = await server.deps.db
          .select()
          .from(schema.browserSessions)
          .where(eq(schema.browserSessions.id, deadlinePause.payload.leaseId));
        expect(lateLeaseImmediate?.state).not.toBe("active");
        const [lateIntImmediate] = await server.deps.db
          .select()
          .from(schema.browserInterventions)
          .where(eq(schema.browserInterventions.id, deadlinePause.payload.interventionId));
        expect(lateIntImmediate?.status).not.toBe("done");

        await waitFor(async () => {
          const [row] = await server.deps.db
            .select({ status: schema.browserInterventions.status })
            .from(schema.browserInterventions)
            .where(eq(schema.browserInterventions.id, deadlinePause.payload.interventionId));
          return row?.status === "expired";
        });
        const [lateLeaseExpired] = await server.deps.db
          .select()
          .from(schema.browserSessions)
          .where(eq(schema.browserSessions.id, deadlinePause.payload.leaseId));
        expect(lateLeaseExpired?.state).toBe("expired");
        await waitFor(
          async () => fakeRunner.requests.filter((r) => r.op === "browser.close").length > closesBeforeLate,
        );
        expect(profileOwners.has(`${workspaceId}/${sectorId}:portal_crm`)).toBe(false);

        inspectFingerprint = "fp_confirm_2";
        const rejectPause = await port.executeTask({
          ctx: taskCtx("step_reject"),
          profileId: profile.id,
          action: "click",
          url: "https://portal.example.com/submit",
          selector: "button[type=submit]",
          idempotencyKey: "process:wave3:step_reject",
        });
        expect(rejectPause.kind).toBe("intervention_required");
        if (rejectPause.kind !== "intervention_required") return;

        const [rejectDecision] = await server.deps.db
          .select()
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.subjectId, rejectPause.payload.interventionId));
        expect(rejectDecision).toBeDefined();
        if (!rejectDecision) return;

        const closesBeforeReject = fakeRunner.requests.filter((r) => r.op === "browser.close").length;
        const rejectedRes = await api(owner, "POST", `${base}/decisions/${rejectDecision.id}/resolve`, {
          choice: "reject",
          note: "Wrong amount",
        });
        expect(rejectedRes.status).toBe(200);

        const [canceledInt] = await server.deps.db
          .select()
          .from(schema.browserInterventions)
          .where(eq(schema.browserInterventions.id, rejectPause.payload.interventionId));
        expect(canceledInt?.status).toBe("canceled");
        const [releasedLease] = await server.deps.db
          .select()
          .from(schema.browserSessions)
          .where(eq(schema.browserSessions.id, rejectPause.payload.leaseId));
        expect(releasedLease?.state).toBe("released");
        const closesAfterReject = fakeRunner.requests.filter((r) => r.op === "browser.close");
        expect(closesAfterReject.length).toBe(closesBeforeReject + 1);
        expect(closesAfterReject.at(-1)).toMatchObject({
          op: "browser.close",
          agent: null,
          scope: { workspaceId, sectorId },
          args: { profileId: "portal_crm", leaseOwner: rejectPause.payload.leaseId },
        });

        inspectFingerprint = "fp_confirm_dismiss";
        const dismissPause = await port.executeTask({
          ctx: taskCtx("step_dismiss"),
          profileId: profile.id,
          action: "click",
          url: "https://portal.example.com/submit",
          selector: "button[type=submit]",
          idempotencyKey: "process:wave3:step_dismiss",
        });
        expect(dismissPause.kind).toBe("intervention_required");
        if (dismissPause.kind !== "intervention_required") return;

        const [dismissDecision] = await server.deps.db
          .select()
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.subjectId, dismissPause.payload.interventionId));
        expect(dismissDecision).toBeDefined();
        if (!dismissDecision) return;

        const closesBeforeDismiss = fakeRunner.requests.filter((r) => r.op === "browser.close").length;
        const dismissedRes = await api(owner, "POST", `${base}/decisions/${dismissDecision.id}/dismiss`, {
          note: "Handled manually",
        });
        expect(dismissedRes.status).toBe(200);
        const [dismissedInt] = await server.deps.db
          .select()
          .from(schema.browserInterventions)
          .where(eq(schema.browserInterventions.id, dismissPause.payload.interventionId));
        expect(dismissedInt?.status).toBe("canceled");
        expect(fakeRunner.requests.filter((r) => r.op === "browser.close").length).toBe(
          closesBeforeDismiss + 1,
        );

        inspectFingerprint = "fp_confirm_3";
        const expirePause = await port.executeTask({
          ctx: taskCtx("step_expire"),
          profileId: profile.id,
          action: "click",
          url: "https://portal.example.com/submit",
          selector: "button[type=submit]",
          idempotencyKey: "process:wave3:step_expire",
        });
        expect(expirePause.kind).toBe("intervention_required");
        if (expirePause.kind !== "intervention_required") return;

        const closesBeforeExpire = fakeRunner.requests.filter((r) => r.op === "browser.close").length;
        currentNow = new Date(currentNow.getTime() + 20 * 60_000);

        await waitFor(async () => {
          const [row] = await server.deps.db
            .select({ status: schema.browserInterventions.status })
            .from(schema.browserInterventions)
            .where(eq(schema.browserInterventions.id, expirePause.payload.interventionId));
          return row?.status === "expired";
        });

        const [expiredDec] = await server.deps.db
          .select()
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.subjectId, expirePause.payload.interventionId));
        expect(expiredDec?.status).toBe("expired");
        const [expiredLease] = await server.deps.db
          .select()
          .from(schema.browserSessions)
          .where(eq(schema.browserSessions.id, expirePause.payload.leaseId));
        expect(expiredLease?.state).toBe("expired");
        await waitFor(
          async () => fakeRunner.requests.filter((r) => r.op === "browser.close").length > closesBeforeExpire,
        );
        expect(fakeRunner.requests.filter((r) => r.op === "browser.close").at(-1)).toMatchObject({
          op: "browser.close",
          agent: null,
          scope: { workspaceId, sectorId },
          args: { profileId: "portal_crm", leaseOwner: expirePause.payload.leaseId },
        });

        server.deps.runners.register(runnerId, fakeRunner.socket, [
          ...headlessFeatures,
          BROWSER_HEADED_FEATURE,
        ]);
        const headedOk = await port.executeTask({
          ctx: taskCtx("step_headed_ok"),
          profileId: profile.id,
          action: "navigate",
          url: "https://portal.example.com/dashboard",
          headed: true,
          idempotencyKey: "process:wave3:step_headed_ok",
        });
        expect(headedOk).toMatchObject({ kind: "completed" });
        expect(fakeRunner.requests.at(-2)).toMatchObject({
          op: "browser.open",
          agent: null,
          args: { headed: true, profileId: "portal_crm" },
        });
        expect(fakeRunner.requests.at(-1)).toMatchObject({
          op: "browser.close",
          agent: null,
          args: { profileId: "portal_crm" },
        });

        fakeRunner.disconnect();
        const offlineOverview = await api(owner, "GET", `${base}/overview`);
        expect(offlineOverview.body.readiness).toMatchObject({
          aiReady: false,
          issue: "no_credential",
        });
      } finally {
        fakeRunner.disconnect();
        server.deps.config.model = prevModel;
      }
    },
    SERVER_TEST_MS,
  );
});
