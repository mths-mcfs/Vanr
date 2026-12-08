// Two sectors on one runner, over raw HTTP on PGlite: each sector's secrets, allowed domains, browser requests,
// browser steps and rules stay its own. A member of one sector neither lists, decides nor deletes the other's, the
// agent's own (outside any sector) never shows a sector's, and the runner is told which vault a secret goes to or
// leaves (a sector's vault, or the agent's own).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { SECTOR_SCOPE_FEATURE, type ServerFrame } from "@vanr/engine/runner-protocol";
import { and, eq } from "drizzle-orm";
import { createWorkspace, joinWorkspace } from "../src/members";
import { approvalPolicyFor } from "../src/runners/approval";
import { policyFor, recordStep } from "../src/runners/browser-guard";
import { networkPolicyFor, recordBlocked } from "../src/runners/network";
import type { RunningServer } from "../src/server";
import { type Browser, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { connectProtocolRunner, mintSession, type ProtocolRunner } from "./protocol-runner";

let server: RunningServer;
const open: ProtocolRunner[] = [];
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(async () => {
  for (const r of open) await r.close();
  await server.stop();
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@sectors.test`;

async function api(b: Browser, method: string, path: string, payload?: unknown) {
  const res = await b.json(path, method, payload);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: in tests the body is checked by the assertions
  const body: any = text ? JSON.parse(text) : null;
  return { status: res.status, body };
}

async function post(path: string, payload: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  // biome-ignore lint/suspicious/noExplicitAny: in tests the body is checked by the assertions
  const body: any = await res.json();
  return { status: res.status, body };
}

/**
 * Ana is the workspace's owner (an admin, a member of every sector) and paired the runner. Carla is a plain member
 * of sector A; Beto leads sector B. Lia is Ana's agent, on the runner, granted with the runner to both sectors.
 */
async function setup() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await createWorkspace(server.deps.db, { name: "Two", context: "", user: ana.user });
  const beto = await signedIn(server, "Beto", email("beto"));
  const carla = await signedIn(server, "Carla", email("carla"));
  for (const p of [beto, carla])
    await joinWorkspace(server.deps.db, {
      workspaceId,
      userId: p.user.id,
      name: p.user.name,
      role: "member",
    });
  const ws = `/api/v1/workspaces/${workspaceId}`;

  const start = await post("/api/v1/runner-pairings", {
    name: "Box",
    os: "linux",
    arch: "x64",
    hostname: "box",
    version: "0.2.0",
  });
  expect(
    (await api(ana.browser, "POST", `${ws}/runner-pairings/${start.body.userCode}/confirm`, {})).status,
  ).toBe(200);
  const token = await post("/api/v1/runner-pairings/token", { deviceCode: start.body.deviceCode });
  const runnerId: string = token.body.runnerId;
  const minted = await mintSession(server.url, token.body.token);
  const runner = await connectProtocolRunner(server.url, minted.body.session, {
    features: [SECTOR_SCOPE_FEATURE],
  });
  open.push(runner);

  const agentId = newId("agt");
  await server.deps.db.insert(schema.agents).values({
    id: agentId,
    workspaceId,
    name: "lia",
    handle: "lia",
    model: "claude-haiku-5-5",
    ownerUserId: ana.user.id,
    visibilityMode: "everyone",
    environmentId: runnerId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  const A = newId("sec");
  const B = newId("sec");
  for (const [id, slug] of [
    [A, "sector-a"],
    [B, "sector-b"],
  ] as const) {
    await server.deps.db.insert(schema.sectors).values({ id, workspaceId, name: slug, slug });
    for (const [resourceKind, resourceId] of [
      ["agent", agentId],
      ["runner", runnerId],
    ] as const)
      await server.deps.db
        .insert(schema.sectorGrants)
        .values({ id: newId("sgr"), workspaceId, sectorId: id, resourceKind, resourceId, mode: "use" });
  }
  await server.deps.db.insert(schema.sectorMembers).values([
    { workspaceId, sectorId: A, userId: carla.user.id, role: "member" },
    { workspaceId, sectorId: B, userId: beto.user.id, role: "lead" },
  ]);
  return { workspaceId, ws, ana, beto, carla, runner, runnerId, agentId, A, B };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The runner's request for `op` whose args match. */
const requestTo = (runner: ProtocolRunner, op: string, match: (args: Record<string, unknown>) => boolean) =>
  runner.next(
    (f: ServerFrame) =>
      f.type === "request" && f.op === op && match(f.args as unknown as Record<string, unknown>),
  ) as Promise<Extract<ServerFrame, { type: "request" }>>;

async function askSecret(
  t: Setup,
  sectorId: string | null,
  name: string,
  targetUserId: string | null = null,
) {
  const id = newId("sr");
  await server.deps.db.insert(schema.secretPrompts).values({
    id,
    workspaceId: t.workspaceId,
    agentId: t.agentId,
    sectorId,
    runnerId: t.runnerId,
    name,
    purpose: "deploy",
    target: "env",
    publicKey: "pk",
    targetUserId,
    expiresAt: new Date(server.deps.now().getTime() + 30 * 60_000),
  });
  return id;
}

const box = { v: 1, epk: "e", iv: "i", ct: "c" };

describe("two sectors on one runner", () => {
  test(
    "a sector's secret request is answered only by the sector's members",
    async () => {
      const t = await setup();
      const open = await askSecret(t, t.A, "API_TOKEN");
      const forBeto = await askSecret(t, t.A, "API_TOKEN", t.beto.user.id);
      const call = (b: Browser, id: string, what: "deliver" | "decline") =>
        api(b, "POST", `${t.ws}/secret-requests/${id}/${what}`, { box }).then((r) => r.status);
      expect(await call(t.beto.browser, open, "deliver")).toBe(404);
      expect(await call(t.beto.browser, open, "decline")).toBe(404);
      expect(await call(t.beto.browser, forBeto, "decline")).toBe(404);
      await server.deps.db
        .delete(schema.sectorMembers)
        .where(eq(schema.sectorMembers.userId, t.carla.user.id));
      expect(await call(t.carla.browser, open, "deliver")).toBe(404);
      const left = await server.deps.db
        .select({ status: schema.secretPrompts.status })
        .from(schema.secretPrompts)
        .where(eq(schema.secretPrompts.agentId, t.agentId));
      expect(left.map((r) => r.status)).toEqual(["pending", "pending"]);
      expect(
        await server.deps.db
          .select()
          .from(schema.runnerSecrets)
          .where(eq(schema.runnerSecrets.agentId, t.agentId)),
      ).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector's secret goes to its own vault, and another sector can neither list nor delete it (S5)",
    async () => {
      const t = await setup();
      const secrets = `${t.ws}/agents/${t.agentId}/secrets`;
      const del = (sectorId: string | null) =>
        `${secrets}/API_TOKEN?runnerId=${t.runnerId}${sectorId ? `&sectorId=${sectorId}` : ""}`;

      // The same name in sector A, in sector B and on the agent itself: three rows, three vaults.
      const inA = await askSecret(t, t.A, "API_TOKEN");
      const inB = await askSecret(t, t.B, "API_TOKEN");
      const own = await askSecret(t, null, "API_TOKEN");
      expect(
        (await api(t.carla.browser, "POST", `${t.ws}/secret-requests/${inA}/deliver`, { box })).status,
      ).toBe(200);
      expect(
        (await api(t.beto.browser, "POST", `${t.ws}/secret-requests/${inB}/deliver`, { box })).status,
      ).toBe(200);
      expect(
        (await api(t.ana.browser, "POST", `${t.ws}/secret-requests/${own}/deliver`, { box })).status,
      ).toBe(200);
      const stored = async (requestId: string) =>
        (await requestTo(t.runner, "secret.store", (a) => a.requestId === requestId)).scope?.sectorId ?? null;
      expect(await stored(inA)).toBe(t.A);
      expect(await stored(inB)).toBe(t.B);
      expect(await stored(own)).toBeNull();

      // Listing: the agent's own by default, a sector's only for its members.
      const who = async (b: Browser, sectorId?: string) => {
        const res = await api(b, "GET", sectorId ? `${secrets}?sectorId=${sectorId}` : secrets);
        return res.status === 200
          ? res.body.secrets.map((s: { fulfilledByUserId: string }) => s.fulfilledByUserId)
          : res.status;
      };
      expect(await who(t.ana.browser)).toEqual([t.ana.user.id]);
      expect(await who(t.carla.browser, t.A)).toEqual([t.carla.user.id]);
      expect(await who(t.ana.browser, t.A)).toEqual([t.carla.user.id]);
      expect(await who(t.beto.browser, t.B)).toEqual([t.beto.user.id]);
      expect(await who(t.beto.browser, t.A)).toBe(404);
      expect(await who(t.carla.browser, t.B)).toBe(404);

      const rows = async () =>
        (
          await server.deps.db
            .select({ sectorId: schema.runnerSecrets.sectorId })
            .from(schema.runnerSecrets)
            .where(eq(schema.runnerSecrets.agentId, t.agentId))
        )
          .map((r) => r.sectorId ?? "own")
          .sort();
      const all = [t.A, t.B, "own"].sort();

      // Sector B's lead can't reach sector A's secret; a plain member of A who neither edits the agent nor paired
      // the runner can't delete it either.
      expect((await api(t.beto.browser, "DELETE", del(t.A))).status).toBe(404);
      expect((await api(t.carla.browser, "DELETE", del(t.A))).status).toBe(403);
      expect(await rows()).toEqual(all);

      // B's lead deletes B's: only B's row goes, and the runner removes it from B's vault only.
      expect((await api(t.beto.browser, "DELETE", del(t.B))).status).toBe(204);
      expect((await requestTo(t.runner, "secret.remove", () => true)).scope?.sectorId).toBe(t.B);
      expect(await rows()).toEqual([t.A, "own"].sort());

      // The agent's own can't go while a sector keeps the same name: without a scope the runner would empty every
      // vault of the agent.
      const blocked = await api(t.ana.browser, "DELETE", del(null));
      expect([blocked.status, blocked.body.error.code]).toEqual([409, "secret.in_sectors"]);
      expect(await rows()).toEqual([t.A, "own"].sort());
      // (B's remove was read off the runner above.)
      const removes = () => t.runner.frames.filter((f) => f.type === "request" && f.op === "secret.remove");
      expect(removes()).toEqual([]);

      expect((await api(t.ana.browser, "DELETE", del(t.A))).status).toBe(204);
      expect(await rows()).toEqual(["own"]);
      expect((await api(t.ana.browser, "DELETE", del(null))).status).toBe(204);
      expect(await rows()).toEqual([]);
      const scopes = removes().map((f) => (f.type === "request" ? (f.scope?.sectorId ?? null) : "?"));
      expect(scopes).toEqual([t.A, null]);
      expect(t.runner.invalid).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "api.example.com allowed in sector A stays A's: sector B neither sees, decides nor gets it",
    async () => {
      const t = await setup();
      const asked = await recordBlocked(server.deps, {
        workspaceId: t.workspaceId,
        agentId: t.agentId,
        sectorId: t.A,
        hosts: ["api.example.com:443"],
        context: "curl https://api.example.com",
      });
      const id = asked.fresh[0]?.id;
      if (!id) throw new Error("no request");
      const list = async (b: Browser, sectorId?: string) => {
        const path = `${t.ws}/agents/${t.agentId}/environment/domains${sectorId ? `?sectorId=${sectorId}` : ""}`;
        const res = await api(b, "GET", path);
        return res.status === 200 ? res.body.domains.map((d: { domain: string }) => d.domain) : res.status;
      };
      expect(await list(t.carla.browser, t.A)).toEqual(["api.example.com"]);
      expect(await list(t.beto.browser, t.A)).toBe(404);
      expect(await list(t.beto.browser, t.B)).toEqual([]);
      expect(await list(t.ana.browser)).toEqual([]);

      // Another sector's lead doesn't find it; A's plain member may not decide it; an admin does.
      expect((await api(t.beto.browser, "POST", `${t.ws}/network-requests/${id}/allow`)).status).toBe(404);
      expect((await api(t.carla.browser, "POST", `${t.ws}/network-requests/${id}/allow`)).status).toBe(403);
      expect((await api(t.ana.browser, "POST", `${t.ws}/network-requests/${id}/allow`)).body.status).toBe(
        "allowed",
      );
      expect((await api(t.beto.browser, "DELETE", `${t.ws}/network-requests/${id}`)).status).toBe(404);

      const domains = async (sectorId: string | null) =>
        (await networkPolicyFor(server.deps, { workspaceId: t.workspaceId, agentId: t.agentId, sectorId }))
          .domains;
      expect(await domains(t.A)).toContain("api.example.com");
      expect(await domains(t.B)).not.toContain("api.example.com");
      expect(await domains(null)).not.toContain("api.example.com");
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector's browser and command rules set over HTTP hold for that sector only",
    async () => {
      const t = await setup();
      const policy = {
        browser: { level: "strict", sites: [{ pattern: "api.example.com", access: "write" }] },
        commands: { mode: "manual", rules: [{ kind: "command", prefix: "curl", action: "deny" }] },
      };
      expect((await api(t.beto.browser, "PATCH", `${t.ws}/sectors/${t.B}`, { policy })).status).toBe(403);
      const saved = await api(t.ana.browser, "PATCH", `${t.ws}/sectors/${t.A}`, { policy });
      expect([saved.status, saved.body.sector.policy]).toEqual([200, policy]);
      const bad = await api(t.ana.browser, "PATCH", `${t.ws}/sectors/${t.A}`, {
        policy: { browser: { level: "wide", sites: [] } },
      });
      expect(bad.status).toBe(400);

      const scope = (sectorId: string | null) => ({
        workspaceId: t.workspaceId,
        agentId: t.agentId,
        sectorId,
      });
      expect((await policyFor(server.deps, scope(t.A), t.runnerId, "agent")).sites).toEqual([
        { pattern: "api.example.com", access: "write" },
      ]);
      expect((await policyFor(server.deps, scope(t.B), t.runnerId, "agent")).sites).toEqual([]);
      expect((await policyFor(server.deps, scope(null), t.runnerId, "agent")).sites).toEqual([]);
      expect((await approvalPolicyFor(server.deps, scope(t.A), true)).mode).toBe("manual");
      expect((await approvalPolicyFor(server.deps, scope(t.B), true)).rules).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector's browser request and steps show only to that sector's members",
    async () => {
      const t = await setup();
      const id = newId("bi");
      await server.deps.db.insert(schema.browserInterventions).values({
        id,
        workspaceId: t.workspaceId,
        agentId: t.agentId,
        sectorId: t.A,
        runnerId: t.runnerId,
        kind: "login",
        instructions: "sign in",
        expiresAt: new Date(server.deps.now().getTime() + 60_000),
      });
      expect((await api(t.carla.browser, "GET", `${t.ws}/browser-interventions/${id}`)).body.id).toBe(id);
      expect((await api(t.beto.browser, "GET", `${t.ws}/browser-interventions/${id}`)).status).toBe(404);
      expect((await api(t.beto.browser, "POST", `${t.ws}/browser-interventions/${id}/cancel`)).status).toBe(
        404,
      );
      const openOf = async (b: Browser, sectorId?: string) => {
        const path = `${t.ws}/agents/${t.agentId}/browser/interventions${sectorId ? `?sectorId=${sectorId}` : ""}`;
        const res = await api(b, "GET", path);
        return res.status === 200 ? (res.body.intervention?.id ?? null) : res.status;
      };
      expect(await openOf(t.carla.browser, t.A)).toBe(id);
      expect(await openOf(t.beto.browser, t.B)).toBeNull();
      expect(await openOf(t.ana.browser)).toBeNull();
      expect(await openOf(t.beto.browser, t.A)).toBe(404);
      // Stopping the agent's own browser leaves the sector's request open.
      expect((await api(t.ana.browser, "POST", `${t.ws}/agents/${t.agentId}/browser/stop`)).status).toBe(204);
      const [still] = await server.deps.db
        .select({ status: schema.browserInterventions.status })
        .from(schema.browserInterventions)
        .where(and(eq(schema.browserInterventions.id, id)));
      expect(still?.status).toBe("pending");

      await recordStep(server.deps, {
        workspaceId: t.workspaceId,
        agentId: t.agentId,
        sectorId: t.A,
        runnerId: t.runnerId,
        runId: null,
        channelId: null,
        tool: "browser_open",
        action: { url: "https://api.example.com" },
        url: "https://api.example.com",
        outcome: "ok",
        message: null,
        blocked: [],
      });
      const steps = async (b: Browser, sectorId?: string) => {
        const path = `${t.ws}/agents/${t.agentId}/browser/log${sectorId ? `?sectorId=${sectorId}` : ""}`;
        const res = await api(b, "GET", path);
        return res.status === 200 ? res.body.entries.map((e: { url: string }) => e.url) : res.status;
      };
      expect(await steps(t.carla.browser, t.A)).toEqual(["https://api.example.com"]);
      expect(await steps(t.ana.browser)).toEqual([]);
      expect(await steps(t.beto.browser, t.B)).toEqual([]);
      expect(await steps(t.beto.browser, t.A)).toBe(404);
    },
    SERVER_TEST_MS,
  );
});
