// The control center end to end, against the real server and its runtime with the fake model: the Principal
// Agent asks to post in another channel, the person who asked approves it on the approvals page and undoes the
// queued post from the approval's receipt.
import type { APIRequestContext } from "@playwright/test";
import { expect, type SeededMember, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

type Setup = {
  api: APIRequestContext;
  workspaceId: string;
  general: string;
  handle: string;
  post: (text: string) => Promise<void>;
};

/** A workspace with #general and #announce, and the workspace's Principal Agent in both. */
async function agentAsking(api: APIRequestContext, owner: SeededMember): Promise<Setup> {
  const workspaceId = owner.workspace.id;
  const base = `/api/v1/workspaces/${workspaceId}`;
  const listed = await api.get(`${base}/channels`);
  expect(listed.ok()).toBe(true);
  const { channels } = (await listed.json()) as { channels: { id: string; isGeneral: boolean }[] };
  const general = channels.find((channel) => channel.isGeneral)?.id;
  if (general === undefined) throw new Error("no #general");
  const created = await api.post(`${base}/channels`, { data: { name: "announce", visibility: "public" } });
  expect(created.ok()).toBe(true);
  const announce = ((await created.json()) as { id: string }).id;
  const { handle } = await principalAgent(api, owner, { channelIds: [general, announce] });
  let sent = 0;
  const post = async (text: string) => {
    sent += 1;
    const directive = JSON.stringify({ channel: "#announce", text });
    const answer = await api.post(`${base}/channels/${general}/messages`, {
      data: {
        body: `@${handle} tell them [[tool:post_message ${directive}]]`,
        clientId: `control-${handle}-${sent}`,
      },
    });
    expect(answer.ok()).toBe(true);
  };
  return { api, workspaceId, general, handle, post };
}

test.describe("the control center", () => {
  // The run asks, waits for the decision and carries it out: more than the usual 30 s on a busy machine.
  test.setTimeout(90_000);

  test("approve an agent's post, then undo it from the receipt before it goes out", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Control Journey" });
    const { post } = await agentAsking(await apiAs(owner), owner);
    await post("The press is back online.");

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/approvals`);
    const card = page.getByRole("article", {
      name: t("control", "title.post_message", { channel: "#announce" }),
    });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByText("The press is back online.")).toBeVisible();
    await expect(card.getByText(t("control", "effect.K2"))).toBeVisible();

    // Approve: the card says who approved, and the run carries it out.
    await card.getByRole("button", { name: t("control", "allow.send") }).click();
    await expect(
      card.getByText(
        t("control", "card.decidedBy", { status: t("control", "status.approved"), name: owner.name }),
      ),
    ).toBeVisible();
    await expect(card.getByText(t("control", "result.done"))).toBeVisible({ timeout: 30_000 });

    // Undo: the post waits in the send queue, and undoing it there cancels it.
    const receipt = card.getByRole("region", { name: t("control", "receipt.label") });
    await expect(
      receipt.getByText(t("control", "queued.message_posted", { title: "#announce" })),
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(receipt.getByRole("timer")).toBeVisible();
    await receipt.getByRole("button", { name: t("control", "receipt.undo") }).click();
    await expect(receipt.getByText(t("control", "receipt.canceled", { name: owner.name }))).toBeVisible();
    await expect(receipt.getByRole("button", { name: t("control", "receipt.undo") })).toHaveCount(0);

    // After a reload the decision and the cancel are still there: they came from the server.
    await page.reload();
    // The page's own link: the shell's column has one to the decisions already made, with a name like it.
    await page
      .getByRole("main")
      .getByRole("link", { name: t("control", "approvals.decided") })
      .click();
    const decided = page.getByRole("article", {
      name: t("control", "title.post_message", { channel: "#announce" }),
    });
    await expect(
      decided
        .getByRole("region", { name: t("control", "receipt.label") })
        .getByText(t("control", "receipt.canceled", { name: owner.name })),
    ).toBeVisible();
  });

  test("a member sees the request and who decides it, without the decision", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Member View Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const { post } = await agentAsking(await apiAs(owner), owner);
    await post("Closing early today.");

    await signIn(member);
    await page.goto(`/workspace/${owner.workspace.id}/approvals`);
    const card = page.getByRole("article", {
      name: t("control", "title.post_message", { channel: "#announce" }),
    });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByText(t("control", "card.waitingFor", { name: owner.name }))).toBeVisible();
    await expect(card.getByRole("button", { name: t("control", "allow.send") })).toHaveCount(0);
    await expect(card.getByRole("switch")).toHaveCount(0);
  });
});
