// The workspace's control plane end to end, against the real server and its runtime with the fake model. A new
// workspace comes with its one Principal Agent and no other agent, and the old team's address leads to the agent's
// own place, `/agent`, with its threads in the sidebar. Each new thread is a conversation of its own. In one of
// them the owner has the agent create a sector (approved on the card in the thread), draft a process for it (its
// card in the thread), dry run the draft and publish it (approved on its card). The published process runs an
// `agent_task` and a `business_ci` step on the sector itself, with no agent granted to it: the reviewer, on the
// sector's model, finds no policy that decides the action, and the spec routes that gap on. Last, a customer asks
// the sector's WhatsApp desk, bound to no agent, what its FAQ does not answer: a knowledge gap waits in the
// Decision Queue, raised by no one.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { APIRequestContext, Locator } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const SECTOR = "Front Desk";
const SLUG = "front-desk";
const PROCESS = "Welcome note";
const STEPS = ["Write the welcome note", "Check it against the policies", "Log the open question"] as const;
// What the sector's reviewer answers, read from the action by the fake model (`[[reply:…]]`): no policy decides it.
const VERDICT = '{"outcome":"gap_criterion","reason":"No official policy covers welcome notes yet."}';
const ACTION = `Send the welcome note to the new customer [[reply:${VERDICT}]]`;
const QUESTION = "Is there parking at the office?";
const PHONE = "5511912345678";
const PHONE_ID = "2098765";
const SECRET = "control-plane-webhook-secret";

/** The directive that has the fake model call `tool` with `input`. */
const directive = (tool: string, input: unknown) => `[[tool:${tool} ${JSON.stringify(input)}]]`;

async function json<T>(answer: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  if (!answer.ok()) throw new Error(`${what}: HTTP ${answer.status()} ${await answer.text()}`);
  return (await answer.json()) as T;
}

/** A wiki page of the sector, made official. */
async function officialPage(
  api: APIRequestContext,
  base: string,
  page: { title: string; body: string; docKind: "policy" | "faq_external"; sectorId: string },
): Promise<string> {
  const draft = await json<{ id: string; slug: string; version: number }>(
    await api.post(`${base}/wiki/pages`, { data: page }),
    `page ${page.title}`,
  );
  const promoted = await json<{ outcome: string }>(
    await api.post(`${base}/wiki/pages/${draft.slug}/promote`, { data: { parentVersion: draft.version } }),
    `promote ${page.title}`,
  );
  expect(promoted.outcome).toBe("promoted");
  return draft.id;
}

/** A WhatsApp Cloud webhook with one text message, signed as Meta signs it (X-Hub-Signature-256). */
function inbound(id: string, body: string) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-control-plane",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550002222", phone_number_id: PHONE_ID },
              contacts: [{ wa_id: PHONE, profile: { name: "Bea" } }],
              messages: [{ id, from: PHONE, timestamp: "1767225600", type: "text", text: { body } }],
            },
          },
        ],
      },
    ],
  });
  const signature = `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`;
  return { data: raw, headers: { "content-type": "application/json", "x-hub-signature-256": signature } };
}

/** WhatsApp Cloud's Graph API on this machine: it takes the desk's sends, so nothing leaves for the network. */
async function graphStub(): Promise<{ baseUrl: string; sends: string[]; close(): Promise<void> }> {
  const sends: string[] = [];
  const server = createServer((req, res) => {
    sends.push(req.url ?? "");
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.stub${sends.length}` }] }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v21.0`,
    sends,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe("the Principal Agent's control plane", () => {
  // Five runs of the agent, two approvals, a process run and a desk turn behind its debounce.
  test.setTimeout(180_000);

  test("one Principal Agent sets up a sector and its process in threads, the sector runs it with no agent, and its desk queues a knowledge gap", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Control Plane Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const home = `/workspace/${owner.workspace.id}`;

    // 1. The new workspace has its Principal Agent and no other agent; the old team's address leads to its place.
    const { agents } = await json<{
      agents: { id: string; isPrimary?: boolean; archivedAt: string | null }[];
    }>(await api.get(`${base}/agents`), "agents");
    const active = agents.filter((agent) => agent.archivedAt === null);
    expect(active).toHaveLength(1);
    expect(active[0]?.isPrimary).toBe(true);
    await signIn(owner);
    await page.goto(`${home}/agents`);
    await expect(page).toHaveURL(new RegExp(`${home}/agent$`));

    // 2. Its threads are in the sidebar, and each new one is a conversation of its own.
    const threads = page.getByRole("region", { name: t("shell", "threads.title"), exact: true });
    await expect(threads.getByText(t("chat", "principal.threadsEmpty"))).toBeVisible();
    const start = page.getByRole("textbox", { name: t("chat", "principal.hint"), exact: true });
    await start.fill("Hello from the first thread");
    await start.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${home}/agent/[^/]+$`));
    const first = new URL(page.url()).pathname;
    await expect(threads.getByRole("link", { name: /Hello from the first thread/ })).toBeVisible();

    await page.getByRole("button", { name: t("shell", "threads.new"), exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${home}/agent$`));
    await start.fill(
      `Set up the front desk ${directive("create_sector", { name: SECTOR, slug: SLUG, executionProfile: { effort: "low" } })}`,
    );
    await start.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${home}/agent/[^/]+$`));
    expect(new URL(page.url()).pathname).not.toBe(first);
    const thread = page.getByRole("region", { name: t("chat", "thread.label"), exact: true });
    await expect(thread.getByText("Hello from the first thread")).toHaveCount(0);
    await expect(threads.getByRole("link")).toHaveCount(2);

    // 3. Creating the sector asks the person who asked, on a card in the thread; approved, the sector exists.
    const main = page.getByRole("main");
    await main.getByRole("button", { name: t("control", "allow.anything"), exact: true }).click();
    await expect(
      main.getByText(
        t("control", "card.decidedBy", { status: t("control", "status.approved"), name: owner.name }),
      ),
    ).toBeVisible({ timeout: 30_000 });
    await expect(main.getByText(/Used create_sector/)).toBeVisible({ timeout: 30_000 });
    const sectorBySlug = async () => {
      const { sectors } = await json<{ sectors: { id: string; slug: string }[] }>(
        await api.get(`${base}/sectors`),
        "sectors",
      );
      return sectors.find((each) => each.slug === SLUG)?.id ?? "";
    };
    await expect.poll(sectorBySlug).not.toBe("");
    const sector = { id: await sectorBySlug() };
    const policyId = await officialPage(api, base, {
      title: "Customer messages",
      body: "Messages to customers are short and friendly.",
      docKind: "policy",
      sectorId: sector.id,
    });

    // The draft: an agent task, then Business CI on the sector's policy; a gap goes on to a last step.
    const spec = {
      version: 1,
      name: PROCESS,
      triggers: [{ kind: "manual" }],
      entry: "write",
      steps: [
        {
          id: "write",
          kind: "agent_task",
          title: STEPS[0],
          config: { instructions: "Write a one-line welcome." },
        },
        {
          id: "check",
          kind: "business_ci",
          title: STEPS[1],
          config: { action: ACTION, policyPageIds: [policyId] },
        },
        {
          id: "log",
          kind: "deterministic_code",
          title: STEPS[2],
          config: { source: "return { logged: true };" },
        },
      ],
      edges: [
        { from: "write", to: "check" },
        { from: "check", to: "log", when: "gap_criterion" },
      ],
    };
    // The fake model's directive ends at the first `}]]`: the brackets closing the verdict go as JSON escapes.
    const inJson = JSON.stringify(ACTION).slice(1, -1);
    const draftCall = directive("create_process_draft", { sector: SLUG, name: PROCESS, spec }).replace(
      inJson,
      inJson.replace("]]", "\\u005d\\u005d"),
    );
    expect(draftCall.indexOf("}]]")).toBe(draftCall.length - 3);
    const reply = thread.getByRole("textbox", { name: t("chat", "thread.hint"), exact: true });
    const say = async (text: string, done: RegExp) => {
      await reply.fill(text);
      await reply.press("Enter");
      await expect(main.getByText(done)).toBeVisible({ timeout: 30_000 });
    };
    await say(`Draft the welcome process ${draftCall}`, /Used create_process_draft/);
    const card: Locator = main.getByRole("region", { name: PROCESS, exact: true });
    await expect(card.getByText(t("chat", "processDraft.label"), { exact: true })).toBeVisible();
    await expect(
      card
        .getByRole("list", { name: t("chat", "processDraft.stepList", { name: PROCESS }), exact: true })
        .getByRole("listitem"),
    ).toHaveText([...STEPS]);
    const { processes } = await json<{ processes: { id: string; name: string; version: number | null }[] }>(
      await api.get(`${base}/processes?sectorId=${sector.id}`),
      "processes",
    );
    const processId = processes.find((each) => each.name === PROCESS)?.id ?? "";
    expect(processId).not.toBe("");

    // A dry run of the draft writes nothing and starts no run.
    await say(
      `Try it first ${directive("simulate_process", { sector: SLUG, process: PROCESS, draft: true })}`,
      /Used simulate_process: Dry run of/,
    );
    const before = await json<{ runs: unknown[] }>(
      await api.get(`${base}/processes/${processId}/runs`),
      "runs",
    );
    expect(before.runs).toEqual([]);

    // Publishing asks again, on its own card.
    await reply.fill(`Publish it ${directive("publish_process", { sector: SLUG, process: PROCESS })}`);
    await reply.press("Enter");
    await main.getByRole("button", { name: t("control", "allow.release"), exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await json<{ process: { version: number | null } }>(
              await api.get(`${base}/processes/${processId}`),
              "process",
            )
          ).process.version,
        { timeout: 30_000 },
      )
      .toBe(1);

    // 4. The sector runs it on its own: the agent task and Business CI, with no agent granted to the sector.
    const started = await json<{ run: { id: string } }>(
      await api.post(`${base}/processes/${processId}/runs`, { data: {} }),
      "start run",
    );
    const runPath = `${base}/processes/${processId}/runs/${started.run.id}`;
    await expect
      .poll(async () => (await json<{ run: { status: string } }>(await api.get(runPath), "run")).run.status, {
        timeout: 60_000,
      })
      .toBe("succeeded");
    const { steps } = await json<{
      steps: { stepId: string; kind: string; status: string; output: Record<string, unknown> | null }[];
    }>(await api.get(`${runPath}/steps`), "steps");
    expect(steps.map((step) => [step.stepId, step.kind, step.status])).toEqual([
      ["write", "agent_task", "succeeded"],
      ["check", "business_ci", "succeeded"],
      ["log", "deterministic_code", "succeeded"],
    ]);
    expect(steps.find((step) => step.stepId === "check")?.output?.outcome).toBe("gap_criterion");
    const { grants } = await json<{ grants: { resourceKind: string }[] }>(
      await api.get(`${base}/sectors/${sector.id}/grants`),
      "grants",
    );
    expect(grants.filter((grant) => grant.resourceKind === "agent")).toEqual([]);
    // The run's page lists each step by its id, with its kind and how it ended.
    await page.goto(`${home}/processes/${processId}/runs/${started.run.id}`);
    const timeline = page.getByRole("list", { name: t("processes", "run.steps"), exact: true });
    for (const [stepId, kind] of [
      ["write", "agent_task"],
      ["check", "business_ci"],
      ["log", "deterministic_code"],
    ] as const) {
      const step = timeline.getByRole("article", { name: stepId, exact: true });
      await expect(step.getByText(t("processes", `kind.${kind}`), { exact: true })).toBeVisible();
      await expect(step.getByText(t("processes", "step.status.succeeded"), { exact: true })).toBeVisible();
    }

    // 5. The sector's WhatsApp desk, bound to no agent: a question its FAQ does not answer waits for a person.
    // Its sends go to a stub of the Graph API on this machine.
    const graph = await graphStub();
    try {
      await officialPage(api, base, {
        title: "Front desk FAQ",
        body: "We open from 9 to 18 on weekdays.",
        docKind: "faq_external",
        sectorId: sector.id,
      });
      const { bridge } = await json<{ bridge: { webhookUrl: string; agentId: string | null } }>(
        await api.post(`${base}/desk/bridges`, {
          data: {
            platform: "whatsapp",
            provider: "whatsapp_cloud",
            label: "Front desk WhatsApp",
            baseUrl: graph.baseUrl,
            accountRef: PHONE_ID,
            apiToken: "wa-control-plane-token",
            webhookSecret: SECRET,
            autoReplyEnabled: true,
            allowlist: [PHONE],
            sectorId: sector.id,
            deskConfig: { debounceMs: 500 },
          },
        }),
        "bridge",
      );
      expect(bridge.agentId).toBeNull();
      // The fake model plays the desk: the customer's words carry its handoff.
      const handoff = directive("handoff_human", {
        reason: "knowledge_gap",
        summary: "The customer asks about parking.",
        question: QUESTION,
      });
      const delivered = await api.post(
        bridge.webhookUrl,
        inbound("wamid.control1", `${QUESTION} ${handoff}`),
      );
      expect(delivered.ok(), `webhook: HTTP ${delivered.status()}`).toBe(true);
      await expect
        .poll(
          async () => {
            const { decisions } = await json<{
              decisions: { kind: string; title: string; sectorId: string | null; createdBy: unknown }[];
            }>(await api.get(`${base}/decisions?status=open`), "decisions");
            const gap = decisions.find((each) => each.kind === "knowledge_gap" && each.title === QUESTION);
            return gap === undefined ? null : { sectorId: gap.sectorId, createdBy: gap.createdBy };
          },
          { timeout: 60_000 },
        )
        .toEqual({ sectorId: sector.id, createdBy: null });
      await page.goto(`${home}/decisions`);
      await page.getByRole("link", { name: QUESTION, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: QUESTION, exact: true })).toBeVisible();
      await expect(
        page.getByText(t("decisions", "kind.knowledge_gap"), { exact: true }).first(),
      ).toBeVisible();
    } finally {
      await graph.close();
    }
  });
});
