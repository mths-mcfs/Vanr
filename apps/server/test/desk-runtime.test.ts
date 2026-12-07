// The desk runtime wired to bridges, on PGlite: binding validation, the shared scenarios (desk-runtime-scenarios.ts)
// and the pure helpers. desk-runtime-postgres.test.ts runs the same scenarios on a real Postgres.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRICES } from "@vanr/engine/models/prices";
import { estimateUsd } from "@vanr/engine/usage";
import { eq } from "drizzle-orm";
import {
  bindDeskRuntime,
  DESK_CACHE_WRITE_FACTOR,
  deskStepEstimateUsd,
  freeSlots,
  resetDeskRuntimeForTest,
} from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { deskWorld, registerDeskScenarios } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, startTestServer } from "./harness";
import { call } from "./route-calls";

/** The bodies sent to the provider, in order. */
const sent: string[] = [];
const okFetch: typeof fetch = Object.assign(
  async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

let server: RunningServer;
let model: ScriptedDesk;

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);
afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

registerDeskScenarios(() => ({ server, model, sent }));

describe("bridge binding validation", () => {
  test(
    "sector, intake process, persona and desk config are checked against the workspace, and each change bumps the version",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      const other = await deskWorld(server, model);
      const bad = async (body: Record<string, unknown>, field: string) => {
        const res = await world.patch(body);
        expect([res.status, res.body.error?.params?.field ?? field]).toEqual([400, field]);
      };
      await bad({ sectorId: other.sectorId }, "sectorId");
      const archived = await seedDeskSector(server, world.workspaceId, { name: "Old" });
      await server.deps.db
        .update(schema.sectors)
        .set({ archivedAt: new Date() })
        .where(eq(schema.sectors.id, archived));
      await bad({ sectorId: archived }, "sectorId");
      await bad({ intakeProcessId: other.intakeId }, "intakeProcessId");
      // A process of another sector of the same workspace is refused too.
      const second = await seedDeskSector(server, world.workspaceId, { name: "Support" });
      await bad({ sectorId: second }, "intakeProcessId");
      await bad({ outboundPersona: { name: "Ana\0" } }, "outboundPersona");
      await bad({ outboundPersona: { name: "" } }, "outboundPersona");
      await bad({ deskConfig: { debounceMs: 60_001 } }, "deskConfig");
      await bad({ deskConfig: { tools: ["base_query"] } }, "deskConfig");
      await bad({ deskConfig: { tools: ["handoff_human", "handoff_human"] } }, "deskConfig");
      await bad({ deskConfig: { calendarAvailability: { calendarIds: [newId("ocal")] } } }, "deskConfig");

      const before = (await world.bridgeRow())?.version ?? 0;
      const ok = await world.patch({
        outboundPersona: { name: "  Lia  ", signature: "Lia, Acme", tone: "warm" },
        deskConfig: { debounceMs: 250, tools: ["save_lead_field"] },
      });
      expect(ok.status).toBe(200);
      expect(ok.body.bridge).toMatchObject({
        sectorId: world.sectorId,
        intakeProcessId: world.intakeId,
        outboundPersona: { name: "Lia", signature: "Lia, Acme", tone: "warm" },
        deskConfig: { debounceMs: 250, tools: ["save_lead_field"] },
        version: before + 1,
      });
      // Unbinding lets go of the intake process; an intake process needs a sector.
      const unbound = await world.patch({ sectorId: null });
      expect([unbound.status, unbound.body.bridge.sectorId, unbound.body.bridge.intakeProcessId]).toEqual([
        200,
        null,
        null,
      ]);
      await bad({ intakeProcessId: world.intakeId }, "intakeProcessId");
      const rebound = await world.patch({ sectorId: world.sectorId, intakeProcessId: world.intakeId });
      expect([rebound.status, rebound.body.bridge.version]).toEqual([200, before + 3]);

      // The create route checks the same way.
      const created = await call(world.admin, "POST", `${world.w}/desk/bridges`, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "Another",
        baseUrl: "https://uaz.example",
        apiToken: "uaz-tok-create-0001",
        sectorId: other.sectorId,
      });
      expect([created.status, created.body.error?.params?.field]).toEqual([400, "sectorId"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a persona's name and signature go on the auto-reply",
    async () => {
      const world = await deskWorld(server, model);
      await world.patch({ outboundPersona: { name: "Lia", signature: "-- Lia, Acme" } });
      await world.post("[[reply:Hello!]]");
      await server.deps.runtime.settle();
      const [reply] = await world.outbound();
      expect([reply?.senderName, reply?.body, reply?.senderType]).toEqual([
        "Lia",
        "Hello!\n\n-- Lia, Acme",
        "agent",
      ]);
      expect(reply?.deliveryPayloadJson).toMatchObject({ isAutoReply: true });
    },
    SERVER_TEST_MS,
  );
});

describe("pure helpers", () => {
  test("a desk step reserves 1 h cache writes at twice the 5 min estimate", () => {
    const at = new Date("2026-12-07T12:00:00Z");
    const req = { model: "claude-haiku-5-5", promptBytes: 10_000, maxTokens: 1000, at };
    expect(DESK_CACHE_WRITE_FACTOR).toBe(2);
    expect(deskStepEstimateUsd(req)).toBeCloseTo(estimateUsd(PRICES, { ...req, promptBytes: 20_000 }), 12);
    // Never below the true 1 h price of the prompt (2x the input) plus the output.
    const price = PRICES.at("claude-haiku-5-5", at);
    if (!price) throw new Error("no price");
    const floor = (10_000 * price.cacheWrite1h + 1000 * price.output) / 1_000_000;
    expect(deskStepEstimateUsd(req)).toBeGreaterThan(floor);
  });

  test("free slots take the busy intervals out and drop gaps shorter than the duration", () => {
    const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 10, h, m));
    const slots = freeSlots(
      [
        { start: at(9), end: at(10) },
        { start: at(9, 30), end: at(11) },
        { start: at(11, 10), end: at(12) },
      ],
      at(8),
      at(13),
      30 * 60_000,
    );
    expect(slots).toEqual([
      { start: at(8).toISOString(), end: at(9).toISOString() },
      { start: at(12).toISOString(), end: at(13).toISOString() },
    ]);
  });
});
