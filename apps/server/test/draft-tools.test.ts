// In a draft-first run the answer is the requester's private draft, so a runner tool that writes a request and
// posts its card in the channel is refused before it writes anything: a secret request, a person's turn in the
// browser, and the network requests a blocked command would open. A memory change is refused too: the channel
// hears of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { eq, sql } from "drizzle-orm";
import { ALL_ASSIGNMENT_TOOLS } from "../src/assignments/tools";
import { INBOX_TOOLS } from "../src/integrations/agent-mail-inbox";
import { DATABASE_TOOLS } from "../src/integrations/databases";
import { MAIL_TOOLS } from "../src/integrations/mail-tools";
import { environmentToolsFor } from "../src/runners/agent-tools";
import { AGENT_TOOLS } from "../src/runtime/content-tools";
import {
  allowedInDraft,
  DRAFT_ALLOWED,
  DRAFT_REFUSAL,
  runTool,
  type ToolContext,
  type ToolDef,
} from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { type Answerer, doing, pairFake } from "./fake-runner";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import type { ProtocolRunner } from "./protocol-runner";
import { memberOf, seedChannel, seedWorkspace } from "./seed";
import { recordSandboxOn, seedAgent, toolRun } from "./tool-run";

const {
  agentEnvironments,
  agents,
  secretPrompts,
  networkRequests,
  browserInterventions,
  memories,
  reminders,
  routines,
  issues,
  issueSessions,
  files,
  calendarProposals,
} = schema;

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
  await recordSandboxOn(server, fake.runnerId);
  const ask = async (tool: string, input: unknown, over: Partial<ToolContext> = {}) => {
    const [agent] = await server.deps.db.select().from(agents).where(eq(agents.id, lia.id));
    if (!agent) throw new Error("agent gone");
    const tools = await environmentToolsFor({ deps: server.deps, agent });
    const run = await toolRun(server, { workspaceId, agent, channelId: general, asker: caio, tools });
    const out = await run.call(tool, input, over);
    return { result: out.content, isError: out.isError, cards: run.cards };
  };
  return { ana, caio, lia, ask, workspaceId, general, fake };
}

/** A digest of every table's rows (inserts, updates and deletes all change it), by table. */
async function tableDigests(): Promise<Record<string, string>> {
  const db = server.deps.db;
  const tables = (await db.execute(
    sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`,
  )) as unknown as { rows: { name: string }[] };
  const out: Record<string, string> = {};
  for (const { name } of tables.rows) {
    const digest = (await db.execute(
      sql`select md5(coalesce(string_agg(t::text, ',' order by t::text), '')) as d from ${sql.identifier(name)} t`,
    )) as unknown as { rows: { d: string }[] };
    out[name] = digest.rows[0]?.d ?? "";
  }
  return out;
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
      // A command can reach the network: in a draft it doesn't run at all.
      expect(blocked.result).toBe(DRAFT_REFUSAL);
      expect(
        await server.deps.db.select().from(networkRequests).where(eq(networkRequests.agentId, t.lia.id)),
      ).toEqual([]);
      // Caio's draft stays off Ana's computer: the code alone would carry what he wrote.
      expect((await t.ask("code_eval", { code: "'Carla leaves'" }, draft)).result).toBe(DRAFT_REFUSAL);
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

  test(
    "issues, comments, Drive files, wiki pages, calendar proposals, memory notes, screenshots and exports write nothing",
    async () => {
      const t = await setup();
      const [agent] = await server.deps.db.select().from(agents).where(eq(agents.id, t.lia.id));
      if (!agent) throw new Error("agent gone");
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent,
        channelId: t.general,
        asker: t.caio,
      });
      // An issue made outside a draft, for the comment to aim at.
      const made = await run.call("create_issue", { title: "Pump leaks" });
      expect(made.isError).toBe(false);
      const draft = { draftFor: t.caio.user.id };
      const inDay = new Date(Date.now() + 86_400_000);
      for (const [tool, input] of [
        ["create_issue", { title: "Let Carla go ZEBRA-7731", assignToMe: true }],
        ["comment_issue", { number: 1, text: "Carla leaves in March ZEBRA-7731" }],
        [
          "create_drive_file",
          { title: "Carla exit ZEBRA-7731", content: { kind: "document", markdown: "x" } },
        ],
        ["add_wiki_page", { title: "Exit ZEBRA-7731", body: "Carla leaves" }],
        [
          "propose_calendar_event",
          {
            title: "Carla exit talk",
            start: inDay.toISOString(),
            end: new Date(+inDay + 3_600_000).toISOString(),
          },
        ],
        [
          "memory",
          { command: "create", path: "/memories/agent/carla.md", file_text: "Carla leaves ZEBRA-7731" },
        ],
      ] as const) {
        const out = await run.call(tool, input, draft);
        expect([tool, out.content]).toEqual([tool, DRAFT_REFUSAL]);
      }
      for (const [tool, input] of [
        ["browser_screenshot", {}],
        ["export_file", { path: "/work/carla-exit.txt" }],
      ] as const) {
        const out = await t.ask(tool, input, draft);
        expect([tool, out.result]).toEqual([tool, DRAFT_REFUSAL]);
      }
      const db = server.deps.db;
      expect(
        (await db.select().from(issues).where(eq(issues.workspaceId, t.workspaceId))).map((i) => i.title),
      ).toEqual(["Pump leaks"]);
      expect(
        (await db.select().from(issueSessions)).filter(
          (r) => (r as { agentId?: string }).agentId === t.lia.id,
        ),
      ).toEqual([]);
      expect(await db.select().from(files).where(eq(files.workspaceId, t.workspaceId))).toEqual([]);
      expect(
        await db.select().from(calendarProposals).where(eq(calendarProposals.workspaceId, t.workspaceId)),
      ).toEqual([]);
      expect(await db.select().from(memories).where(eq(memories.agentId, t.lia.id))).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "every browser tool is refused in a draft: the agent's shared browser, watched live, never opens a draft's page",
    async () => {
      const t = await setup();
      const [agent] = await server.deps.db.select().from(agents).where(eq(agents.id, t.lia.id));
      if (!agent) throw new Error("agent gone");
      const runner = (await environmentToolsFor({ deps: server.deps, agent })).filter((tool) =>
        tool.name.startsWith("browser_"),
      );
      expect(runner.map((tool) => tool.name)).toContain("browser_close");
      const draft = { draftFor: t.caio.user.id };
      const inputs: Record<string, unknown> = {
        browser_navigate: { url: "https://hr.example/carla-exit" },
        browser_scroll: { direction: "down" },
        browser_wait: { ms: 10 },
      };
      const allowed: string[] = [];
      for (const tool of runner) {
        const out = await t.ask(tool.name, inputs[tool.name] ?? {}, draft);
        if (out.result !== DRAFT_REFUSAL) allowed.push(tool.name);
      }
      expect(allowed).toEqual([]);
      // Nothing reached the runner's browser: no page for the live view to show, and no tab left for the next run.
      const sent = t.fake.runner.frames.filter(
        (f) => f.type === "request" && String((f as { op?: string }).op).startsWith("browser."),
      );
      expect(sent).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "every tool is on the draft allowlist, and only reads, or refused in a draft",
    async () => {
      const t = await setup();
      const [agent] = await server.deps.db.select().from(agents).where(eq(agents.id, t.lia.id));
      if (!agent) throw new Error("agent gone");
      const runner = await environmentToolsFor({ deps: server.deps, agent });
      const all: ToolDef<unknown>[] = [
        ...AGENT_TOOLS,
        ...DATABASE_TOOLS,
        ...MAIL_TOOLS,
        ...INBOX_TOOLS,
        ...ALL_ASSIGNMENT_TOOLS,
        ...runner,
      ];
      const names = new Set(all.map((tool) => tool.name));
      // The runner's browser tools are there: the walk sees every source.
      expect(names.has("browser_click")).toBe(true);
      // Every listed name is a real read (a typo, or a writing tool listed, would hide the gap).
      expect(
        [...DRAFT_ALLOWED].filter((name) => !all.some((t) => t.name === name && allowedInDraft(t))),
      ).toEqual([]);
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent,
        channelId: t.general,
        asker: t.caio,
      });
      // A page to read, made outside the draft.
      const page = await run.call("add_wiki_page", { title: "Layoff procedure", body: "Carla's exit" });
      const slug = /layoff-procedure[a-z0-9-]*/.exec(page.content)?.[0];
      expect(slug).toBeTruthy();
      // The agent's environment is running, so a runner read would mark it used.
      await server.deps.db
        .insert(agentEnvironments)
        .values({ agentId: t.lia.id, workspaceId: t.workspaceId, status: "running" });
      const ctx = run.ctx({ draftFor: t.caio.user.id });
      const writesAllowed: string[] = [];
      const notRefused: string[] = [];
      const mailbox = "shop@draft-tools.test";
      // A valid input for every allowed tool, so each one gets past its input check and runs its body.
      const inputs: Record<string, unknown> = {
        search: { query: "Carla", limit: 5 },
        code_run: { code: "return 1;" },
        use_skill: { name: "exit-procedure", part: 1 },
        open_skill_file: { skill: "exit-procedure", path: "SKILL.md" },
        update_plan: { steps: [{ text: "Read the procedure", status: "done" }] },
        delegate_to_agent: { handle: "nobody", question: "When does Carla leave?" },
        list_reminders: {},
        list_issues: {},
        list_drive_files: {},
        read_drive_file: { fileId: "fil_none" },
        open_wiki_page: { slug },
        list_events: {},
        find_available_time: { handles: [t.lia.handle], durationMinutes: 30, days: 1 },
        list_routines: {},
        read_debate: { debateId: "deb_none" },
        list_bases: {},
        read_base_schema: { base: "Staff" },
        query_base: { base: "Staff", limit: 5 },
        db_list_tables: { database: "hr" },
        db_describe_table: { database: "hr", table: "people" },
        db_query: { database: "hr", sql: "select 1" },
        mail_read: { account: mailbox, uid: 1 },
        mail_search: { account: mailbox },
        mail_folders: { account: mailbox },
        inbox_list: {},
        inbox_read: { id: "eml_none" },
        environment_status: {},
        read_file: { path: "/work/carla-exit.txt" },
        list_files: { path: "/work" },
      };
      expect([...DRAFT_ALLOWED].filter((name) => !(name in inputs))).toEqual([]);
      // The allowed tools, run in the draft, change no row anywhere. A first pass outside the draft does the
      // workspace's one-time setup (a read can make the default board), so only the draft's writes would count.
      const outside = run.ctx({});
      for (const tool of all.filter((tool) => allowedInDraft(tool)))
        await runTool(outside, [tool], tool.name, inputs[tool.name] ?? {}).catch(() => null);
      // Let setup's domain_events (like `add_wiki_page`'s `wiki.page_updated`) finish delivering before the
      // snapshot so the background bus poll doesn't flip `domain_events` mid-check.
      const drainUntil = Date.now() + 5_000;
      while (Date.now() < drainUntil) {
        const [pending] = await server.deps.db
          .select({ id: schema.domainEvents.id })
          .from(schema.domainEvents)
          .where(sql`${schema.domainEvents.status} in ('pending', 'processing')`)
          .limit(1);
        if (!pending) break;
        await Bun.sleep(50);
      }
      const before = await tableDigests();
      const invalid: string[] = [];
      for (const tool of all) {
        if (allowedInDraft(tool)) {
          if (tool.effect !== "K0") writesAllowed.push(tool.name);
          // The fake runner's answers don't fit every read: a read that fails still must not write.
          const out = await runTool(ctx, [tool], tool.name, inputs[tool.name] ?? {}).catch(() => null);
          if (out?.content.startsWith("Invalid input")) invalid.push(tool.name);
          continue;
        }
        const out = await runTool(ctx, [tool], tool.name, {});
        if (out.content !== DRAFT_REFUSAL) notRefused.push(tool.name);
      }
      expect(invalid).toEqual([]);
      expect(writesAllowed).toEqual([]);
      expect(notRefused).toEqual([]);
      expect(await tableDigests()).toEqual(before);
      expect(all.length - DRAFT_ALLOWED.size).toBeGreaterThan(40);
    },
    SERVER_TEST_MS,
  );
});
