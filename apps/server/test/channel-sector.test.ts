// A channel says which sector it belongs to, so a sector's page lists its exception channels by that link
// instead of guessing from their names.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, ws } from "./route-calls";
import { seedChannel } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

test(
  "the channel list says which sector owns each channel",
  async () => {
    const ana = await signedIn(server, "Ana", "ana@channel-sector.test");
    const made = await call(ana, "POST", "/api/v1/workspaces", { name: "Shop" });
    const workspaceId: string = made.body.workspace.id;
    const w = ws(workspaceId);
    const sector = await call(ana, "POST", `${w}/sectors`, { name: "Support" });
    expect(sector.status).toBe(201);
    const sectorId: string = sector.body.sector.id;
    // Named after another sector on purpose: the link is the column, not the name.
    const owned = await seedChannel(server, workspaceId, { name: "urgent-questions", members: [ana] });
    await server.deps.db.update(schema.channels).set({ sectorId }).where(eq(schema.channels.id, owned));
    const loose = await seedChannel(server, workspaceId, { name: "support-queue", members: [ana] });

    const listed = await call(ana, "GET", `${w}/channels`);
    expect(listed.status).toBe(200);
    const byId = new Map(
      (listed.body.channels as { id: string; sectorId: string | null }[]).map((each) => [each.id, each]),
    );
    expect(byId.get(owned)?.sectorId).toBe(sectorId);
    expect(byId.get(loose)?.sectorId).toBeNull();
  },
  SERVER_TEST_MS,
);
