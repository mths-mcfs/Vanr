// The sector scope a runner request carries is made only here, from the database: a sector of another workspace,
// archived, paused or without a live grant for the runner gets none, and the allowlist is none when missing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { MAX_SECTOR_FOLDERS, MAX_SECTOR_SECRETS } from "@vanr/engine/runner-protocol";
import { eq } from "drizzle-orm";
import { createWorkspace } from "../members";
import { authorizeSectorScope, runnerFolderResource } from "./sector-scope";

let opened: OpenDb;
let workspaceId = "";
let otherWorkspace = "";
beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values({ id: "u1", name: "Ana", email: "u1@example.com" });
  workspaceId = (
    await createWorkspace(opened.db, { name: "W", context: "", user: { id: "u1", name: "Ana" } })
  ).workspaceId;
  otherWorkspace = (
    await createWorkspace(opened.db, { name: "O", context: "", user: { id: "u1", name: "Ana" } })
  ).workspaceId;
});
afterAll(() => opened.close());

let n = 0;
async function sector(policy: { secretAllowlist?: string[] } = {}, more: Record<string, unknown> = {}) {
  const id = `sec_${++n}`;
  await opened.db.insert(schema.sectors).values({ id, workspaceId, name: id, slug: id, policy, ...more });
  return id;
}
async function grant(
  sectorId: string,
  resourceKind: "agent" | "runner" | "runner_folder",
  resourceId: string,
  mode: "read" | "use" | "write" = "use",
) {
  const id = `sgr_${++n}`;
  await opened.db
    .insert(schema.sectorGrants)
    .values({ id, workspaceId, sectorId, resourceKind, resourceId, mode });
  return id;
}
/** A sector granted to agent `agt_1` and runner `rnr_1`. */
async function granted(policy: { secretAllowlist?: string[] } = {}, more: Record<string, unknown> = {}) {
  const id = await sector(policy, more);
  await grant(id, "agent", "agt_1");
  await grant(id, "runner", "rnr_1");
  return id;
}
const check = (sectorId: string, over: { runnerId?: string; agentId?: string; ws?: string } = {}) =>
  authorizeSectorScope(opened.db, {
    workspaceId: over.ws ?? workspaceId,
    sectorId,
    agentId: over.agentId ?? "agt_1",
    runnerId: over.runnerId ?? "rnr_1",
  });

test("a granted active sector gets its allowlist and its folders on this runner, for this agent and runner", async () => {
  const id = await granted({ secretAllowlist: ["API"] });
  await grant(id, "runner_folder", runnerFolderResource("rnr_1", "/srv/shared"));
  await grant(id, "runner_folder", runnerFolderResource("rnr_2", "/srv/other"));
  const out = await check(id);
  expect(out).toEqual({
    ok: true,
    scope: {
      frame: { workspaceId, sectorId: id, secretAllowlist: ["API"], folders: ["/srv/shared"] },
      agentId: "agt_1",
      runnerId: "rnr_1",
    } as never,
  });
});

test("a missing allowlist opens no secret", async () => {
  const out = await check(await granted());
  expect(out.ok && out.scope.frame.secretAllowlist).toEqual([]);
});

test("another workspace's, archived, paused or ungranted sector gets no scope", async () => {
  expect(await check(await granted(), { ws: otherWorkspace })).toEqual({ ok: false, reason: "not_found" });
  expect(await check(await granted({}, { archivedAt: new Date() }))).toEqual({
    ok: false,
    reason: "archived",
  });
  expect(await check(await granted({}, { status: "paused" }))).toEqual({ ok: false, reason: "paused" });
  expect(await check(await granted(), { runnerId: "rnr_2" })).toEqual({
    ok: false,
    reason: "no_runner_grant",
  });
  const revoked = await sector();
  await grant(revoked, "agent", "agt_1");
  const g = await grant(revoked, "runner", "rnr_1");
  await opened.db
    .update(schema.sectorGrants)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sectorGrants.id, g));
  expect(await check(revoked)).toEqual({ ok: false, reason: "no_runner_grant" });
});

test("an agent the sector was not granted, or whose grant was revoked, gets no scope", async () => {
  expect(await check(await granted(), { agentId: "agt_2" })).toEqual({ ok: false, reason: "no_agent_grant" });
  const id = await sector();
  await grant(id, "runner", "rnr_1");
  const g = await grant(id, "agent", "agt_1");
  await opened.db
    .update(schema.sectorGrants)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sectorGrants.id, g));
  expect(await check(id)).toEqual({ ok: false, reason: "no_agent_grant" });
});

test("a read grant runs nothing: a read runner grant gets no scope, a read folder grant is left out", async () => {
  const readRunner = await sector();
  await grant(readRunner, "agent", "agt_1");
  await grant(readRunner, "runner", "rnr_1", "read");
  expect(await check(readRunner)).toEqual({ ok: false, reason: "no_runner_grant" });
  const readAgent = await sector();
  await grant(readAgent, "agent", "agt_1", "read");
  await grant(readAgent, "runner", "rnr_1");
  expect(await check(readAgent)).toEqual({ ok: false, reason: "no_agent_grant" });
  const folders = await granted();
  await grant(folders, "runner_folder", runnerFolderResource("rnr_1", "/srv/ledger"), "read");
  await grant(folders, "runner_folder", runnerFolderResource("rnr_1", "/srv/work"), "write");
  const out = await check(folders);
  expect(out.ok && out.scope.frame.folders).toEqual(["/srv/work"]);
});

test("a sector past the wire's caps gets no scope instead of a frame the runner would drop", async () => {
  const many = await granted({
    secretAllowlist: Array.from({ length: MAX_SECTOR_SECRETS + 1 }, (_, i) => `S${i}`),
  });
  expect(await check(many)).toEqual({ ok: false, reason: "too_many_grants" });
  const wide = await granted();
  for (let i = 0; i <= MAX_SECTOR_FOLDERS; i++)
    await grant(wide, "runner_folder", runnerFolderResource("rnr_1", `/srv/f${i}`));
  expect(await check(wide)).toEqual({ ok: false, reason: "too_many_grants" });
});
