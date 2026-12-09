// A domain the sandbox blocked becomes a request in one scope: a sector's, or the agent's own outside any sector.
// What one sector allows, denies or asks for is never another sector's, nor the agent's own, and the reverse.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { swapPrincipal } from "../../test/principal";
import type { AppDeps } from "../context";
import { createWorkspace } from "../members";
import { decideNetwork, networkPolicyFor, recordBlocked } from "./network";

let opened: OpenDb;
let deps: AppDeps;
let workspaceId = "";
const agentId = "agt_net";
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
  for (const id of [A, B])
    await opened.db.insert(schema.sectors).values({ id, workspaceId, name: id, slug: id });
  const quiet = () => {};
  deps = { db: opened.db, now: () => new Date(), hub: { toWorkspace: quiet, toChannel: quiet } } as never;
});
afterAll(() => opened.close());

const blocked = (sectorId: string | null, host: string) =>
  recordBlocked(deps, { workspaceId, agentId, sectorId, hosts: [host], context: "curl" });
const domains = async (sectorId: string | null) =>
  (await networkPolicyFor(deps, { workspaceId, agentId, sectorId })).domains;

test("a domain allowed for one sector opens nothing for another sector or for the agent's own commands", async () => {
  const asked = await blocked(A, "api.example.com:443");
  expect(asked.fresh.map((r) => [r.domain, r.sectorId])).toEqual([["api.example.com", A]]);
  const [row] = asked.fresh;
  if (!row) throw new Error("no request");
  expect((await decideNetwork(deps, row, "allowed", "u1"))?.status).toBe("allowed");

  expect(await domains(A)).toEqual(["api.example.com"]);
  expect(await domains(B)).toEqual([]);
  expect(await domains(null)).toEqual([]);
  // The same host blocked again: allowed in A, a new request of its own in B and outside the sectors.
  expect((await blocked(A, "api.example.com")).allowed).toEqual(["api.example.com"]);
  const inB = await blocked(B, "api.example.com");
  expect(inB.fresh.map((r) => r.sectorId)).toEqual([B]);
  const own = await blocked(null, "api.example.com");
  expect(own.fresh.map((r) => r.sectorId)).toEqual([null]);

  // B's denial and the agent's own denial leave A's allowance as it was.
  for (const r of [...inB.fresh, ...own.fresh]) await decideNetwork(deps, r, "denied", "u1");
  expect(await domains(A)).toEqual(["api.example.com"]);
  expect((await blocked(B, "api.example.com")).denied).toEqual(["api.example.com"]);
  expect((await blocked(null, "api.example.com")).denied).toEqual(["api.example.com"]);
  expect((await blocked(A, "api.example.com")).allowed).toEqual(["api.example.com"]);
});

test("a domain the agent allowed for itself does not reach a sector's commands", async () => {
  const [row] = (await blocked(null, "own.example.com")).fresh;
  if (!row) throw new Error("no request");
  await decideNetwork(deps, row, "allowed", "u1");
  expect(await domains(null)).toContain("own.example.com");
  expect(await domains(A)).not.toContain("own.example.com");
  expect(await domains(B)).not.toContain("own.example.com");
});
