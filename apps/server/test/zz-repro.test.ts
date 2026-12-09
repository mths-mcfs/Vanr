import { afterAll, beforeAll, expect, test } from "bun:test";
import type { MessageMeta } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { openDm } from "../src/channels";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, principalAgent, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

test("repro", async () => {
  const ana = await signedIn(server, "Ana", "ana@repro.test");
  const { workspaceId, general } = await seedWorkspace(server, ana, "Repro");
  const agent = await principalAgent(ana, workspaceId, { channelIds: [general] });
  const base = `${ws(workspaceId)}/routines`;
  const settle = () => server.deps.runtime.settle();
  const created = await call(ana, "POST", base, {
    name: "Paper count",
    agentId: agent.id,
    prompt: "Count the paper left.",
    triggers: [{ kind: "webhook" }],
    target: { kind: "dm" },
    policy: { missed: "once", missedWindowMin: 60, overlap: "skip", maxCostUsd: 2, maxSteps: 12, maxMinutes: 30, retries: 0, pauseAfterFailures: 3, alert: "dm", review: false },
  });
  const id = created.body.id;
  const draft = async (prompt: string) => {
    const d = await call(ana, "PUT", `${base}/${id}/draft`, { prompt });
    console.log("DRAFT", d.status, d.body.draft?.revision);
    return d.body.draft?.revision as string;
  };
  const issue = JSON.stringify({ title: "Paper is low." });
  const rev1 = await draft(`Tell the team. [[tool:create_issue ${issue}]]`);
  const t = await call(ana, "POST", `${base}/${id}/test`, { draft: true });
  console.log("TEST", t.status);
  await settle();
  console.log("PUB1", (await call(ana, "POST", `${base}/${id}/publish?revision=${rev1}`)).status);
  const rev2 = await draft("Count it. [[fail]]");
  console.log("PUB2", (await call(ana, "POST", `${base}/${id}/publish?revision=${rev2}`)).status);
  const r = await call(ana, "POST", `${base}/${id}/run`, {});
  console.log("RUN", r.status);
  await settle();
  const runs = await call(ana, "GET", `${base}/${id}/runs`);
  console.log("RUNS", JSON.stringify(runs.body.runs.map((x: { status: string; trigger: string; summary: string }) => [x.trigger, x.status, x.summary])));
  const dm = await openDm(server.deps.db, { workspaceId, userId: ana.user.id, other: { type: "agent", id: agent.id } });
  const msgs = await server.deps.db.select().from(schema.messages).where(eq(schema.messages.channelId, dm));
  console.log("DM", JSON.stringify(msgs.map((m) => [m.authorKind, m.body.slice(0, 80), (m.meta as MessageMeta).bodyTemplate])));
  const opened = await call(ana, "POST", `${ws(workspaceId)}/dms`, { agentId: agent.id });
  console.log("OPEN", opened.status, JSON.stringify(opened.body).slice(0, 300));
  const list = await call(ana, "GET", `${ws(workspaceId)}/dms`);
  console.log("DMS", list.status, JSON.stringify(list.body).slice(0, 400));
  const chId = opened.body.dm?.id ?? opened.body.id ?? dm;
  const ms = await call(ana, "GET", `${ws(workspaceId)}/channels/${chId}/messages`);
  console.log("MSGS", ms.status, JSON.stringify(ms.body).slice(0, 1500));
  expect(true).toBe(true);
}, SERVER_TEST_MS);
