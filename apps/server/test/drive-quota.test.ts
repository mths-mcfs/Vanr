// Workspace-wide Drive storage quota enforcement across HTTP uploads, versions, trash/restore,
// concurrent writes, and agent generate_drive_artifact tool calls.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { createFile, type DriveQuotaDeps, purgeTrash, workspaceDriveUsageBytes } from "../src/drive";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";
import { seedAgent, toolRun, undo } from "./tool-run";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@drive-quota.test`;

async function uploadForm(
  browser: Awaited<ReturnType<typeof signedIn>>["browser"],
  path: string,
  bytes: Uint8Array,
  fileName: string,
  title?: string,
) {
  const form = new FormData();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  form.set("file", new File([copy], fileName, { type: "application/octet-stream" }));
  if (title) form.set("title", title);
  return browser.fetch(path, { method: "POST", body: form });
}

describe("workspace-wide Drive storage quota", () => {
  test(
    "enforces aggregate quota across files, versions, generate_drive_artifact, restore, and concurrent writes with zero partial writes or orphan blobs",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId: wsA, general: genA } = await seedWorkspace(server, ana, "Quota A");
      const { workspaceId: wsB } = await seedWorkspace(server, ana, "Quota B");
      const lia = await seedAgent(server, wsA, ana, { channels: [genA] });
      const run = await toolRun(server, { workspaceId: wsA, agent: lia, channelId: genA, asker: ana });

      const deps = server.deps as DriveQuotaDeps;
      const prevQuota = deps.workspaceDriveQuotaBytes;
      deps.workspaceDriveQuotaBytes = 4_000;

      try {
        // 1. First upload (1,500 bytes) succeeds
        const res1 = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsA}/files/files`,
          new Uint8Array(1_500).fill(0x41),
          "part1.bin",
          "Part 1",
        );
        expect(res1.status).toBe(200);
        const file1 = (await body(res1)) as { id: string; version: number };
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(1_500);

        // 2. Second version on the same file (1,500 bytes -> total 3,000 bytes) succeeds
        const res2 = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsA}/files/${file1.id}/files`,
          new Uint8Array(1_500).fill(0x42),
          "part2.bin",
        );
        expect(res2.status).toBe(200);
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(3_000);

        const blobsBeforeOver = (await server.deps.blobs.keys()).filter((k) => k.startsWith(`files/${wsA}/`));

        // 3. Another upload (1,200 bytes -> 4,200 > 4,000) fails with 413 drive.quota_exceeded and leaves zero partial rows/blobs
        const overRes = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsA}/files/files`,
          new Uint8Array(1_200).fill(0x43),
          "over.bin",
          "Over Limit",
        );
        expect(overRes.status).toBe(413);
        const overBody = (await body(overRes)) as {
          error?: {
            code?: string;
            params?: { usedBytes?: number; incomingBytes?: number; quotaBytes?: number };
          };
        };
        expect(overBody.error?.code).toBe("drive.quota_exceeded");
        expect(overBody.error?.params).toMatchObject({
          usedBytes: 3_000,
          incomingBytes: 1_200,
          quotaBytes: 4_000,
        });

        const filesAfterOver = await server.deps.db
          .select()
          .from(schema.files)
          .where(eq(schema.files.workspaceId, wsA));
        expect(filesAfterOver).toHaveLength(1);
        const blobsAfterOver = (await server.deps.blobs.keys()).filter((k) => k.startsWith(`files/${wsA}/`));
        expect(blobsAfterOver).toEqual(blobsBeforeOver);

        // 4. Agent generate_drive_artifact also hits the shared Drive write quota (DOCX > 1,000 bytes remaining)
        const artRes = await run.call("generate_drive_artifact", {
          title: "Quota Blocked Report",
          spec: {
            format: "docx",
            title: "Quota Blocked Report",
            blocks: [{ type: "paragraph", text: "Blocked by workspace quota." }],
          },
        });
        expect(artRes.isError).toBe(true);
        expect(artRes.content.toLowerCase()).toContain("quota");
        expect(
          await server.deps.db.select().from(schema.files).where(eq(schema.files.workspaceId, wsA)),
        ).toHaveLength(1);
        expect((await server.deps.blobs.keys()).filter((k) => k.startsWith(`files/${wsA}/`))).toEqual(
          blobsBeforeOver,
        );

        // 5. Independent workspace B has its own quota and succeeds
        const wsBRes = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsB}/files/files`,
          new Uint8Array(3_500).fill(0x44),
          "b.bin",
          "Workspace B File",
        );
        expect(wsBRes.status).toBe(200);

        // 6. Trashing file1 retains its blobs on storage until purged, so upload -> trash loops
        // CANNOT bypass the workspace storage cap; only purging expired trash frees quota.
        const trashRes = await ana.browser.fetch(`/api/v1/workspaces/${wsA}/files/${file1.id}`, {
          method: "DELETE",
        });
        expect(trashRes.status).toBe(204);
        // Retained trash bytes are still counted toward workspace storage quota
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(3_000);

        const blockedWhileTrashed = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsA}/files/files`,
          new Uint8Array(2_500).fill(0x45),
          "replacement.bin",
          "Replacement",
        );
        expect(blockedWhileTrashed.status).toBe(413);
        expect(((await body(blockedWhileTrashed)) as { error?: { code?: string } }).error?.code).toBe(
          "drive.quota_exceeded",
        );

        // Restoring a trashed file that fits within the current quota succeeds without double-counting,
        // while tightening quota below retained usage still blocks restore with 413.
        deps.workspaceDriveQuotaBytes = 2_000;
        const restoreOverCap = await ana.browser.json(
          `/api/v1/workspaces/${wsA}/files/${file1.id}/restore`,
          "POST",
          {},
        );
        expect(restoreOverCap.status).toBe(413);
        expect(((await body(restoreOverCap)) as { error?: { code?: string } }).error?.code).toBe(
          "drive.quota_exceeded",
        );

        deps.workspaceDriveQuotaBytes = 4_000;
        const restoreWithinCap = await ana.browser.json(
          `/api/v1/workspaces/${wsA}/files/${file1.id}/restore`,
          "POST",
          {},
        );
        expect(restoreWithinCap.status).toBe(200);
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(3_000);

        // Trash again, expire its 30-day retention window, and purge -> NOW storage is actually freed!
        expect(
          (await ana.browser.fetch(`/api/v1/workspaces/${wsA}/files/${file1.id}`, { method: "DELETE" }))
            .status,
        ).toBe(204);
        await server.deps.db
          .update(schema.files)
          .set({ expungeAt: new Date(Date.now() - 1_000) })
          .where(eq(schema.files.id, file1.id));
        expect(await purgeTrash(server.deps)).toBeGreaterThanOrEqual(1);
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(0);

        const replacementRes = await uploadForm(
          ana.browser,
          `/api/v1/workspaces/${wsA}/files/files`,
          new Uint8Array(2_500).fill(0x45),
          "replacement.bin",
          "Replacement",
        );
        expect(replacementRes.status).toBe(200);
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(2_500);

        // 7. Concurrent createFile calls racing for the remaining 1,500 bytes serialize under pg_advisory_xact_lock
        const blobsBeforeRace = new Set(
          (await server.deps.blobs.keys()).filter((k) => k.startsWith(`files/${wsA}/`)),
        );
        const race = await Promise.allSettled([
          createFile(server.deps, {
            workspaceId: wsA,
            title: "Race 1",
            author: { type: "person", id: ana.user.id },
            file: {
              bytes: new Uint8Array(1_000).fill(0x46),
              fileName: "race1.bin",
              contentType: "application/octet-stream",
            },
          }),
          createFile(server.deps, {
            workspaceId: wsA,
            title: "Race 2",
            author: { type: "person", id: ana.user.id },
            file: {
              bytes: new Uint8Array(1_000).fill(0x47),
              fileName: "race2.bin",
              contentType: "application/octet-stream",
            },
          }),
        ]);
        const fulfilled = race.filter((r) => r.status === "fulfilled");
        const rejected = race.filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
          status: 413,
          code: "drive.quota_exceeded",
        });
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(3_500);

        // Exactly one new blob was persisted; the losing writer's blob was discarded cleanly
        const blobsAfterRace = (await server.deps.blobs.keys()).filter((k) => k.startsWith(`files/${wsA}/`));
        expect(blobsAfterRace.length).toBe(blobsBeforeRace.size + 1);

        // 8. Undo/redo of agent-created binary artifact uses quota-before-row lock order and enforces quota on redo
        deps.workspaceDriveQuotaBytes = 50_000;
        const createdArt = await run.call("generate_drive_artifact", {
          title: "Undoable Sheet",
          spec: {
            format: "xlsx",
            sheets: [{ name: "Data", columns: ["Col"], rows: [["Val"]] }],
          },
        });
        expect(createdArt.isError).toBe(false);
        const createdAct = await run.action("file_created");
        const usageBeforeUndo = await workspaceDriveUsageBytes(server.deps.db, wsA);
        expect((await undo(ana, wsA, createdAct, "undo")).status).toBe(200);
        // Trashed artifact blobs remain counted in retained storage until purged
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(usageBeforeUndo);

        // Tightening quota below retained usage blocks redo cleanly with 413 drive.quota_exceeded
        deps.workspaceDriveQuotaBytes = usageBeforeUndo - 10;
        const blockedRedo = await undo(ana, wsA, createdAct, "redo");
        expect(blockedRedo).toEqual({ status: 413, code: "drive.quota_exceeded" });

        // Raising quota lets redo succeed cleanly without double-counting retained bytes
        deps.workspaceDriveQuotaBytes = usageBeforeUndo;
        expect((await undo(ana, wsA, createdAct, "redo")).status).toBe(200);
        expect(await workspaceDriveUsageBytes(server.deps.db, wsA)).toBe(usageBeforeUndo);
      } finally {
        deps.workspaceDriveQuotaBytes = prevQuota;
      }
    },
    SERVER_TEST_MS,
  );
});
