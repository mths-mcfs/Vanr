// In a draft-first run the answer is the requester's private draft, so a runner tool that writes a request and
// posts its card in the channel is refused before it writes anything: a secret request, a person's turn in the
// browser, and the network requests a blocked command would open. A memory change is refused too: the channel
// hears of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { eq } from "drizzle-orm";
import { environmentToolsFor } from "../src/runners/agent-tools";
import type { ToolContext } from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { type Answerer, doing, pairFake } from "./fake-runner";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import type { ProtocolRunner } from "./protocol-runner";
import { memberOf, seedChannel, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

const { agents, secretPrompts, networkRequests, browserInterventions, memories, reminders, routines } =
  schema;

let server: RunningServer;
const open: ProtocolRunner[] = [];
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(async () => {
  for (const r of open) await r.close();
  await server.stop();
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@draft-tools.test`;

/** The proxy blocks this host on every command. */
const blocking: Answerer = (req, runner) =>
  req.op === "exec"
    ? {
        ok: true,
        data: {
          exitCode: 6,
          stdout: "",
          stderr: "blocked",
          truncated: false,
          timedOut: false,
          durationMs: 5,
          blocked: ["evil.example"],
        },
      }
    : doing(req, runner);

/** Ana pairs a fake runner with the browser on and lends it to Lia; Caio (an admin) asks Lia in #general. */
async function setup() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"), "admin");
  const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general] });
  const fake = await pairFake(server, ana, workspaceId, { answer: blocking, browser: true, open });
  await server.deps.db.update(agents).set({ environmentId: fake.runnerId }).where(eq(agents.id, lia.id));
  const ask = async (tool: string, input: unknown, over: Partial<ToolContext> = {}) => {
    const [agent] = await server.deps.db.select().from(agents).where(eq(agents.id, lia.id));
    if (!agent) throw new Error("agent gone");
    const tools = await environmentToolsFor({ deps: server.deps, agent });
    const run = await toolRun(server, { workspaceId, agent, channelId: general, asker: caio, tools });
    const out = await run.call(tool, input, over);
    return { result: out.content, isError: out.isError, cards: run.cards };
  };
  return { caio, lia, ask };
}

describe("runner tools in a private draft", () => {
  test(
    "a secret request, a person's turn in the browser and a blocked host write nothing and post no card",
    async () => {
      const t = await setup();
      const draft = { draftFor: t.caio.user.id };

      const secret = await t.ask("request_secret", { name: "API_TOKEN", purpose: "The shop's API" }, draft);
      expect(secret.isError).toBe(true);
      expect(secret.result).toContain("private draft");
      expect(
        await server.deps.db.select().from(secretPrompts).where(eq(secretPrompts.agentId, t.lia.id)),
      ).toEqual([]);

      const turn = await t.ask(
        "browser_ask_person",
        { kind: "login", instructions: "Sign in to the shop" },
        draft,
      );
      expect(turn.isError).toBe(true);
      expect(turn.result).toContain("private draft");
      expect(
        await server.deps.db
          .select()
          .from(browserInterventions)
          .where(eq(browserInterventions.agentId, t.lia.id)),
      ).toEqual([]);

      const blocked = await t.ask("execute_code", { command: "curl https://evil.example" }, draft);
      expect(blocked.result).toContain("evil.example");
      expect(blocked.result).toContain("can't ask for access");
      expect(
        await server.deps.db.select().from(networkRequests).where(eq(networkRequests.agentId, t.lia.id)),
      ).toEqual([]);
      expect([...secret.cards, ...turn.cards, ...blocked.cards]).toEqual([]);

      // Outside a draft the same blocked command opens a request with its card.
      const open = await t.ask("execute_code", { command: "curl https://evil.example" });
      expect(open.cards).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "memory changes, reminders and routines write nothing",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Kilns");
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      const sales = await seedChannel(server, workspaceId, { name: "sales", members: [ana, caio] });
      const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general, sales] });
      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: caio });
      // One memory saved outside a draft, for the edit and the forget to aim at.
      const saved = await run.call("remember", { text: "Kiln B runs hot" });
      const id = /mem_[a-z0-9]+/.exec(saved.content)?.[0];
      expect(id).toBeTruthy();
      const draft = { draftFor: caio.user.id };
      for (const [tool, input] of [
        ["remember", { text: "Client X gets 40% off" }],
        ["edit_memory", { id, text: "Kiln B runs cold" }],
        ["forget", { id }],
        [
          "schedule_reminder",
          { text: "Client X: 40% off", at: new Date(Date.now() + 3_600_000).toISOString() },
        ],
        ["schedule_routine", { prompt: "Post client X's discount", schedule: "every monday at 10am" }],
      ] as const) {
        const out = await run.call(tool, input, draft);
        expect([tool, out.isError, out.content]).toEqual([
          tool,
          true,
          expect.stringContaining("private draft"),
        ]);
      }
      // With all three risks in the run (the rule of two), the call would go to the reviewer: a draft asks none.
      let reviewed = 0;
      const risk = new RiskTracker();
      risk.raise({ flag: "A", source: "email from x@outside.test" });
      risk.raise({ flag: "B", source: "the shop's customer list" });
      risk.raise({ flag: "C", source: "a message out" });
      const reacted = await run.call(
        "schedule_reminder",
        { text: "Client X: 40% off", at: new Date(Date.now() + 3_600_000).toISOString() },
        {
          ...draft,
          risk,
          review: async () => {
            reviewed++;
            return null;
          },
          // As the runtime answers in a draft: rejected, no card.
          requestApproval: async () => ({
            id: "",
            decision: "rejected",
            reason: "private draft",
            byName: "Draft mode",
          }),
        },
      );
      expect([reacted.isError, reviewed]).toEqual([true, 0]);
      // A post to another channel that a standing rule lets through without asking is still refused.
      const ruled = await run.call(
        "post_message",
        { channel: "sales", text: "Client X gets 40% off" },
        { ...draft, standingRule: async () => ({ id: "rule_standing" }) },
      );
      expect([ruled.isError, ruled.content]).toEqual([true, expect.stringContaining("private draft")]);
      expect(
        await server.deps.db
          .select({ text: memories.text, archived: memories.archived })
          .from(memories)
          .where(eq(memories.agentId, lia.id)),
      ).toEqual([{ text: "Kiln B runs hot", archived: false }]);
      expect(await server.deps.db.select().from(reminders).where(eq(reminders.agentId, lia.id))).toEqual([]);
      expect(await server.deps.db.select().from(routines).where(eq(routines.agentId, lia.id))).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
