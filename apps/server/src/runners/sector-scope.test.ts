// The sector scope a runner request carries is made only here, from the database: a sector of another workspace,
// archived, paused or without a live grant for the runner gets none, and the allowlist is none when missing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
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
async function grant(sectorId: string, resourceKind: "runner" | "runner_folder", resourceId: string) {
  const id = `sgr_${++n}`;
  await opened.db.insert(schema.sectorGrants).values({ id, workspaceId, sectorId, resourceKind, resourceId });
  return id;
}
const check = (sectorId: string, runnerId = "rnr_1", ws = workspaceId) =>
  authorizeSectorScope(opened.db, { workspaceId: ws, sectorId, runnerId });

test("a granted active sector gets its allowlist and its folders on this runner only", async () => {
  const id = await sector({ secretAllowlist: ["API"] });
  await grant(id, "runner", "rnr_1");
  await grant(id, "runner_folder", runnerFolderResource("rnr_1", "/srv/shared"));
  await grant(id, "runner_folder", runnerFolderResource("rnr_2", "/srv/other"));
  const out = await check(id);
  expect(out).toEqual({
    ok: true,
    scope: {
      frame: { workspaceId, sectorId: id, secretAllowlist: ["API"], folders: ["/srv/shared"] },
    } as never,
  });
});

test("a missing allowlist opens no secret", async () => {
  const id = await sector();
  await grant(id, "runner", "rnr_1");
  const out = await check(id);
  expect(out.ok && out.scope.frame.secretAllowlist).toEqual([]);
});

test("another workspace's, archived, paused or ungranted sector gets no scope", async () => {
  const granted = async (more: Record<string, unknown> = {}) => {
    const id = await sector({}, more);
    await grant(id, "runner", "rnr_1");
    return id;
  };
  expect(await check(await granted(), "rnr_1", otherWorkspace)).toEqual({ ok: false, reason: "not_found" });
  expect(await check(await granted({ archivedAt: new Date() }))).toEqual({ ok: false, reason: "archived" });
  expect(await check(await granted({ status: "paused" }))).toEqual({ ok: false, reason: "paused" });
  expect(await check(await granted(), "rnr_2")).toEqual({ ok: false, reason: "no_runner_grant" });
  const revoked = await sector();
  const g = await grant(revoked, "runner", "rnr_1");
  await opened.db
    .update(schema.sectorGrants)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sectorGrants.id, g));
  expect(await check(revoked)).toEqual({ ok: false, reason: "no_runner_grant" });
});
