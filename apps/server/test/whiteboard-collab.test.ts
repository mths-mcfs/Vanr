// Server tests for conditional Drive file versioning (`parentVersion` 409 conflicts) and
// authenticated live Excalidraw whiteboard co-editing rooms (`/api/v1/wiki/whiteboard/collab`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RunningServer } from "../src/server";
import { WHITEBOARD_COLLAB_PATH } from "../src/whiteboard-collab";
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
      } catch {
        // ignore
      }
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

      // Ana saves v2 conditionally on parentVersion = 1 -> succeeds.
      const v2Json = makeBoardJson([{ id: "r2", type: "ellipse", x: 10, y: 10, width: 60, height: 60 }]);
      const savedV2 = await uploadBoardVersion(ana, workspaceId, fileId, "arch.excalidraw", v2Json, 1);
      expect(savedV2.status).toBe(200);
      expect(savedV2.body.version).toBe(2);

      // Beto tries to save stale parentVersion = 1 -> 409 file.version_conflict with currentVersion = 2!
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

      // Retrying with parentVersion = 2 succeeds cleanly (version 3).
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

      // Unauthenticated socket is rejected before opening.
      const unauth = openBoardSocket(null, workspaceId, fileId);
      expect(await unauth.opened).toBe(false);

      // Private channel whiteboard rejects non-member Beto on upgrade.
      const privChan = await seedChannel(server, workspaceId, {
        name: "secret-boards",
        visibility: "private",
        members: [ana],
      });
      const privBoard = await uploadBoard(ana, workspaceId, "exec.excalidraw", v1Json, privChan);
      const denied = openBoardSocket(beto.browser, workspaceId, String(privBoard.body.id));
      expect(await denied.opened).toBe(false);

      // Authorized co-editors Ana & Beto join the shared room.
      const sockAna = openBoardSocket(ana.browser, workspaceId, fileId);
      const sockBeto = openBoardSocket(beto.browser, workspaceId, fileId);
      try {
        expect(await sockAna.opened).toBe(true);
        expect(await sockBeto.opened).toBe(true);

        await sockAna.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "welcome"));

        // Ana broadcasts a live scene update -> Beto receives it immediately!
        const liveScene = makeBoardJson([
          { id: "live_rect", type: "rectangle", x: 12, y: 24, width: 100, height: 60 },
        ]);
        sockAna.ws.send(JSON.stringify({ type: "scene", scene: liveScene }));
        await sockBeto.waitFor((msgs) =>
          msgs.some(
            (m) => m.type === "scene" && typeof m.scene === "string" && m.scene.includes("live_rect"),
          ),
        );

        // Ana persists v2 via conditional multipart save -> Beto receives `{ type: "saved", version: 2 }`.
        const savedV2 = await uploadBoardVersion(ana, workspaceId, fileId, "team.excalidraw", liveScene, 1);
        expect(savedV2.status).toBe(200);
        await sockBeto.waitFor((msgs) => msgs.some((m) => m.type === "saved" && m.version === 2));

        // Trashing the file immediately disconnects live whiteboard sockets with 4403.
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
});
