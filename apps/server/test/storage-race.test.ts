// Changing the bucket while a Drive file is being saved into it. The bytes reach the bucket, the test holds
// the save before its row is recorded and changes the destination, in both orders:
//   change first: the change finds no row yet and is accepted; the save then sees another destination, undoes
//     itself (the object leaves the old bucket, no row) and answers storage.destination_changed;
//   save first: the row is recorded, the change counts it and is rejected.
// Without the check at the row, the first order leaves a file whose download answers 404 (the visible defect).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { migrationDone, saveStorage, startMigration, storageSealer } from "../src/integrations/storage";
import type { RunningServer } from "../src/server";
import { type FakeS3, startFakeS3 } from "./fake-s3";
import { body, signedIn, startTestServer } from "./harness";
import { type Person, seedWorkspace } from "./seed";

let s3: FakeS3;
let server: RunningServer;
beforeAll(async () => {
  s3 = startFakeS3("workshop");
  server = await startTestServer({ env: { ALLOW_PRIVATE_NETWORKS: "true" } });
});
afterAll(async () => {
  await server.stop();
  s3.stop();
});

let n = 0;
const W = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;
const dest = (prefix: string, bucket = "workshop") => ({
  endpoint: s3.endpoint,
  region: "us-east-1",
  bucket,
  prefix,
  pathAddressing: true,
  accessKeyId: "AKIAWORKSHOP",
  secretAccessKey: "bucket-secret-key",
});

async function team(prefix: string) {
  const ana = await signedIn(server, "Ana", `ana${++n}@storage-race.test`);
  const { workspaceId } = await seedWorkspace(server, ana, "Race");
  await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest(prefix) });
  return { workspaceId, ana };
}

function send(who: Person, workspaceId: string, text: string) {
  const form = new FormData();
  form.set("file", new File([text], `${text}.txt`));
  return who.browser.fetch(`${W(workspaceId)}/files/files`, { method: "POST", body: form });
}

/** Holds the next Drive write right after its bytes reached the store, before its row is recorded. */
function holdAfterPut() {
  const blobs = server.deps.blobs;
  const put = blobs.put.bind(blobs);
  let reached!: () => void;
  let release!: () => void;
  const sent = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  blobs.put = async (key, data, type) => {
    blobs.put = put;
    await put(key, data, type);
    reached();
    await gate;
  };
  return { sent, release };
}

const inBucket = (prefix: string, workspaceId: string) =>
  [...s3.objects.keys()].filter((k) => k.startsWith(`${prefix}/files/${workspaceId}/`));
const fileRows = async (workspaceId: string) =>
  server.deps.db.select().from(schema.files).where(eq(schema.files.workspaceId, workspaceId));

describe("a destination change racing a Drive write", () => {
  test("change first: accepted, and the write undoes itself instead of leaving an unreadable file", async () => {
    const { workspaceId, ana } = await team("old-a");
    const hold = holdAfterPut();
    const saving = send(ana, workspaceId, "raced");
    await hold.sent;
    expect(inBucket("old-a", workspaceId)).toHaveLength(1);
    const changed = await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("new-a") });
    expect(changed.s3).toMatchObject({ prefix: "new-a" });
    hold.release();
    const res = await saving;
    expect(res.status).toBe(409);
    expect((await body(res)).error.code).toBe("storage.destination_changed");
    expect(await fileRows(workspaceId)).toEqual([]);
    expect(inBucket("old-a", workspaceId)).toEqual([]);
    expect(inBucket("new-a", workspaceId)).toEqual([]);
    // Sending it again lands in the new destination and downloads.
    const again = await body(await send(ana, workspaceId, "raced"));
    expect(inBucket("new-a", workspaceId)).toHaveLength(1);
    expect(await (await ana.browser.fetch(`${W(workspaceId)}/files/${again.id}/blob`)).text()).toBe("raced");
  });

  test("write first: the row is counted and the change is rejected; the file still downloads", async () => {
    const { workspaceId, ana } = await team("old-b");
    const hold = holdAfterPut();
    const saving = send(ana, workspaceId, "first");
    await hold.sent;
    hold.release();
    const file = await body(await saving);
    await expect(
      saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("new-b") }),
    ).rejects.toMatchObject({
      status: 409,
      code: "storage.destination_in_use",
      params: { files: 1 },
    });
    expect(await (await ana.browser.fetch(`${W(workspaceId)}/files/${file.id}/blob`)).text()).toBe("first");
  });

  test("in two steps (back to builtin, then another bucket) the same rule holds", async () => {
    const { workspaceId, ana } = await team("old-c");
    const file = await body(await send(ana, workspaceId, "kept"));
    await saveStorage(server.deps, workspaceId, { kind: "builtin" });
    for (const other of [
      dest("new-c"),
      dest("old-c", "other-bucket"),
      { ...dest("old-c"), endpoint: "http://127.0.0.2:9" },
    ])
      await expect(saveStorage(server.deps, workspaceId, { kind: "s3", s3: other })).rejects.toMatchObject({
        code: "storage.destination_in_use",
      });
    expect(await (await ana.browser.fetch(`${W(workspaceId)}/files/${file.id}/blob`)).text()).toBe("kept");
  });

  test("files that also have a copy on the server's disk don't hold the bucket", async () => {
    const ana = await signedIn(server, "Ana", `ana${++n}@storage-race.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "Local");
    const local = await body(await send(ana, workspaceId, "local"));
    await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("copied") });
    await startMigration(server.deps, server.deps.localBlobs, workspaceId);
    await migrationDone(workspaceId);
    expect(inBucket("copied", workspaceId)).toHaveLength(1);
    const moved = await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("elsewhere") });
    expect(moved.s3).toMatchObject({ prefix: "elsewhere" });
    expect(await (await ana.browser.fetch(`${W(workspaceId)}/files/${local.id}/blob`)).text()).toBe("local");
  });
});

describe("stale storage writes (#93)", () => {
  /** Proxy in front of fake S3 that pauses the first PUT probe until released. */
  function slowProbeProxy() {
    let entered!: () => void;
    let release!: () => void;
    const hit = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        if (!held && req.method === "PUT") {
          held = true;
          entered();
          await gate;
        }
        const url = new URL(req.url);
        return fetch(`${s3.endpoint}${url.pathname}${url.search}`, {
          method: req.method,
          headers: req.headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        });
      },
    });
    return {
      endpoint: `http://127.0.0.1:${proxy.port}`,
      hit,
      release,
      stop: () => proxy.stop(true),
    };
  }

  test("a slow bucket probe rejects with 409 when another saveStorage commits meanwhile", async () => {
    const { workspaceId } = await team("initial");
    const slow = slowProbeProxy();
    try {
      const slowSave = saveStorage(server.deps, workspaceId, {
        kind: "s3",
        s3: { ...dest("slow-dest"), endpoint: slow.endpoint },
      });
      await slow.hit;
      const winner = await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("winner") });
      expect(winner.s3?.prefix).toBe("winner");
      slow.release();
      await expect(slowSave).rejects.toMatchObject({ status: 409, code: "storage.changed" });
      const [row] = await server.deps.db
        .select()
        .from(schema.workspaceStorage)
        .where(eq(schema.workspaceStorage.workspaceId, workspaceId));
      expect(row?.s3?.prefix).toBe("winner");
    } finally {
      slow.stop();
    }
  });

  test("saveStorage rotating before initial FOR UPDATE lock never restores stale inherited credentials (#93)", async () => {
    const ana = await signedIn(server, "Ana", `ana${++n}@storage-race.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "RotateBeforeLock");
    const initial = {
      ...dest("rotate-pre"),
      accessKeyId: "old-access-id",
      secretAccessKey: "old-secret-val",
    };
    const rotated = {
      ...dest("rotate-pre"),
      accessKeyId: "new-access-id",
      secretAccessKey: "new-secret-val",
    };
    await saveStorage(server.deps, workspaceId, { kind: "s3", s3: initial });
    const { accessKeyId: _a, secretAccessKey: _s, ...withoutKeys } = initial;
    let rotatedBeforeLock = false;
    const raceDb = new Proxy(server.deps.db, {
      get(t, prop) {
        if (prop === "transaction") {
          return async (...args: unknown[]) => {
            if (!rotatedBeforeLock) {
              rotatedBeforeLock = true;
              await saveStorage(server.deps, workspaceId, { kind: "s3", s3: rotated });
            }
            return (t.transaction as (...a: unknown[]) => unknown).apply(t, args);
          };
        }
        return Reflect.get(t, prop, t);
      },
    });
    await saveStorage({ ...server.deps, db: raceDb }, workspaceId, {
      kind: "s3",
      s3: withoutKeys,
    });
    const [row] = await server.deps.db
      .select()
      .from(schema.workspaceStorage)
      .where(eq(schema.workspaceStorage.workspaceId, workspaceId));
    expect(row?.secret).toBeTruthy();
    const savedKeys = JSON.parse(storageSealer(server.deps.config.authSecret).open(row?.secret ?? "")) as {
      accessKeyId: string;
      secretAccessKey: string;
    };
    expect(savedKeys).toEqual({
      accessKeyId: "new-access-id",
      secretAccessKey: "new-secret-val",
    });
  });

  test("concurrent saveStorage inheriting old credentials rejects with 409 when rotation commits during probe (#93)", async () => {
    const ana = await signedIn(server, "Ana", `ana${++n}@storage-race.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "RotateDuringProbe");
    const initial = {
      ...dest("rotate-mid"),
      accessKeyId: "old-access-id",
      secretAccessKey: "old-secret-val",
    };
    const rotated = {
      ...dest("rotate-mid"),
      accessKeyId: "new-access-id",
      secretAccessKey: "new-secret-val",
    };
    await saveStorage(server.deps, workspaceId, { kind: "s3", s3: initial });
    const slow = slowProbeProxy();
    try {
      const { accessKeyId: _a, secretAccessKey: _s, ...withoutKeys } = initial;
      const saveA = saveStorage(server.deps, workspaceId, {
        kind: "s3",
        s3: { ...withoutKeys, endpoint: slow.endpoint },
      });
      await slow.hit;
      await saveStorage(server.deps, workspaceId, { kind: "s3", s3: rotated });
      slow.release();
      await expect(saveA).rejects.toMatchObject({ status: 409, code: "storage.changed" });
      const [row] = await server.deps.db
        .select()
        .from(schema.workspaceStorage)
        .where(eq(schema.workspaceStorage.workspaceId, workspaceId));
      expect(row?.secret).toBeTruthy();
      const savedKeys = JSON.parse(storageSealer(server.deps.config.authSecret).open(row?.secret ?? "")) as {
        accessKeyId: string;
        secretAccessKey: string;
      };
      expect(savedKeys).toEqual({
        accessKeyId: "new-access-id",
        secretAccessKey: "new-secret-val",
      });
    } finally {
      slow.stop();
    }
  });

  test("first-time concurrent saveStorage rejects the loser with 409 instead of overwriting", async () => {
    const ana = await signedIn(server, "Ana", `ana${++n}@storage-race.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "First");
    const slow = slowProbeProxy();
    try {
      const slowSave = saveStorage(server.deps, workspaceId, {
        kind: "s3",
        s3: { ...dest("first-loser"), endpoint: slow.endpoint },
      });
      await slow.hit;
      const winner = await saveStorage(server.deps, workspaceId, { kind: "s3", s3: dest("first-winner") });
      expect(winner.s3?.prefix).toBe("first-winner");
      slow.release();
      await expect(slowSave).rejects.toMatchObject({ status: 409, code: "storage.changed" });
    } finally {
      slow.stop();
    }
  });

  test("PUT /storage honors optional expectedVersion via ETag and returns 409 when stale", async () => {
    const { workspaceId, ana } = await team("ver-a");
    const first = await ana.browser.fetch(`${W(workspaceId)}/storage`);
    const etagA = first.headers.get("etag")?.replaceAll('"', "") ?? "";
    expect(etagA).not.toBe("");

    const updated = await ana.browser.json(`${W(workspaceId)}/storage`, "PUT", {
      kind: "s3",
      s3: dest("ver-b"),
      expectedVersion: etagA,
    });
    expect(updated.status).toBe(200);
    const etagB = updated.headers.get("etag")?.replaceAll('"', "") ?? "";
    expect(etagB).not.toBe(etagA);

    const staleS3 = await ana.browser.json(`${W(workspaceId)}/storage`, "PUT", {
      kind: "s3",
      s3: dest("ver-c"),
      expectedVersion: etagA,
    });
    expect(staleS3.status).toBe(409);
    expect((await body(staleS3)).error.code).toBe("version.stale");

    const staleBuiltin = await ana.browser.json(`${W(workspaceId)}/storage`, "PUT", {
      kind: "builtin",
      expectedVersion: etagA,
    });
    expect(staleBuiltin.status).toBe(409);
    expect((await body(staleBuiltin)).error.code).toBe("version.stale");
  });
});
