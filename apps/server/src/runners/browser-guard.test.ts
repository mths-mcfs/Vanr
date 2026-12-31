import { afterAll, beforeAll, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { swapPrincipal } from "../../test/principal";
import type { AppDeps } from "../context";
import { createWorkspace } from "../members";
import { lastSite } from "./agent-tools";
import { driverOf, listSteps, openIntervention, policyFor, recordStep } from "./browser-guard";

let opened: OpenDb;
let deps: AppDeps;
let workspaceId = "";
const agentId = "agt_web";
const runnerId = "rnr_web";
const A = "sec_a";
const B = "sec_b";
beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values({ id: "u1", name: "Ana", email: "u1@example.com" });
  workspaceId = (
    await createWorkspace(opened.db, { name: "W", context: "", user: { id: "u1", name: "Ana" } })
  ).workspaceId;
  await swapPrincipal(opened.db, {
    id: agentId,
    workspaceId,
    name: "lia",
    handle: "lia",
    model: "claude-haiku-5-5",
    ownerUserId: "u1",
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  await opened.db.insert(schema.browserPolicies).values({
    agentId,
    workspaceId,
    level: "free",
    permittedDomains: ["agent.example.com"],
    readDomains: [],
    privateRanges: ["10.0.0.0/8"],
    privateRangesRunnerId: runnerId,
  });
  await opened.db.insert(schema.sectors).values({
    id: A,
    workspaceId,
    name: "A",
    slug: "a",
    policy: { browser: { level: "strict", sites: [{ pattern: "api.example.com", access: "write" }] } },
  });
  await opened.db.insert(schema.sectors).values({ id: B, workspaceId, name: "B", slug: "b" });
  deps = { db: opened.db, now: () => new Date() } as never;
});
afterAll(() => opened.close());

const rules = (sectorId: string | null) =>
  policyFor(deps, { workspaceId, agentId, sectorId }, runnerId, "agent");

test("a sector's browser takes the sector's sites and level, never the agent's lists or private ranges", async () => {
  expect(await rules(A)).toEqual({
    driver: "agent",
    level: "strict",
    sites: [{ pattern: "api.example.com", access: "write" }],
    privateRanges: [],
  });
  expect(await rules(B)).toEqual({ driver: "agent", level: "balanced", sites: [], privateRanges: [] });
  expect(await rules(null)).toEqual({
    driver: "agent",
    level: "free",
    sites: [{ pattern: "agent.example.com", access: "write" }],
    privateRanges: ["10.0.0.0/8"],
  });
});

test("a person driving one sector's browser drives neither the other sector's nor the agent's own", async () => {
  const now = new Date();
  await opened.db.insert(schema.browserInterventions).values({
    id: "bi_a",
    workspaceId,
    agentId,
    sectorId: A,
    runnerId,
    kind: "login",
    status: "active",
    controllingUserId: "u1",
    expiresAt: new Date(now.getTime() + 60_000),
  });
  expect((await openIntervention(opened.db, agentId, A, now))?.id).toBe("bi_a");
  expect(await openIntervention(opened.db, agentId, B, now)).toBeNull();
  expect(await openIntervention(opened.db, agentId, null, now)).toBeNull();
  expect(await driverOf(opened.db, agentId, A, now)).toBe("person");
  expect(await driverOf(opened.db, agentId, B, now)).toBe("agent");
  expect(await driverOf(opened.db, agentId, null, now)).toBe("agent");
});

test("a sector's browser steps list only in that sector", async () => {
  const step = (sectorId: string | null, url: string) =>
    recordStep(deps, {
      workspaceId,
      agentId,
      sectorId,
      runnerId,
      runId: null,
      channelId: null,
      tool: "browser_open",
      action: { url },
      url,
      outcome: "ok",
      message: null,
      blocked: [],
    });
  expect(await step(A, "https://api.example.com/a")).toBe(true);
  expect(await step(null, "https://agent.example.com/own")).toBe(true);
  const urls = async (sectorId: string | null) =>
    (await listSteps(opened.db, agentId, { sectorId, limit: 10 }, { workspaceId, userId: "u1" })).map(
      (s) => s.url,
    );
  expect(await urls(A)).toEqual(["https://api.example.com/a"]);
  expect(await urls(B)).toEqual([]);
  expect(await urls(null)).toEqual(["https://agent.example.com/own"]);
  const site = (sectorId: string | null) =>
    lastSite({ deps, agent: { id: agentId }, channel: { sectorId } } as never);
  expect(await site(A)).toContain("api.example.com");
  expect(await site(B)).not.toContain("example.com");
  expect(await site(null)).toContain("agent.example.com");
});

test("process browser steps record with null agentId when sectorId is present and fail closed without an owner", async () => {
  expect(
    await recordStep(deps, {
      workspaceId,
      agentId: null,
      sectorId: null,
      runnerId,
      runId: null,
      channelId: null,
      processRunId: "pr_no_owner",
      stepId: "st_1",
      profileId: "bp_1",
      tool: "browser.read",
      action: { url: "https://api.example.com" },
      url: "https://api.example.com",
      outcome: "ok",
      message: null,
      blocked: [],
    }),
  ).toBe(false);
  expect(
    await recordStep(deps, {
      workspaceId,
      agentId: null,
      sectorId: "   ",
      runnerId,
      runId: null,
      channelId: null,
      processRunId: "pr_blank_owner",
      tool: "browser.read",
      action: { url: "https://api.example.com" },
      url: "https://api.example.com",
      outcome: "ok",
      message: null,
      blocked: [],
    }),
  ).toBe(false);
  expect(
    await recordStep(deps, {
      workspaceId,
      agentId: null,
      sectorId: A,
      runnerId,
      runId: null,
      channelId: null,
      processRunId: "pr_1",
      stepId: "step_read",
      profileId: "bp_portal",
      tool: "browser.read",
      action: { url: "https://api.example.com/invoices" },
      url: "https://api.example.com/invoices",
      outcome: "ok",
      message: null,
      blocked: [],
    }),
  ).toBe(true);
  const rows = await opened.db
    .select()
    .from(schema.browserLogEntries)
    .where(eq(schema.browserLogEntries.processRunId, "pr_1"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    workspaceId,
    agentId: null,
    sectorId: A,
    runnerId,
    processRunId: "pr_1",
    stepId: "step_read",
    profileId: "bp_portal",
    tool: "browser.read",
    url: "https://api.example.com/invoices",
    outcome: "ok",
  });
});
