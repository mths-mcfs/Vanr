// The command policy of a sector's runner execution is the sector's own (`policy.commands`), never the agent's;
// outside a sector it is the agent's. The workspace that requires approval still holds over both.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { judgeCommand } from "@vanr/engine/command-policy";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { swapPrincipal } from "../../test/principal";
import { createWorkspace } from "../members";
import { commandPlan, pathPlan } from "./agent-tools";
import { approvalPolicyFor } from "./approval";
import { cloudToolsFor } from "./cloud-tools";

let opened: OpenDb;
let workspaceId = "";
const agentId = "agt_cmd";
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
  await opened.db.insert(schema.agentCommandPolicies).values({
    agentId,
    workspaceId,
    mode: "manual",
    rules: [{ kind: "command", prefix: "wget", action: "deny" }],
  });
  await opened.db.insert(schema.sectors).values({
    id: A,
    workspaceId,
    name: "A",
    slug: "a",
    policy: {
      commands: {
        mode: "auto",
        rules: [
          { kind: "command", prefix: "curl", action: "deny" },
          { kind: "command", prefix: "ls", action: "allow" },
        ],
      },
    },
  });
  await opened.db.insert(schema.sectors).values({ id: B, workspaceId, name: "B", slug: "b" });
});
afterAll(() => opened.close());

const policy = (sectorId: string | null) =>
  approvalPolicyFor({ db: opened.db }, { workspaceId, agentId, sectorId }, true);
const verdict = async (sectorId: string | null, command: string) =>
  judgeCommand(command, await policy(sectorId)).kind;

test("each sector runs under its own command rules, and the agent's rules stay outside the sectors", async () => {
  expect(await policy(A)).toEqual({
    mode: "auto",
    rules: [
      { kind: "command", prefix: "curl", action: "deny" },
      { kind: "command", prefix: "ls", action: "allow" },
    ],
    sandboxed: true,
  });
  // A sector without its own rules gets the default, not the agent's manual mode and deny list.
  expect(await policy(B)).toEqual({ mode: "auto", rules: [], sandboxed: true });
  expect(await policy(null)).toEqual({
    mode: "manual",
    rules: [{ kind: "command", prefix: "wget", action: "deny" }],
    sandboxed: true,
  });

  expect(await verdict(A, "curl https://api.example.com")).toBe("deny");
  expect(await verdict(A, "wget https://api.example.com")).toBe("run");
  expect(await verdict(B, "curl https://api.example.com")).toBe("run");
  expect(await verdict(B, "wget https://api.example.com")).toBe("run");
  expect(await verdict(null, "wget https://api.example.com")).toBe("deny");
  expect(await verdict(null, "curl https://api.example.com")).toBe("ask");
});

const ctxIn = (sectorId: string | null) =>
  ({ deps: { db: opened.db }, workspaceId, agent: { id: agentId }, channel: { sectorId } }) as never;

test('an "always allow" given in one sector holds neither in another sector nor outside', async () => {
  const keys = async (sectorId: string | null) => [
    (await commandPlan(ctxIn(sectorId), { command: "ls" }, true)).rule?.key,
    (await pathPlan(ctxIn(sectorId), "write_file", "a.txt", "x", true)).rule?.key,
  ];
  expect(await keys(null)).toEqual(["execute_code::ls", "write_file:a.txt"]);
  expect(await keys(A)).toEqual([`sector:${A}:execute_code::ls`, `sector:${A}:write_file:a.txt`]);
  expect(await keys(B)).toEqual([`sector:${B}:execute_code::ls`, `sector:${B}:write_file:a.txt`]);
});

test("the cloud machine keeps the agent's own command rules in a sector's channel", async () => {
  await opened.db.insert(schema.agentEnvironments).values({ agentId, workspaceId, cloud: true });
  await opened.db.insert(schema.sandboxPolicies).values({ workspaceId, enabled: true });
  const [agent] = await opened.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
  if (!agent) throw new Error("no agent");
  const tools = await cloudToolsFor({ deps: { db: opened.db, cloud: {} } as never, agent });
  const exec = tools.find((t) => t.name === "execute_code");
  const inB = { ...(ctxIn(B) as object), deps: { db: opened.db, cloud: {} } } as never;
  await expect(exec?.plan?.(inB, { command: "wget https://x" })).rejects.toThrow('start with "wget"');
  expect((await exec?.plan?.(inB, { command: "cat a.txt" }))?.policy).toBe("ask");
});

test("a workspace that requires approval puts every sector in manual and lifts its allow rules", async () => {
  await opened.db
    .insert(schema.sandboxPolicies)
    .values({ workspaceId, requireApproval: true })
    .onConflictDoUpdate({ target: schema.sandboxPolicies.workspaceId, set: { requireApproval: true } });
  expect(await policy(A)).toEqual({
    mode: "manual",
    rules: [{ kind: "command", prefix: "curl", action: "deny" }],
    sandboxed: true,
  });
  expect((await policy(B)).mode).toBe("manual");
});
