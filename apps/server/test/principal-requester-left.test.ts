// The Principal Agent acts on its requester's authority, so an approval it got runs only while that person is still in
// the workspace: approved, then removed before the run resumes, the effect never happens and the run reads a rejection.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { removeMember } from "../src/members";
import type { RunningServer } from "../src/server";
import {
  body,
  type RealtimeFrame,
  SERVER_TEST_MS,
  settle,
  signedIn,
  startTestServer,
  TestSocket,
} from "./harness";
import { memberOf, principalIn, seedWorkspace } from "./seed";

const { approvals, channelMemberships, messages } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

describe("the Principal Agent's approval once its requester left", () => {
  test(
    "approved, then the requester is removed before the run resumes: nothing is posted",
    async () => {
      const ana = await signedIn(server, "Ana", "ana@principal-left.test");
      const { workspaceId, general } = await seedWorkspace(server, ana, "Mill");
      const carla = await memberOf(server, workspaceId, "Carla", "carla@principal-left.test");
      const principal = await principalIn(server, workspaceId);
      await server.deps.db
        .insert(channelMemberships)
        .values({ channelId: general, memberType: "agent", memberId: principal.id })
        .onConflictDoNothing();
      const carlaWs = await TestSocket.open(carla.browser, workspaceId);

      const started = await carla.browser.json(
        `/api/v1/workspaces/${workspaceId}/agents/principal/threads`,
        "POST",
        {
          body: 'tell everyone [[tool:post_message {"channel":"#general","text":"Mill closes early"}]]',
          clientId: "left-1",
        },
      );
      expect(started.status).toBe(201);
      const asked = (await carlaWs.event("approval.requested")).event as RealtimeFrame;
      const approval = asked.approval as { id: string; payloadHash: string; decidable: boolean };
      expect(approval.decidable).toBe(true);

      // Carla approves; she is removed between her decision and the run picking it up.
      const runtime = server.deps.runtime;
      const resolve = runtime.resolveApproval.bind(runtime);
      let removal: Promise<unknown> = Promise.resolve();
      runtime.resolveApproval = (id, outcome) => {
        removal = removeMember(server.deps.db, {
          workspaceId,
          actorId: ana.user.id,
          target: carla.user.id,
          at: new Date(),
        }).then(() => resolve(id, outcome));
        return true;
      };
      try {
        const res = await carla.browser.json(
          `/api/v1/workspaces/${workspaceId}/approvals/${approval.id}/approve`,
          "POST",
          { payloadHash: approval.payloadHash },
        );
        expect((await body(res)).status).toBe("approved");
        await removal;
        await settle(server);
      } finally {
        runtime.resolveApproval = resolve;
        carlaWs.close();
      }

      const posted = await server.deps.db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.channelId, general), eq(messages.body, "Mill closes early")));
      expect(posted).toEqual([]);
      const [row] = await server.deps.db.select().from(approvals).where(eq(approvals.id, approval.id));
      expect(row?.appliedAt ?? null).toBeNull();
    },
    SERVER_TEST_MS,
  );
});
