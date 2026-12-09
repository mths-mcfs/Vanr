// The Principal Agent's control plane, wired on the real server: a run of it offers every coordinator tool once, each
// with an object schema every model API takes, keeps its core four loaded while the rest defer, and reads the
// control-plane section of its prompt (another agent reads neither). Driven through `/agents/principal/threads`, the
// owner creates a sector (the card asks every time and offers nothing to remember), drafts and dry-runs a process (the
// draft's card lands in the thread) and reads the sectors' status and activity.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { PRINCIPAL_CORE } from "../src/runtime/tool-loading";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "./harness";
import { type Person, principalIn, seedWorkspace } from "./seed";
import { seedAgent } from "./tool-run";

const { approvals, messages, processes, runEvents, runs, sectors } = schema;

/** Every coordinator tool, by suite: dropping a suite from `coordinatorTools` drops its names here. */
const COORDINATOR_TOOLS = [
  // status
  "list_sectors_status",
  "list_sector_processes",
  "trigger_sector_process",
  "inspect_knowledge_coverage",
  // sectors
  "create_sector",
  "update_sector",
  "pause_sector",
  "resume_sector",
  "list_sector_grants",
  "manage_sector_grant",
  "summarize_sector_activity",
  // processes
  "get_process",
  "create_process_draft",
  "update_process_draft",
  "simulate_process",
  "publish_process",
  "inspect_process_run",
  // knowledge
  "create_base",
  "add_base_column",
  "create_base_view",
  "promote_wiki_page",
  "list_knowledge_watchers",
  "create_knowledge_watcher",
  // decisions and the Desk
  "list_decisions",
  "get_decision",
  "list_desk_bridges",
  "configure_desk_bridge",
];

// The usual fake provider, keeping each request (a copy of the history: the runtime keeps changing it).
const requests: ModelRequest[] = [];
const fake = fakeProvider();
const recording: ModelProvider = {
  kind: "fake",
  stream(req) {
    requests.push({ ...req, messages: [...req.messages] });
    return fake.stream(req);
  },
};

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ modelProvider: recording });
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let people = 0;

/** Ana owns the workspace and talks to its Principal Agent; Lia is an ordinary agent in #general. */
async function team() {
  const ana = await signedIn(server, "Ana", `ana${++people}@principal-wiring.test`);
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const principal = await principalIn(server, workspaceId);
  const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general] });
  const ws = `/api/v1/workspaces/${workspaceId}`;
  let n = 0;
  /** Ana starts a thread with the Principal Agent; the thread's id. */
  const start = async (text: string, who: Person = ana) => {
    const res = await who.browser.json(`${ws}/agents/principal/threads`, "POST", {
      body: text,
      clientId: `wiring-${++n}`,
    });
    expect(res.status).toBe(201);
    return (await body(res)).id as string;
  };
  /** What a tool answered in the run the thread's first message started. */
  const resultOf = async (threadId: string, tool: string) => {
    const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, threadId));
    if (!run) throw new Error("no run");
    const events = await server.deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, run.id))
      .orderBy(asc(runEvents.seq));
    const call = events.find((e) => e.kind === "tool_call" && e.data.name === tool);
    const step = events.find((e) => e.kind === "tool_result" && e.data.toolUseId === call?.data.toolUseId);
    if (!step) throw new Error(`no result of ${tool}: ${JSON.stringify(events.map((e) => e.kind))}`);
    return { content: String(step.data.content ?? ""), isError: step.data.isError === true };
  };
  return { ana, workspaceId, general, principal, lia, ws, start, resultOf };
}

describe("the Principal Agent's control plane", () => {
  test(
    "every coordinator tool is offered once with an object schema, the core stays loaded, and only the Principal reads the control plane",
    async () => {
      const { ana, ws, general, principal, lia, start } = await team();
      requests.length = 0;
      await start("Which sectors do we have?");
      await settle(server);
      const said = await ana.browser.json(`${ws}/channels/${general}/messages`, "POST", {
        body: `@${lia.handle} hello`,
        clientId: "wiring-lia",
      });
      expect(said.status).toBe(201);
      await settle(server);

      const principals = requests.filter((r) =>
        r.system.startsWith(`You are ${principal.name} (@${principal.handle})`),
      );
      const lias = requests.filter((r) => r.system.startsWith(`You are ${lia.name} (@${lia.handle})`));
      expect(principals.length).toBeGreaterThan(0);
      expect(lias.length).toBeGreaterThan(0);

      const req = principals[0];
      if (!req) throw new Error("no request");
      const names = req.tools.map((t) => t.name);
      // Two tools with one name would make the API refuse the whole request.
      expect(new Set(names).size).toBe(names.length);
      for (const name of COORDINATOR_TOOLS) expect(names).toContain(name);
      for (const t of req.tools.filter((t) => !t.builtin)) {
        expect(t.inputSchema.type, t.name).toBe("object");
        for (const union of ["oneOf", "anyOf", "allOf"])
          expect(t.inputSchema, t.name).not.toHaveProperty(union);
      }
      // Its definitions are heavy enough to defer, but never the control plane's core.
      const loaded = req.tools.filter((t) => !t.deferLoading).map((t) => t.name);
      for (const name of PRINCIPAL_CORE) expect(loaded).toContain(name);
      expect(req.tools.find((t) => t.name === "create_sector")?.deferLoading).toBe(true);

      for (const r of principals) {
        expect(r.system).toContain("# Control plane");
        expect(r.system).toContain("Sectors own operational work.");
      }
      for (const r of lias) {
        expect(r.system).not.toContain("# Control plane");
        expect(r.tools.map((t) => t.name)).not.toContain("list_sectors_status");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "live: create a sector on an approval with nothing to remember, draft and dry-run a process, read the status",
    async () => {
      const { workspaceId, ana, ws, principal, start, resultOf } = await team();

      // 1. A sector: the card asks Ana, offers no "always allow", and the sector exists only once she approves.
      const created = await start('[[tool:create_sector {"name":"Billing","slug":"billing"}]]');
      let asked: typeof approvals.$inferSelect | undefined;
      await waitFor(async () => {
        [asked] = await server.deps.db
          .select()
          .from(approvals)
          .where(and(eq(approvals.agentId, principal.id), eq(approvals.tool, "create_sector")));
        return asked?.status === "pending";
      });
      if (!asked) throw new Error("no card");
      expect(asked.requesterUserId).toBe(ana.user.id);
      expect(asked.ruleKey).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(sectors)
          .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.slug, "billing"))),
      ).toEqual([]);
      const remembering = await ana.browser.json(`${ws}/approvals/${asked.id}/approve`, "POST", {
        payloadHash: asked.payloadHash,
        remember: true,
      });
      expect(remembering.status).toBeGreaterThanOrEqual(400);
      const approved = await ana.browser.json(`${ws}/approvals/${asked.id}/approve`, "POST", {
        payloadHash: asked.payloadHash,
      });
      expect((await body(approved)).status).toBe("approved");
      await settle(server);
      expect((await resultOf(created, "create_sector")).isError).toBe(false);
      const [billing] = await server.deps.db
        .select()
        .from(sectors)
        .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.slug, "billing")));
      expect(billing?.name).toBe("Billing");
      if (!billing) throw new Error("no sector");

      // 2. A process draft: saved unpublished, with its card in the thread that asked.
      const drafting = await start(
        '[[tool:create_process_draft {"sector":"billing","name":"Overdue invoices","request":"When an invoice is overdue, ask a person to approve a reminder to the customer"}]]',
      );
      await settle(server);
      const draft = await resultOf(drafting, "create_process_draft");
      expect(draft.isError, draft.content).toBe(false);
      const [row] = await server.deps.db
        .select()
        .from(processes)
        .where(and(eq(processes.sectorId, billing.id), eq(processes.name, "Overdue invoices")));
      expect(row?.version).toBeNull();
      expect(row?.draftSpec).not.toBeNull();
      const cards = await server.deps.db
        .select({ meta: messages.meta })
        .from(messages)
        .where(
          and(
            eq(messages.threadId, drafting),
            eq(messages.authorId, principal.id),
            isNotNull(sql`${messages.meta}->'processDraft'`),
          ),
        );
      expect(cards).toHaveLength(1);
      expect(cards[0]?.meta).toMatchObject({ processDraft: { processId: row?.id, sectorId: billing.id } });

      // 3. Its dry run writes nothing.
      const simulating = await start(
        '[[tool:simulate_process {"sector":"billing","process":"Overdue invoices","draft":true}]]',
      );
      await settle(server);
      const sim = await resultOf(simulating, "simulate_process");
      expect(sim.isError, sim.content).toBe(false);
      expect(sim.content).toContain('Dry run of "Overdue invoices" (the draft)');

      // 4. The status and the activity name the new sector.
      const status = await start("[[tool:list_sectors_status {}]] [[tool:summarize_sector_activity {}]]");
      await settle(server);
      const listed = await resultOf(status, "list_sectors_status");
      expect(listed.isError, listed.content).toBe(false);
      expect(listed.content).toContain('"Billing" (billing) · active');
      const summary = await resultOf(status, "summarize_sector_activity");
      expect(summary.isError, summary.content).toBe(false);
      expect(summary.content).toContain("Billing");
    },
    SERVER_TEST_MS,
  );
});
