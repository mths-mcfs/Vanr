// Threads end to end, against the real server and its runtime with the fake model: a person opens a
// thread on a message beside the channel, an agent answers inside it, the thread shows in the list
// and on its own page, and the person who started it closes it.
import { expect, test } from "./fixtures.ts";

test.describe("threads", () => {
  test.setTimeout(90_000);

  test("reply in a thread, get an agent's answer there, find it in the list and close it", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Thread Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    const handle = `loom${Date.now().toString(36)}`;
    const created = await api.post(`${base}/agents`, {
      data: { name: "Loom", handle, role: "assistant", channelIds: [general] },
    });
    expect(created.ok()).toBe(true);
    const posted = await api.post(`${base}/channels/${general}/messages`, {
      data: { body: "Which thread count for the linen run?", clientId: `thread-root-${handle}` },
    });
    expect(posted.ok()).toBe(true);
    const root = (await posted.json()) as { id: string };

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    const message = page.getByRole("article").filter({ hasText: "Which thread count for the linen run?" });
    await message.hover();
    await message.getByRole("button", { name: t("chat", "tools.thread") }).click();

    const panel = page.getByRole("region", { name: t("chat", "thread.label") });
    await expect(panel.getByText(t("chat", "thread.noReplies"))).toBeVisible();
    const field = panel.getByRole("textbox", { name: t("chat", "thread.hint") });
    await field.fill(`@${handle} what do you suggest?`);
    await field.press("Enter");
    // The agent answers inside the thread, not in the channel.
    // The posted answer, not the live text it streams as first.
    await expect(panel.getByRole("article").filter({ hasText: /Got the request/ })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("log", { name: t("chat", "history.label"), exact: true }).getByText(/Got the request/),
    ).toHaveCount(0);
    const answered = page
      .getByRole("log", { name: t("chat", "history.label"), exact: true })
      .getByRole("article")
      .filter({
        hasText: "Which thread count for the linen run?",
      });
    await expect(
      answered.getByRole("button", { name: t("chat", "thread.replies", { count: 2 }) }),
    ).toBeVisible({
      timeout: 30_000,
    });

    // The list shows it; its page shows it whole, and whoever started it closes it there.
    await page.goto(`/workspace/${owner.workspace.id}/threads`);
    const list = page.getByRole("list", { name: t("chat", "threads.rows") });
    await list.getByRole("link", { name: /Which thread count for the linen run/ }).click();
    await expect(page).toHaveURL(new RegExp(`/threads/${root.id}$`));
    const whole = page.getByRole("region", { name: t("chat", "thread.label") });
    await expect(whole.getByRole("article").filter({ hasText: /Got the request/ })).toBeVisible();

    // Whoever is at the end stays there as an answer streams, until they scroll up.
    const history = whole.locator(".chat-thread__scroll");
    const below = () => history.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);
    const reply = whole.getByRole("textbox", { name: t("chat", "thread.hint") });
    await reply.fill(`@${handle} [[slow:700]] ${"warp ".repeat(30)}${"\n\nweft".repeat(24)}`);
    await reply.press("Enter");
    const words = whole.getByTestId("run-text");
    await expect(words).toContainText(/warp/, { timeout: 30_000 });
    await expect.poll(below).toBeLessThan(2);
    await history.hover();
    await page.mouse.wheel(0, -200);
    await expect.poll(below).toBeGreaterThan(150);
    await expect(words).toContainText(/(warp\W+){12}/);
    expect(await below()).toBeGreaterThan(150);
    await expect(words).toHaveCount(0, { timeout: 30_000 });
    // Opened again, now longer than the screen, it starts at the message that began it, even when that one
    // is edited before the first page is in.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/messages\?.*threadId=/, async (route) => {
      await held;
      await route.continue();
    });
    await page.reload();
    await expect(whole.locator("[aria-busy]")).toBeVisible();
    // The field shows once the edit brought the message, with its page still held.
    await expect(async () => {
      const body = `Which thread count for the linen run? ${Date.now()}`;
      expect((await api.patch(`${base}/messages/${root.id}`, { data: { body } })).ok()).toBe(true);
      await expect(reply).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 20_000 });
    await expect(whole.getByRole("article")).toHaveCount(0);
    release();
    await expect(whole.getByRole("article").filter({ hasText: /weft/ }).first()).toBeAttached();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    expect(await history.evaluate((box) => box.scrollTop)).toBe(0);
    await expect(whole.getByRole("article").first()).toBeInViewport();
    expect(await below()).toBeGreaterThan(150);
    // Scrolled to its end, it follows the next answer.
    await history.hover();
    await page.mouse.wheel(0, 10_000);
    await expect.poll(below).toBeLessThan(2);
    const before = await history.evaluate((box) => box.scrollHeight);
    await reply.fill(`@${handle} [[slow:500]] ${"warp ".repeat(30)}`);
    await reply.press("Enter");
    await expect(words).toContainText(/(warp\W+){12}/, { timeout: 30_000 });
    expect(await history.evaluate((box) => box.scrollHeight)).toBeGreaterThan(before + 60);
    await expect.poll(below).toBeLessThan(2);
    await expect(words).toHaveCount(0, { timeout: 30_000 });

    await whole.getByRole("button", { name: t("chat", "thread.shut") }).click();
    await expect(whole.getByText(t("chat", "thread.state.closed"))).toBeVisible();
    await page.goto(`/workspace/${owner.workspace.id}/threads`);
    await page.getByRole("tab", { name: t("chat", "threads.tab.closed") }).click();
    await expect(list.getByRole("link", { name: /Which thread count for the linen run/ })).toBeVisible();
  });

  test("a page that can't be read for a while leaves the reader's place to the reader", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Thread Outage" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as { channels: { id: string }[] };
    const channel = channels[0]?.id ?? "";
    let sent = 0;
    const post = async (body: string, threadId?: string) => {
      const data = { body, clientId: `outage-${sent++}`, ...(threadId !== undefined && { threadId }) };
      const answer = await api.post(`${base}/channels/${channel}/messages`, { data });
      expect(answer.ok()).toBe(true);
      return ((await answer.json()) as { id: string }).id;
    };
    const root = await post("The root");
    for (let i = 0; i < 25; i++) await post(`reply ${i}`, root);
    await signIn(owner);
    const history = page.locator(".chat-thread__scroll");
    const below = () => history.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);
    const failed = history.getByRole("alert");
    const pages = /\/messages\?.*threadId=/;
    // Where the person is when the page stops being read, and whether the thread is closed and opened meanwhile.
    for (const [wheel, reopened] of [
      [300, false],
      [0, true],
      [10_000, false],
    ] as const) {
      await page.goto(`/workspace/${owner.workspace.id}/channel/${channel}?thread=${root}`);
      await expect(history.getByText("reply 24")).toBeAttached();
      await history.hover();
      await page.mouse.wheel(0, wheel);
      if (wheel > 0) await expect.poll(() => history.evaluate((box) => box.scrollTop)).toBeGreaterThan(250);
      await page.route(pages, (route) => route.fulfill({ status: 500, json: { error: "internal" } }));
      // What arrives has the page read again.
      await post("one more", root);
      await expect(failed).toBeVisible({ timeout: 30_000 });
      if (reopened) {
        await page.getByRole("button", { name: t("chat", "thread.hide") }).click();
        await page.getByRole("button", { name: t("chat", "thread.replies", { count: sent - 1 }) }).click();
        await expect(failed).toBeVisible({ timeout: 30_000 });
      }
      await page.unroute(pages);
      await failed.getByRole("button").click();
      await expect(history.getByText("reply 24")).toBeAttached();
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      if (wheel === 10_000) expect(await below()).toBeLessThan(2);
      else expect(await below()).toBeGreaterThan(150);
    }
  });
});
