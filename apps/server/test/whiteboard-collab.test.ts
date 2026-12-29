import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { WHITEBOARD_COLLAB_PATH } from "../src/wiki/whiteboard-collab";
import { type Browser, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@whiteboard.test`;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Boards");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  return { workspaceId, ana, beto };
}

function makeBoardJson(elements: unknown[]): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "vanr",
    elements,
    appState: { gridSize: 20, theme: "light" },
    files: {},
  });
}

async function uploadBoard(
  person: Person,
  workspaceId: string,
  fileName: string,
  json: string,
  channelId?: string,
) {
  const form = new FormData();
  form.set("file", new File([json], fileName, { type: "application/json" }));
  form.set("title", fileName);
  if (channelId) form.set("channelId", channelId);
  const res = await person.browser.fetch(`/api/v1/workspaces/${workspaceId}/files/files`, {
    method: "POST",
    body: form,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function uploadBoardVersion(
  person: Person,
  workspaceId: string,
  fileId: string,
  fileName: string,
  json: string,
  parentVersion?: number,
) {
  const form = new FormData();
  form.set("file", new File([json], fileName, { type: "application/json" }));
  form.set("note", "whiteboard");
  if (parentVersion !== undefined) form.set("parentVersion", String(parentVersion));
  const res = await person.browser.fetch(`/api/v1/workspaces/${workspaceId}/files/${fileId}/files`, {
    method: "POST",
    body: form,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function openBoardSocket(browser: Browser | null, workspaceId: string, fileId: string) {
  const cookie = browser ? [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ") : "";
  const url = `${server.url.replace(/^http/, "ws")}${WHITEBOARD_COLLAB_PATH}?workspaceId=${encodeURIComponent(workspaceId)}&fileId=${encodeURIComponent(fileId)}`;
  const ws = new WebSocket(url, {
    headers: { ...(cookie ? { cookie } : {}), origin: server.url },
  } as never);
  const inbox: Record<string, unknown>[] = [];
  const waiters: Array<() => void> = [];
  let closedCode: number | null = null;

  const notify = () => {
    while (waiters.length) waiters.shift()?.();
  };

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      try {
        inbox.push(JSON.parse(ev.data) as Record<string, unknown>);
      } catch {}
      notify();
    }
  });
  ws.addEventListener("close", (ev) => {
    closedCode = ev.code;
    notify();
  });

  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("close", () => resolve(false));
  });

  const waitFor = async (
    pred: (msgs: Record<string, unknown>[], code: number | null) => boolean,
    timeoutMs = 3000,
  ) => {
    const start = Date.now();
    while (!pred(inbox, closedCode)) {
      if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for whiteboard socket event");
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 25);
      });
    }
  };

  return { ws, opened, inbox, closedCode: () => closedCode, waitFor };
}

describe("whiteboard conditional versioning & live co-editing rooms", () => {
  test(
    "enforces conditional parentVersion on multipart uploadFileVersion with 409 conflict",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const v1Json = makeBoardJson([{ id: "r1", type: "rectangle", x: 0, y: 0, width: 50, height: 50 }]);
      const created = await uploadBoard(ana, workspaceId, "arch.excalidraw", v1Json);
      expect(created.status).toBe(200);
      const fileId = String(created.body.id);
      expect(created.body.version).toBe(1);

      const v2Json = makeBoardJson([{ id: "r2", type: "ellipse", x: 10, y: 10, width: 60, height: 60 }]);
      const savedV2 = await uploadBoardVersion(ana, workspaceId, fileId, "arch.excalidraw", v2Json, 1);
      expect(savedV2.status).toBe(200);
      expect(savedV2.body.version).toBe(2);

      const staleJson = makeBoardJson([{ id: "r3", type: "diamond", x: 20, y: 20, width: 40, height: 40 }]);
      const conflictRes = await uploadBoardVersion(
        beto,
        workspaceId,
        fileId,
        "arch.excalidraw",
        staleJson,
        1,
      );
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body.error as { code: string; params?: { currentVersion?: number } }).code).toBe(
        "file.version_conflict",
      );
      expect(
        (conflictRes.body.error as { params?: { currentVersion?: number } }).params?.currentVersion,
      ).toBe(2);

      const retryRes = await uploadBoardVersion(beto, workspaceId, fileId, "arch.excalidraw", staleJson, 2);
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.version).toBe(3);
    },
    SERVER_TEST_MS,
  );

  test(
    "authenticates live whiteboard co-editing, broadcasts scenes and saved version bumps, and enforces Drive ACLs",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const v1Json = makeBoardJson([]);
      const pubBoard = await uploadBoard(ana, workspaceId, "team.excalidraw", v1Json);
      const fileId = String(pubBoard.body.id);

      const unauth = openBoardSocket(null, workspaceId, fileId);
      expect(await unauth.opened).toBe(false);

      const privChan = await seedChannel(server, workspaceId, {
        name: "secret-boards",
        visibility: "private",
        members: [ana],
      });
      const privBoard = await uploadBoard(ana, workspaceId, "exec.excalidraw", v1Json, privChan);
      const denied = openBoardSocket(beto.browser, workspaceId, String(privBoard.body.id));
      expect(await denied.opened).toBe(false);

      const sockAna = openBoardSocket(ana.browser, workspaceId, fileId);
      const sockBeto = openBoardSocket(beto.browser, workspaceId, fileId);
      try {
        expect(await sockAna.opened).toBe(true);
        expect(await sockBeto.opened).toBe(true);

        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));

        const liveScene = makeBoardJson([
          { id: "live_rect", type: "rectangle", x: 12, y: 24, width: 100, height: 60 },
        ]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: liveScene }));
        await sockBeto.waitFor((msgs) =>
          msgs.some(
            (m) => m.type === "scene" && typeof m.scene === "string" && m.scene.includes("live_rect"),
          ),
        );

        const savedV2 = await uploadBoardVersion(ana, workspaceId, fileId, "team.excalidraw", liveScene, 1);
        expect(savedV2.status).toBe(200);
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "saved" && m.version === 2));

        const delRes = await ana.browser.fetch(`/api/v1/workspaces/${workspaceId}/files/${fileId}`, {
          method: "DELETE",
        });
        expect(delRes.status).toBe(204);
        await sockBeto.waitFor((_msgs, code) => code === 4403);
        expect(sockBeto.closedCode()).toBe(4403);
      } finally {
        sockAna.ws.close();
        sockBeto.ws.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P1 #3: reconciles disjoint concurrent drawings across 3 WS peers without clobbering and rejects invalid elements",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const carol = await memberOf(server, workspaceId, "Carol", email("carol"));
      const v1Json = makeBoardJson([]);
      const created = await uploadBoard(ana, workspaceId, "merge-board.excalidraw", v1Json);
      expect(created.status).toBe(200);
      const fileId = String(created.body.id);

      const sockAna = openBoardSocket(ana.browser, workspaceId, fileId);
      const sockBeto = openBoardSocket(beto.browser, workspaceId, fileId);
      let sockCarol: ReturnType<typeof openBoardSocket> | null = null;
      try {
        expect(await sockAna.opened).toBe(true);
        expect(await sockBeto.opened).toBe(true);
        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));

        const badScene = makeBoardJson([{ id: "evil", type: "iframe", x: 0, y: 0, width: 100, height: 100 }]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: badScene }));
        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "error" && m.code === "invalid_schema"));

        const anaScene = makeBoardJson([
          {
            id: "rect_ana",
            type: "rectangle",
            x: 10,
            y: 10,
            width: 80,
            height: 50,
            version: 1,
            versionNonce: 11,
          },
        ]);
        const betoScene = makeBoardJson([
          {
            id: "ellipse_beto",
            type: "ellipse",
            x: 180,
            y: 40,
            width: 90,
            height: 90,
            version: 1,
            versionNonce: 22,
          },
        ]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: anaScene }));
        sockBeto.ws.send(JSON.stringify({ type: "scene", scene: betoScene }));

        const hasBoth = (msgs: Record<string, unknown>[]) =>
          msgs.some(
            (m) =>
              m.type === "scene" &&
              typeof m.scene === "string" &&
              m.scene.includes("rect_ana") &&
              m.scene.includes("ellipse_beto"),
          );
        await sockAna.waitFor(hasBoth);
        await sockBeto.waitFor(hasBoth);

        sockCarol = openBoardSocket(carol.browser, workspaceId, fileId);
        expect(await sockCarol.opened).toBe(true);
        await sockCarol.waitFor((msgs) =>
          msgs.some(
            (m) =>
              m.type === "welcome" &&
              typeof m.scene === "string" &&
              m.scene.includes("rect_ana") &&
              m.scene.includes("ellipse_beto"),
          ),
        );
      } finally {
        sockAna.ws.close();
        sockBeto.ws.close();
        sockCarol?.ws.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P1 #4: immediately revokes passive WS recipients on ACL loss (zero stale TTL leak) and enforces rate limits",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const privChan = await seedChannel(server, workspaceId, {
        name: "revoked-boards",
        visibility: "private",
        members: [ana, beto],
      });
      const v1Json = makeBoardJson([]);
      const created = await uploadBoard(ana, workspaceId, "priv-live.excalidraw", v1Json, privChan);
      expect(created.status).toBe(200);
      const fileId = String(created.body.id);

      const sockAna = openBoardSocket(ana.browser, workspaceId, fileId);
      const sockBeto = openBoardSocket(beto.browser, workspaceId, fileId);
      try {
        expect(await sockAna.opened).toBe(true);
        expect(await sockBeto.opened).toBe(true);
        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));

        await server.deps.db
          .delete(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, privChan),
              eq(schema.channelMemberships.memberType, "person"),
              eq(schema.channelMemberships.memberId, beto.user.id),
            ),
          );

        const secretScene = makeBoardJson([
          { id: "top_secret_shape", type: "rectangle", x: 1, y: 2, width: 30, height: 30, version: 1 },
        ]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: secretScene }));
        await sockBeto.waitFor((_msgs, code) => code === 4403);
        expect(sockBeto.closedCode()).toBe(4403);
        expect(JSON.stringify(sockBeto.inbox)).not.toContain("top_secret_shape");

        const pingPayload = JSON.stringify({ type: "ping" });
        for (let i = 0; i < 65; i++) {
          sockAna.ws.send(pingPayload);
        }
        await sockAna.waitFor((msgs, code) => msgs.some((m) => m.code === "rate_limited") && code === 4429);
        expect(sockAna.closedCode()).toBe(4429);
      } finally {
        sockAna.ws.close();
        sockBeto.ws.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 3 P1 #1: persisting an older snapshot reconciles into live room state instead of erasing another peer's drawing",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const carol = await memberOf(server, workspaceId, "Carol", email("carol"));
      const v1Json = makeBoardJson([]);
      const created = await uploadBoard(ana, workspaceId, "save-preserves-peer.excalidraw", v1Json);
      expect(created.status).toBe(200);
      const fileId = String(created.body.id);

      const sockAna = openBoardSocket(ana.browser, workspaceId, fileId);
      const sockBeto = openBoardSocket(beto.browser, workspaceId, fileId);
      let sockCarol: ReturnType<typeof openBoardSocket> | null = null;
      try {
        expect(await sockAna.opened).toBe(true);
        expect(await sockBeto.opened).toBe(true);
        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));

        const anaOnlyScene = makeBoardJson([
          {
            id: "rect_ana",
            type: "rectangle",
            x: 10,
            y: 10,
            width: 60,
            height: 40,
            version: 1,
            versionNonce: 1,
          },
        ]);
        const betoOnlyScene = makeBoardJson([
          {
            id: "ellipse_beto",
            type: "ellipse",
            x: 140,
            y: 20,
            width: 70,
            height: 70,
            version: 1,
            versionNonce: 2,
          },
        ]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: anaOnlyScene }));
        sockBeto.ws.send(JSON.stringify({ type: "scene", scene: betoOnlyScene }));
        await sockAna.waitFor((msgs) =>
          msgs.some(
            (m) =>
              m.type === "scene" &&
              typeof m.scene === "string" &&
              m.scene.includes("rect_ana") &&
              m.scene.includes("ellipse_beto"),
          ),
        );

        const saved = await uploadBoardVersion(
          ana,
          workspaceId,
          fileId,
          "save-preserves-peer.excalidraw",
          anaOnlyScene,
          1,
        );
        expect(saved.status).toBe(200);

        await sockBeto.waitFor((msgs) =>
          msgs.some(
            (m) =>
              m.type === "saved" &&
              m.version === 2 &&
              typeof m.scene === "string" &&
              m.scene.includes("rect_ana") &&
              m.scene.includes("ellipse_beto") &&
              typeof m.persistedScene === "string" &&
              m.persistedScene.includes("rect_ana") &&
              !m.persistedScene.includes("ellipse_beto"),
          ),
        );

        sockCarol = openBoardSocket(carol.browser, workspaceId, fileId);
        expect(await sockCarol.opened).toBe(true);
        await sockCarol.waitFor((msgs) =>
          msgs.some(
            (m) =>
              m.type === "welcome" &&
              m.baseVersion === 2 &&
              typeof m.scene === "string" &&
              m.scene.includes("rect_ana") &&
              m.scene.includes("ellipse_beto"),
          ),
        );
      } finally {
        sockAna.ws.close();
        sockBeto.ws.close();
        sockCarol?.ws.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 3 P2 #3: room-only rate-limit violations still escalate to 4429 close on offending socket",
    async () => {
      const { workspaceId, ana } = await team();
      const created = await uploadBoard(ana, workspaceId, "room-rate-limit.excalidraw", makeBoardJson([]));
      expect(created.status).toBe(200);
      const fileId = String(created.body.id);

      const sockets = Array.from({ length: 6 }, () => openBoardSocket(ana.browser, workspaceId, fileId));
      try {
        for (const s of sockets) {
          expect(await s.opened).toBe(true);
          await s.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        }

        const pingPayload = JSON.stringify({ type: "ping" });
        for (let i = 0; i < 5; i++) {
          for (let n = 0; n < 48; n++) {
            sockets[i]?.ws.send(pingPayload);
          }
        }
        await Bun.sleep(100);

        const offender = sockets[5]!;
        for (let n = 0; n < 5; n++) {
          offender.ws.send(pingPayload);
        }
        await offender.waitFor((msgs, code) => msgs.some((m) => m.code === "rate_limited") && code === 4429);
        expect(offender.closedCode()).toBe(4429);
      } finally {
        for (const s of sockets) s.ws.close();
      }
    },
    SERVER_TEST_MS,
  );
});
