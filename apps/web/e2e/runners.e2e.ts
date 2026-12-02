// Pairing a runner end to end, against the real server: a stand-in for the runner asks for a code the way
// `vanr-runner pair` does, the owner confirms it on /connect, and the runner's next poll gets its
// credential. The runner then shows in the workspace's runners and has a page of its own. Then the real runner
// CLI runs the agent's commands: the terminal streams while a command runs, and a delete waits for a person.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { runnerCli } from "./runner-cli.ts";

type Start = { userCode: string; deviceCode: string; verificationUrl: string };

test("an owner pairs a runner by code, and the runner receives its credential", async ({
  page,
  t,
  server,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Runner Journey" });
  // The runner has no session: it talks to the server on its own.
  const runner = await request.newContext({ baseURL: server.url });
  try {
    const started = await runner.post("/api/v1/runner-pairings", {
      data: { name: "Garage laptop", os: "linux", arch: "x64", hostname: "garage.local", version: "1.0.0" },
    });
    expect(started.ok()).toBe(true);
    const start = (await started.json()) as Start;
    const poll = async () => {
      const answer = await runner.post("/api/v1/runner-pairings/token", {
        data: { deviceCode: start.deviceCode },
      });
      return (await answer.json()) as {
        error?: string;
        token?: string;
        name?: string;
        workspace?: { id: string };
      };
    };
    expect((await poll()).error).toBe("authorization_pending");

    await signIn(owner);
    await page.goto(new URL(start.verificationUrl).pathname + new URL(start.verificationUrl).search);
    await expect(
      page.getByRole("heading", { name: t("agents", "pair.askTitle", { name: "Garage laptop" }) }),
    ).toBeVisible();
    const facts = page.getByLabel(t("agents", "pair.computer"));
    await expect(facts).toContainText("garage.local");
    await expect(facts).toContainText(start.userCode);
    // One workspace where the owner may post: it is already picked.
    const name = page.getByLabel(t("agents", "runner.name"));
    await expect(name).toHaveValue("Garage laptop");
    await name.fill("Garage");
    await page.getByRole("button", { name: t("agents", "pair.accept") }).click();
    await expect(
      page.getByRole("heading", { name: t("agents", "pair.accepted", { name: "Garage" }) }),
    ).toBeVisible();

    // The runner's next poll carries its credential and the workspace.
    const paired = await poll();
    expect(paired.token).toBeTruthy();
    expect(paired.name).toBe("Garage");
    expect(paired.workspace?.id).toBe(owner.workspace.id);

    await page.getByRole("button", { name: t("agents", "pair.openRunner") }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Garage" })).toBeVisible();
    await expect(page.getByText(t("agents", "runners.offline")).first()).toBeVisible();
    await page.getByRole("link", { name: t("agents", "runner.back") }).click();
    const list = page.getByRole("list", { name: t("agents", "runners.title") });
    await expect(list.getByRole("listitem").filter({ hasText: "Garage" })).toBeVisible();
  } finally {
    await runner.dispose();
  }
});

test("a code typed by hand that was already used is refused and can be typed again", async ({
  page,
  t,
  server,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Runner Refusal" });
  const runner = await request.newContext({ baseURL: server.url });
  try {
    const started = await runner.post("/api/v1/runner-pairings", {
      data: { os: "darwin", arch: "arm64", hostname: "studio.local", version: "1.0.0" },
    });
    const start = (await started.json()) as Start;
    await signIn(owner);
    await page.goto("/connect");
    await page
      .getByLabel(t("agents", "pair.code"), { exact: true })
      .fill(` ${start.userCode.toLowerCase()} `);
    await page.getByRole("button", { name: t("agents", "pair.check") }).click();
    await expect(page.getByRole("button", { name: t("agents", "pair.deny") })).toBeVisible();
    await page.getByRole("button", { name: t("agents", "pair.deny") }).click();
    await expect(page.getByRole("heading", { name: t("agents", "pair.declined") })).toBeVisible();
    const answer = await runner.post("/api/v1/runner-pairings/token", {
      data: { deviceCode: start.deviceCode },
    });
    expect(((await answer.json()) as { error?: string }).error).toBe("access_denied");

    await page.goto(`/connect?code=${start.userCode}`);
    await expect(page.getByRole("heading", { name: t("agents", "pair.invalid") })).toBeVisible();
    await expect(page.getByLabel(t("agents", "pair.code"), { exact: true })).toHaveValue(start.userCode);
  } finally {
    await runner.dispose();
  }
});

test("running a command on the paired runner: a live terminal, and a wrapped delete that waits for a person", async ({
  page,
  t,
  server,
  seedUser,
  signIn,
  apiAs,
}) => {
  // Pairing the real runner and three runs of the agent: more than the usual 30 s.
  test.setTimeout(180_000);
  const owner = await seedUser({ workspace: "Command Journey" });
  const api = await apiAs(owner);
  const base = `/api/v1/workspaces/${owner.workspace.id}`;
  const listed = (await (await api.get(`${base}/channels`)).json()) as {
    channels: { id: string; isGeneral: boolean }[];
  };
  const general = listed.channels.find((channel) => channel.isGeneral)?.id;
  const handle = `kiln${Date.now().toString(36)}`;
  const made = await api.post(`${base}/agents`, {
    data: { name: "Kiln", handle, role: "assistant", channelIds: [general] },
  });
  expect(made.ok()).toBe(true);
  const agentId = ((await made.json()) as { id: string }).id;

  // A runner paired with commands on (no `--no-exec`), its sandbox off: the CI's kernel does not give one.
  const runnerHome = await mkdtemp(join(tmpdir(), "vanr-e2e-commands-"));
  const folder = join(runnerHome, "vanr", `${handle}-${agentId.slice(-8)}`);
  const started: ReturnType<typeof runnerCli>[] = [];
  try {
    await signIn(owner);
    const pairing = runnerCli(runnerHome, ["pair", "--server", server.url, "--name", "Kiln box"]);
    started.push(pairing);
    const [, address = ""] = await pairing.printed(/Open (\S+) and confirm/);
    await page.goto(new URL(address).pathname + new URL(address).search);
    await page.getByRole("button", { name: t("agents", "pair.accept") }).click();
    await expect(
      page.getByRole("heading", { name: t("agents", "pair.accepted", { name: "Kiln box" }) }),
    ).toBeVisible();
    expect(await pairing.exited).toBe(0);
    expect(await runnerCli(runnerHome, ["sandbox", "off"]).exited).toBe(0);
    const running = runnerCli(runnerHome, ["start"]);
    started.push(running);
    await running.printed(/connected as Kiln box/);

    // The owner puts the agent on the runner and sets its command approval to Manual.
    await page.goto(`/workspace/${owner.workspace.id}/agents/${agentId}?tab=environment`);
    await page.getByRole("combobox", { name: t("agents", "env.runner") }).click();
    await page.getByRole("option", { name: t("agents", "env.runnerOnline", { name: "Kiln box" }) }).click();
    await expect(
      page.getByText(t("agents", "env.moved", { name: "Kiln box" }), { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(t("agents", "approval.noSandbox"))).toBeVisible();
    await page.getByRole("radio", { name: new RegExp(`^${t("agents", "approval.mode.manual")}`) }).check();
    await page.getByRole("button", { name: t("agents", "approval.save") }).click();
    await expect(page.getByText(t("agents", "approval.saved"), { exact: true })).toBeVisible();

    // A command that prints, waits and prints again: its terminal shows the first line while it still runs.
    await page.goto(`/workspace/${owner.workspace.id}/dm/agent/${agentId}`);
    const field = page.getByRole("textbox", { name: t("chat", "composer.hintDm") });
    const slow =
      "mkdir -p build && touch build/keep && printf 'first line\\n'; sleep 8; printf 'last line\\n'";
    await field.fill(`build it [[tool:execute_code ${JSON.stringify({ command: slow })}]]`);
    await field.press("Enter");
    // In Manual it waits for a person first.
    const cards = page.getByRole("article", { name: "Run a command in your environment" });
    const asked = cards.filter({ hasText: t("control", "commandPolicy.manual") });
    await expect(asked).toBeVisible({ timeout: 60_000 });
    await asked.getByRole("button", { name: t("control", "allow.anything") }).click();
    const live = page.getByRole("region", { name: t("chat", "run.label", { agent: "Kiln" }) });
    await live.getByRole("button", { name: /execute_code/ }).click({ timeout: 60_000 });
    const terminal = live.getByRole("region", { name: t("chat", "step.terminal") });
    await expect(terminal).toContainText("first line", { timeout: 30_000 });
    await expect(terminal).not.toContainText("last line");

    // Once the answer is in, the saved steps keep the whole transcript.
    const log = page.getByRole("log", { name: t("chat", "history.label") });
    const show = log.getByRole("button", { name: t("chat", "steps.show", { count: 1 }) });
    await expect(show).toBeVisible({ timeout: 60_000 });
    await show.click();
    await log.getByRole("button", { name: /execute_code/ }).click();
    await expect(log.getByRole("region", { name: t("chat", "step.terminal") })).toContainText("last line");

    // A delete wrapped in `sh -c` waits for a person as a delete, and nothing is deleted before the decision.
    const wrapped = "sh -c 'rm -rf build'";
    await field.fill(`clean up [[tool:execute_code ${JSON.stringify({ command: wrapped })}]]`);
    await field.press("Enter");
    const card = cards.filter({ hasText: t("control", "commandPolicy.delete", { what: "rm" }) });
    await expect(card).toBeVisible({ timeout: 60_000 });
    expect(existsSync(join(folder, "build", "keep"))).toBe(true);
    await card.getByRole("button", { name: t("control", "allow.anything") }).click();
    await expect.poll(() => existsSync(join(folder, "build")), { timeout: 60_000 }).toBe(false);
  } finally {
    await Promise.all(started.map((cli) => cli.stop()));
    // The runner's browser profile may still be closing its files right after the runner stops.
    await rm(runnerHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
