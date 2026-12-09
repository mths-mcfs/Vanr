// The workspace's one agent, its Principal Agent (`agents.is_primary`, migration 0021): every new workspace starts
// with it (`ensurePrincipal`), `POST /agents` answers 409 `agent.singleton` while it exists and creates nothing, the
// role is never handed over (no `isPrimary` on create or edit), and the Principal Agent can't be archived. The
// database holds it too: a second active agent fails `agents_workspace_singleton_uq` and an active agent without the
// flag fails `agents_principal_chk`. An owner without the admin role can't change who talks to the Principal Agent or
// where it answers. On a real Postgres, creations at once on a workspace without an agent leave exactly one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull } from "drizzle-orm";
import { archiveAgent } from "../src/control";
import { isUniqueViolation, pgConstraint } from "../src/db-errors";
import { ensurePrincipal, PRINCIPAL_NAME } from "../src/members";
import { runHarnessFor } from "../src/runners/plans";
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
    /** The workspace's active agents, flagged or not. */
    active: async () =>
      server.deps.db
        .select({ id: agents.id, isPrimary: agents.isPrimary })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt))),
  };
}

/** Leaves the workspace with no active agent, as only a database from before 0021 could have it. */
async function noAgent(server: RunningServer, workspaceId: string) {
  await server.deps.db
    .update(agents)
    .set({ archivedAt: new Date(), isPrimary: false })
    .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)));
}

const pgCode = (err: unknown) => {
  let cur: unknown = err;
  for (let i = 0; i < 5 && typeof cur === "object" && cur !== null; i++) {
    const c = cur as { code?: unknown; constraint?: unknown; constraint_name?: unknown; cause?: unknown };
    if (typeof c.code === "string" && /^[0-9A-Z]{5}$/.test(c.code))
      return { code: c.code, constraint: c.constraint ?? c.constraint_name };
    cur = c.cause;
  }
  return null;
};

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
      expect(await as(ana).active()).toEqual([{ id: principal.id, isPrimary: true }]);
      // Every member reads it by its own route.
      const shown = await as(beto).principal();
      expect(shown.status).toBe(200);
      expect(await body(shown)).toMatchObject({ id: principal.id, isPrimary: true });
      // Idempotent, also at once.
      const again = await Promise.all(
        [1, 2, 3].map(() => ensurePrincipal(server.deps.db, workspaceId, ana.user.id)),
      );
      expect(again.map((r) => r.id)).toEqual([principal.id, principal.id, principal.id]);
      expect(await as(ana).active()).toEqual([{ id: principal.id, isPrimary: true }]);
    },
    SERVER_TEST_MS,
  );

  test(
    "POST /agents answers 409 agent.singleton while the Principal Agent exists, and writes nothing",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      const principal = await principalIn(server, workspaceId);
      const refused = await a.create("lia");
      expect(refused.status).toBe(409);
      expect((await body(refused)).error.code).toBe("agent.singleton");
      const rows = await server.deps.db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.workspaceId, workspaceId));
      expect(rows).toEqual([{ id: principal.id }]);
      // The role is never handed over: neither create nor edit takes `isPrimary` any more.
      expect((await a.create("max", { isPrimary: true })).status).toBe(400);
      expect((await a.patch(principal.id, { isPrimary: false })).status).toBe(400);
      expect(await a.active()).toEqual([{ id: principal.id, isPrimary: true }]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a workspace with no agent gets its Principal Agent from POST /agents, with the built-in areas and no connector",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      await noAgent(server, workspaceId);
      const made = await a.create("lia");
      expect(made.status).toBe(201);
      const lia = await body(made);
      expect(lia).toMatchObject({ handle: "lia", isPrimary: true });
      expect((await principalIn(server, workspaceId)).id).toBe(lia.id);
      const scopes = await server.deps.db
        .select({ scope: schema.agentGrants.scope, connectionId: schema.agentGrants.connectionId })
        .from(schema.agentGrants)
        .where(eq(schema.agentGrants.agentId, lia.id));
      expect(scopes.map((s) => s.scope)).toContain("wiki:write");
      expect(scopes.every((s) => s.connectionId === "" && s.scope !== "*")).toBe(true);
      expect((await a.create("max")).status).toBe(409);
    },
    SERVER_TEST_MS,
  );

  test(
    "the database refuses a second active agent and an active agent that isn't the Principal",
    async () => {
      const { ana, workspaceId } = await team();
      const row = (handle: string, isPrimary: boolean) => ({
        id: newId("agt"),
        workspaceId,
        name: handle,
        handle,
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
        isPrimary,
      });
      const failure = async (values: ReturnType<typeof row>) => {
        try {
          await server.deps.db.insert(agents).values(values);
        } catch (err) {
          return pgCode(err);
        }
        throw new Error("the insert went through");
      };
      expect(await failure(row("second", true))).toEqual({
        code: "23505",
        constraint: "agents_workspace_singleton_uq",
      });
      expect(await failure(row("plain", false))).toMatchObject({
        code: "23514",
        constraint: "agents_principal_chk",
      });
      // An archived agent is the only row without the flag.
      await server.deps.db.insert(agents).values({ ...row("gone", false), archivedAt: new Date() });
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
      const refused = await a.archive(principal.id);
      expect(refused.status).toBe(409);
      expect((await body(refused)).error.code).toBe("agent.principal");
      expect(await a.active()).toEqual([{ id: principal.id, isPrimary: true }]);
      // An archived agent that still holds a flag from before 0021 gives it up when archived again.
      const stale = newId("agt");
      await server.deps.db.insert(agents).values({
        id: stale,
        workspaceId,
        name: "Old",
        handle: "old",
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
        isPrimary: true,
        archivedAt: new Date(),
      });
      expect((await a.archive(stale)).status).toBe(204);
      const [row] = await server.deps.db.select().from(agents).where(eq(agents.id, stale));
      expect(row?.isPrimary).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an owner without the admin role can't change who talks to the Principal Agent or where it answers",
    async () => {
      const { ana, beto, workspaceId, as } = await team();
      const principal = await principalIn(server, workspaceId);
      await server.deps.db
        .update(agents)
        .set({ ownerUserId: beto.user.id })
        .where(eq(agents.id, principal.id));
      const avatar = { color: "red", eyes: "dots", adornment: "none" };
      const everyone = { mode: "everyone", userIds: [] };
      expect((await as(beto).patch(principal.id, { audience: { mode: "owner", userIds: [] } })).status).toBe(
        403,
      );
      expect((await as(beto).channels(principal.id)).status).toBe(403);
      expect((await as(beto).patch(principal.id, { appearance: avatar })).status).toBe(200);
      // An admin still sets it up.
      expect((await as(ana).patch(principal.id, { audience: everyone })).status).toBe(200);
      expect((await as(ana).channels(principal.id)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "the Principal Agent without its own budget or key is edited; it runs on the workspace's",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      const { id } = await principalIn(server, workspaceId);
      const detail = await body(await a.get(id));
      expect(detail.budgetInherited).toBe(true);
      expect(detail.credentialId).toBeNull();
      expect((await a.patch(id, { budgetPerMonthUsd: 20 })).status).toBe(200);
      expect((await a.patch(id, { budgetPerMonthUsd: null })).status).toBe(200);
      expect((await body(await a.get(id))).budgetInherited).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "creations at once on a workspace with no agent leave exactly one",
    async () => {
      const { ana, workspaceId, as } = await team();
      const a = as(ana);
      await noAgent(server, workspaceId);
      const results = await Promise.all(["a1", "a2", "a3", "a4", "a5"].map((h) => a.create(h)));
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
      expect(await a.active()).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe("the Principal Agent's harness", () => {
  test(
    "is always the model, even with a personal-plan harness left on its row",
    async () => {
      const server = await startTestServer();
      try {
        const ana = await signedIn(server, "Ana", email("ana"));
        const { workspaceId } = await seedWorkspace(server, ana, "Harness");
        const principal = await principalIn(server, workspaceId);
        const onPlan = { ...principal, harnessKind: "claude_code" as const, harnessModel: "opus" };
        expect(await runHarnessFor(server.deps, onPlan, ana.user.id)).toEqual({ kind: "model" });
        expect(await runHarnessFor(server.deps, onPlan, null)).toEqual({ kind: "model" });
        // The same row without the flag would look for a runner it doesn't have.
        expect((await runHarnessFor(server.deps, { ...onPlan, isPrimary: false }, ana.user.id)).kind).toBe(
          "unavailable",
        );
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("a second active agent's violation", () => {
  test(
    "names the singleton index, which POST /agents maps to agent.singleton",
    async () => {
      const server = await startTestServer();
      try {
        const ana = await signedIn(server, "Ana", email("ana"));
        const { workspaceId } = await seedWorkspace(server, ana, "Singleton");
        const err = await server.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "Second",
            handle: `second${n}`,
            role: "assistant",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            isPrimary: true,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect([isUniqueViolation(err), pgConstraint(err)]).toEqual([true, "agents_workspace_singleton_uq"]);
        // postgres.js names it `constraint_name`, under Drizzle's wrapper.
        const wrapped = { cause: { code: "23505", constraint_name: "agents_workspace_singleton_uq" } };
        expect(pgConstraint(wrapped)).toBe("agents_workspace_singleton_uq");
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("the Principal Agent on Postgres"), () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await startTestServer({ env: { DATABASE_URL: await testDatabaseUrl("agent_primary") } });
  }, 2 * SERVER_TEST_MS);
  afterAll(() => server?.stop(), SERVER_TEST_MS);

  test(
    "twelve creations and ensures at once never answer 500 (no 23505) and leave exactly one",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
      const a = api(server, ana, workspaceId);
      for (let round = 0; round < 3; round++) {
        await noAgent(server, workspaceId);
        const results = await Promise.all([
          ...["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"].map((h) => a.create(`${h}r${round}`)),
          ...[1, 2, 3, 4].map(() =>
            ensurePrincipal(server.deps.db, workspaceId, ana.user.id).then(() => ({ status: 200 })),
          ),
        ]);
        for (const r of results) expect([200, 201, 409]).toContain(r.status);
        expect(await a.active()).toHaveLength(1);
      }
    },
    2 * SERVER_TEST_MS,
  );
});
