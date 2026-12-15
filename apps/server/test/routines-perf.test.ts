// Regression tests for W3A-8: single-pass ROW_NUMBER() top-K queries in recentFires/recentRoutineCosts,
// preloaded ACL/speaker batching in GET /routines, toRoutines, GET /routines/:id/versions, and calendar-agenda.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CalendarRange, Routine, RoutineTrigger } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { routineSlots } from "../src/calendar-agenda";
import type { WorkspaceMember } from "../src/context";
import { recentRoutineCosts } from "../src/estimates";
import { canSeeRoutine, draftOf, editsRoutine, readsContent, toRoutines } from "../src/routines";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Called, call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

const NOW = new Date("2026-11-10T12:00:00Z");
const DAILY: RoutineTrigger = {
  kind: "schedule",
  rule: { freq: "daily", times: ["09:00"], timezone: "UTC" },
};

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now: () => NOW });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server?.stop();
}, SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@routines-perf.test`;
const ok = (res: Called, status = 200) => {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

const ROUTINE_SQL_TABLES =
  /\b(routines|routine_executions|channels|channel_memberships|sector_members|agents|sectors|mail_connections|runs)\b/;

/** Counts SQL statements touching routine/ACL/estimate tables on the underlying PGlite client. */
async function countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  // biome-ignore lint/suspicious/noExplicitAny: PGlite test instrumentation
  const client = (server.deps.db as any).$client;
  const original = client.query.bind(client);
  let queries = 0;
  // biome-ignore lint/suspicious/noExplicitAny: PGlite test instrumentation
  client.query = (...args: any[]) => {
    const text = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
    if (ROUTINE_SQL_TABLES.test(text)) queries++;
    return original(...args);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = original;
  }
}

describe("routines & calendar performance + ACL parity", () => {
  test(
    "batched ACL in GET /routines, toRoutines, and calendar matches canSeeRoutine, readsContent, and editsRoutine",
    async () => {
      const owner = await signedIn(server, "Owner", email("owner"));
      const { workspaceId, general } = await seedWorkspace(server, owner, "ACL Matrix");
      const admin = await memberOf(server, workspaceId, "Admin", email("admin"), "admin");
      const creator = await memberOf(server, workspaceId, "Creator", email("creator"), "member");
      const outsider = await memberOf(server, workspaceId, "Outsider", email("outsider"), "member");
      const sectorMember = await memberOf(server, workspaceId, "SecMem", email("secmem"), "member");

      const agent = await seedAgent(server, workspaceId, owner, "lia", [general]);
      const privateCh = await seedChannel(server, workspaceId, {
        name: "secret-team",
        visibility: "private",
        members: [creator, outsider],
      });
      const creatorLeftCh = await seedChannel(server, workspaceId, {
        name: "creator-left",
        visibility: "private",
        members: [outsider],
      });

      const db = server.deps.db;
      const sectorLeadId = newId("sec");
      const sectorDemotedId = newId("sec");
      const sectorRemovedId = newId("sec");
      await db.insert(schema.sectors).values([
        { id: sectorLeadId, workspaceId, name: "Lead Sector", slug: `lead-${++seq}` },
        { id: sectorDemotedId, workspaceId, name: "Demoted Sector", slug: `demoted-${++seq}` },
        { id: sectorRemovedId, workspaceId, name: "Removed Sector", slug: `removed-${++seq}` },
      ]);
      await db.insert(schema.sectorMembers).values([
        { workspaceId, sectorId: sectorLeadId, userId: creator.user.id, role: "lead" },
        { workspaceId, sectorId: sectorLeadId, userId: sectorMember.user.id, role: "member" },
        { workspaceId, sectorId: sectorDemotedId, userId: creator.user.id, role: "member" },
        { workspaceId, sectorId: sectorRemovedId, userId: sectorMember.user.id, role: "member" },
      ]);
      const procLeadId = newId("proc");
      const procRemovedId = newId("proc");
      await db.insert(schema.processes).values([
        {
          id: procLeadId,
          workspaceId,
          sectorId: sectorLeadId,
          name: "Lead Proc",
          status: "active",
          version: 1,
        },
        {
          id: procRemovedId,
          workspaceId,
          sectorId: sectorRemovedId,
          name: "Removed Proc",
          status: "active",
          version: 1,
        },
      ]);

      const makeDraft = (target: Record<string, unknown>, label: string) => ({
        name: `Draft ${label}`,
        prompt: `Draft prompt ${label}`,
        agentId: agent.id,
        target,
        triggers: [DAILY],
        policy: {},
        baseVersion: 1,
        revision: newId("rdr"),
        updatedBy: creator.user.id,
        updatedAt: NOW.toISOString(),
      });

      const insertRow = async (
        name: string,
        opts: {
          target: Record<string, unknown>;
          createdBy?: string;
          sectorId?: string | null;
          agentId?: string | null;
          draft?: Record<string, unknown> | null;
        },
      ) => {
        const id = newId("rtn");
        const [row] = await db
          .insert(schema.routines)
          .values({
            id,
            workspaceId,
            name,
            prompt: `Prompt for ${name}`,
            agentId: opts.agentId === undefined ? agent.id : opts.agentId,
            target: opts.target,
            trigger: DAILY as unknown as Record<string, unknown>,
            extraTriggers: [],
            policy: {},
            active: true,
            nextFireAt: new Date("2026-11-11T09:00:00Z"),
            version: 1,
            sectorId: opts.sectorId ?? null,
            draft: opts.draft ?? null,
            createdBy: opts.createdBy ?? creator.user.id,
            createdAt: NOW,
          })
          .returning();
        if (!row) throw new Error("insert failed");
        return row;
      };

      const rows = [
        // 1. Private channel routine (admin/owner NOT in channel -> hidden; creator & outsider -> visible)
        await insertRow("private-ch", {
          target: { kind: "channel", channelId: privateCh },
        }),
        // 2. Creator exception: creator is NOT in creatorLeftCh, still sees routine & draft
        await insertRow("creator-left-ch", {
          target: { kind: "channel", channelId: creatorLeftCh },
          draft: makeDraft({ kind: "channel", channelId: creatorLeftCh }, "creator-left"),
        }),
        // 3. Public routine with draft targeting private channel admin/owner CANNOT read
        await insertRow("public-with-private-draft", {
          target: { kind: "channel", channelId: general },
          draft: makeDraft({ kind: "channel", channelId: privateCh }, "private-draft"),
        }),
        // 4. DM & conversation routines (creator-only, hidden from admin & owner)
        await insertRow("dm-routine", { target: { kind: "dm" } }),
        await insertRow("conv-routine", { target: { kind: "conversation" } }),
        // 5. Public routine with DM draft (admin can edit routine but cannot read creator's DM draft)
        await insertRow("public-with-dm-draft", {
          target: { kind: "channel", channelId: general },
          draft: makeDraft({ kind: "dm" }, "dm-draft"),
        }),
        // 6. File & debate routines (workspace-visible)
        await insertRow("file-routine", { target: { kind: "file" } }),
        await insertRow("debate-routine", {
          target: { kind: "debate", agentIds: [agent.id], roundLimit: 1 },
        }),
        // 7. Process routine in sectorLeadId (visible to creator/lead, sectorMember, admin/owner; hidden from outsider)
        await insertRow("process-lead", {
          target: { kind: "process", processId: procLeadId, inputMapping: {} },
          sectorId: sectorLeadId,
          agentId: null,
          draft: makeDraft({ kind: "process", processId: procLeadId, inputMapping: {} }, "proc-lead"),
        }),
        // 8. Process routine in sectorRemovedId (creator removed from sector -> creator CANNOT see it!)
        await insertRow("process-removed", {
          target: { kind: "process", processId: procRemovedId, inputMapping: {} },
          sectorId: sectorRemovedId,
          agentId: null,
        }),
        // 9. Non-process sector routine where creator was demoted to member:
        //    creator still sees routine, but editsRoutine is false -> draft hidden & canSkip false
        await insertRow("sector-demoted-channel", {
          target: { kind: "channel", channelId: general },
          sectorId: sectorDemotedId,
          draft: makeDraft({ kind: "channel", channelId: general }, "demoted-draft"),
        }),
      ];

      const viewers: { person: Person; member: WorkspaceMember }[] = [
        { person: owner, member: { workspaceId, userId: owner.user.id, role: "owner", handle: "owner" } },
        { person: admin, member: { workspaceId, userId: admin.user.id, role: "admin", handle: "admin" } },
        {
          person: creator,
          member: { workspaceId, userId: creator.user.id, role: "member", handle: "creator" },
        },
        {
          person: outsider,
          member: { workspaceId, userId: outsider.user.id, role: "member", handle: "outsider" },
        },
        {
          person: sectorMember,
          member: { workspaceId, userId: sectorMember.user.id, role: "member", handle: "secmem" },
        },
      ];

      const from = new Date("2026-11-10T00:00:00Z");
      const to = new Date("2026-11-12T00:00:00Z");

      for (const { person, member } of viewers) {
        const res = ok(await call(person, "GET", `${ws(workspaceId)}/routines`)) as {
          routines: Routine[];
        };
        const listedById = new Map(res.routines.map((r) => [r.id, r]));

        const cal = (await routineSlots(server.deps, member, from, to)) as Pick<
          CalendarRange,
          "routines" | "eventRoutines"
        >;
        const calByRoutine = new Map(cal.routines.map((slot) => [slot.routineId, slot]));

        for (const row of rows) {
          const expectedVisible = await canSeeRoutine(server.deps, member, row);
          expect(listedById.has(row.id)).toBe(expectedVisible);
          expect(calByRoutine.has(row.id)).toBe(expectedVisible);

          if (expectedVisible) {
            const listed = listedById.get(row.id);
            expect(listed).toBeDefined();
            const d = draftOf(row);
            const expectedDraft = d ? await readsContent(server.deps, member, row, d.target) : false;
            expect(listed?.draft !== null).toBe(expectedDraft);

            const expectedCanSkip = await editsRoutine(db, member, row);
            expect(calByRoutine.get(row.id)?.canSkip).toBe(expectedCanSkip);
          }
        }
      }

      // Spot-check the critical Phase 3 guards directly as well
      const byName = (name: string) => {
        const found = rows.find((r) => r.name === name);
        if (!found) throw new Error(`missing seeded routine ${name}`);
        return found;
      };
      const adminList = (
        ok(await call(admin, "GET", `${ws(workspaceId)}/routines`)) as { routines: Routine[] }
      ).routines;
      const creatorList = (
        ok(await call(creator, "GET", `${ws(workspaceId)}/routines`)) as { routines: Routine[] }
      ).routines;
      const outsiderList = (
        ok(await call(outsider, "GET", `${ws(workspaceId)}/routines`)) as { routines: Routine[] }
      ).routines;

      // Admin cannot see private-ch, dm, conversation; sees public-with-private-draft without its draft
      expect(adminList.some((r) => r.id === byName("private-ch").id)).toBe(false);
      expect(adminList.some((r) => r.id === byName("dm-routine").id)).toBe(false);
      expect(adminList.some((r) => r.id === byName("conv-routine").id)).toBe(false);
      expect(adminList.find((r) => r.id === byName("public-with-private-draft").id)?.draft).toBeNull();
      expect(adminList.find((r) => r.id === byName("public-with-dm-draft").id)?.draft).toBeNull();
      expect(adminList.some((r) => r.id === byName("process-lead").id)).toBe(true);

      // Creator sees creator-left-ch + draft, sees sector-demoted-channel WITHOUT draft, does NOT see process-removed
      expect(creatorList.find((r) => r.id === byName("creator-left-ch").id)?.draft).not.toBeNull();
      expect(creatorList.find((r) => r.id === byName("sector-demoted-channel").id)?.draft).toBeNull();
      expect(creatorList.some((r) => r.id === byName("process-removed").id)).toBe(false);

      // Outsider reads privateCh, sees public-with-private-draft, but cannot edit -> draft is null
      expect(outsiderList.find((r) => r.id === byName("public-with-private-draft").id)?.draft).toBeNull();
      // Direct toRoutines call without preloaded access preserves draft ACL
      const [directAdmin] = await toRoutines(
        server.deps,
        { workspaceId, userId: admin.user.id, role: "admin", handle: "admin" },
        [byName("public-with-private-draft")],
      );
      expect(directAdmin?.draft).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "ROW_NUMBER filters unreadable/future/test/null-run rows before ranking and tie-breaks identical timestamps by (at DESC, id DESC)",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Window TopK");
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"), "member");
      const agent = await seedAgent(server, workspaceId, ana, "lia", [general]);
      const privateCh = await seedChannel(server, workspaceId, {
        name: "hidden-runs",
        visibility: "private",
        members: [ana],
      });

      const db = server.deps.db;
      const routineId = newId("rtn");
      const tieRoutineId = newId("rtn");
      await db.insert(schema.routines).values([
        {
          id: routineId,
          workspaceId,
          name: "Filtered TopK",
          prompt: "Check",
          agentId: agent.id,
          target: { kind: "file" },
          trigger: DAILY as unknown as Record<string, unknown>,
          extraTriggers: [],
          policy: {},
          active: true,
          version: 1,
          createdBy: ana.user.id,
          createdAt: NOW,
        },
        {
          id: tieRoutineId,
          workspaceId,
          name: "Tie Break",
          prompt: "Check",
          agentId: agent.id,
          target: { kind: "file" },
          trigger: DAILY as unknown as Record<string, unknown>,
          extraTriggers: [],
          policy: {},
          active: true,
          version: 1,
          createdBy: ana.user.id,
          createdAt: NOW,
        },
      ]);

      // 1. Insert 14 older readable runs for `routineId`
      const readableRunIds: string[] = [];
      for (let i = 1; i <= 14; i++) {
        const runId = newId("run");
        readableRunIds.push(runId);
        const at = new Date(NOW.getTime() - (100 - i) * 60_000);
        await db.insert(schema.runs).values({
          id: runId,
          workspaceId,
          agentId: agent.id,
          model: agent.model,
          channelId: general,
          status: "done",
          costUsd: i,
          createdAt: at,
        });
        await db.insert(schema.routineExecutions).values({
          id: `rex_readable_${String(i).padStart(2, "0")}`,
          routineId,
          at,
          status: "ok",
          trigger: "schedule",
          channelId: general,
          runId,
          attempt: 1,
        });
      }

      // 2. Insert NEWER rows that MUST be filtered BEFORE ROW_NUMBER():
      //    - 10 future runs (excluded from history)
      //    - 10 channel-less test runs (excluded from history)
      //    - 15 unreadable private-channel runs with costs (excluded for Bob from both history and costs)
      //    - 15 run_id IS NULL rows (excluded from recentRoutineCosts)
      for (let i = 1; i <= 10; i++) {
        await db.insert(schema.routineExecutions).values({
          id: `rex_future_${String(i).padStart(2, "0")}`,
          routineId,
          at: new Date(NOW.getTime() + i * 60_000),
          status: "skipped",
          trigger: "schedule",
          channelId: general,
          runId: null,
          attempt: 1,
        });
        await db.insert(schema.routineExecutions).values({
          id: `rex_test_${String(i).padStart(2, "0")}`,
          routineId,
          at: new Date(NOW.getTime() - i * 1_000),
          status: "ok",
          trigger: "test",
          channelId: null,
          runId: null,
          attempt: 1,
        });
      }
      for (let i = 1; i <= 15; i++) {
        const privRunId = newId("run");
        const at = new Date(NOW.getTime() - (20 - i) * 1_000);
        await db.insert(schema.runs).values({
          id: privRunId,
          workspaceId,
          agentId: agent.id,
          model: agent.model,
          channelId: privateCh,
          status: "done",
          costUsd: 900 + i,
          createdAt: at,
        });
        await db.insert(schema.routineExecutions).values({
          id: `rex_priv_${String(i).padStart(2, "0")}`,
          routineId,
          at,
          status: "failed",
          trigger: "schedule",
          channelId: privateCh,
          runId: privRunId,
          attempt: 1,
        });
        await db.insert(schema.routineExecutions).values({
          id: `rex_norun_${String(i).padStart(2, "0")}`,
          routineId,
          at: new Date(NOW.getTime() - (40 - i) * 1_000),
          status: "silent",
          trigger: "schedule",
          channelId: general,
          runId: null,
          attempt: 1,
        });
      }

      // Bob must still see ALL 10 readable costs (newest to oldest: 14 down to 5)
      const bobCosts =
        (await recentRoutineCosts(db, [routineId], { workspaceId, userId: bob.user.id })).get(routineId) ??
        [];
      expect(bobCosts).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5]);

      // Bob's GET /routines history must exclude future, channel-less test, and private runs BEFORE ROW_NUMBER()
      const bobRoutines = (
        ok(await call(bob, "GET", `${ws(workspaceId)}/routines`)) as { routines: Routine[] }
      ).routines;
      const bobView = bobRoutines.find((r) => r.id === routineId);
      expect(bobView).toBeDefined();
      expect(bobView?.recentFires).toHaveLength(14);
      // None of the private "failed" runs or future "skipped" runs leak into Bob's top 14
      expect(bobView?.recentFires.every((f) => f.status === "silent" || f.status === "ok")).toBe(true);
      expect(bobView?.recentFires.every((f) => new Date(f.at) <= NOW)).toBe(true);
      expect(bobView?.lastRun).toEqual(bobView?.recentFires[0] ?? null);

      // 3. Identical `at` timestamp tie-breaker: insert 20 runs with the exact same `at`
      const sameAt = new Date(NOW.getTime() - 5_000);
      const statuses = ["ok", "failed", "silent", "skipped"] as const;
      const statusFor = (i: number) => (i === 20 ? "failed" : (statuses[i % statuses.length] ?? "ok"));
      for (let i = 1; i <= 20; i++) {
        const runId = newId("run");
        await db.insert(schema.runs).values({
          id: runId,
          workspaceId,
          agentId: agent.id,
          model: agent.model,
          channelId: general,
          status: "done",
          costUsd: i * 10,
          createdAt: sameAt,
        });
        await db.insert(schema.routineExecutions).values({
          id: `rex_tie_${String(i).padStart(2, "0")}`,
          routineId: tieRoutineId,
          at: sameAt,
          // Distinct status for the highest ID (#20 = "failed", #19 = "silent", ...)
          status: statusFor(i),
          trigger: "schedule",
          channelId: general,
          runId,
          attempt: 1,
        });
      }

      const tieCosts =
        (await recentRoutineCosts(db, [tieRoutineId], { workspaceId, userId: bob.user.id })).get(
          tieRoutineId,
        ) ?? [];
      // Must pick top 10 by id DESC: rex_tie_20 (200) down to rex_tie_11 (110)
      expect(tieCosts).toEqual([200, 190, 180, 170, 160, 150, 140, 130, 120, 110]);

      const tieRoutines = (
        ok(await call(bob, "GET", `${ws(workspaceId)}/routines`)) as { routines: Routine[] }
      ).routines;
      const tieView = tieRoutines.find((r) => r.id === tieRoutineId);
      expect(tieView).toBeDefined();
      expect(tieView?.recentFires).toHaveLength(14);
      const expectedStatuses = Array.from({ length: 14 }, (_, idx) => statusFor(20 - idx));
      expect(tieView?.recentFires.map((f) => f.status)).toEqual(expectedStatuses);
      expect(tieView?.lastRun).toEqual({ at: sameAt.toISOString(), status: "failed" });
    },
    SERVER_TEST_MS,
  );

  test(
    "SQL query counts for GET /routines, routineSlots, and recentRoutineCosts stay O(1) as routine count scales",
    async () => {
      const setupWorkspaceWithRoutines = async (count: number) => {
        const owner = await signedIn(server, "Owner", email("scale-owner"));
        const { workspaceId, general } = await seedWorkspace(server, owner, `Scale ${count}`);
        const bob = await memberOf(server, workspaceId, "Bob", email("scale-bob"), "member");
        const agent = await seedAgent(server, workspaceId, owner, "lia", [general]);
        const sectorId = newId("sec");
        const db = server.deps.db;
        await db
          .insert(schema.sectors)
          .values({ id: sectorId, workspaceId, name: "Ops", slug: `ops-${++seq}` });
        await db
          .insert(schema.sectorMembers)
          .values({ workspaceId, sectorId, userId: bob.user.id, role: "lead" });

        const routineIds: string[] = [];
        const routineRows: (typeof schema.routines.$inferInsert)[] = [];
        const runRows: (typeof schema.runs.$inferInsert)[] = [];
        const execRows: (typeof schema.routineExecutions.$inferInsert)[] = [];

        for (let i = 0; i < count; i++) {
          const id = newId("rtn");
          routineIds.push(id);
          const target =
            i % 4 === 0
              ? { kind: "file" }
              : i % 4 === 1
                ? { kind: "debate", agentIds: [agent.id], roundLimit: 1 }
                : i % 4 === 2
                  ? { kind: "debate", agentIds: [], sectorIds: [sectorId], roundLimit: 1 }
                  : { kind: "channel", channelId: general };
          routineRows.push({
            id,
            workspaceId,
            name: `Routine ${i}`,
            prompt: `Prompt ${i}`,
            agentId: agent.id,
            target,
            trigger: DAILY as unknown as Record<string, unknown>,
            extraTriggers: [],
            policy: {},
            active: true,
            nextFireAt: new Date("2026-11-11T09:00:00Z"),
            version: 1,
            sectorId,
            draft: {
              name: `Draft ${i}`,
              prompt: `Draft ${i}`,
              agentId: agent.id,
              target: { kind: "channel", channelId: general },
              triggers: [DAILY],
              policy: {},
              baseVersion: 1,
              revision: newId("rdr"),
              updatedBy: owner.user.id,
              updatedAt: NOW.toISOString(),
            },
            createdBy: owner.user.id,
            createdAt: new Date(NOW.getTime() - i * 1_000),
          });

          for (let j = 0; j < 5; j++) {
            const runId = newId("run");
            const at = new Date(NOW.getTime() - (j + 1) * 60_000);
            runRows.push({
              id: runId,
              workspaceId,
              agentId: agent.id,
              model: agent.model,
              channelId: general,
              status: "done",
              costUsd: 0.1 * (j + 1),
              createdAt: at,
            });
            execRows.push({
              id: newId("rex"),
              routineId: id,
              at,
              status: "ok",
              trigger: "schedule",
              channelId: general,
              runId,
              attempt: 1,
            });
          }
        }

        await db.insert(schema.routines).values(routineRows);
        await db.insert(schema.runs).values(runRows);
        await db.insert(schema.routineExecutions).values(execRows);
        // Verify seeded count
        const seeded = await db
          .select({ id: schema.routines.id })
          .from(schema.routines)
          .where(eq(schema.routines.workspaceId, workspaceId));
        expect(seeded).toHaveLength(count);
        return { workspaceId, owner, bob, routineIds };
      };

      const small = await setupWorkspaceWithRoutines(4);
      const large = await setupWorkspaceWithRoutines(30);
      const from = new Date("2026-11-10T00:00:00Z");
      const to = new Date("2026-11-12T00:00:00Z");

      // Warm up auth/session lookups before counting SQL queries
      ok(await call(small.bob, "GET", `${ws(small.workspaceId)}/routines`));
      ok(await call(large.bob, "GET", `${ws(large.workspaceId)}/routines`));

      // 1. GET /routines (non-creator member with channel + sector ACL + drafts)
      const qListSmall = await countQueries(() =>
        call(small.bob, "GET", `${ws(small.workspaceId)}/routines`),
      );
      const qListLarge = await countQueries(() =>
        call(large.bob, "GET", `${ws(large.workspaceId)}/routines`),
      );
      expect(ok(qListSmall.result).routines).toHaveLength(4);
      expect(ok(qListLarge.result).routines).toHaveLength(30);
      expect(qListLarge.queries).toBe(qListSmall.queries);
      // routines + readable channels + sector_members + recentFires + visiblyRunning
      expect(qListLarge.queries).toBeLessThanOrEqual(6);

      // 2. routineSlots (owner with seesSpend + file + debate + channel + sector routines)
      const qCalSmall = await countQueries(() =>
        routineSlots(
          server.deps,
          { workspaceId: small.workspaceId, userId: small.owner.user.id, role: "owner", handle: "owner" },
          from,
          to,
        ),
      );
      const qCalLarge = await countQueries(() =>
        routineSlots(
          server.deps,
          { workspaceId: large.workspaceId, userId: large.owner.user.id, role: "owner", handle: "owner" },
          from,
          to,
        ),
      );
      expect(qCalLarge.queries).toBe(qCalSmall.queries);
      expect(qCalLarge.queries).toBeLessThanOrEqual(8);

      // 3. recentRoutineCosts is strictly 1 SQL query regardless of routine count
      const qCostSmall = await countQueries(() =>
        recentRoutineCosts(server.deps.db, small.routineIds, {
          workspaceId: small.workspaceId,
          userId: small.bob.user.id,
        }),
      );
      const qCostLarge = await countQueries(() =>
        recentRoutineCosts(server.deps.db, large.routineIds, {
          workspaceId: large.workspaceId,
          userId: large.bob.user.id,
        }),
      );
      expect(qCostSmall.queries).toBe(1);
      expect(qCostLarge.queries).toBe(1);
    },
    SERVER_TEST_MS,
  );
});
