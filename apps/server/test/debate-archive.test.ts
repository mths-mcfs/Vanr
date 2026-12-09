// A debate turn that is at the model when its agent is archived: the turn isn't posted in the archived agent's name,
// and the agent leaves the round. Each debate call is scripted; everything else goes to the fake model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { eq } from "drizzle-orm";
import { textProvider } from "../src/debate-benchmark";
import { answerRound } from "../src/debates";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";
const position = (answer: string) =>
  `I say ${answer}.\n${JSON.stringify({ answer, confidence: 0.7, reason: "", evidence: [] })}`;

let server: RunningServer;
/** Runs inside Lia's first debate call, before the model answers. */
let duringLia: (() => Promise<void>) | null = null;
/** Runs inside Lia's synthesis call (she leads: the first agent). */
let duringLiaSynth: (() => Promise<void>) | null = null;
/** How many of Lia's next synthesis calls fail at the provider. */
let failLiaSynth = 0;
/** What every agent answers in its turn (by default, its own name). */
const everyoneSays: string | null = null;
beforeAll(async () => {
  const scripted = textProvider(async (req) => {
    const agent = (/^You are (\S+)/.exec(req.system)?.[1] ?? "?").replace(/[,.]$/, "");
    if (agent === "Lia" && failLiaSynth > 0 && /^Write the synthesis/.test(lastText(req))) {
      failLiaSynth--;
      throw new Error("provider timed out");
    }
    if (agent === "Lia" && duringLiaSynth && /^Write the synthesis/.test(lastText(req))) {
      const run = duringLiaSynth;
      duringLiaSynth = null;
      await run();
    }
    if (agent === "Lia" && duringLia) {
      const run = duringLia;
      duringLia = null;
      await run();
    }
    return position(everyoneSays ?? agent.toLowerCase());
  });
  const fake = fakeProvider();
  const debateCall = (req: ModelRequest) => /^(Round \d+ of|Write the synthesis)/.test(lastText(req));
  server = await startTestServer({
    modelProvider: { kind: "fake", stream: (req) => (debateCall(req) ? scripted : fake).stream(req) },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

describe("an archived agent in a debate", () => {
  test(
    "its turn isn't saved when the archive lands after the turn's own check, and it leaves the round",
    async () => {
      const ana = await signedIn(server, "Ana", "ana3@debate-archive.test");
      const { workspaceId } = await seedWorkspace(server, ana, "Queue");
      const lia = await seedAgent(server, workspaceId, ana, "lia", []);
      const id = newId("dbt");
      const who = { type: "agent" as const, id: lia.id };
      const [row] = await server.deps.db
        .insert(schema.debates)
        .values({
          id,
          workspaceId,
          title: "Queue",
          goal: "Decide",
          createdBy: { type: "person", id: ana.user.id },
          agentIds: [lia.id],
          round: 0,
          phase: "debating",
          pendingSpeakers: [who],
        })
        .returning();
      if (!row) throw new Error("no debate");
      await server.deps.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, lia.id));
      expect(await answerRound(server.deps, row, who, { kind: "turn", body: "My turn" })).toBe(null);
      const posts = await server.deps.db
        .select()
        .from(schema.debatePosts)
        .where(eq(schema.debatePosts.debateId, id));
      expect(posts).toEqual([]);
      const [after] = await server.deps.db.select().from(schema.debates).where(eq(schema.debates.id, id));
      expect(after?.pendingSpeakers).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

describe("who signs a debate's synthesis", () => {
  test(
    "a debate of people only still gets its synthesis post",
    async () => {
      const ana = await signedIn(server, "Ana", "ana-people@debate-archive.test");
      const { workspaceId, general } = await seedWorkspace(server, ana, "People");
      const lia = await seedAgent(server, workspaceId, ana, "lia", [general]);
      const res = await call(ana, "POST", `${ws(workspaceId)}/debates`, {
        title: "People",
        goal: "Decide",
        agentIds: [lia.id],
        rounds: 0,
        speakers: [{ type: "person", id: ana.user.id }],
      });
      expect(res.status).toBe(201);
      await server.deps.db
        .update(schema.debates)
        .set({ agentIds: [], leadAgentId: null })
        .where(eq(schema.debates.id, res.body.id));
      const said = await call(ana, "POST", `${ws(workspaceId)}/debates/${res.body.id}/posts`, {
        body: "I say yes",
        answer: "yes",
      });
      expect(said.status).toBeLessThan(300);
      for (let i = 0; i < 20; i++) {
        await server.deps.runtime.settle();
        await Bun.sleep(50);
      }
      const [row] = await server.deps.db
        .select()
        .from(schema.debates)
        .where(eq(schema.debates.id, res.body.id));
      const posts = await server.deps.db
        .select({ kind: schema.debatePosts.kind })
        .from(schema.debatePosts)
        .where(eq(schema.debatePosts.debateId, res.body.id));
      expect(row?.status).toBe("done");
      expect(posts.filter((p) => p.kind === "synthesis").length).toBe(1);
    },
    SERVER_TEST_MS,
  );
});

describe("the debates' metrics", () => {
  test(
    "give the mean cost only to whoever has view_usage",
    async () => {
      const ana = await signedIn(server, "Ana", "ana2@debate-archive.test");
      const { workspaceId } = await seedWorkspace(server, ana, "Metrics");
      const beto = await memberOf(server, workspaceId, "Beto", "beto@debate-archive.test");
      const cost = async (who: Person) =>
        (await call(who, "GET", `${ws(workspaceId)}/debates/metrics`)).body.meanCostUsd;
      expect(await cost(beto)).toBe(null);
      expect(await cost(ana)).toBe(0);
    },
    SERVER_TEST_MS,
  );
});
