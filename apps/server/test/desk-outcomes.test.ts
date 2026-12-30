import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ProcessLaunchInput, ProcessLaunchPort } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { deskOutcomes } from "../src/desk/outcomes";
import { toBusEvent } from "../src/events/bus";
import { updateDeskBridge } from "../src/integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { deskWorld, rawConversation } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer, waitFor } from "./harness";
import { call } from "./route-calls";
import type { Person } from "./seed";

const {
  dbDatabases,
  decisionItems,
  deskIntents,
  domainEvents,
  knowledgePages,
  notifications,
  outsideCalendars,
  processes,
  processRuns,
  processVersions,
  sectorGrants,
  sectorMembers,
  sectors,
} = schema;

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

let server: RunningServer;
let model: ScriptedDesk;

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);
afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

type World = Awaited<ReturnType<typeof deskWorld>>;

async function publishIntake(world: World) {
  const { db } = server.deps;
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId: world.workspaceId,
    processId: world.intakeId,
    n: 1,
    spec: {
      version: 1,
      name: "Trial signup",
      triggers: [{ kind: "manual" }],
      entry: "wait",
      steps: [{ id: "wait", title: "Wait", kind: "wait_duration", config: { durationMs: 3_600_000 } }],
      edges: [],
    },
    specHash: "0",
    author: { type: "person", id: world.admin.user.id },
  });
  await db.update(processes).set({ version: 1 }).where(eq(processes.id, world.intakeId));
}

const handoffs = (world: World, cid: string) =>
  server.deps.db
    .select()
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, world.workspaceId),
        eq(decisionItems.kind, "desk_handoff"),
        eq(decisionItems.subjectId, cid),
      ),
    );
const gaps = (world: World, cid: string) =>
  server.deps.db
    .select()
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, world.workspaceId),
        eq(decisionItems.kind, "knowledge_gap"),
        eq(decisionItems.subjectId, cid),
      ),
    );
const runsOf = (world: World) =>
  server.deps.db.select().from(processRuns).where(eq(processRuns.processId, world.intakeId));
const conversation = async (world: World, who: Person, cid: string) => {
  const res = await call(who, "GET", `${world.w}/desk/conversations/${cid}`);
  expect(res.status).toBe(200);
  return res.body.conversation;
};
const eventOf = async (world: World, type: string) => {
  const [row] = await world.events(type);
  if (!row) throw new Error(`no ${type}`);
  return toBusEvent(row);
};
const launches: ProcessLaunchInput[] = [];
const recorder: ProcessLaunchPort = {
  async launch(input) {
    launches.push(input);
    return { ok: false, reason: "not_found" };
  },
};

describe("desk outcomes", () => {
  test(
    "a handoff queues one desk_handoff decision in the sector, shown on the conversation to whoever sees the sector",
    async () => {
      const world = await deskWorld(server, model);
      const res = await world.post(
        `[[handoff:customer_request:Wants a human]] [[reply:One moment ${world.tag}]]`,
      );
      const cid = res.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await handoffs(world, cid)).length > 0);
      const [item] = await handoffs(world, cid);
      const event = await eventOf(world, "desk.handoff_requested");
      expect(item).toMatchObject({
        status: "pending",
        sectorId: world.sectorId,
        subjectKind: "desk_conversation",
        summary: "Wants a human",
        payload: {
          bridgeId: world.bridgeId,
          conversationId: cid,
          sectorId: world.sectorId,
          reason: "customer_request",
          eventId: event.id,
        },
      });

      const open = await call(world.admin, "GET", `${world.w}/decisions?status=open&kind=desk_handoff`);
      expect(open.body.decisions.map((d: { id: string }) => d.id)).toContain(item?.id);
      expect((await conversation(world, world.admin, cid)).runtime).toEqual({
        sectorId: world.sectorId,
        sectorName: "Sales",
        autoReplyStop: null,
        handoffDecisionId: item?.id,
        gapDecisionId: null,
        decisions: [
          {
            id: item?.id,
            kind: "desk_handoff",
            status: "pending",
            title: item?.title,
          },
        ],
        processRun: null,
      });
      expect((await call(world.member, "GET", `${world.w}/desk/conversations/${cid}`)).status).toBe(404);
      expect(
        (
          await call(world.admin, "PATCH", `${world.w}/desk/conversations/${cid}`, {
            assignedUserId: world.member.user.id,
          })
        ).status,
      ).toBe(200);
      expect((await conversation(world, world.member, cid)).runtime).toMatchObject({
        sectorName: "Sales",
        handoffDecisionId: null,
      });

      const sub = deskOutcomes(server.deps, recorder);
      await sub.handle(event);
      expect(await handoffs(world, cid)).toHaveLength(1);
      await server.deps.db
        .update(decisionItems)
        .set({ status: "resolved" })
        .where(eq(decisionItems.id, item?.id ?? ""));
      await sub.handle(event);
      expect(await handoffs(world, cid)).toHaveLength(1);
      expect((await conversation(world, world.admin, cid)).runtime.handoffDecisionId).toBeNull();

      await sub.handle({ ...event, id: newId("dev"), source: "routine" });
      await sub.handle({ ...event, id: newId("dev"), actor: { type: "person", id: world.admin.user.id } });
      expect(await handoffs(world, cid)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a question the FAQ does not answer queues one knowledge_gap decision in the sector per event, never twice",
    async () => {
      const world = await deskWorld(server, model);
      const res = await world.post(`[[gap:Do you deliver on Sundays?]] [[reply:Let me ask ${world.tag}]]`);
      const cid = res.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await gaps(world, cid)).length > 0);
      const [item] = await gaps(world, cid);
      const event = await eventOf(world, "desk.knowledge_gap");
      expect(item).toMatchObject({
        status: "pending",
        sectorId: world.sectorId,
        title: "Do you deliver on Sundays?",
        subjectKind: "desk_conversation",
        subjectId: cid,
        payload: {
          gap: "gap_evidence",
          bridgeId: world.bridgeId,
          conversationId: cid,
          sectorId: world.sectorId,
          eventId: event.id,
        },
      });
      const listed = async (who: Person) =>
        (await call(who, "GET", `${world.w}/decisions?status=open&kind=knowledge_gap`)).body.decisions.map(
          (d: { id: string }) => d.id,
        );
      expect(await listed(world.admin)).toContain(item?.id);
      expect(await listed(world.member)).not.toContain(item?.id);

      const sub = deskOutcomes(server.deps, recorder);
      await sub.handle(event);
      expect(await gaps(world, cid)).toHaveLength(1);
      await sub.handle({ ...event, id: newId("dev") });
      expect(await gaps(world, cid)).toHaveLength(2);
      await server.deps.db
        .update(decisionItems)
        .set({ status: "resolved" })
        .where(eq(decisionItems.id, item?.id ?? ""));
      await sub.handle(event);
      expect(await gaps(world, cid)).toHaveLength(2);
      await sub.handle({ ...event, id: newId("dev"), source: "routine" });
      expect(await gaps(world, cid)).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "a process request starts the bound intake process once, with trigger desk, and the conversation keeps its run after a rebind",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const res = await world.post(`[[process:Wants a trial]] [[reply:Starting ${world.tag}]]`);
      const cid = res.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await runsOf(world)).length > 0);
      const event = await eventOf(world, "desk.process_requested");
      const [run] = await runsOf(world);
      expect(run).toMatchObject({
        trigger: "desk",
        sectorId: world.sectorId,
        sourceEventId: event.id,
        dedupeKey: `desk:${event.id}`,
        input: {
          conversationId: cid,
          bridgeId: world.bridgeId,
          summary: "Wants a trial",
          fields: { plan: "pro" },
        },
      });
      const listed = await call(world.admin, "GET", `${world.w}/processes/${world.intakeId}/runs`);
      expect(listed.body.runs.map((r: { id: string; trigger: string }) => [r.id, r.trigger])).toEqual([
        [run?.id, "desk"],
      ]);
      expect((await conversation(world, world.admin, cid)).runtime.processRun).toEqual({
        id: run?.id,
        processId: world.intakeId,
        processName: "Trial signup",
        status: run?.status,
      });
      expect((await call(world.member, "GET", `${world.w}/desk/conversations/${cid}`)).status).toBe(404);
      expect(
        (
          await call(world.admin, "PATCH", `${world.w}/desk/conversations/${cid}`, {
            assignedUserId: world.member.user.id,
          })
        ).status,
      ).toBe(200);
      expect((await conversation(world, world.member, cid)).runtime.processRun).toBeNull();

      const sub = deskOutcomes(server.deps, recorder);
      launches.length = 0;
      await sub.handle(event);
      expect(launches).toEqual([]);

      const freshConv = await rawConversation(server, world, ["Another trial"]);
      const freshEvent = {
        ...event,
        id: newId("dev"),
        subjectId: freshConv.cid,
        payload: {
          ...event.payload,
          conversationId: freshConv.cid,
          intentId: undefined,
          bindingRevision: (await world.bridgeRow())?.version,
          bridgeVersion: (await world.bridgeRow())?.version,
        },
      };
      launches.length = 0;
      await sub.handle(freshEvent);
      expect(launches.map((l) => [l.trigger, l.dedupeKey, l.sourceEventId, l.untrusted])).toEqual([
        ["desk", `desk:${freshEvent.id}`, freshEvent.id, true],
      ]);

      expect((await world.patch({ sectorId: null })).status).toBe(200);
      const unboundConv = await rawConversation(server, world, ["Trial after unbind"]);
      const unboundVersion = (await world.bridgeRow())?.version;
      const unboundEvent = {
        ...event,
        id: newId("dev"),
        subjectId: unboundConv.cid,
        payload: {
          ...event.payload,
          conversationId: unboundConv.cid,
          intentId: undefined,
          bindingRevision: unboundVersion,
          bridgeVersion: unboundVersion,
        },
      };
      launches.length = 0;
      await sub.handle(unboundEvent);
      expect(launches).toEqual([]);
      const [rejectedIntent] = await server.deps.db
        .select()
        .from(deskIntents)
        .where(
          and(
            eq(deskIntents.workspaceId, world.workspaceId),
            eq(deskIntents.conversationId, unboundConv.cid),
          ),
        );
      expect(rejectedIntent).toMatchObject({ status: "rejected", rejectionReason: "rebound" });
      expect(rejectedIntent?.notifiedAt).not.toBeNull();
      const adminNotices = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.userId, world.admin.user.id),
            eq(notifications.kind, "desk_handoff"),
            eq(notifications.groupKey, `desk_handoff:${unboundConv.cid}`),
          ),
        );
      expect(adminNotices).toHaveLength(1);
      expect(adminNotices[0]?.source.counted).toContain(`desk_intent:${rejectedIntent?.id}`);
      const after = (await conversation(world, world.admin, cid)).runtime;
      expect([after.sectorId, after.autoReplyStop, after.processRun?.id]).toEqual([
        null,
        "no_sector",
        run?.id,
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a paused or archived sector reads as stopped, with its name, and a run a routine started on the conversation's event counts",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await world.joinSector(world.member);
      await publishIntake(world);
      const res = await world.post(`[[reply:Hello ${world.tag}]]`);
      const cid = res.body.conversationId as string;
      await settle(server);
      const sourceEventId = newId("dev");
      await server.deps.db.insert(domainEvents).values({
        id: sourceEventId,
        workspaceId: world.workspaceId,
        type: "desk.lead_captured",
        subjectKind: "desk_conversation",
        subjectId: cid,
        payload: {},
      });
      const runId = newId("prun");
      await server.deps.db.insert(processRuns).values({
        id: runId,
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        processId: world.intakeId,
        version: 1,
        status: "succeeded",
        trigger: "event",
        sourceEventId,
        workflowId: `proc:${runId}`,
      });

      await server.deps.db
        .update(sectors)
        .set({ status: "paused", pausedAt: new Date() })
        .where(eq(sectors.id, world.sectorId));
      const paused = (await conversation(world, world.member, cid)).runtime;
      expect([paused.sectorName, paused.autoReplyStop]).toEqual(["Sales", "sector_paused"]);
      expect((await conversation(world, world.admin, cid)).runtime.processRun).toMatchObject({
        id: runId,
        status: "succeeded",
      });

      await server.deps.db
        .update(sectors)
        .set({ archivedAt: new Date() })
        .where(eq(sectors.id, world.sectorId));
      const archived = (await conversation(world, world.member, cid)).runtime;
      expect([archived.sectorId, archived.sectorName, archived.autoReplyStop]).toEqual([
        world.sectorId,
        "Sales",
        "sector_archived",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a bridge change made against an older version is refused, so a stale dialog can't put back a removed grant",
    async () => {
      const world = await deskWorld(server, model);
      const version = (await world.bridgeRow())?.version ?? 0;
      expect((await world.patch({ deskConfig: { debounceMs: 2_000 } })).status).toBe(200);
      const stale = await world.patch({ deskConfig: { debounceMs: 3_000 }, expectedVersion: version });
      expect([stale.status, stale.body.error?.code]).toEqual([409, "version.stale"]);
      expect((await world.bridgeRow())?.deskConfig).toMatchObject({ debounceMs: 2_000 });
      const fresh = await world.patch({ deskConfig: { debounceMs: 3_000 }, expectedVersion: version + 1 });
      expect([fresh.status, fresh.body.bridge?.version]).toEqual([200, version + 2]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the expected version is checked on the locked row, so a save racing a revocation can't bring the tool back",
    async () => {
      const world = await deskWorld(server, model, { tools: ["catalog_search", "save_lead_field"] });
      const version = (await world.bridgeRow())?.version ?? 0;
      const me = {
        workspaceId: world.workspaceId,
        userId: world.admin.user.id,
        role: "owner",
        handle: "ana",
      } as const;
      await updateDeskBridge(server.deps, me, world.bridgeId, {
        deskConfig: { debounceMs: 0, tools: ["save_lead_field"] },
        expectedVersion: version,
      });
      const late = await updateDeskBridge(server.deps, me, world.bridgeId, {
        deskConfig: { debounceMs: 0, tools: ["catalog_search", "save_lead_field"] },
        expectedVersion: version,
      }).catch((err: { status?: number; code?: string }) => err);
      expect([(late as { status?: number }).status, (late as { code?: string }).code]).toEqual([
        409,
        "version.stale",
      ]);
      expect((await world.bridgeRow())?.deskConfig.tools).toEqual(["save_lead_field"]);

      const at = (await world.bridgeRow())?.version ?? 0;
      const both = await Promise.all([
        world.patch({ deskConfig: { debounceMs: 0, tools: [] }, expectedVersion: at }),
        world.patch({ deskConfig: { debounceMs: 0, tools: ["catalog_search"] }, expectedVersion: at }),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const won = both.find((r) => r.status === 200)?.body.bridge.deskConfig.tools;
      expect((await world.bridgeRow())?.deskConfig.tools).toEqual(won);
    },
    SERVER_TEST_MS,
  );

  test(
    "after a rebind, a handoff queues a new item in the new sector while the old sector's is still open",
    async () => {
      const world = await deskWorld(server, model);
      const res = await world.post(
        `[[handoff:customer_request:First in A]] [[reply:One moment ${world.tag}]]`,
      );
      const cid = res.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await handoffs(world, cid)).length > 0);
      const event = await eventOf(world, "desk.handoff_requested");
      const [inA] = await handoffs(world, cid);

      const sectorB = await seedDeskSector(server, world.workspaceId, { name: "Support" });
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: sectorB,
        userId: world.member.user.id,
        role: "lead",
      });
      expect((await world.patch({ sectorId: sectorB })).status).toBe(200);
      const sub = deskOutcomes(server.deps, recorder);
      await sub.handle({
        ...event,
        id: newId("dev"),
        sectorId: sectorB,
        payload: { ...event.payload, summary: "Again in B" },
      });

      const items = await handoffs(world, cid);
      expect(items.map((i) => [i.sectorId, i.status, i.summary]).sort()).toEqual(
        [
          [world.sectorId, "pending", "First in A"],
          [sectorB, "pending", "Again in B"],
        ].sort(),
      );
      const inB = items.find((i) => i.sectorId === sectorB);
      expect(inB?.id).not.toBe(inA?.id);
      const queue = await call(world.member, "GET", `${world.w}/decisions?status=open&kind=desk_handoff`);
      expect(queue.body.decisions.map((d: { id: string }) => d.id)).toEqual([inB?.id]);
      expect((await conversation(world, world.member, cid)).runtime).toMatchObject({
        sectorId: sectorB,
        sectorName: "Support",
        handoffDecisionId: inB?.id,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a process request starts nothing once the bridge is paused or no longer allowed to trigger the process",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await world.joinSector(world.member);
      await publishIntake(world);
      await world.post(`[[process:Wants a trial]] [[reply:Starting ${world.tag}]]`);
      await settle(server);
      await waitFor(async () => (await runsOf(world)).length > 0);
      const event = await eventOf(world, "desk.process_requested");
      const sub = deskOutcomes(server.deps, recorder);
      const freshLaunch = async (bindingRevision?: number) => {
        const freshConv = await rawConversation(server, world, ["Fresh request"]);
        const ev = {
          ...event,
          id: newId("dev"),
          subjectId: freshConv.cid,
          payload: {
            ...event.payload,
            conversationId: freshConv.cid,
            intentId: undefined,
            bindingRevision: bindingRevision ?? (await world.bridgeRow())?.version,
            bridgeVersion: bindingRevision ?? (await world.bridgeRow())?.version,
          },
        };
        launches.length = 0;
        await sub.handle(ev);
        const [intent] = await server.deps.db
          .select()
          .from(deskIntents)
          .where(
            and(
              eq(deskIntents.workspaceId, world.workspaceId),
              eq(deskIntents.conversationId, freshConv.cid),
            ),
          );
        return { count: launches.length, intent };
      };

      const oldVersion = (await world.bridgeRow())?.version;
      expect((await world.patch({ enabled: false })).status).toBe(200);
      const paused = await freshLaunch();
      expect([paused.count, paused.intent?.status, paused.intent?.rejectionReason]).toEqual([
        0,
        "rejected",
        "bridge_paused",
      ]);
      expect((await world.patch({ enabled: true, deskConfig: { tools: ["save_lead_field"] } })).status).toBe(
        200,
      );
      const withdrawn = await freshLaunch();
      expect([withdrawn.count, withdrawn.intent?.status, withdrawn.intent?.rejectionReason]).toEqual([
        0,
        "rejected",
        "tool_withdrawn",
      ]);
      expect((await world.patch({ deskConfig: { tools: ["trigger_sector_process"] } })).status).toBe(200);
      const stale = await freshLaunch(oldVersion);
      expect([stale.count, stale.intent?.status, stale.intent?.rejectionReason]).toEqual([
        0,
        "rejected",
        "binding_revision_mismatch",
      ]);
      expect((await freshLaunch()).count).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "an admin reads the sector's FAQ page by page, its members' calendars and the Bases it can reach",
    async () => {
      const world = await deskWorld(server, model);
      const { db } = server.deps;
      const ws = world.workspaceId;
      await db
        .insert(sectorMembers)
        .values({ workspaceId: ws, sectorId: world.sectorId, userId: world.member.user.id, role: "member" });
      const cal = (userId: string, name: string) => ({
        id: newId("ocal"),
        workspaceId: ws,
        userId,
        name,
        url: "sealed",
        host: "cal.example",
      });
      const teammate = cal(world.member.user.id, "Beto at work");
      await db.insert(outsideCalendars).values([teammate, cal(world.admin.user.id, "Ana personal")]);
      const by = { type: "person" as const, id: world.admin.user.id };
      const base = (sectorId: string | null) => ({
        id: newId("db"),
        workspaceId: ws,
        title: "B",
        sectorId,
        createdBy: by,
      });
      const [owned, granted, revoked, closed] = [base(world.sectorId), base(null), base(null), base(null)];
      await db.insert(dbDatabases).values([owned, granted, revoked, closed]);
      const grant = (resourceId: string, revokedAt: Date | null) => ({
        id: newId("sgr"),
        workspaceId: ws,
        sectorId: world.sectorId,
        resourceKind: "database" as const,
        resourceId,
        mode: "read" as const,
        revokedAt,
      });
      await db.insert(sectorGrants).values([grant(granted.id, null), grant(revoked.id, new Date())]);
      const faq = (slug: string, title: string, body: string, sectorId: string | null) => ({
        id: newId("wiki"),
        workspaceId: ws,
        slug,
        title,
        body,
        sectorId,
        updatedBy: by,
        docKind: "faq_external" as const,
        docStatus: "official" as const,
        officialVersion: 1,
      });
      const delivery = faq("delivery", "Delivery", "Five days.\n\n## Returns\n\nAsk the courier.", null);
      const returns = faq("returns", "Returns", "Thirty days, with the receipt.", world.sectorId);
      await db.insert(knowledgePages).values([returns, delivery]);

      const res = await call(world.admin, "GET", `${world.w}/desk/sectors/${world.sectorId}/resources`);
      expect(res.status).toBe(200);
      expect(res.body.faq.pages).toEqual([
        { id: delivery.id, title: "Delivery", body: "Five days.\n\n## Returns\n\nAsk the courier." },
        { id: returns.id, title: "Returns", body: "Thirty days, with the receipt." },
      ]);
      expect(res.body.calendars).toEqual([
        { id: teammate.id, name: "Beto at work", ownerUserId: world.member.user.id, ownerName: "Beto" },
      ]);
      expect(res.body.reachableBaseIds).toEqual([owned.id, granted.id].sort());

      const saved = await world.patch({
        deskConfig: { calendarAvailability: { calendarIds: [teammate.id] } },
      });
      expect(saved.status).toBe(200);

      expect(
        (await call(world.member, "GET", `${world.w}/desk/sectors/${world.sectorId}/resources`)).status,
      ).toBe(403);
      expect((await call(world.admin, "GET", `${world.w}/desk/sectors/sec_nope/resources`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );
});
