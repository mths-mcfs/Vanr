import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { payloadHash } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import { textProvider } from "../../test/debate-benchmark";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../../test/seed";
import type { WorkspaceMember } from "../context";
import type { RunningServer } from "../server";
import { openDebate } from "./lifecycle";
import { ratifyDebateVerdict, vetoDebate } from "./ratify";
import { synthesize } from "./synthesis";

const { channelMemberships, debatePosts, debates, decisionItems, members, sectorMembers, sectors } = schema;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

let server: RunningServer;
let n = 0;
const email = (who: string) => `${who}${++n}@ratify.test`;

beforeAll(async () => {
  const fake = fakeProvider();
  const scripted = textProvider(async () =>
    JSON.stringify({ summary: "Consensus summary", decision: "Ship it", dissent: ["Margin risk"] }),
  );
  server = await startTestServer({
    modelProvider: {
      kind: "fake",
      stream: (req) => (/^Write the synthesis/.test(lastText(req)) ? scripted : fake).stream(req),
    },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
}, SERVER_TEST_MS);

async function team() {
  const admin = await signedIn(server, "Admin", email("admin"));
  const { workspaceId } = await seedWorkspace(server, admin, `RatifyWS${++n}`);
  const lead = await memberOf(server, workspaceId, "Lead", email("lead"), "member");
  const member = await memberOf(server, workspaceId, "Member", email("member"), "member");
  const outsider = await memberOf(server, workspaceId, "Outsider", email("out"), "member");
  const sales = newId("sec");
  const finance = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: sales, workspaceId, name: "Sales", slug: `sales-${++n}` },
    { id: finance, workspaceId, name: "Finance", slug: `fin-${++n}` },
  ]);
  await server.deps.db.insert(sectorMembers).values([
    { workspaceId, sectorId: sales, userId: lead.user.id, role: "lead" },
    { workspaceId, sectorId: sales, userId: member.user.id, role: "member" },
    { workspaceId, sectorId: finance, userId: member.user.id, role: "member" },
  ]);
  return {
    workspaceId,
    admin,
    lead,
    member,
    outsider,
    sales,
    finance,
    debatesUrl: `${ws(workspaceId)}/debates`,
    decisionsUrl: `${ws(workspaceId)}/decisions`,
  };
}

async function concludedDebate(
  ctx: Awaited<ReturnType<typeof team>>,
  opts: {
    sectorIds: string[];
    channelId?: string | null;
    origin?: Record<string, unknown>;
    by?: Person;
    withDestination?: boolean;
  },
) {
  const by = opts.by ?? ctx.admin;
  const row = await openDebate(server.deps, {
    workspaceId: ctx.workspaceId,
    title: `Question ${++n}`,
    goal: "Decide",
    agentIds: [],
    sectorIds: opts.sectorIds,
    channelId: opts.channelId ?? null,
    createdBy: { type: "person", id: by.user.id },
    requesterUserId: by.user.id,
    origin: opts.origin ?? { kind: "manual" },
    deferAdvance: true,
  });
  if (opts.sectorIds[0]) {
    await server.deps.db.insert(debatePosts).values({
      id: newId("dpost"),
      debateId: row.id,
      author: { type: "sector", id: opts.sectorIds[0] },
      kind: "turn",
      round: 0,
      body: "Ship it",
      claimData: {
        answer: "Ship it",
        key: "ship it",
        confidence: 0.7,
        reason: "",
        evidence: [],
        changed: false,
      },
      meta: { role: "debater" },
    });
  }
  const destinations = opts.withDestination
    ? [
        {
          id: newId("ddest"),
          kind: "wiki" as const,
          title: "Decision doc",
          body: "Details",
          status: "proposed" as const,
          proposedBy: { type: "person" as const, id: by.user.id },
          payloadHash: payloadHash("debate_destination:wiki", { title: "Decision doc", body: "Details" }),
        },
      ]
    : [];
  const [ready] = await server.deps.db
    .update(debates)
    .set({ phase: "concluding", pendingSpeakers: [], destinations })
    .where(eq(debates.id, row.id))
    .returning();
  if (!ready) throw new Error("debate missing");
  await synthesize(server.deps, ready);
  const [done] = await server.deps.db.select().from(debates).where(eq(debates.id, row.id));
  const [decision] = await server.deps.db
    .select()
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, ctx.workspaceId),
        eq(decisionItems.subjectKind, "debate"),
        eq(decisionItems.subjectId, row.id),
      ),
    );
  if (!done) throw new Error("debate missing after synthesis");
  return { debate: done, decision: decision ?? null };
}

const getDebate = async (id: string) => {
  const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, id));
  if (!row) throw new Error("debate missing");
  return row;
};

const getDecision = async (id: string) => {
  const [row] = await server.deps.db.select().from(decisionItems).where(eq(decisionItems.id, id));
  if (!row) throw new Error("decision missing");
  return row;
};

describe("cross-sector debate ratification", () => {
  test(
    "enqueues ratification only for public manual sector debates, never non-sector, routine, or private",
    async () => {
      const ctx = await team();
      const priv = await seedChannel(server, ctx.workspaceId, {
        name: `priv-${++n}`,
        visibility: "private",
        members: [ctx.admin],
      });
      const multi = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      expect(multi.decision).toMatchObject({
        kind: "cross_sector_debate",
        subjectKind: "debate",
        subjectId: multi.debate.id,
        sectorId: null,
        dedupeKey: `debate:${multi.debate.id}`,
        status: "pending",
      });
      expect(multi.decision?.payload.requiresHumanRatification).toBe(true);
      expect(multi.decision?.payload.sectors).toEqual([ctx.sales, ctx.finance]);

      const single = await concludedDebate(ctx, { sectorIds: [ctx.sales] });
      expect(single.decision?.sectorId).toBe(ctx.sales);

      const noSector = await concludedDebate(ctx, { sectorIds: [] });
      expect(noSector.decision).toBeNull();

      const routine = await concludedDebate(ctx, {
        sectorIds: [ctx.sales],
        origin: { kind: "routine", routineId: "rtn_1" },
      });
      expect(routine.decision).toBeNull();

      const privateOne = await concludedDebate(ctx, { sectorIds: [ctx.sales], channelId: priv });
      expect(privateOne.decision).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "accepting in Debates atomically resolves the Decision, and vetoing in Debates closes it too",
    async () => {
      const ctx = await team();
      const first = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!first.decision) throw new Error("missing decision");
      const accepted = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${first.debate.id}/verdict`, {
        action: "accept",
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.verdictState).toMatchObject({ state: "accepted", endorsedBy: ctx.admin.user.id });
      expect(await getDecision(first.decision.id)).toMatchObject({
        status: "resolved",
        resolvedBy: ctx.admin.user.id,
        resolution: { choice: "accept_synthesis", note: null },
      });

      const second = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!second.decision) throw new Error("missing decision");
      const vetoed = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${second.debate.id}/veto`, {
        reason: "Wait for Q4 numbers",
      });
      expect(vetoed.status).toBe(200);
      expect(await getDecision(second.decision.id)).toMatchObject({
        status: "resolved",
        resolvedBy: ctx.admin.user.id,
        resolution: { choice: "uphold_objection", note: "Wait for Q4 numbers" },
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "resolving in Decisions updates the Debate atomically for accept, uphold_objection, and dismiss",
    async () => {
      const ctx = await team();
      const a = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!a.decision) throw new Error("missing decision");
      const resA = await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${a.decision.id}/resolve`, {
        choice: "accept_synthesis",
        note: "Looks solid",
      });
      expect(resA.status).toBe(200);
      expect(resA.body.status).toBe("resolved");
      expect((await getDebate(a.debate.id)).verdictState).toMatchObject({
        state: "accepted",
        endorsedBy: ctx.admin.user.id,
      });

      const b = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance], withDestination: true });
      if (!b.decision) throw new Error("missing decision");
      const resB = await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${b.decision.id}/resolve`, {
        choice: "uphold_objection",
        note: "Margin too thin",
      });
      expect(resB.status).toBe(200);
      const debateB = await getDebate(b.debate.id);
      expect(debateB.veto).toMatchObject({ by: ctx.admin.user.id, reason: "Margin too thin" });
      expect(debateB.destinations[0]?.status).toBe("refused");

      const c = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance], withDestination: true });
      if (!c.decision) throw new Error("missing decision");
      const resC = await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${c.decision.id}/dismiss`, {
        note: "No longer needed",
      });
      expect(resC.status).toBe(200);
      expect(resC.body.status).toBe("dismissed");
      const debateC = await getDebate(c.debate.id);
      expect(debateC.veto).toMatchObject({ by: ctx.admin.user.id, reason: "No longer needed" });
      expect(debateC.destinations[0]?.status).toBe("refused");
    },
    SERVER_TEST_MS,
  );

  test(
    "sequential and parallel double attempts let exactly one win and return 409 for the other",
    async () => {
      const ctx = await team();

      const s1 = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!s1.decision) throw new Error("missing decision");
      expect(
        (await call(ctx.admin, "POST", `${ctx.debatesUrl}/${s1.debate.id}/verdict`, { action: "accept" }))
          .status,
      ).toBe(200);
      const dup1 = await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${s1.decision.id}/resolve`, {
        choice: "accept_synthesis",
      });
      expect([dup1.status, dup1.body.error?.code]).toEqual([409, "decision.already_resolved"]);

      const s2 = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!s2.decision) throw new Error("missing decision");
      expect(
        (
          await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${s2.decision.id}/resolve`, {
            choice: "accept_synthesis",
          })
        ).status,
      ).toBe(200);
      const dup2 = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${s2.debate.id}/verdict`, {
        action: "accept",
      });
      expect([dup2.status, dup2.body.error?.code]).toEqual([409, "debate.verdict_already_decided"]);

      const s3 = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!s3.decision) throw new Error("missing decision");
      const race = await Promise.all([
        call(ctx.admin, "POST", `${ctx.debatesUrl}/${s3.debate.id}/verdict`, { action: "accept" }),
        call(ctx.admin, "POST", `${ctx.decisionsUrl}/${s3.decision.id}/resolve`, {
          choice: "uphold_objection",
          note: "Concurrent objection",
        }),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
      const d3 = await getDebate(s3.debate.id);
      const dec3 = await getDecision(s3.decision.id);
      expect(dec3.status).toBe("resolved");
      if (d3.verdictState?.state === "accepted") {
        expect(d3.veto).toBeNull();
        expect(dec3.resolution?.choice).toBe("accept_synthesis");
      } else {
        expect(d3.veto?.reason).toBe("Concurrent objection");
        expect(dec3.resolution?.choice).toBe("uphold_objection");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "enforces fail-closed authorization and rejects invalid choices and missing debates",
    async () => {
      const ctx = await team();
      const single = await concludedDebate(ctx, { sectorIds: [ctx.sales], by: ctx.member });
      const multi = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!single.decision || !multi.decision) throw new Error("missing decision");

      expect(
        (
          await call(ctx.member, "POST", `${ctx.debatesUrl}/${single.debate.id}/verdict`, {
            action: "accept",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(ctx.member, "POST", `${ctx.decisionsUrl}/${single.decision.id}/resolve`, {
            choice: "accept_synthesis",
          })
        ).status,
      ).toBe(403);

      expect(
        (await call(ctx.lead, "POST", `${ctx.debatesUrl}/${multi.debate.id}/verdict`, { action: "accept" }))
          .status,
      ).toBe(403);
      expect(
        (
          await call(ctx.lead, "POST", `${ctx.decisionsUrl}/${multi.decision.id}/resolve`, {
            choice: "accept_synthesis",
          })
        ).status,
      ).toBe(403);

      const badChoice = await call(ctx.lead, "POST", `${ctx.decisionsUrl}/${single.decision.id}/resolve`, {
        choice: "unknown_choice",
      });
      expect([badChoice.status, badChoice.body.error?.code]).toEqual([400, "invalid_request"]);

      expect(
        (
          await call(ctx.lead, "POST", `${ctx.decisionsUrl}/${single.decision.id}/resolve`, {
            choice: "accept_synthesis",
          })
        ).status,
      ).toBe(200);
      expect((await getDebate(single.debate.id)).verdictState).toMatchObject({
        state: "accepted",
        endorsedBy: ctx.lead.user.id,
      });

      const singleViaDebate = await concludedDebate(ctx, { sectorIds: [ctx.sales], by: ctx.member });
      expect(
        (
          await call(ctx.lead, "POST", `${ctx.debatesUrl}/${singleViaDebate.debate.id}/verdict`, {
            action: "accept",
          })
        ).status,
      ).toBe(200);
      expect((await getDebate(singleViaDebate.debate.id)).verdictState).toMatchObject({
        state: "accepted",
        endorsedBy: ctx.lead.user.id,
      });
      if (!singleViaDebate.decision) throw new Error("missing decision");
      expect((await getDecision(singleViaDebate.decision.id)).status).toBe("resolved");

      const [orphan] = await server.deps.db
        .insert(decisionItems)
        .values({
          id: newId("dec"),
          workspaceId: ctx.workspaceId,
          sectorId: ctx.sales,
          kind: "cross_sector_debate",
          title: "Orphan",
          subjectKind: "debate",
          subjectId: "deb_missing",
          dedupeKey: `debate:deb_missing:${++n}`,
        })
        .returning();
      if (!orphan) throw new Error("orphan insert failed");
      const orphanRes = await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${orphan.id}/resolve`, {
        choice: "accept_synthesis",
      });
      expect(orphanRes.status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "blocks veto after decision ratification, blocks accept after veto, and serializes concurrent race",
    async () => {
      const ctx = await team();

      const acceptedFirst = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!acceptedFirst.decision) throw new Error("missing decision");
      expect(
        (
          await call(ctx.admin, "POST", `${ctx.decisionsUrl}/${acceptedFirst.decision.id}/resolve`, {
            choice: "accept_synthesis",
          })
        ).status,
      ).toBe(200);
      const lateVeto = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${acceptedFirst.debate.id}/veto`, {
        reason: "Too late",
      });
      expect([lateVeto.status, lateVeto.body.error?.code]).toEqual([409, "decision.already_resolved"]);
      const d1 = await getDebate(acceptedFirst.debate.id);
      expect(d1.verdictState?.state).toBe("accepted");
      expect(d1.veto).toBeNull();

      const vetoFirst = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!vetoFirst.decision) throw new Error("missing decision");
      expect(
        (
          await call(ctx.admin, "POST", `${ctx.debatesUrl}/${vetoFirst.debate.id}/veto`, {
            reason: "Stop here",
          })
        ).status,
      ).toBe(200);
      expect(await getDecision(vetoFirst.decision.id)).toMatchObject({
        status: "resolved",
        resolution: { choice: "uphold_objection", note: "Stop here" },
      });
      const lateAccept = await call(
        ctx.admin,
        "POST",
        `${ctx.decisionsUrl}/${vetoFirst.decision.id}/resolve`,
        { choice: "accept_synthesis" },
      );
      expect([lateAccept.status, lateAccept.body.error?.code]).toEqual([409, "decision.already_resolved"]);

      const raced = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!raced.decision) throw new Error("missing decision");
      const race = await Promise.all([
        call(ctx.admin, "POST", `${ctx.decisionsUrl}/${raced.decision.id}/resolve`, {
          choice: "accept_synthesis",
        }),
        call(ctx.admin, "POST", `${ctx.debatesUrl}/${raced.debate.id}/veto`, {
          reason: "Concurrent veto",
        }),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
      const d3 = await getDebate(raced.debate.id);
      const dec3 = await getDecision(raced.decision.id);
      expect(dec3.status).toBe("resolved");
      if (d3.verdictState?.state === "accepted") {
        expect(d3.veto).toBeNull();
        expect(dec3.resolution?.choice).toBe("accept_synthesis");
      } else {
        expect(d3.veto?.reason).toBe("Concurrent veto");
        expect(dec3.resolution?.choice).toBe("uphold_objection");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "revalidates member role, workspace membership, private channel membership, and sector lead in tx",
    async () => {
      const ctx = await team();
      const asStale = (userId: string, role: WorkspaceMember["role"]): WorkspaceMember => ({
        workspaceId: ctx.workspaceId,
        userId,
        role,
        handle: "stale",
      });
      const cases = [
        {
          label: "demoted admin on multi-sector debate",
          status: 403,
          build: async () => {
            const actor = await memberOf(server, ctx.workspaceId, "Admin2", email("adm2"), "admin");
            const item = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
            await server.deps.db
              .update(members)
              .set({ role: "member" })
              .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, actor.user.id)));
            return { item, staleMe: asStale(actor.user.id, "admin") };
          },
        },
        {
          label: "demoted lead on single-sector debate",
          status: 403,
          build: async () => {
            const actor = await memberOf(server, ctx.workspaceId, "Lead2", email("lead2"), "member");
            await server.deps.db.insert(sectorMembers).values({
              workspaceId: ctx.workspaceId,
              sectorId: ctx.sales,
              userId: actor.user.id,
              role: "lead",
            });
            const item = await concludedDebate(ctx, { sectorIds: [ctx.sales] });
            await server.deps.db
              .update(sectorMembers)
              .set({ role: "member" })
              .where(and(eq(sectorMembers.sectorId, ctx.sales), eq(sectorMembers.userId, actor.user.id)));
            return { item, staleMe: asStale(actor.user.id, "member") };
          },
        },
        {
          label: "removed lead on single-sector debate",
          status: 403,
          build: async () => {
            const actor = await memberOf(server, ctx.workspaceId, "Lead3", email("lead3"), "member");
            await server.deps.db.insert(sectorMembers).values({
              workspaceId: ctx.workspaceId,
              sectorId: ctx.sales,
              userId: actor.user.id,
              role: "lead",
            });
            const item = await concludedDebate(ctx, { sectorIds: [ctx.sales] });
            await server.deps.db
              .delete(sectorMembers)
              .where(and(eq(sectorMembers.sectorId, ctx.sales), eq(sectorMembers.userId, actor.user.id)));
            return { item, staleMe: asStale(actor.user.id, "member") };
          },
        },
        {
          label: "removed from private channel",
          status: 404,
          build: async () => {
            const actor = await memberOf(server, ctx.workspaceId, "PrivAdmin", email("privadm"), "admin");
            const priv = await seedChannel(server, ctx.workspaceId, {
              name: `priv-ratify-${++n}`,
              visibility: "private",
              members: [ctx.admin, actor],
            });
            const item = await concludedDebate(ctx, { sectorIds: [], channelId: priv, by: actor });
            await server.deps.db
              .delete(channelMemberships)
              .where(
                and(eq(channelMemberships.channelId, priv), eq(channelMemberships.memberId, actor.user.id)),
              );
            return { item, staleMe: asStale(actor.user.id, "admin") };
          },
        },
        {
          label: "removed from workspace",
          status: 404,
          build: async () => {
            const actor = await memberOf(server, ctx.workspaceId, "GoneAdmin", email("goneadm"), "admin");
            const item = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
            await server.deps.db
              .delete(members)
              .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, actor.user.id)));
            return { item, staleMe: asStale(actor.user.id, "admin") };
          },
        },
      ];
      for (const c of cases) {
        const { item, staleMe } = await c.build();
        await expect(
          ratifyDebateVerdict(server.deps, staleMe, {
            source: "debate",
            debateId: item.debate.id,
            action: "accept",
          }),
        ).rejects.toMatchObject({ status: c.status });
        const afterDebate = await getDebate(item.debate.id);
        expect(afterDebate.verdictState).toBeNull();
        expect(afterDebate.veto).toBeNull();
        if (item.decision) expect((await getDecision(item.decision.id)).status).toBe("pending");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "emits decision.updated on sector debate conclusion, accept, and veto in Debates",
    async () => {
      const ctx = await team();
      const events: Array<{ type: string; decisionId?: unknown; sectorId?: unknown }> = [];
      const stop = server.deps.hub.onPublish((_target, event) => {
        if (event.type === "decision.updated") events.push(event);
      });
      try {
        const first = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
        if (!first.decision) throw new Error("missing decision");
        expect(events.filter((e) => e.decisionId === first.decision?.id)).toHaveLength(1);
        expect(events.find((e) => e.decisionId === first.decision?.id)).toMatchObject({
          type: "decision.updated",
          decisionId: first.decision.id,
          sectorId: null,
        });

        events.length = 0;
        expect(
          (
            await call(ctx.admin, "POST", `${ctx.debatesUrl}/${first.debate.id}/verdict`, {
              action: "accept",
            })
          ).status,
        ).toBe(200);
        expect(events).toContainEqual({
          type: "decision.updated",
          decisionId: first.decision.id,
          sectorId: null,
        });

        const second = await concludedDebate(ctx, { sectorIds: [ctx.sales] });
        if (!second.decision) throw new Error("missing decision");
        events.length = 0;
        expect(
          (
            await call(ctx.admin, "POST", `${ctx.debatesUrl}/${second.debate.id}/veto`, {
              reason: "Hold on",
            })
          ).status,
        ).toBe(200);
        expect(events).toContainEqual({
          type: "decision.updated",
          decisionId: second.decision.id,
          sectorId: ctx.sales,
        });
      } finally {
        stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "blocks revert when a cross-sector decision exists while keeping legacy revert working",
    async () => {
      const ctx = await team();
      const linked = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      if (!linked.decision) throw new Error("missing decision");
      expect(
        (
          await call(ctx.admin, "POST", `${ctx.debatesUrl}/${linked.debate.id}/verdict`, {
            action: "accept",
          })
        ).status,
      ).toBe(200);
      const blocked = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${linked.debate.id}/verdict`, {
        action: "revert",
      });
      expect([blocked.status, blocked.body.error?.code]).toEqual([409, "decision.already_resolved"]);
      expect((await getDebate(linked.debate.id)).verdictState?.state).toBe("accepted");
      expect((await getDecision(linked.decision.id)).status).toBe("resolved");

      const legacy = await concludedDebate(ctx, { sectorIds: [] });
      expect(legacy.decision).toBeNull();
      expect(
        (
          await call(ctx.admin, "POST", `${ctx.debatesUrl}/${legacy.debate.id}/verdict`, {
            action: "accept",
          })
        ).status,
      ).toBe(200);
      const reverted = await call(ctx.admin, "POST", `${ctx.debatesUrl}/${legacy.debate.id}/verdict`, {
        action: "revert",
      });
      expect(reverted.status).toBe(200);
      expect(reverted.body.verdictState?.state).toBe("reverted");
    },
    SERVER_TEST_MS,
  );

  test(
    "veto revalidates live membership and channel access inside the transaction",
    async () => {
      const ctx = await team();
      const actor = await memberOf(server, ctx.workspaceId, "VetoAdmin", email("vetoadm"), "admin");
      const item = await concludedDebate(ctx, { sectorIds: [ctx.sales, ctx.finance] });
      await server.deps.db
        .update(members)
        .set({ role: "member" })
        .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, actor.user.id)));
      const staleMe: WorkspaceMember = {
        workspaceId: ctx.workspaceId,
        userId: actor.user.id,
        role: "admin",
        handle: "stale",
      };
      await expect(vetoDebate(server.deps, staleMe, item.debate.id, "demoted")).rejects.toMatchObject({
        status: 403,
      });
      const [debateRow] = await server.deps.db.select().from(debates).where(eq(debates.id, item.debate.id));
      const [decRow] = await server.deps.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, item.decision?.id ?? ""));
      expect(debateRow?.veto).toBeNull();
      expect(decRow?.status).toBe("pending");

      const priv = await seedChannel(server, ctx.workspaceId, {
        name: `priv-veto-${++n}`,
        visibility: "private",
        members: [ctx.admin, actor],
      });
      const privItem = await concludedDebate(ctx, { sectorIds: [], channelId: priv, by: actor });
      await server.deps.db
        .delete(channelMemberships)
        .where(and(eq(channelMemberships.channelId, priv), eq(channelMemberships.memberId, actor.user.id)));
      await expect(vetoDebate(server.deps, staleMe, privItem.debate.id, "gone")).rejects.toMatchObject({
        status: 404,
      });
    },
    SERVER_TEST_MS,
  );
});
