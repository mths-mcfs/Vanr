// A sector's process steps on a workspace whose primary key is OpenAI's, through the real provider lookup and a
// local server in place of OpenAI's API: with no model on the step or the sector, an agent task, a Business CI check
// and a debate run on OpenAI's fast model (never a Claude name the key can't run), and two explicit OpenAI models
// never share a cached Business CI verdict.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createClient } from "@vanr/client";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { ProcessMotor } from "../src/processes/motor";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Person, seedWorkspace } from "./seed";

const { knowledgePages, processes, processRuns, processRunSteps, processVersions, sectors } = schema;

// biome-ignore lint/suspicious/noExplicitAny: the API's request body, checked by the assertions
const sent: { key: string | null; body: any }[] = [];
/** What the API answers next; with nothing scripted, a short text. */
let script: string[] = [];

const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
const says = (text: string) => [
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg", role: "assistant", content: [] },
  },
  {
    type: "response.content_part.added",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "" },
  },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text }] },
  },
  { type: "response.completed", response: { id: "resp", status: "completed", usage } },
];

let api: ReturnType<typeof Bun.serve>;
let server: RunningServer;
let motor: ProcessMotor;
let ana: Person;
let workspaceId: string;
let n = 0;
const serverKey = process.env.OPENAI_API_KEY;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = "sk-installation";
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      sent.push({ key: req.headers.get("authorization"), body: await req.json() });
      const events = says(script.shift() ?? "Ok.");
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  server = await startTestServer({
    realModels: true,
    env: { ANTHROPIC_API_KEY: "sk-ant-installation" },
    modelBaseUrls: { openai: api.url.origin },
  });
  const m = server.deps.processes;
  if (!m) throw new Error("no process motor");
  motor = m as ProcessMotor;
  ana = await signedIn(server, "Ana", "ana@process-openai.test");
  ({ workspaceId } = await seedWorkspace(server, ana, "Bakery"));
  const client = createClient({
    baseUrl: ana.browser.base,
    fetch: (url, init) => ana.browser.fetch(url, init),
  }).api;
  const credential = await client.createCredential({
    workspaceId,
    body: { label: "openai", provider: "openai", apiKey: "sk-workspace-openai" },
  });
  await client.updateSettings({ workspaceId, body: { primaryCredentialId: credential.id } });
}, SERVER_TEST_MS);
afterAll(async () => {
  if (serverKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = serverKey;
  api.stop(true);
  await server?.stop();
}, SERVER_TEST_MS);
beforeEach(() => {
  sent.length = 0;
  script = [];
});

const by = () => ({ type: "person" as const, id: ana.user.id });

async function sector() {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({ id, workspaceId, name: `Ops ${++n}`, slug: `ops-${n}` });
  return id;
}

async function policyIn(sectorId: string, body: string) {
  const id = newId("wiki");
  await server.deps.db.insert(knowledgePages).values({
    id,
    workspaceId,
    sectorId,
    slug: `policy-${++n}`,
    title: `Policy ${n}`,
    body,
    updatedBy: by(),
    docKind: "policy",
    docStatus: "official",
    officialVersion: 1,
  });
  return id;
}

/** Runs a one-step process of `sectorId` to its end. */
async function runStep(sectorId: string, step: Record<string, unknown>) {
  const { db } = server.deps;
  const processId = newId("proc");
  await db
    .insert(processes)
    .values({ id: processId, workspaceId, sectorId, name: `P${++n}`, status: "active", version: 1 });
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId,
    processId,
    n: 1,
    spec: {
      version: 1,
      name: `P${n}`,
      triggers: [{ kind: "manual" }],
      entry: "s",
      steps: [{ id: "s", title: "s", ...step }],
      edges: [],
    },
    specHash: "0",
    author: by(),
  });
  const launched = await motor.launch({
    workspaceId,
    processId,
    input: {},
    startedBy: by(),
    trigger: "manual",
  });
  if (!launched.ok) throw new Error(`launch: ${launched.reason}`);
  await motor.idle();
  const [run] = await db.select().from(processRuns).where(eq(processRuns.id, launched.run.id));
  const [stepRow] = await db.select().from(processRunSteps).where(eq(processRunSteps.runId, launched.run.id));
  return { run, step: stepRow };
}

const approved = (policy: string) =>
  JSON.stringify({ outcome: "approved", reason: "Fine", citations: [policy] });
const blocked = (policy: string) => JSON.stringify({ outcome: "blocked", reason: "No", citations: [policy] });

describe("no model on the step or the sector, on an OpenAI workspace", () => {
  test(
    "agent_task, business_ci and debate_check run on OpenAI's fast model and the workspace's key",
    async () => {
      const ops = await sector();
      const task = await runStep(ops, { kind: "agent_task", config: { instructions: "Say hi" } });
      expect(task.run?.status).toBe("succeeded");

      const policy = await policyIn(ops, "Refunds need a receipt.");
      script = [approved(policy)];
      const ci = await runStep(ops, {
        kind: "business_ci",
        config: { action: "Refund an order with its receipt", policyPageIds: [policy] },
      });
      expect(ci.run?.status).toBe("succeeded");
      expect(ci.step?.output).toMatchObject({ outcome: "approved" });

      const legal = await sector();
      const debate = await runStep(ops, {
        kind: "debate_check",
        config: { question: "May Ops refund without a receipt?", sectorIds: [ops, legal] },
      });
      expect(`${debate.run?.errorCode} ${debate.step?.error}`).not.toContain("unsupported_provider");
      expect(JSON.stringify(debate.step?.output ?? {})).not.toContain("unsupported_provider");

      // Every call reached OpenAI on the workspace's key, on its fast model: none was refused for a Claude name.
      expect(sent.length).toBeGreaterThanOrEqual(4);
      expect(sent.every((s) => s.body.model === "gpt-6-luna")).toBe(true);
      expect(sent.every((s) => s.key === "Bearer sk-workspace-openai")).toBe(true);
    },
    SERVER_TEST_MS,
  );
});

describe("explicit OpenAI models on the step", () => {
  test(
    "two models never share a cached Business CI verdict",
    async () => {
      const ops = await sector();
      const policy = await policyIn(ops, "Discounts above 10% need a manager.");
      const check = (model: string) =>
        runStep(ops, {
          kind: "business_ci",
          model: { model },
          config: { action: "Grant a 15% discount", policyPageIds: [policy] },
        });
      script = [approved(policy), blocked(policy)];
      expect((await check("gpt-6-luna")).run?.status).toBe("succeeded");
      expect((await check("gpt-6.1-terra")).run).toMatchObject({
        status: "failed",
        errorCode: "business_ci.blocked",
      });
      expect(sent.map((s) => s.body.model)).toEqual(["gpt-6-luna", "gpt-6.1-terra"]);
      // The same model again is the cached verdict: no third call.
      expect((await check("gpt-6-luna")).run?.status).toBe("succeeded");
      expect(sent).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );
});
