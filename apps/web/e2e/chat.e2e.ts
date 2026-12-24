// Chat end to end, against the real server and its runtime with the fake model: a person starts a thread
// with the Principal Agent and watches the reply stream in with the tool it used, opens what that tool
// returned, approves an agent's post from the card in the conversation and withdraws the post from its
// receipt once it went out, a private channel stays out of sight for someone who is not in it, and an
// agent's private draft stays the asker's (its run too) until it is posted, while an edit doesn't run the
// agent again and a deleted message leaves search.
import type { APIRequestContext } from "@playwright/test";
import { expect, type SeededMember, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

type Channels = { general: string; announce: string };

async function channelsOf(api: APIRequestContext, owner: SeededMember): Promise<Channels> {
  const base = `/api/v1/workspaces/${owner.workspace.id}`;
  const listed = await api.get(`${base}/channels`);
  expect(listed.ok()).toBe(true);
  const { channels } = (await listed.json()) as { channels: { id: string; isGeneral: boolean }[] };
  const general = channels.find((channel) => channel.isGeneral)?.id;
  if (general === undefined) throw new Error("no #general");
  const created = await api.post(`${base}/channels`, { data: { name: "announce", visibility: "public" } });
  expect(created.ok()).toBe(true);
  return { general, announce: ((await created.json()) as { id: string }).id };
}

test.describe("chat", () => {
  // A run that streams slowly, and a post that waits out the send queue: more than the usual 30 s.
  test.setTimeout(120_000);

  test("message an agent, watch the reply stream in, and open the result of the tool it used", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Chat Journey" });
    const api = await apiAs(owner);
    const { general } = await channelsOf(api, owner);
    const agent = await principalAgent(api, owner, { name: "Kiln", channelIds: [general] });

    await signIn(owner);
    // Its old direct-message address leads to its own place: a start page whose first message opens a thread.
    await page.goto(`/workspace/${owner.workspace.id}/dm/agent/${agent.id}`);
    await expect(page).toHaveURL(new RegExp(`/workspace/${owner.workspace.id}/agent$`));
    // No header above it: the field itself says whom to ask, and what.
    const field = page.getByRole("textbox", { name: t("chat", "principal.hint") });
    await expect(field).toHaveAttribute("placeholder", t("chat", "principal.ask", { name: "Kiln" }));
    // Each piece stays longer than the second between two looks of an assertion, or the words below are missed.
    await field.fill('[[slow:1500]] note this [[tool:remember {"text":"Kiln B runs hot"}]]');
    await field.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/workspace/${owner.workspace.id}/agent/[^/]+$`));
    const thread = page.getByRole("region", { name: t("chat", "thread.label") });
    await expect(thread.getByRole("textbox", { name: t("chat", "thread.hint") })).toHaveValue("");
    // The thread lists in the Principal Agent's column from its first message on.
    await expect(
      page
        .getByRole("region", { name: t("shell", "scout.conversations") })
        .getByRole("link", { name: /note this/ }),
    ).toBeVisible();

    // While it works: its row, its first words streaming, then (the row opened) the tool it called.
    const run = thread.getByRole("region", { name: t("chat", "run.label", { agent: "Kiln" }) });
    await expect(run).toBeVisible({ timeout: 30_000 });
    // The words themselves, as they stream: not the note they turn into once the tool is called.
    await expect(run.getByTestId("run-text")).toContainText(/save to memory/i);
    await run.getByRole("button", { name: /Kiln/, expanded: false }).click();
    const steps = run.getByRole("list", { name: t("chat", "run.steps", { agent: "Kiln" }) });
    await expect(steps.getByRole("button", { name: /remember/ })).toBeVisible({ timeout: 30_000 });

    // The answer takes the run's place and says what the tool did.
    const log = thread.getByRole("log", { name: t("chat", "thread.log") });
    const answer = log.getByRole("article").filter({ hasText: "Saved to memory: Kiln B runs hot" });
    await expect(answer).toBeVisible({ timeout: 30_000 });
    await expect(run).toHaveCount(0);

    // The steps behind it open on demand, with what the tool returned.
    await answer.getByRole("button", { name: t("chat", "steps.show", { count: 1 }) }).click();
    const saved = answer.getByRole("list", { name: t("chat", "steps.label") });
    await saved.getByRole("button", { name: /remember/ }).click();
    await expect(saved.getByRole("region", { name: t("chat", "step.output") })).not.toBeEmpty();

    // From there the panel has the whole run.
    const panel = page.getByRole("dialog", { name: t("shell", "run.panel"), exact: true });
    await answer.getByRole("button", { name: t("chat", "run.details") }).click();
    await expect(panel.getByRole("button", { name: /remember/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    // After a reload it is all still there: it came from the server.
    await page.reload();
    await expect(log.getByText("Saved to memory: Kiln B runs hot")).toBeVisible();
    await expect(log.getByText(/note this/)).toBeVisible();
  });

  test("a run opens where it was pressed, and small windows keep every control in reach", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Small Windows" });
    const api = await apiAs(owner);
    const { general } = await channelsOf(api, owner);
    const agent = await principalAgent(api, owner, { name: "Kiln", channelIds: [general] });
    await signIn(owner);
    // In a channel, where the conversation's own column is measured.
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    const field = page.getByRole("textbox", {
      name: t("chat", "composer.hintChannel", { channel: "general" }),
    });
    const steps = ["done", "done", "in_progress", "pending"].map((status) => ({ text: "Fire it", status }));
    await field.fill(
      `@${agent.handle} [[slow:1000]] ${"a line\n".repeat(16)} [[tool:update_plan ${JSON.stringify({ steps })}]] [[tool:remember ${JSON.stringify({ text: "hot ".repeat(45) })}]]`,
    );
    await field.press("Enter");
    const run = page.getByRole("region", { name: t("chat", "run.label", { agent: "Kiln" }) });
    const row = run.getByRole("button", { name: /Kiln/ });
    await expect(row).toContainText("▪▪▫▫", { timeout: 60_000 });
    const place = (await row.boundingBox())?.y ?? 0;
    await row.click();
    await expect(run.getByRole("button", { name: t("chat", "run.details") })).toBeAttached();
    expect(Math.abs(((await row.boundingBox())?.y ?? 0) - place)).toBeLessThan(40);

    await page.setViewportSize({ width: 390, height: 430 });
    const clock = run.locator(".chat-live__time");
    const right = async (part: typeof row) =>
      ((box) => (box?.x ?? 0) + (box?.width ?? 0))(await part.boundingBox());
    expect(await right(row.locator("svg").last())).toBeLessThanOrEqual((await clock.boundingBox())?.x ?? 0);
    await field.fill("a line\n".repeat(8));
    await expect(page.getByRole("button", { name: t("chat", "composer.go") })).toBeInViewport({ ratio: 1 });
    expect((await page.locator(".chat__scroll").boundingBox())?.height).toBeGreaterThan(70);
  });

  test("approve an agent's post from the card in the conversation, then withdraw it from its receipt", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Chat Approve Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const { general, announce } = await channelsOf(api, owner);
    const agent = await principalAgent(api, owner, { name: "Herald", channelIds: [general, announce] });
    // The member reads #announce too, to see the post go and then go away.
    await (await apiAs(member)).post(`/api/v1/workspaces/${owner.workspace.id}/channels/${announce}/join`);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    const field = page.getByRole("textbox", {
      name: t("chat", "composer.hintChannel", { channel: "general" }),
    });
    const directive = JSON.stringify({ channel: "#announce", text: "Glaze firing moved to Friday." });
    await field.fill(`@${agent.handle} tell them [[tool:post_message ${directive}]]`);
    await field.press("Enter");

    // The request lands in the conversation as the control center's card, and is approved there.
    const card = page.getByRole("article", {
      name: t("control", "title.post_message", { channel: "#announce" }),
    });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole("button", { name: t("control", "allow.send") }).click();
    await expect(
      card.getByText(
        t("control", "card.decidedBy", { status: t("control", "status.approved"), name: owner.name }),
      ),
    ).toBeVisible();

    // The answer carries the receipt; once the post went out, undo withdraws it.
    const log = page.getByRole("log", { name: t("chat", "history.label") });
    const answer = log.getByRole("article").filter({ hasText: "Posted in the channel" }).last();
    const receipt = answer.getByRole("region", { name: t("control", "receipt.label") });
    await expect(receipt.getByText(t("control", "kind.message_posted", { title: "#announce" }))).toBeVisible({
      timeout: 60_000,
    });
    await receipt.getByRole("button", { name: t("control", "receipt.undo") }).click();
    await expect(receipt.getByText(t("control", "receipt.undone", { name: owner.name }))).toBeVisible();

    // In #announce the post is withdrawn, for the owner and for the member alike.
    const withdrawn = t("chat", "post.withdrawn", { name: owner.name });
    await page.goto(`/workspace/${owner.workspace.id}/channel/${announce}`);
    await expect(page.getByText(withdrawn)).toBeVisible();
    await expect(page.getByText("Glaze firing moved to Friday.")).toHaveCount(0);
    await signIn(member);
    await page.reload();
    await expect(page.getByText(withdrawn)).toBeVisible();
    await expect(page.getByText("Glaze firing moved to Friday.")).toHaveCount(0);
  });

  test("a private channel stays out of sight for someone who is not in it", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Chat Private Journey" });
    const insider = await seedUser({ joins: { by: owner } });
    const outsider = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const created = await api.post(`${base}/channels`, { data: { name: "payroll", visibility: "private" } });
    expect(created.ok()).toBe(true);
    const payroll = ((await created.json()) as { id: string }).id;
    const listed = await api.get(`${base}/members`);
    const { members } = (await listed.json()) as { members: { userId: string; email: string }[] };
    const insiderId = members.find((entry) => entry.email === insider.email)?.userId;
    expect(
      (await api.post(`${base}/channels/${payroll}/members`, { data: { userId: insiderId } })).ok(),
    ).toBe(true);
    expect(
      (
        await api.post(`${base}/channels/${payroll}/messages`, {
          data: { body: "Bonuses go out on the 30th.", clientId: `payroll-${Date.now()}` },
        })
      ).ok(),
    ).toBe(true);

    // Someone in it sees it among the channels, marked private and unread, and reads it.
    await signIn(insider);
    await page.goto(`/workspace/${owner.workspace.id}/threads`);
    const sidebar = page.getByRole("complementary", { name: t("shell", "sidebar.label") });
    const link = sidebar.getByRole("link", { name: /payroll/ });
    await expect(link).toBeVisible();
    await expect(link).toContainText(t("chat", "room.private"));
    await expect(link).toContainText(t("chat", "side.unread", { count: 1 }));
    await link.click();
    await expect(page.getByText("Bonuses go out on the 30th.")).toBeVisible();
    await expect(link).not.toContainText(t("chat", "side.unread", { count: 1 }));

    // Someone outside it sees no name, no count, and its address answers like no channel at all.
    await signIn(outsider);
    await page.goto(`/workspace/${owner.workspace.id}/threads`);
    await expect(sidebar.getByRole("link", { name: /general/ })).toBeVisible();
    await expect(sidebar.getByText("payroll")).toHaveCount(0);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${payroll}`);
    await expect(page.getByText(t("chat", "missing.title"))).toBeVisible();
    await expect(page.getByText("Bonuses go out on the 30th.")).toHaveCount(0);
    await expect(page.getByText("payroll")).toHaveCount(0);
  });

  test("calling an agent that isn't in the channel tells the author why", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Chat Absent Journey" });
    const api = await apiAs(owner);
    const { general, announce } = await channelsOf(api, owner);
    // The agent lives in #general only; the author calls it from #announce.
    const agent = await principalAgent(api, owner, { name: "Quill", channelIds: [general] });
    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${announce}`);
    const field = page.getByRole("textbox", {
      name: t("chat", "composer.hintChannel", { channel: "announce" }),
    });
    await field.fill(`@${agent.handle} can you check this?`);
    await field.press("Enter");
    // Told twice, both in words: in the notice above the composer, and on the message itself.
    const absent = t("chat", "blocked.not_in_channel", { agent: "Quill" });
    await expect(page.getByRole("status").filter({ hasText: absent })).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("log", { name: t("chat", "history.label"), exact: true }).getByText(absent),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("not_in_channel")).toHaveCount(0);
  });
  test("a private draft stays the asker's until posted; an edit doesn't run the agent again; a deleted message leaves search; no-@ mode, then a queued message sent now", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Chat Draft Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const other = await apiAs(member);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { general } = await channelsOf(api, owner);
    const agent = await principalAgent(api, owner, { name: "Kiln", channelIds: [general] });
    const drafting = await api.put(`${base}/agents/${agent.id}/channels`, {
      data: { channels: [{ channelId: general, replyMode: "mention", draftFirst: true }] },
    });
    expect(drafting.ok()).toBe(true);
    // What the member can see of the agent's runs, and of the agent's messages in #general.
    const runsSeen = async (by = other) => {
      const listed = await by.get(`${base}/runs?agentId=${agent.id}`);
      expect(listed.ok()).toBe(true);
      return ((await listed.json()) as { runs: unknown[] }).runs.length;
    };
    const agentPostsSeen = async () => {
      const listed = await other.get(`${base}/channels/${general}/messages`);
      expect(listed.ok()).toBe(true);
      const { messages } = (await listed.json()) as { messages: { author: { type: string } }[] };
      return messages.filter((message) => message.author.type === "agent").length;
    };

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    const field = page.getByRole("textbox", {
      name: t("chat", "composer.hintChannel", { channel: "general" }),
    });
    await field.fill(`@${agent.handle} what time do we open on Saturday?`);
    await field.press("Enter");

    // The answer waits as the owner's draft; the member sees neither it nor the run behind it.
    const card = page.getByRole("region", { name: t("chat", "draft.label", { agent: "Kiln" }) });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByText(t("chat", "draft.private"))).toBeVisible();
    expect(await runsSeen()).toBe(0);
    expect(await agentPostsSeen()).toBe(0);

    await card
      .getByRole("textbox", { name: t("chat", "draft.edit", { agent: "Kiln" }) })
      .fill("Saturday 8 to noon.");
    await card.getByRole("button", { name: t("chat", "draft.postEdited") }).click();
    const log = page.getByRole("log", { name: t("chat", "history.label") });
    const answer = log.getByRole("article").filter({ hasText: "Saturday 8 to noon." });
    await expect(answer).toBeVisible();
    await expect(answer.getByText(t("chat", "post.draftEdited", { name: owner.name }))).toBeVisible();
    await expect(card).toHaveCount(0);
    // Posted after an edit: the member reads the answer, and the run (with what the agent first wrote) stays private.
    await expect.poll(agentPostsSeen).toBe(1);
    expect(await runsSeen()).toBe(0);

    // The owner fixes their question in place: no new run, no second answer.
    const question = log.getByRole("article").filter({ hasText: "what time do we open on Saturday?" });
    await question.hover();
    await question.getByRole("button", { name: t("chat", "tools.edit") }).click();
    // While it is edited the article's text is the field's: the field is found on its own.
    const editing = log.getByRole("textbox", { name: t("chat", "edit.label") });
    await editing.fill(`@${agent.handle} what time do we open on Sunday?`);
    await editing.press("Enter");
    const fixed = log.getByRole("article").filter({ hasText: "what time do we open on Sunday?" });
    await expect(fixed.getByText(t("chat", "post.edited"))).toBeVisible();
    await page.waitForTimeout(1500);
    // Counted as the owner: the edited draft's run is theirs alone.
    expect(await runsSeen(api)).toBe(1);
    await expect(page.getByRole("region", { name: t("chat", "draft.label", { agent: "Kiln" }) })).toHaveCount(
      0,
    );

    // A deleted message leaves a mark for everyone, and nobody finds it in search any more.
    const word = `kilnword${Date.now().toString(36)}`;
    await field.fill(`the code is ${word}`);
    await field.press("Enter");
    const secret = log.getByRole("article").filter({ hasText: word });
    await expect(secret).toBeVisible();
    const found = async () => {
      const searched = await other.get(`${base}/search?q=${word}`);
      expect(searched.ok()).toBe(true);
      return ((await searched.json()) as { hits: unknown[] }).hits.length;
    };
    await expect.poll(found).toBeGreaterThan(0);
    await secret.hover();
    await secret.getByRole("button", { name: t("chat", "tools.delete") }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: t("chat", "delete.confirm") })
      .click();
    await expect(log.getByText(t("chat", "post.deleted"))).toBeVisible();
    await expect(log.getByText(word)).toHaveCount(0);
    expect(await found()).toBe(0);

    // The owner lets Kiln answer every message in #general, directly.
    const direct = await api.put(`${base}/agents/${agent.id}/channels`, {
      data: { channels: [{ channelId: general, replyMode: "auto", draftFirst: false }] },
    });
    expect(direct.ok()).toBe(true);

    // Back in #general a message without @ reaches it.
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    // A wide window (the fake model has no hold here): each piece of the answer waits 3 s.
    await field.fill("[[slow:3000]] tell a long story about kiln shelves, cones and the firing schedule");
    await expect(page.getByText(t("chat", "composer.why.auto"), { exact: false })).toBeVisible();
    await field.press("Enter");
    await expect(page.getByRole("region", { name: t("chat", "run.label", { agent: "Kiln" }) })).toBeVisible({
      timeout: 30_000,
    });

    // It is at work: the next message waits for its end, then goes in now with "Send now".
    await field.fill("and the glaze recipe?");
    const when = page.getByRole("group", { name: t("chat", "delivery.label", { agent: "Kiln" }) });
    await when.getByText(t("chat", "delivery.queue")).click();
    await page.getByRole("button", { name: t("chat", "delivery.send") }).click();
    const waiting = log.getByRole("article").filter({ hasText: "and the glaze recipe?" });
    const sendNow = waiting.getByRole("button", { name: t("chat", "queue.now") });
    await expect(sendNow).toBeVisible();
    await sendNow.click();
    await expect(sendNow).toHaveCount(0);
    // One run took both: Kiln answers, and the member reads it.
    await expect.poll(agentPostsSeen, { timeout: 30_000 }).toBeGreaterThan(1);
  });

  test("editorial chat renders highlighted code, copy button, GFM tables/diffs with contrast across themes and accents, and preserves scroll on prepend and streaming", async ({
    page,
    context,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const owner = await seedUser({ workspace: "Editorial Chat Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const other = await apiAs(member);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { general } = await channelsOf(api, owner);
    const agent = await principalAgent(api, owner, { name: "Kiln", channelIds: [general] });

    // Seed 105 messages so the channel has an older page (> PAGE = 100) to prepend.
    const batch = async (from: number, to: number) => {
      for (let i = from; i <= to; i++) {
        const res = await api.post(`${base}/channels/${general}/messages`, {
          data: { body: `History entry #${i}`, clientId: `hist-${i}` },
        });
        expect(res.ok()).toBe(true);
      }
    };
    await batch(1, 105);

    const editorialBody = [
      "Review #general and [[Kiln Spec]] with [guide](https://vanr.test/kiln) and [blocked](javascript:alert(1)).",
      "",
      "```ts",
      "const kilnTemp: number = 1220;",
      "export function targetZone(name: string) {",
      '  return name + ":" + kilnTemp;',
      "}",
      "```",
      "",
      "```diff",
      "--- a/kiln.ts",
      "+++ b/kiln.ts",
      "@@ -1,2 +1,2 @@",
      "-const kilnTemp = 1180;",
      "+const kilnTemp = 1220;",
      "```",
      "",
      "| Zone | Target |",
      "|:-----|-------:|",
      "| Upper | 1220 |",
      "| Lower | 1180 |",
      "",
      "- [ ] Check pyrometer",
      "- [x] Seal damper",
    ].join("\n");

    const posted = await api.post(`${base}/channels/${general}/messages`, {
      data: { body: editorialBody, clientId: "editorial-msg" },
    });
    expect(posted.ok()).toBe(true);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);

    const log = page.getByRole("log", { name: t("chat", "history.label") });
    const tsBlock = log.locator('.chat-code[data-lang="typescript"]');
    await expect(tsBlock).toBeVisible();
    await expect(tsBlock).toHaveAttribute("data-highlighted", "true", { timeout: 15_000 });
    expect(await tsBlock.locator(".chat-code__token").count()).toBeGreaterThan(4);

    // Copy button copies the raw TypeScript snippet and shows localized copied feedback.
    const copyBtn = tsBlock.getByRole("button", { name: t("chat", "code.copyLabel") });
    await copyBtn.click();
    await expect(tsBlock.getByRole("button", { name: t("chat", "code.copiedLabel") })).toHaveAttribute(
      "data-copied",
      "true",
    );
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toContain("const kilnTemp: number = 1220;");

    // GFM table, task list, and URL allowlist render cleanly.
    const table = log.getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("cell", { name: "Upper" })).toBeVisible();
    const checks = log.getByRole("checkbox");
    await expect(checks).toHaveCount(2);
    await expect(checks.nth(0)).not.toBeChecked();
    await expect(checks.nth(1)).toBeChecked();
    await expect(log.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(log.locator('a[href="https://vanr.test/kiln"]')).toHaveCount(1);

    // Diff & highlighted code contrast >= 4.5:1 across light/dark and all 4 accents with data-grain="off".
    const lowestContrast = (elements: Element[]) => {
      const channels = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
      const lum = (color: string) => {
        const [r = 0, g = 0, b = 0] = channels(color).map((each) => {
          const part = each / 255;
          return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      return Math.min(
        ...elements.map((element) => {
          let box: Element | null = element;
          while (box !== null && channels(getComputedStyle(box).backgroundColor)[3] === 0) {
            box = box.parentElement;
          }
          const fg = lum(getComputedStyle(element).color);
          const bg = lum(getComputedStyle(box ?? document.body).backgroundColor);
          return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        }),
      );
    };

    const selectors = [
      '.chat-diff__line[data-diff="add"]',
      '.chat-diff__line[data-diff="del"]',
      '.chat-diff__line[data-diff="hunk"]',
      '.chat-diff__line[data-diff="meta"]',
      '.chat-code[data-lang="typescript"] .chat-code__token',
      ".chat-table th",
      ".chat-table td",
    ];
    for (const theme of ["light", "dark"] as const) {
      for (const accent of ["", "violet", "amber", "sage"] as const) {
        await page.evaluate(
          ({ th, ac }) => {
            const root = document.documentElement;
            root.setAttribute("data-theme", th);
            root.setAttribute("data-grain", "off");
            if (ac === "") root.removeAttribute("data-accent");
            else root.setAttribute("data-accent", ac);
          },
          { th: theme, ac: accent },
        );
        for (const selector of selectors) {
          const ratio = await log.locator(selector).evaluateAll(lowestContrast);
          expect(ratio, `${theme}/${accent || "default"} ${selector}`).toBeGreaterThanOrEqual(4.5);
        }
        // S6: unchecked border + checked fill/checkmark UI contrast >= 3:1 across all themes and accents.
        const boxUiContrast = await log.locator(".chat-task__box").evaluateAll((elements) => {
          const channels = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
          const lum = (color: string) => {
            const [r = 0, g = 0, b = 0] = channels(color).map((each) => {
              const part = each / 255;
              return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const cr = (a: string, b: string) => {
            const [la, lb] = [lum(a), lum(b)];
            return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
          };
          return Math.min(
            ...elements.flatMap((el) => {
              const cs = getComputedStyle(el);
              let host: Element | null = el.parentElement;
              while (host !== null && channels(getComputedStyle(host).backgroundColor)[3] === 0)
                host = host.parentElement;
              const rowBg = getComputedStyle(host ?? document.body).backgroundColor;
              if ((el as HTMLInputElement).checked) {
                const after = getComputedStyle(el, "::after");
                return [cr(cs.backgroundColor, rowBg), cr(after.borderBottomColor, cs.backgroundColor)];
              }
              return [cr(cs.borderTopColor, rowBg), cr(cs.borderTopColor, cs.backgroundColor)];
            }),
          );
        });
        expect(boxUiContrast, `${theme}/${accent || "default"} .chat-task__box`).toBeGreaterThanOrEqual(3);
      }
    }

    // Scroll preservation on older-page prepend: scroll to top, record anchor row, click "Show earlier messages".
    const scroller = page.locator(".chat__scroll");
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    const olderButton = page.getByRole("button", { name: t("chat", "history.older") });
    await expect(olderButton).toBeVisible();
    const anchor = log.getByRole("article").filter({ hasText: "History entry #7" }).first();
    await expect(anchor).toBeVisible();
    const anchorBeforeY = (await anchor.boundingBox())?.y ?? 0;

    await olderButton.click();
    // Wait until older messages load (the button disappears once all 105 are loaded) and scrollTop shifts down.
    await expect(olderButton).toHaveCount(0, { timeout: 15_000 });
    const afterPrepend = await scroller.evaluate((el) => ({
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
    }));
    // Must not reset to 0 and must not yank to the bottom!
    expect(afterPrepend.top).toBeGreaterThan(50);
    expect(afterPrepend.max - afterPrepend.top).toBeGreaterThan(200);
    const anchorAfterY = (await anchor.boundingBox())?.y ?? 0;
    expect(Math.abs(anchorAfterY - anchorBeforeY)).toBeLessThan(80);

    // Scroll preservation while another person triggers a streaming agent run: stay scrolled up.
    const readingTop = await scroller.evaluate((el) => {
      el.scrollTop = 180;
      return el.scrollTop;
    });
    const triggered = await other.post(`${base}/channels/${general}/messages`, {
      data: {
        body: `@${agent.handle} [[slow:800]] stream a long kiln update`,
        clientId: `stream-${Date.now()}`,
      },
    });
    expect(triggered.ok()).toBe(true);
    // Unseen pill shows up because the person is scrolled up; scrollTop stays preserved through streaming!
    const unseen = log.locator(".chat-unseen");
    await expect(unseen).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("region", { name: t("chat", "run.label", { agent: "Kiln" }) })).toBeAttached({
      timeout: 20_000,
    });
    const topDuringStream = await scroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(topDuringStream - readingTop)).toBeLessThan(40);

    // Clicking the unseen pill returns to the bottom and stays anchored at the end.
    await unseen.click();
    await expect(unseen).toHaveCount(0);
    const atBottom = await scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    expect(atBottom).toBeLessThan(48);

    // S1: a 20px upward wheel within NEAR_END_PX (48px) stays detached when a new message arrives.
    const boxRect = await scroller.boundingBox();
    if (boxRect === null) throw new Error("missing scroller box");
    await page.mouse.move(boxRect.x + boxRect.width / 2, boxRect.y + boxRect.height / 2);
    await page.mouse.wheel(0, -20);
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeGreaterThan(0);
    const topAfterSmallWheel = await scroller.evaluate((el) => el.scrollTop);
    const followUp = await other.post(`${base}/channels/${general}/messages`, {
      data: { body: "Arrived after 20px wheel-up", clientId: `wheel-${Date.now()}` },
    });
    expect(followUp.ok()).toBe(true);
    await expect(unseen).toBeVisible({ timeout: 15_000 });
    expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - topAfterSmallWheel)).toBeLessThan(5);
  });

  test("read only once the tab is visible", async ({ page, t, seedUser, signIn, apiAs }) => {
    const owner = await seedUser({ workspace: "Visibility Read Journey" });
    const colleague = await seedUser({ joins: { by: owner } });
    const ownerApi = await apiAs(owner);
    const colleagueApi = await apiAs(colleague);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { general } = await channelsOf(ownerApi, owner);
    const unreadInGeneral = async () => {
      const listed = (await (await ownerApi.get(`${base}/channels`)).json()) as {
        channels: { id: string; unreadCount: number }[];
      };
      return listed.channels.find((channel) => channel.id === general)?.unreadCount ?? -1;
    };

    await page.addInitScript(() => {
      let state: DocumentVisibilityState = "visible";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => state !== "visible",
      });
      (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility = (
        next,
      ) => {
        state = next;
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event(next === "visible" ? "focus" : "blur"));
      };
    });

    const readPath = `/api/v1/workspaces/${owner.workspace.id}/channels/${general}/read`;
    let readPosts = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === readPath) readPosts += 1;
    });

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    // An empty channel renders the empty placeholder until the first message mounts the log.
    await expect(page.getByText(t("chat", "history.emptyChannel"))).toBeVisible();

    // Hide the tab once the channel is mounted and ready, before the new message arrives.
    readPosts = 0;
    await page.evaluate(() =>
      (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility(
        "hidden",
      ),
    );

    const sent = await colleagueApi.post(`${base}/channels/${general}/messages`, {
      data: { body: "Press check ready", clientId: `vis-${Date.now()}` },
    });
    expect(sent.ok()).toBe(true);
    const log = page.getByRole("log", { name: t("chat", "history.label") });
    await expect(log.getByText("Press check ready")).toBeVisible();

    // Let React effects flush while the tab remains hidden.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    expect(readPosts).toBe(0);
    expect(await unreadInGeneral()).toBe(1);

    const [readResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === readPath,
      ),
      page.evaluate(() =>
        (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility(
          "visible",
        ),
      ),
    ]);
    expect(readResponse.ok()).toBe(true);
    await expect.poll(unreadInGeneral).toBe(0);
  });
});
