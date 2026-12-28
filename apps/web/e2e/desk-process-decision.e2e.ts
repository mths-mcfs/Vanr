import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, type BrowserContext, request } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

const BOOT = join(import.meta.dirname, "desk-process-boot.ts");
const BOOT_MS = 60_000;
const STOP_MS = 10_000;
const READY = "DESK_PROCESS_BOOT ";

interface DeskServer {
  readonly url: string;
  readonly control: string;
  readonly reply: string;
  readonly followupReply: string;
  readonly financeObjection: string;
  readonly commercialApproval: string;
  stop(): Promise<void>;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
  await exited;
  clearTimeout(timer);
}

async function startDeskServer(webDist: string, logPath: string): Promise<DeskServer> {
  const dir = await mkdtemp(join(tmpdir(), "vanr-e2e-desk-"));
  const log = createWriteStream(logPath);
  // stdin stays open while this worker lives: the child leaves when it closes, even if teardown never runs.
  const child = spawn("bun", [BOOT], {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, WEB_DIST: webDist, DESK_BOOT_SCRATCH_DIR: dir },
  });
  child.stderr?.pipe(log, { end: false });
  const stop = async () => {
    await stopChild(child);
    log.end();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let text = "";
      const timer = setTimeout(
        () => reject(new Error(`the desk server did not start in ${BOOT_MS} ms`)),
        BOOT_MS,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`the desk server exited before it started (${code ?? signal})`));
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        log.write(chunk);
        text += chunk.toString("utf8");
        const ready = text.split("\n").find((each) => each.startsWith(READY));
        if (ready !== undefined) {
          clearTimeout(timer);
          resolve(ready.slice(READY.length));
        }
      });
    });
    const { url, control, reply, followupReply, financeObjection, commercialApproval } = JSON.parse(line) as {
      url: string;
      control: string;
      reply: string;
      followupReply: string;
      financeObjection: string;
      commercialApproval: string;
    };
    return { url, control, reply, followupReply, financeObjection, commercialApproval, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function json<T>(answer: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  if (!answer.ok()) throw new Error(`${what}: HTTP ${answer.status()} ${await answer.text()}`);
  return (await answer.json()) as T;
}

const PHONE = "5511987654321";
const PHONE_ID = "1098765";
const SECRET = "journey-webhook-secret-0001";
const BRIDGE = "Commercial WhatsApp";
const PROCESS = "Discount exception";
const QUESTION = "Approve a 25% discount above the 10% policy?";
const FAQ_TITLE = "Commercial pricing FAQ";
const FAQ_BODY = "Our list price is 1,200 per seat.";
const RULE = "Discounts above 10% need Finance approval; up to 25% for annual contracts.";
const ASK_PRICE = "How much is the Pro plan?";
const ASK_DISCOUNT = "Can you give me 25% off if I sign today?";
const ASK_FOLLOWUP = "What is the annual discount rule now?";

/** A WhatsApp Cloud webhook with one text message, signed as Meta signs it (X-Hub-Signature-256). */
function inbound(id: string, body: string) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-journey",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550001111", phone_number_id: PHONE_ID },
              contacts: [{ wa_id: PHONE, profile: { name: "Rita" } }],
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

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test.describe("the desk hands a discount to Finance and a decision rewrites its FAQ", () => {
  test.setTimeout(180_000);

  test("a WhatsApp burst gets one reply, Finance blocks the discount, and the answer updates the FAQ", async ({
    browser,
    locale,
    t,
  }, testInfo) => {
    const webDist = process.env.VANR_E2E_WEB_DIST;
    if (webDist === undefined)
      throw new Error("VANR_E2E_WEB_DIST is not set: run through playwright.config.ts");
    const server = await startDeskServer(
      webDist,
      join(testInfo.project.outputDir, `desk-server-${testInfo.project.name}-${testInfo.workerIndex}.log`),
    );
    const cleanups: (() => Promise<void>)[] = [() => server.stop()];
    try {
      const api = await request.newContext({ baseURL: server.url, extraHTTPHeaders: { origin: server.url } });
      cleanups.push(() => api.dispose());
      const outside = await request.newContext();
      cleanups.push(() => outside.dispose());
      const id = `${testInfo.workerIndex}${Date.now().toString(36)}`;
      await json(
        await api.post("/api/auth/sign-up/email", {
          data: { name: `Ada ${id}`, email: `ada-${id}@people.example`, password: `pass-${id}-word` },
        }),
        "sign-up",
      );
      const { workspace } = await json<{ workspace: { id: string } }>(
        await api.post("/api/v1/workspaces", { data: { name: "Desk Journey", timezone: "UTC" } }),
        "workspace",
      );
      const W = `/api/v1/workspaces/${workspace.id}`;
      const { channels } = await json<{ channels: { id: string; isGeneral: boolean }[] }>(
        await api.get(`${W}/channels`),
        "channels",
      );
      await principalAgent(
        api,
        { workspace },
        { channelIds: channels.filter((c) => c.isGeneral).map((c) => c.id) },
      );
      const sector = async (name: string) => {
        const { sector: row } = await json<{ sector: { id: string } }>(
          await api.post(`${W}/sectors`, { data: { name } }),
          `sector ${name}`,
        );
        return row.id;
      };
      const commercial = await sector("Commercial");
      const finance = await sector("Finance");

      const draft = await json<{ slug: string; version: number }>(
        await api.post(`${W}/wiki/pages`, {
          data: { title: FAQ_TITLE, body: FAQ_BODY, docKind: "faq_external", sectorId: commercial },
        }),
        "FAQ page",
      );
      const promoted = await json<{ outcome: string }>(
        await api.post(`${W}/wiki/pages/${draft.slug}/promote`, { data: { parentVersion: draft.version } }),
        "promote",
      );
      expect(promoted.outcome).toBe("promoted");

      const created = await json<{ process: { id: string } }>(
        await api.post(`${W}/processes`, {
          data: {
            sectorId: commercial,
            name: PROCESS,
            description: "Reviews a discount a customer asks for above the policy",
            spec: {
              version: 1,
              name: PROCESS,
              triggers: [{ kind: "manual" }],
              entry: "finance_check",
              steps: [
                {
                  id: "finance_check",
                  kind: "debate_check",
                  title: "Finance reviews the discount",
                  config: {
                    question: "May Commercial give this customer 25% off?",
                    sectorIds: [commercial, finance],
                  },
                },
                {
                  id: "approve_discount",
                  kind: "wait_decision",
                  title: "Approve the discount exception",
                  config: { question: QUESTION, timeoutMs: 86_400_000 },
                },
              ],
              edges: [{ from: "finance_check", to: "approve_discount", when: "blocked" }],
            },
          },
        }),
        "process",
      );
      const processId = created.process.id;
      await json(await api.post(`${W}/processes/${processId}/publish`, { data: {} }), "publish");

      const { bridge } = await json<{ bridge: { webhookUrl: string } }>(
        await api.post(`${W}/desk/bridges`, {
          data: {
            platform: "whatsapp",
            provider: "whatsapp_cloud",
            label: BRIDGE,
            baseUrl: "http://127.0.0.1:9/v21.0",
            accountRef: PHONE_ID,
            apiToken: "wa-journey-token",
            webhookSecret: SECRET,
            autoReplyEnabled: true,
            allowlist: [PHONE],
            sectorId: commercial,
            intakeProcessId: processId,
            deskConfig: { debounceMs: 2_000, tools: ["trigger_sector_process"] },
          },
        }),
        "bridge",
      );

      const context: BrowserContext = await browser.newContext({
        baseURL: server.url,
        storageState: await api.storageState(),
        ...(locale !== undefined && { locale }),
      });
      cleanups.push(() => context.close());
      const page = await context.newPage();
      const runtimeDialog = async () => {
        await page.goto(`/workspace/${workspace.id}/settings/bridges`);
        await page
          .getByRole("region", { name: t("desk", "bridges.listLabel") })
          .getByRole("link", { name: BRIDGE })
          .click();
        const group = page.getByRole("group", { name: BRIDGE });
        const row = (key: "bridges.row.sector" | "bridges.row.connection") =>
          group.getByRole("link", { name: new RegExp(`^${t("desk", key)}`) });
        await expect(row("bridges.row.connection")).toContainText(t("desk", "provider.whatsapp_cloud"));
        await expect(row("bridges.row.sector")).toContainText("Commercial");
        await expect(group.getByRole("switch", { name: t("desk", "bridges.autoReply.label") })).toBeChecked();
        await row("bridges.row.sector").click();
        const dialog = page.getByRole("dialog", { name: t("desk", "bridges.row.sector") });
        return dialog
          .getByRole("region", { name: t("desk", "deskRuntime.faq.section") })
          .getByRole("list", { name: t("desk", "deskRuntime.faq.listLabel") })
          .getByRole("listitem")
          .filter({ hasText: FAQ_TITLE });
      };

      const before = await runtimeDialog();
      await expect(before.getByText(FAQ_BODY, { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      const first = await outside.post(bridge.webhookUrl, inbound(`wamid.in.${id}.1`, ASK_PRICE));
      const second = await outside.post(bridge.webhookUrl, inbound(`wamid.in.${id}.2`, ASK_DISCOUNT));
      expect([first.status(), second.status()]).toEqual([202, 202]);
      const { conversationId } = (await first.json()) as { conversationId: string };
      expect(((await second.json()) as { conversationId: string }).conversationId).toBe(conversationId);
      const sent = async () =>
        (
          await json<{ outbound: { url: string; body: { to: string; text: { body: string } } }[] }>(
            await outside.get(`${server.control}/outbound`),
            "outbound",
          )
        ).outbound;
      await expect.poll(async () => (await sent()).length, { timeout: 30_000 }).toBe(1);
      const [reply] = await sent();
      expect(reply?.url).toBe(`http://127.0.0.1:9/v21.0/${PHONE_ID}/messages`);
      expect(reply?.body.to).toBe(PHONE);
      expect(reply?.body.text.body).toBe(server.reply);

      const runs = async () =>
        (
          await json<{ runs: { id: string; status: string; trigger: string }[] }>(
            await api.get(`${W}/processes/${processId}/runs`),
            "runs",
          )
        ).runs;
      await expect.poll(async () => (await runs())[0]?.status, { timeout: 30_000 }).toBe("waiting");
      const [run] = await runs();
      if (run === undefined) throw new Error("no run");
      expect(run.trigger).toBe("desk");
      const { steps } = await json<{
        steps: { stepId: string; status: string; output: { outcome?: string; synthesis?: string } | null }[];
      }>(await api.get(`${W}/processes/${processId}/runs/${run.id}/steps`), "steps");
      const check = steps.find((step) => step.stepId === "finance_check");
      expect(check?.output?.outcome).toBe("blocked");
      expect(check?.output?.synthesis).toContain("Finance: blocked");
      expect(check?.output?.synthesis).toContain(server.financeObjection);
      expect(check?.output?.synthesis).toContain(server.commercialApproval);
      const asked = await json<{ desk: string[]; deskSystems: string[]; debate: string[] }>(
        await outside.get(`${server.control}/model`),
        "model",
      );
      expect(asked.desk).toHaveLength(1);
      expect(asked.desk[0]).toContain(ASK_PRICE);
      expect(asked.desk[0]).toContain(ASK_DISCOUNT);
      expect(asked.deskSystems[0]).toContain(FAQ_BODY);
      expect(asked.deskSystems[0]).not.toContain(RULE);
      expect([...asked.debate].sort()).toEqual(["Commercial", "Finance"]);
      expect(await sent()).toHaveLength(1);

      await page.goto(`/workspace/${workspace.id}/desk/${conversationId}`);
      const chips = page.getByRole("list", { name: t("desk", "state.label") });
      await expect(
        chips.getByText(
          t("desk", "state.process", { name: PROCESS, status: t("desk", "state.run.waiting") }),
        ),
      ).toBeVisible();
      await expect(page.getByText(server.reply).first()).toBeVisible();
      await page.getByRole("button", { name: t("desk", "stream.details") }).click();
      const details = page.getByRole("dialog", { name: t("desk", "details.title") });
      await expect(details.getByRole("heading", { name: "Commercial" })).toBeVisible();
      await page.keyboard.press("Escape");

      await page.goto(`/workspace/${workspace.id}/decisions`);
      await page.getByRole("link", { name: QUESTION }).click();
      await expect(page.getByRole("heading", { level: 1, name: QUESTION })).toBeVisible();
      await expect(page.getByText(t("decisions", "kind.process_ask"))).toBeVisible();
      const answer = page.getByRole("group", { name: t("decisions", "answer.title") });
      await answer.getByRole("textbox", { name: t("decisions", "answer.note") }).fill("Annual contract.");
      const capture = page.getByRole("group", { name: t("decisions", "capture.title") });
      await capture
        .getByRole("switch", { name: new RegExp(literal(t("decisions", "capture.wiki"))) })
        .click();
      await capture.getByRole("radio", { name: t("decisions", "wiki.target.existing") }).click();
      await capture.getByRole("combobox", { name: t("decisions", "wiki.page") }).click();
      await page.getByRole("option", { name: FAQ_TITLE }).click();
      const text = capture.getByRole("textbox", { name: t("decisions", "wiki.body") });
      await expect(text).toHaveValue(FAQ_BODY);
      await text.fill(`${RULE}\n\n${FAQ_BODY}`);
      await answer.getByRole("button", { name: "approve", exact: true }).click();
      const outcome = page.getByRole("group", { name: t("decisions", "outcome.title") });
      await expect(outcome.getByText(t("decisions", "outcome.wiki"))).toBeVisible();

      await page.reload();
      await expect(page.getByText(t("decisions", "status.resolved"), { exact: true })).toBeVisible();
      await expect(outcome.getByText(t("decisions", "outcome.wiki"))).toBeVisible();
      await expect(answer).toHaveCount(0);

      await expect
        .poll(async () => (await runs()).find((each) => each.id === run.id)?.status, { timeout: 30_000 })
        .toBe("succeeded");
      const faqPage = await json<{ body: string; docStatus: string }>(
        await api.get(`${W}/wiki/pages/${draft.slug}`),
        "FAQ page",
      );
      expect(faqPage.docStatus).toBe("official");
      expect(faqPage.body.startsWith(RULE)).toBe(true);

      const after = await runtimeDialog();
      await expect(after.getByText(new RegExp(`^${literal(RULE)}`))).toBeVisible();
      await page.keyboard.press("Escape");

      const followup = await outside.post(bridge.webhookUrl, inbound(`wamid.in.${id}.3`, ASK_FOLLOWUP));
      expect(followup.status()).toBe(202);
      expect(((await followup.json()) as { conversationId: string }).conversationId).toBe(conversationId);
      await expect.poll(async () => (await sent()).length, { timeout: 30_000 }).toBe(2);
      const afterSent = await sent();
      expect(afterSent[1]?.url).toBe(`http://127.0.0.1:9/v21.0/${PHONE_ID}/messages`);
      expect(afterSent[1]?.body.to).toBe(PHONE);
      expect(afterSent[1]?.body.text.body).toBe(server.followupReply);
      const afterModel = await json<{ desk: string[]; deskSystems: string[]; debate: string[] }>(
        await outside.get(`${server.control}/model`),
        "model",
      );
      expect(afterModel.desk).toHaveLength(2);
      expect(afterModel.desk[1]).toContain(ASK_FOLLOWUP);
      expect(afterModel.deskSystems[1]).toContain(RULE);

      await page.goto(`/workspace/${workspace.id}/desk/${conversationId}`);
      await expect(
        chips.getByText(
          t("desk", "state.process", { name: PROCESS, status: t("desk", "state.run.succeeded") }),
        ),
      ).toBeVisible();
    } finally {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch {}
      }
    }
  });
});
