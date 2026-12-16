// AI on issues: a spec from the conversation, the evidence and the check of a criterion by a checker that only
// sees the evidence (the screenshot goes as an image), and triage with a suggestion and its reason. What the
// model answers is checked here: JSON out of shape is an error, a value off the list drops out.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Issue, IssueActivity, IssueSpec } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { channelInWorkspace } from "../src/channels";
import { createFile } from "../src/drive";
import { cleanTriage } from "../src/issue-ai";
import { postMessage } from "../src/messages";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@issue-ai.test`;
/** A real 1x1 PNG (the server detects the type by the first bytes). */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const call = async (who: Person, workspaceId: string, method: string, path: string, data?: unknown) => {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: await body(res) };
};
const ok = async <T>(p: ReturnType<typeof call>, status = 200): Promise<T> => {
  const res = await p;
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
};
const failed = async (p: ReturnType<typeof call>) => {
  const res = await p;
  return { status: res.status, code: res.json?.error?.code as string | undefined };
};

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const agent = async (handle: string, extra: Partial<typeof schema.agents.$inferInsert> = {}) => {
    const id = newId("agt");
    await swapPrincipal(server.deps.db, {
      id,
      workspaceId,
      name: handle,
      handle,
      role: "support",
      instructions: "",
      model: "claude-haiku-5-5",
      ownerUserId: ana.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
      ...extra,
    });
    return id;
  };
  const lia = await agent(`lia${n}`);
  const say = async (who: Person, channelId: string, text: string, threadId?: string) => {
    const channel = await channelInWorkspace(server.deps.db, workspaceId, channelId);
    if (!channel) throw new Error("no channel");
    // Straight into the channel, without routing: no agent is called by these messages.
    const { message } = await postMessage(server.deps, {
      workspaceId,
      channel,
      author: { type: "person", id: who.user.id },
      body: text,
      clientId: newId("c"),
      threadId,
    });
    return message;
  };
  const api = (who: Person) => ({
    spec: (data: unknown) => call(who, workspaceId, "POST", "/issues/spec", data),
    create: (data: unknown) => ok<Issue>(call(who, workspaceId, "POST", "/issues", data), 201),
    update: (id: string, data: unknown) => call(who, workspaceId, "PATCH", `/issues/${id}`, data),
    get: (number: number) => ok<Issue>(call(who, workspaceId, "GET", `/issues/seq/${number}`)),
    evidence: (id: string, criterionId: string, evidence: unknown) =>
      call(who, workspaceId, "PUT", `/issues/${id}/criteria/${criterionId}/evidence`, { evidence }),
    check: (id: string, agentId: string) =>
      ok<Issue>(call(who, workspaceId, "POST", `/issues/${id}/criteria/check`, { agentId })),
    criteria: (id: string, criteria: unknown) =>
      ok<Issue>(call(who, workspaceId, "PUT", `/issues/${id}/criteria`, { criteria })),
    triage: (id: string, agentId: string) =>
      call(who, workspaceId, "POST", `/issues/${id}/triage`, { agentId }),
    activity: async (id: string) =>
      (await ok<{ activity: IssueActivity[] }>(call(who, workspaceId, "GET", `/issues/${id}/activity`)))
        .activity,
  });
  const image = (who: Person, title: string, channelId: string | null = null) =>
    createFile(server.deps, {
      workspaceId,
      title,
      author: { type: "person", id: who.user.id },
      channelId,
      file: { fileName: `${title}.png`, contentType: "image/png", bytes: PNG },
    }).then((r) => r.row.id);
  return { workspaceId, general, ana, beto, lia, agent, say, api, image };
}

describe("a spec from the conversation", () => {
  test(
    "a long thread keeps its subject and its newest replies",
    async () => {
      const { general, ana, beto, lia, say, api } = await team();
      const root = await say(beto, general, "Quarterly stock count");
      for (let i = 1; i <= 65; i++) await say(ana, general, `Note ${i}`, root.id);
      await say(beto, general, "Last one:\n- counts every shelf", root.id);
      const { spec } = await ok<{ spec: IssueSpec }>(
        api(beto).spec({ agentId: lia, channelId: general, threadId: root.id }),
      );
      expect(spec.title).toBe("Quarterly stock count");
      expect(spec.criteria).toEqual(["counts every shelf"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "long replies don't push the thread's subject out of the draft",
    async () => {
      const { general, ana, beto, lia, say, api } = await team();
      const root = await say(beto, general, "Quarterly stock count");
      for (let i = 1; i <= 15; i++) await say(ana, general, `Note ${i} ${"x".repeat(1900)}`, root.id);
      await say(beto, general, "Last one:\n- counts every shelf", root.id);
      const { spec } = await ok<{ spec: IssueSpec }>(
        api(beto).spec({ agentId: lia, channelId: general, threadId: root.id }),
      );
      expect([spec.title, spec.criteria]).toEqual(["Quarterly stock count", ["counts every shelf"]]);
    },
    SERVER_TEST_MS,
  );

  test(
    "retracted replies take no place in the limit",
    async () => {
      const { general, ana, beto, lia, say, api } = await team();
      const root = await say(beto, general, "Shelf labels");
      await say(beto, general, "Kept:\n- every label has a price", root.id);
      const gone: string[] = [];
      for (let i = 1; i <= 65; i++) gone.push((await say(ana, general, `Typo ${i}`, root.id)).id);
      await server.deps.db
        .update(schema.messages)
        .set({ meta: { retracted: { actorUserId: ana.user.id, at: new Date().toISOString() } } })
        .where(inArray(schema.messages.id, gone));
      const { spec } = await ok<{ spec: IssueSpec }>(
        api(beto).spec({ agentId: lia, channelId: general, threadId: root.id }),
      );
      expect(spec.criteria).toEqual(["every label has a price"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a thread becomes a title, a description, criteria and sub-issues; the person creates with the draft",
    async () => {
      const { workspaceId, general, ana, beto, lia, say, api } = await team();
      const root = await say(
        beto,
        general,
        "Monthly sales report\n- shows the total per branch\n- exports CSV",
      );
      await say(
        ana,
        general,
        "It splits:\n* Collect the ERP data\n- pulls the month's invoices\n* Build the screen",
        root.id,
      );
      const { spec } = await ok<{ spec: IssueSpec }>(
        api(beto).spec({ agentId: lia, channelId: general, threadId: root.id }),
      );
      expect(spec).toEqual({
        title: "Monthly sales report",
        description: "From the conversation: Monthly sales report",
        criteria: ["shows the total per branch", "exports CSV"],
        subIssues: [
          { title: "Collect the ERP data", criteria: ["pulls the month's invoices"] },
          { title: "Build the screen", criteria: [] },
        ],
      });
      // The call goes into the ledger as "issue", paid by the chosen agent.
      const usage = await server.deps.db
        .select()
        .from(schema.usageLines)
        .where(eq(schema.usageLines.workspaceId, workspaceId));
      expect(usage.map((u) => [u.source, u.agentId])).toEqual([["issue", lia]]);
      // The screen creates the issue and its sub-issues with the reviewed draft (the usual routes).
      const parent = await api(beto).create({
        title: spec.title,
        description: spec.description,
        criteria: spec.criteria,
      });
      for (const sub of spec.subIssues)
        await api(beto).create({ title: sub.title, criteria: sub.criteria, parentId: parent.id });
      expect((await api(beto).get(parent.number)).subIssues.map((c) => c.title)).toEqual([
        "Collect the ERP data",
        "Build the screen",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "with no thread: the channel's last messages up to the one picked; limits on what the model answers",
    async () => {
      const { general, beto, lia, say, api } = await team();
      const first = await say(
        beto,
        general,
        `Migrate the sign-up\n${Array.from({ length: 25 }, (_, i) => `- item ${i + 1}`).join("\n")}`,
      );
      await say(beto, general, "- this one after it stays out");
      const { spec } = await ok<{ spec: IssueSpec }>(
        api(beto).spec({ agentId: lia, channelId: general, messageId: first.id }),
      );
      expect(spec.title).toBe("Migrate the sign-up");
      expect(spec.criteria).toHaveLength(20);
      expect(spec.criteria).not.toContain("this one after it stays out");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a channel the person doesn't read, an agent they can't talk to, a retracted message and an answer that fails",
    async () => {
      const { workspaceId, general, ana, beto, lia, say, api } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: `board${n}`,
        visibility: "private",
        members: [ana],
      });
      await say(ana, secret, "Layoffs plan");
      expect((await failed(api(beto).spec({ agentId: lia, channelId: secret }))).status).toBe(404);
      // Lia kept to Ana: Beto doesn't talk to her.
      const audience = (visibilityMode: "owner" | "everyone") =>
        server.deps.db.update(schema.agents).set({ visibilityMode }).where(eq(schema.agents.id, lia));
      await audience("owner");
      await say(beto, general, "Buy coffee");
      expect((await failed(api(beto).spec({ agentId: lia, channelId: general }))).status).toBe(403);
      await audience("everyone");
      // A retracted message keeps its row, but its text doesn't reach the model.
      const gone = await say(beto, general, "The salary of each one");
      await server.deps.db
        .update(schema.messages)
        .set({ meta: { retracted: { actorUserId: beto.user.id, at: new Date().toISOString() } } })
        .where(eq(schema.messages.id, gone.id));
      const { spec } = await ok<{ spec: IssueSpec }>(api(beto).spec({ agentId: lia, channelId: general }));
      expect(JSON.stringify(spec)).not.toContain("salary");
      await say(beto, general, "[[fail]]");
      expect(await failed(api(beto).spec({ agentId: lia, channelId: general }))).toEqual({
        status: 502,
        code: "issue.ai_failed",
      });
      const empty = await seedChannel(server, workspaceId, { name: `empty${n}`, members: [ana] });
      expect((await failed(api(ana).spec({ agentId: lia, channelId: empty }))).code).toBe("issue.spec_empty");
    },
    SERVER_TEST_MS,
  );
});

describe("the evidence and the check of a criterion", () => {
  test(
    "attack: with no evidence at all, an archived agent still can't sign the check",
    async () => {
      const { workspaceId, beto, agent, api } = await team();
      const gone = await agent(`gone${n}`, { archivedAt: new Date() });
      const issue = await api(beto).create({ title: "Bare", criteria: ["No evidence"] });
      const refused = await call(beto, workspaceId, "POST", `/issues/${issue.id}/criteria/check`, {
        agentId: gone,
      });
      expect(refused.status).toBe(404);
      expect((await api(beto).get(issue.number)).criteria[0]?.check).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "the checker sees only the evidence; with none it fails without the model; the screenshot arrives as an image",
    async () => {
      const { ana, beto, lia, api, image } = await team();
      const issue = await api(beto).create({
        title: "Export",
        criteria: ["Exports CSV", "Has a test", "New screen", "No evidence"],
      });
      const [csv, tested, screen, none] = issue.criteria.map((c) => c.id) as [string, string, string, string];
      await ok(api(beto).evidence(issue.id, csv, [{ kind: "link", text: "https://example.com/pr/7" }]));
      await ok(
        api(beto).evidence(issue.id, tested, [
          { kind: "test", text: "export.test.ts: 0 pass, 3 fail [[reject]]" },
        ]),
      );
      const shot = await image(ana, "screen");
      await ok(
        api(beto).evidence(issue.id, screen, [
          { kind: "image", text: "the screen with the button", fileId: shot },
        ]),
      );
      const checked = await api(beto).check(issue.id, lia);
      const byId = new Map(checked.criteria.map((c) => [c.id, c]));
      expect(byId.get(csv)).toMatchObject({ done: true, check: { passes: true, agentId: lia } });
      expect(byId.get(tested)).toMatchObject({ done: false, check: { passes: false } });
      expect(byId.get(screen)?.check?.reason).toBe("The evidence shows the criterion. Saw 1 screenshot(s).");
      expect(byId.get(none)).toMatchObject({
        done: false,
        check: { passes: false, reason: "No evidence yet." },
      });
      const log = (await api(beto).activity(issue.id)).find(
        (a) => a.kind === "event" && a.event === "criteria_checked",
      );
      expect(log?.textVars).toEqual({ passed: 2, total: 4 });

      // New evidence or a new text drops the old check (it held for the other one).
      const relinked = await ok<Issue>(
        api(beto).evidence(issue.id, csv, [{ kind: "link", text: "https://example.com/pr/8" }]),
      );
      expect(relinked.criteria.find((c) => c.id === csv)?.check).toBeUndefined();
      const renamed = await api(beto).criteria(issue.id, [
        { id: csv, text: "Exports CSV" },
        { id: tested, text: "Has an integration test" },
        { id: screen, text: "New screen" },
        { id: none, text: "No evidence" },
      ]);
      expect(renamed.criteria.find((c) => c.id === tested)?.check).toBeUndefined();
      expect(renamed.criteria.find((c) => c.id === screen)?.check?.passes).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "a criterion edited while the checker thinks doesn't get the check of the old text",
    async () => {
      const { beto, lia, api } = await team();
      const issue = await api(beto).create({ title: "Race", criteria: ["A", "B"] });
      const [a, b] = issue.criteria.map((c) => c.id) as [string, string];
      await ok(api(beto).evidence(issue.id, a, [{ kind: "test", text: "ok" }]));
      await ok(api(beto).evidence(issue.id, b, [{ kind: "test", text: "ok" }]));
      // The model holds its answer until the criterion is edited: the edit lands while the checker thinks.
      const port = server.deps.runtime;
      const complete = port.complete;
      let asked!: () => void;
      const reached = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      port.complete = async (input) => {
        asked();
        await gate;
        return complete(input);
      };
      let checking: ReturnType<ReturnType<typeof api>["check"]> | undefined;
      try {
        checking = api(beto).check(issue.id, lia);
        await reached;
        await api(beto).criteria(issue.id, [
          { id: a, text: "A changed" },
          { id: b, text: "B" },
        ]);
        release();
        await checking;
      } finally {
        port.complete = complete;
      }
      const after = await checking;
      expect(after.criteria.find((c) => c.id === a)).toMatchObject({ text: "A changed", done: false });
      expect(after.criteria.find((c) => c.id === a)?.check).toBeUndefined();
      expect(after.criteria.find((c) => c.id === b)?.check?.passes).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a link that isn't http, over 5 items, and a screenshot of a channel the person doesn't read",
    async () => {
      const { workspaceId, ana, beto, api, image } = await team();
      const issue = await api(beto).create({ title: "X", criteria: ["A"] });
      const crit = issue.criteria[0]?.id ?? "";
      for (const evidence of [
        [{ kind: "link", text: "javascript:alert(1)" }],
        Array.from({ length: 6 }, () => ({ kind: "test", text: "ok" })),
        [{ kind: "test", text: "x".repeat(8001) }],
      ])
        expect((await failed(api(beto).evidence(issue.id, crit, evidence))).status).toBe(400);
      const secret = await seedChannel(server, workspaceId, {
        name: `hr${n}`,
        visibility: "private",
        members: [ana],
      });
      const hidden = await image(ana, "salaries", secret);
      expect(
        (await failed(api(beto).evidence(issue.id, crit, [{ kind: "image", text: "", fileId: hidden }])))
          .status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a screenshot of a private channel doesn't feed the check of an issue read more widely",
    async () => {
      const { workspaceId, ana, lia, api, image } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: `pay${n}`,
        visibility: "private",
        members: [ana],
      });
      const issue = await api(ana).create({ title: "Payroll screen", criteria: ["Shows the totals"] });
      const crit = issue.criteria[0]?.id ?? "";
      const hidden = await image(ana, "salaries", secret);
      await ok(api(ana).evidence(issue.id, crit, [{ kind: "image", text: "the totals", fileId: hidden }]));
      const checked = await api(ana).check(issue.id, lia);
      // A public channel's screenshot is read by the whole workspace: it feeds the check.
      const town = await seedChannel(server, workspaceId, {
        name: `hall${n}`,
        visibility: "public",
        members: [ana],
      });
      const open = await api(ana).create({ title: "Lobby screen", criteria: ["Shows the menu"] });
      const shot = await image(ana, "lobby", town);
      await ok(
        api(ana).evidence(open.id, open.criteria[0]?.id ?? "", [
          { kind: "image", text: "menu", fileId: shot },
        ]),
      );
      expect((await api(ana).check(open.id, lia)).criteria[0]?.check?.reason).toContain(
        "Saw 1 screenshot(s)",
      );
      expect(checked.criteria[0]?.check?.reason.includes("screenshot(s)")).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: whoever leaves the channel while the model works gets no draft, check or triage from it",
    async () => {
      const { workspaceId, ana, beto, lia, say, api } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: `deal${n}`,
        visibility: "private",
        members: [ana, beto],
      });
      await say(beto, secret, "Buy the rival\n- under two million");
      const issue = await api(beto).create({ title: "Deal", criteria: ["Signed"], channelId: secret });
      const crit = issue.criteria[0]?.id ?? "";
      await ok(api(beto).evidence(issue.id, crit, [{ kind: "test", text: "ok" }]));
      const membership = and(
        eq(schema.channelMemberships.channelId, secret),
        eq(schema.channelMemberships.memberId, beto.user.id),
      );
      const port = server.deps.runtime;
      const complete = port.complete;
      port.complete = async (input) => {
        await server.deps.db.delete(schema.channelMemberships).where(membership);
        return complete(input);
      };
      const statuses: number[] = [];
      try {
        for (const ask of [
          () => api(beto).spec({ agentId: lia, channelId: secret }),
          () => call(beto, workspaceId, "POST", `/issues/${issue.id}/criteria/check`, { agentId: lia }),
          () => api(beto).triage(issue.id, lia),
        ]) {
          await server.deps.db
            .insert(schema.channelMemberships)
            .values({ channelId: secret, memberType: "person", memberId: beto.user.id })
            .onConflictDoNothing();
          statuses.push((await ask()).status);
        }
      } finally {
        port.complete = complete;
      }
      expect(statuses).toEqual([404, 404, 404]);
      const [saved] = await server.deps.db.select().from(schema.issues).where(eq(schema.issues.id, issue.id));
      expect([saved?.criteria[0]?.check, saved?.triage]).toEqual([undefined, null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an issue of a private channel answers 404 on the evidence, the check and the triage",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: `room${n}`,
        visibility: "private",
        members: [ana],
      });
      const issue = await api(ana).create({ title: "Hidden", criteria: ["A"], channelId: secret });
      const crit = issue.criteria[0]?.id ?? "";
      expect((await failed(api(beto).evidence(issue.id, crit, [{ kind: "test", text: "ok" }]))).status).toBe(
        404,
      );
      expect(
        (
          await failed(
            call(beto, workspaceId, "POST", `/issues/${issue.id}/criteria/check`, { agentId: lia }),
          )
        ).status,
      ).toBe(404);
      expect((await failed(api(beto).triage(issue.id, lia))).status).toBe(404);
    },
    SERVER_TEST_MS,
  );
});

describe("triage with a suggestion and its reason", () => {
  test(
    "attack: a private channel's labels don't reach the model through someone outside it, nor a wider issue through someone inside",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: `exec${n}`,
        visibility: "private",
        members: [ana],
      });
      await api(ana).create({ title: "Hidden", labels: ["layoffs"], channelId: secret });
      const issue = await api(beto).create({ title: "Talk about layoffs" });
      const suggested = await ok<Issue>(api(beto).triage(issue.id, lia));
      expect(suggested.triage?.suggestion.labels).toBeUndefined();
      // Ana reads the channel, but the suggestion is saved on a workspace issue that everyone reads: still none.
      const hers = await api(ana).create({ title: "Talk about layoffs" });
      expect((await ok<Issue>(api(ana).triage(hers.id, lia))).triage?.suggestion.labels).toBeUndefined();
      // An issue of the channel itself is read by the same people: its labels may be offered there.
      const inside = await api(ana).create({ title: "Talk about layoffs", channelId: secret });
      expect((await ok<Issue>(api(ana).triage(inside.id, lia))).triage?.suggestion.labels).toEqual([
        "layoffs",
      ]);
      // A public channel is read by the whole workspace: its labels serve a workspace issue too.
      const town = await seedChannel(server, workspaceId, {
        name: `town${n}`,
        visibility: "public",
        members: [ana],
      });
      await api(ana).create({ title: "Open one", labels: ["roadmap"], channelId: town });
      const shared = await api(beto).create({ title: "Plan the roadmap" });
      expect((await ok<Issue>(api(beto).triage(shared.id, lia))).triage?.suggestion.labels).toEqual([
        "roadmap",
      ]);
    },
    SERVER_TEST_MS,
  );

  test("attack: what the model makes up off the list drops out (a new label, an outside person and agent, a column and a priority that don't exist)", () => {
    const allowed = { labels: ["Finance", "site"], people: ["usr_a"], agents: ["agt_a"], columns: ["col_a"] };
    expect(
      cleanTriage(
        {
          priority: "critical",
          labels: ["finance", "FINANCE", "new", "site"],
          assignee: "usr_outside",
          delegate: "agt_outside",
          columnId: "col_x",
          reason: "",
        },
        allowed,
      ),
    ).toEqual({ labels: ["Finance", "site"] });
    expect(
      cleanTriage(
        {
          priority: "urgent",
          labels: [],
          assignee: "usr_a",
          delegate: "agt_a",
          columnId: "col_a",
          reason: "",
        },
        allowed,
      ),
    ).toEqual({ priority: "urgent", assignee: "usr_a", delegate: "agt_a", columnId: "col_a" });
  });

  test(
    "an agent out of budget: 409 and nothing saved",
    async () => {
      const { beto, agent, api } = await team();
      const broke = await agent(`broke${n}`, { budgetPerMonthUsd: 0.000001 });
      const issue = await api(beto).create({ title: "Something" });
      expect(await failed(api(beto).triage(issue.id, broke))).toEqual({
        status: 409,
        code: "issue.ai_budget",
      });
      expect((await api(beto).get(issue.number)).triage).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "project issue triage respects D4 agent eligibility and project columns across private, sector and workspace",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const { db } = server.deps;
      const wsIssue = await api(beto).create({ title: "Workspace task" });
      const sectorId = newId("sec");
      await db
        .insert(schema.sectors)
        .values({ workspaceId, id: sectorId, name: "LaunchSec", slug: `sec-${n}` });

      const cases: {
        visibility: "private" | "sector" | "workspace";
        sectorId: string | null;
        allowsAgent: boolean;
      }[] = [
        { visibility: "private", sectorId: null, allowsAgent: false },
        { visibility: "sector", sectorId: null, allowsAgent: false },
        { visibility: "sector", sectorId, allowsAgent: true },
        { visibility: "workspace", sectorId: null, allowsAgent: true },
      ];
      let seq = wsIssue.number;
      const seeded = [];
      for (const spec of cases) {
        const projectId = newId("prj");
        await db.insert(schema.projects).values({
          workspaceId,
          id: projectId,
          name: `${spec.visibility}-${spec.sectorId ? "live" : "null"}`,
          visibility: spec.visibility,
          sectorId: spec.sectorId,
          createdBy: ana.user.id,
        });
        const cols = await db
          .insert(schema.boardColumns)
          .values([
            { workspaceId, projectId, id: newId("col"), name: "Doing", stage: "in_progress", position: 0 },
            { workspaceId, projectId, id: newId("col"), name: "Queued", stage: "todo", position: 1 },
          ])
          .returning();
        const doing = cols.find((c) => c.stage === "in_progress");
        const todo = cols.find((c) => c.stage === "todo");
        if (!doing || !todo) throw new Error("missing project columns");
        const issueId = newId("iss");
        await db.insert(schema.issues).values({
          workspaceId,
          projectId,
          id: issueId,
          columnId: doing.id,
          number: ++seq,
          title: `Card ${spec.visibility}`,
          labels: spec.visibility === "private" ? ["siriema-only"] : [],
          createdBy: { type: "person", id: ana.user.id },
        });
        seeded.push({ ...spec, issueId, doing, todo });
      }

      const origComplete = server.deps.runtime.complete;
      const prompts: string[] = [];
      server.deps.runtime.complete = async (req) => {
        prompts.push(req.prompt);
        const colLine = req.prompt.split("\n").find((l) => l.startsWith("Columns:")) ?? "";
        const agentLine = req.prompt.split("\n").find((l) => l.startsWith("Agents:")) ?? "";
        const todoId = colLine.match(/(col_\w+) \(todo/)?.[1];
        const offeredAgent = agentLine.match(/(agt_\w+)/)?.[1];
        // Even when no agent is offered (private / null sector), return `lia` to prove cleanTriage strips it.
        return {
          ok: true,
          text: JSON.stringify({
            triage: {
              ...(todoId ? { columnId: todoId } : {}),
              delegate: offeredAgent ?? lia,
              reason: "Triage",
            },
          }),
          runId: newId("run"),
        };
      };
      try {
        for (const item of seeded) {
          if (!item.allowsAgent) {
            const before = prompts.length;
            expect(await failed(api(ana).triage(item.issueId, lia))).toEqual({
              status: 403,
              code: "forbidden",
            });
            expect(prompts.length).toBe(before);
            continue;
          }
          if (item.visibility === "sector") {
            const before = prompts.length;
            expect(await failed(api(ana).triage(item.issueId, lia))).toEqual({
              status: 403,
              code: "forbidden",
            });
            expect(prompts.length).toBe(before);
            await ok<Issue>(api(ana).update(item.issueId, { delegate: { type: "agent", id: lia } }));
          }
          const triaged = await ok<Issue>(api(ana).triage(item.issueId, lia));
          const prompt = prompts.at(-1) ?? "";
          const colsLine = prompt.split("\n").find((l) => l.startsWith("Columns:")) ?? "";
          const agentsLine = prompt.split("\n").find((l) => l.startsWith("Agents:")) ?? "";
          expect(colsLine).toContain(item.todo.id);
          expect(colsLine).toContain(item.doing.id);
          expect(colsLine).not.toContain(wsIssue.columnId);
          expect(triaged.triage?.suggestion.columnId).toBe(item.todo.id);
          expect(agentsLine).toContain(lia);
          expect(triaged.triage?.suggestion.delegate).toBe(lia);

          // Applying the entire triage suggestion (as the web's triagePatch does) succeeds with 200.
          const suggestion = triaged.triage?.suggestion;
          const patch = {
            triage: "accepted",
            ...(suggestion?.columnId ? { columnId: suggestion.columnId } : {}),
            ...(suggestion?.delegate ? { delegate: { type: "agent", id: suggestion.delegate } } : {}),
          };
          const accepted = await ok<Issue>(api(ana).update(item.issueId, patch));
          expect(accepted.status).toBe("todo");
          expect(accepted.columnId).toBe(item.todo.id);
          expect(accepted.delegate).toEqual({ type: "agent", id: lia });
        }

        // Private project labels must not leak into a workspace issue's triage prompt.
        await ok<Issue>(api(beto).triage(wsIssue.id, lia));
        expect(prompts.at(-1)).not.toContain("siriema-only");
      } finally {
        server.deps.runtime.complete = origComplete;
      }
    },
    SERVER_TEST_MS,
  );
});
