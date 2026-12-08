// The workspace's Principal Agent (`agents.is_primary`): every new workspace starts with one (`ensurePrincipal`), naming
// another on create or edit hands the role over, the Principal Agent can't be archived while it holds the role, and an
// archived agent that still holds the flag doesn't block the next one (the unique index covers archived rows too). Only
// whoever configures the workspace and manages its agents moves the role, and an owner without the admin role can't
// change who talks to the Principal Agent or where it answers. On a real Postgres, hand-overs at once all succeed and
// leave exactly one Principal Agent, and an archive racing them never leaves an archived agent holding the role.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { archiveAgent } from "../src/control";
import { ensurePrincipal, PRINCIPAL_NAME } from "../src/members";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { memberOf, type Person, principalIn, seedWorkspace } from "./seed";

const { agents } = schema;

let n = 0;
const email = (who: string) => `${who}${++n}@agent-primary.test`;

function api(server: RunningServer, who: Person, workspaceId: string) {
  const base = `/api/v1/workspaces/${workspaceId}/agents`;
  return {
    create: (handle: string, more: Record<string, unknown> = {}) =>
      who.browser.json(base, "POST", { name: handle, handle, role: "assistant", ...more }),
    patch: (id: string, input: Record<string, unknown>) => who.browser.json(`${base}/${id}`, "PATCH", input),
    archive: (id: string) => who.browser.json(`${base}/${id}`, "DELETE"),
    channels: (id: string) => who.browser.json(`${base}/${id}/channels`, "PUT", { channels: [] }),
    get: (id: string) => who.browser.json(`${base}/${id}`, "GET"),
    principal: () => who.browser.json(`${base}/principal`, "GET"),
    primaries: async () =>
      (
        await server.deps.db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true)))
      ).map((r) => r.id),
    archivedHolders: async () =>
      (
        await server.deps.db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.workspaceId, workspaceId),
              eq(agents.isPrimary, true),
              isNotNull(agents.archivedAt),
            ),
          )
      ).map((r) => r.id),
  };
}

async function created(res: Response): Promise<string> {
  expect(res.status).toBe(201);
  return (await body(res)).id;
}

describe("the Principal Agent", () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await startTestServer();
  }, SERVER_TEST_MS);
  afterAll(() => server?.stop(), SERVER_TEST_MS);

  async function team() {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    return { ana, beto, workspaceId, as: (who: Person) => api(server, who, workspaceId) };
  }

  test(
    "a new workspace starts with its Principal Agent, owned by its creator, and ensuring it again creates none",
    async () => {
      const { ana, beto, workspaceId, as } = await team();
      const principal = await principalIn(server, workspaceId);
      expect(principal).toMatchObject({ name: PRINCIPAL_NAME, ownerUserId: ana.user.id, archivedAt: null });
      expect(await as(ana).primaries()).toEqual([principal.id]);
      // Every member reads it by its own route.
      const shown = await as(beto).principal();
      expect(shown.status).toBe(200);
      expect(await body(shown)).toMatchObject({ id: principal.id, isPrimary: true });
      // Idempotent, also at once.
      const again = await Promise.all(
        [1, 2, 3].map(() => ensurePrincipal(server.deps.db, workspaceId, ana.user.id)),
      );
      expect(again.map((r) => r.id)).toEqual([principal.id, principal.id, principal.id]);
      expect(await as(ana).primaries()).toEqual([principal.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "named on create, handed over on edit, never archived while it holds the role, and an archived holder doesn't block the next",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      const first = await principalIn(server, workspaceId);
      const lia = await created(await a.create("lia", { isPrimary: true }));
      expect(await a.primaries()).toEqual([lia]);
      expect((await body(await a.get(lia))).isPrimary).toBe(true);
      expect((await body(await a.get(first.id))).isPrimary).toBe(false);

      // A second agent created as primary takes the role: the first gives it up in the same transaction.
      const max = await created(await a.create("max", { isPrimary: true }));
      expect(await a.primaries()).toEqual([max]);
      expect((await body(await a.get(lia))).isPrimary).toBe(false);

      // Back to Lia by an edit.
      const back = await a.patch(lia, { isPrimary: true });
      expect(back.status).toBe(200);
      expect((await body(back)).isPrimary).toBe(true);
      expect(await a.primaries()).toEqual([lia]);

      // The Principal Agent isn't archived: the role goes to another agent first.
      const refused = await a.archive(lia);
      expect(refused.status).toBe(409);
      expect((await body(refused)).error.code).toBe("agent.principal");
      expect(await a.primaries()).toEqual([lia]);
      expect((await body(await a.get(lia))).archivedAt).toBeNull();
      expect((await a.patch(max, { isPrimary: true })).status).toBe(200);
      expect((await a.archive(lia)).status).toBe(204);
      expect(await a.primaries()).toEqual([max]);
      // An archived agent can't take the role back.
      expect((await a.patch(lia, { isPrimary: true })).status).toBe(409);

      // An archived agent that still holds the flag (archived before the archive refused the holder) doesn't fail the
      // next hand-over with a unique violation: the hand-over clears it first.
      await server.deps.db.update(agents).set({ isPrimary: false }).where(eq(agents.id, max));
      await server.deps.db.update(agents).set({ isPrimary: true }).where(eq(agents.id, lia));
      expect((await a.patch(max, { isPrimary: true })).status).toBe(200);
      expect(await a.primaries()).toEqual([max]);
      await server.deps.db.update(agents).set({ isPrimary: false }).where(eq(agents.id, max));
      await server.deps.db.update(agents).set({ isPrimary: true }).where(eq(agents.id, lia));
      const zoe = await created(await a.create("zoe", { isPrimary: true }));
      expect(await a.primaries()).toEqual([zoe]);
      // And ensuring the Principal Agent clears it too, when it creates one.
      await server.deps.db.update(agents).set({ isPrimary: false }).where(eq(agents.id, zoe));
      await server.deps.db.update(agents).set({ isPrimary: true }).where(eq(agents.id, lia));
      const fresh = await ensurePrincipal(server.deps.db, workspaceId, ana.user.id);
      expect(await a.primaries()).toEqual([fresh.id]);
      expect(await a.archivedHolders()).toEqual([]);

      // Taking the role away leaves none.
      expect((await a.patch(fresh.id, { isPrimary: false })).status).toBe(200);
      expect(await a.primaries()).toEqual([]);
      expect((await a.principal()).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a member, and an agent's owner without the admin role, can't move the role",
    async () => {
      const { ana, beto, as } = await team();
      const lia = await created(await as(ana).create("lia", { isPrimary: true }));
      // Beto owns Max but only manages its appearance and audience.
      const max = await created(await as(ana).create("max", { ownerUserId: beto.user.id }));
      expect((await as(beto).create("bia", { isPrimary: true })).status).toBe(403);
      expect((await as(beto).patch(max, { isPrimary: true })).status).toBe(403);
      expect((await as(beto).patch(lia, { isPrimary: false })).status).toBe(403);
      expect(await as(ana).primaries()).toEqual([lia]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an owner without the admin role can't change who talks to the Principal Agent or where it answers",
    async () => {
      const { ana, beto, as } = await team();
      const avatar = { color: "red", eyes: "dots", adornment: "none" };
      const everyone = { mode: "everyone", userIds: [] };
      const max = await created(await as(ana).create("max", { ownerUserId: beto.user.id, isPrimary: true }));
      const bia = await created(await as(ana).create("bia", { ownerUserId: beto.user.id }));
      expect((await as(beto).patch(max, { audience: { mode: "owner", userIds: [] } })).status).toBe(403);
      expect((await as(beto).channels(max)).status).toBe(403);
      expect((await as(beto).patch(max, { appearance: avatar })).status).toBe(200);
      // His other agent stays his to set up; an admin still sets up the Principal Agent.
      expect((await as(beto).patch(bia, { audience: everyone })).status).toBe(200);
      expect((await as(beto).channels(bia)).status).toBe(200);
      expect((await as(ana).patch(max, { audience: everyone })).status).toBe(200);
      expect((await as(ana).channels(max)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "archiving the Principal Agent is refused before anything closes; an archived agent with a stale flag gives it up",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      const principal = await principalIn(server, workspaceId);
      // Refused inside the archive's transaction: nothing after it runs (no run is cancelled).
      const broken = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          activeRuns: () => {
            throw new Error("after the commit");
          },
        },
      };
      await expect(archiveAgent(broken, workspaceId, principal.id, ana.user.id)).rejects.toMatchObject({
        status: 409,
        code: "agent.principal",
      });
      expect(await a.primaries()).toEqual([principal.id]);
      // An archived agent that still holds the flag gives it up when archived again.
      const max = await created(await a.create("max"));
      expect((await a.archive(max)).status).toBe(204);
      await server.deps.db.update(agents).set({ isPrimary: false }).where(eq(agents.id, principal.id));
      await server.deps.db.update(agents).set({ isPrimary: true }).where(eq(agents.id, max));
      expect((await a.archive(max)).status).toBe(204);
      expect(await a.archivedHolders()).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent without its own budget or key is created and edited; it runs on the workspace's",
    async () => {
      const { ana, as } = await team();
      const a = as(ana);
      const lia = await created(await a.create("lia", { isPrimary: true }));
      const detail = await body(await a.get(lia));
      expect(detail.budgetInherited).toBe(true);
      expect(detail.credentialId).toBeNull();
      expect((await a.patch(lia, { budgetPerMonthUsd: 20 })).status).toBe(200);
      expect((await a.patch(lia, { budgetPerMonthUsd: null })).status).toBe(200);
      expect((await body(await a.get(lia))).budgetInherited).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "hand-overs at once leave exactly one Principal Agent",
    async () => {
      const { ana, as } = await team();
      const a = as(ana);
      const ids = await Promise.all(
        ["a1", "a2", "a3", "a4", "a5"].map(async (h) => created(await a.create(h))),
      );
      const results = await Promise.all(ids.map((id) => a.patch(id, { isPrimary: true })));
      expect(results.map((r) => r.status)).toEqual(ids.map(() => 200));
      expect(await a.primaries()).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("the Principal Agent on Postgres"), () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await startTestServer({ env: { DATABASE_URL: await testDatabaseUrl("agent_primary") } });
  }, 2 * SERVER_TEST_MS);
  afterAll(() => server?.stop(), SERVER_TEST_MS);

  test(
    "twelve hand-overs and creations at once never answer 500 (no 23505) and leave exactly one",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
      const a = api(server, ana, workspaceId);
      const ids = await Promise.all(
        ["p1", "p2", "p3", "p4", "p5", "p6"].map(async (h) => created(await a.create(h))),
      );
      // An archived agent still holding the flag is in the way of every one of them.
      await a.archive(ids[0] ?? "");
      await server.deps.db
        .update(agents)
        .set({ isPrimary: false })
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true)));
      await server.deps.db
        .update(agents)
        .set({ isPrimary: true })
        .where(eq(agents.id, ids[0] ?? ""));
      const results = await Promise.all([
        ...ids.slice(1).map((id) => a.patch(id, { isPrimary: true })),
        ...["c1", "c2", "c3", "c4", "c5", "c6", "c7"].map((h) => a.create(h, { isPrimary: true })),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        ...ids.slice(1).map(() => 200),
        ...Array(7).fill(201),
      ]);
      expect(await a.primaries()).toHaveLength(1);
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "archives racing hand-overs and creations never leave an archived agent holding the role",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
      const a = api(server, ana, workspaceId);
      for (let round = 0; round < 6; round++) {
        const holder = await created(await a.create(`h${round}`, { isPrimary: true }));
        const next = await created(await a.create(`n${round}`));
        const results = await Promise.all([
          a.archive(holder),
          a.patch(holder, { isPrimary: true }),
          a.patch(next, { isPrimary: true }),
          a.create(`c${round}`, { isPrimary: true }),
        ]);
        for (const r of results) expect(r.status).toBeLessThan(500);
        expect(await a.archivedHolders()).toEqual([]);
        expect((await a.primaries()).length).toBeLessThanOrEqual(1);
      }
    },
    2 * SERVER_TEST_MS,
  );
});
