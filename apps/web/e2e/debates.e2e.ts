// Debates end to end, against the real server and its runtime with the fake model. Sectors sit at the table
// (no agent is made for it): each speaks through its own model call, with no agent, and the workspace's
// Principal Agent writes the synthesis. In one, the owner puts a question to the Sales and Finance sectors
// and a member from the debates page, in that speaking order, and finds it among the running debates, with
// the member waited on at its table; the member's own list shows it as their turn. In the other, the sectors answer as
// their descriptions script them, the member gives a position on their turn, the Principal Agent writes the
// synthesis, and the owner reads the verdict, now with the sectors' names, and accepts it. In the third, a
// member at the table votes and vetoes a verdict that then creates nothing, and the owner turns another
// verdict into a wiki page, which exists only once they approve it.
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

/**
 * The Sales and Finance sectors of the workspace, made by its owner. The fake model gives each sector the
 * position its description scripts (`[[debate:...]]`, read from the sector's turn prompt).
 */
async function seatSectors(api: APIRequestContext, base: string, script = "") {
  const ids: string[] = [];
  for (const name of ["Sales", "Finance"]) {
    const made = await api.post(`${base}/sectors`, { data: { name, description: script } });
    expect(made.ok()).toBe(true);
    ids.push(((await made.json()) as { sector: { id: string } }).sector.id);
  }
  return ids;
}

test.describe("the debates", () => {
  // Opening hands round 0 to the runtime: more than the usual 30 s on a busy machine.
  test.setTimeout(90_000);

  test("a debate between two sectors and a person starts and waits on the person", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Debate Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const [sales, finance] = await seatSectors(api, base);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/debates`);
    await expect(page.getByText(t("debates", "list.empty"))).toBeVisible();
    await page
      .getByRole("button", { name: t("debates", "list.start") })
      .first()
      .click();
    const form = page.getByRole("form", { name: t("debates", "start.title") });
    await form
      .getByRole("textbox", { name: t("debates", "start.question") })
      .fill("Do we rent a second press?");
    // No agent is offered: the table is the sectors and the people.
    await expect(form.getByRole("switch", { name: /Principal/ })).toHaveCount(0);
    await form.getByRole("switch", { name: "Sales" }).click();
    await form.getByRole("switch", { name: "Finance" }).click();
    await form.getByRole("switch", { name: member.name }).click();
    await expect(
      form.getByRole("switch", { name: t("debates", "start.seat", { order: 3, name: member.name }) }),
    ).toBeVisible();
    await expect(form.getByText(t("debates", "start.estimate.pick"))).toHaveCount(0);
    await form.getByRole("button", { name: t("debates", "start.submit") }).click();
    await expect(page).toHaveURL(/\/debates\/[^/]+$/);

    const table = page.getByRole("list", { name: t("debates", "row.seats") });
    await expect(
      table.getByRole("listitem").filter({ hasText: member.name }).getByText(t("debates", "row.waited")),
    ).toBeVisible();

    await page.goto(`/workspace/${owner.workspace.id}/debates`);
    const running = page.getByRole("list", { name: t("debates", "list.group.running") });
    await expect(running.getByRole("link", { name: /Do we rent a second press\?/ })).toBeVisible();

    const { debates } = (await (await api.get(`${base}/debates`)).json()) as {
      debates: {
        title: string;
        goal: string;
        agentIds: string[];
        sectorIds: string[];
        speakers: { type: string; id: string }[];
        waitingUserIds: string[];
      }[];
    };
    const made = debates.find((debate) => debate.title === "Do we rent a second press?");
    expect(made?.goal).toBe("Do we rent a second press?");
    expect(made?.agentIds).toEqual([]);
    expect(made?.sectorIds).toEqual([sales, finance]);
    expect(made?.speakers.slice(0, 2)).toEqual([
      { type: "sector", id: sales },
      { type: "sector", id: finance },
    ]);
    expect(made?.speakers.map((speaker) => speaker.type)).toEqual(["sector", "sector", "person"]);
    expect(made?.waitingUserIds.length).toBe(1);

    await signIn(member);
    await page.goto(`/workspace/${owner.workspace.id}/debates`);
    const mine = page
      .getByRole("list", { name: t("debates", "list.group.running") })
      .getByRole("link", { name: /Do we rent a second press\?/ });
    await expect(mine).toBeVisible();
    await expect(mine.getByText(t("debates", "state.yourTurn"))).toBeVisible();
  });

  // The title stays as `coverage.ts` names it (journey 22), though the table is now two sectors.
  test("two agents and a person argue a vote and the owner reads and accepts the verdict", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Verdict Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    // The fake model gives each sector the position its description scripts.
    const [sales, finance] = await seatSectors(api, base, "[[debate:Yes|Yes]]");

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/debates`);
    await page
      .getByRole("button", { name: t("debates", "list.start") })
      .first()
      .click();
    const form = page.getByRole("form", { name: t("debates", "start.title") });
    await form
      .getByRole("textbox", { name: t("debates", "start.question") })
      .fill("Do we open a second shop?");
    await form.getByRole("switch", { name: "Sales" }).click();
    await form.getByRole("switch", { name: "Finance" }).click();
    await form.getByRole("switch", { name: member.name }).click();
    // How it runs is one row of the form: its settings open as a sub-view, and the picks stay.
    await form.getByRole("link", { name: new RegExp(`^${t("debates", "start.runs")}`) }).click();
    await form.getByRole("textbox", { name: t("debates", "start.options") }).fill("Yes\nNo");
    await form.getByRole("combobox", { name: t("debates", "start.rounds") }).click();
    await page.getByRole("option", { name: t("debates", "start.rounds.vote") }).click();
    await form.getByRole("button", { name: t("debates", "start.submit") }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Do we open a second shop?" })).toBeVisible();
    const address = page.url();
    // Nobody steers but who opened it: the owner can conclude, and it waits on the member.
    await expect(page.getByRole("button", { name: t("debates", "steer.conclude") })).toBeVisible();
    await expect(page.getByText(t("debates", "page.blind"))).toBeVisible();

    await signIn(member);
    await page.goto(address);
    const turn = page.getByRole("group", { name: t("debates", "turn.title") });
    await expect(turn).toBeVisible();
    await expect(page.getByRole("button", { name: t("debates", "steer.conclude") })).toHaveCount(0);
    await turn.getByRole("combobox", { name: t("debates", "turn.answer") }).click();
    await page.getByRole("option", { name: "Yes", exact: true }).click();
    await turn.getByRole("combobox", { name: t("debates", "turn.confidence") }).click();
    await page
      .getByRole("option", { name: t("debates", "turn.confidence.value", { value: 80 }), exact: true })
      .click();
    await turn.getByRole("textbox", { name: t("debates", "turn.text") }).fill("Demand is there.");
    await turn.getByRole("button", { name: t("debates", "turn.send") }).click();
    await expect(page.getByText(t("debates", "turn.sent"), { exact: true })).toBeVisible();

    // The round closes, the Principal Agent writes the synthesis, and the page follows without a reload.
    const synthesis = page.getByRole("group", { name: t("debates", "out.title") });
    await expect(synthesis).toBeVisible({ timeout: 45_000 });
    await signIn(owner);
    await page.goto(address);
    await expect(synthesis).toBeVisible();
    const grid = page.getByRole("table");
    // Closed: the sectors' names are revealed beside their letters, and the majority is theirs.
    await expect(grid.getByRole("rowheader", { name: /Sales/ })).toBeVisible();
    await expect(grid.getByRole("rowheader", { name: /Finance/ })).toBeVisible();
    // The member's own position, as they gave it: the answer and how sure they were.
    const memberRow = grid
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: member.name }) });
    await expect(memberRow.getByRole("link", { name: "Yes", exact: true })).toBeVisible();
    await expect(memberRow.getByText(t("debates", "pos.confidence", { value: 80 }))).toBeVisible();
    // The server's majority of the round: every answer was Yes.
    const lead = t("debates", "pos.lead", { answer: "Yes", count: 7, total: 8 })
      .replace("7", "COUNT")
      .replace("8", "TOTAL");
    const leadPattern = new RegExp(
      `^${lead
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace("COUNT", "(\\d+)")
        .replace("TOTAL", "\\1")}$`,
    );
    await expect(grid.getByRole("row").last().getByText(leadPattern)).toBeVisible();
    await expect(page.getByText(t("debates", "verdict.pending"))).toBeVisible();
    await page.getByRole("button", { name: t("debates", "verdict.accept") }).click();
    await expect(
      page.getByText(
        new RegExp(
          t("debates", "verdict.acceptedBy", { name: owner.name, when: "" }).trim().replace(/,$/, ""),
        ),
      ),
    ).toBeVisible();
    await expect(page.getByRole("group", { name: t("debates", "turn.title") })).toHaveCount(0);

    const answer = await api.get(`${base}/debates`);
    const { debates } = (await answer.json()) as {
      debates: { title: string; status: string; verdictState: { state: string } | null }[];
    };
    const made = debates.find((debate) => debate.title === "Do we open a second shop?");
    expect(made?.status).toBe("done");
    expect(made?.verdictState?.state).toBe("accepted");
    const detail = (await (await api.get(`${base}/debates/${address.split("/").pop()}`)).json()) as {
      leadAgentId: string | null;
      posts: {
        kind: string;
        author: { type: string; id: string } | null;
        claimData: { answer: string; confidence: number | null } | null;
      }[];
    };
    // Each sector spoke for itself, and the Principal Agent signed the synthesis.
    const turns = detail.posts.filter((post) => post.kind === "turn").map((post) => post.author);
    expect(turns).toEqual(
      expect.arrayContaining([
        { type: "sector", id: sales },
        { type: "sector", id: finance },
      ]),
    );
    const principal = (await (await api.get(`${base}/agents/principal`)).json()) as { id: string };
    expect(detail.leadAgentId).toBe(principal.id);
    expect(detail.posts.find((post) => post.kind === "synthesis")?.author).toEqual({
      type: "agent",
      id: principal.id,
    });
    // The member's own post, found by who they are.
    const memberApi = await apiAs(member);
    const session = (await (await memberApi.get("/api/auth/get-session")).json()) as { user: { id: string } };
    const position = detail.posts.find(
      (post) => post.author?.id === session.user.id && post.claimData !== null,
    );
    expect(position?.claimData).toMatchObject({ answer: "Yes", confidence: 0.8 });
  });

  test("a person vetoes one verdict, and the owner turns another into a wiki page only by approving it", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Veto Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const sectorIds = await seatSectors(api, base, "[[debate:Yes|Yes]]");
    const pageTitles = async () => {
      const { pages } = (await (await api.get(`${base}/wiki/pages`)).json()) as {
        pages: { title: string }[];
      };
      return pages.map((each) => each.title);
    };

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/debates`);
    await page
      .getByRole("button", { name: t("debates", "list.start") })
      .first()
      .click();
    const form = page.getByRole("form", { name: t("debates", "start.title") });
    await form.getByRole("textbox", { name: t("debates", "start.question") }).fill("Do we close on Mondays?");
    await form.getByRole("switch", { name: "Sales" }).click();
    await form.getByRole("switch", { name: "Finance" }).click();
    await form.getByRole("switch", { name: member.name }).click();
    await form.getByRole("combobox", { name: t("debates", "start.roleOf", { name: "Finance" }) }).click();
    await page.getByRole("option", { name: t("debates", "role.devil") }).click();
    // How it runs is one row of the form: its settings open as a sub-view, and the picks stay.
    await form.getByRole("link", { name: new RegExp(`^${t("debates", "start.runs")}`) }).click();
    await form.getByRole("textbox", { name: t("debates", "start.options") }).fill("Yes\nNo");
    await form.getByRole("combobox", { name: t("debates", "start.rounds") }).click();
    await page.getByRole("option", { name: t("debates", "start.rounds.vote") }).click();
    await form.getByRole("button", { name: t("debates", "start.submit") }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Do we close on Mondays?" })).toBeVisible();
    const vetoed = page.url();
    const vetoedId = vetoed.split("/").pop() ?? "";

    await signIn(member);
    await page.goto(vetoed);
    const turn = page.getByRole("group", { name: t("debates", "turn.title") });
    await turn.getByRole("combobox", { name: t("debates", "turn.answer") }).click();
    await page.getByRole("option", { name: "No", exact: true }).click();
    await turn.getByRole("textbox", { name: t("debates", "turn.text") }).fill("Mondays bring the regulars.");
    await turn.getByRole("button", { name: t("debates", "turn.send") }).click();
    await expect(page.getByRole("group", { name: t("debates", "out.title") })).toBeVisible({
      timeout: 45_000,
    });
    const vote = page.getByRole("group", { name: t("debates", "vote.title") });
    await vote.getByRole("combobox", { name: t("debates", "vote.answer") }).click();
    await page.getByRole("option", { name: "No", exact: true }).click();
    await vote.getByRole("button", { name: t("debates", "vote.send") }).click();
    await expect(vote.getByText(t("debates", "vote.mine", { answer: "No" }))).toBeVisible();
    await page.getByRole("button", { name: t("debates", "veto.open") }).click();
    const veto = page.getByRole("dialog", { name: t("debates", "veto.title") });
    await veto
      .getByRole("textbox", { name: t("debates", "veto.reason") })
      .fill("The regulars weren't asked.");
    await veto.getByRole("button", { name: t("debates", "veto.confirm") }).click();
    await expect(page.getByText(/The regulars weren't asked\./)).toBeVisible();

    await signIn(owner);
    await page.goto(vetoed);
    await expect(page.getByText(/The regulars weren't asked\./)).toBeVisible();
    await expect(page.getByRole("button", { name: t("debates", "verdict.accept") })).toHaveCount(0);
    await expect(page.getByText(t("debates", "dest.new"))).toHaveCount(0);
    const refused = await api.post(`${base}/debates/${vetoedId}/destinations`, {
      data: { kind: "wiki", title: "Monday hours", body: "Closed on Mondays." },
    });
    expect(refused.status()).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("debate.vetoed");
    const first = (await (await api.get(`${base}/debates/${vetoedId}`)).json()) as {
      veto: { reason: string } | null;
      destinations: unknown[];
      issues: unknown[];
    };
    expect(first.veto?.reason).toBe("The regulars weren't asked.");
    expect(first.destinations).toEqual([]);
    expect(first.issues).toEqual([]);
    expect(await pageTitles()).not.toContain("Monday hours");

    const opened = await api.post(`${base}/debates`, {
      data: {
        title: "Do we print a catalogue?",
        goal: "Yes or no.",
        agentIds: [],
        sectorIds,
        rounds: 0,
        options: ["Yes", "No"],
      },
    });
    expect(opened.status()).toBe(201);
    const approvedId = ((await opened.json()) as { id: string }).id;
    await expect
      .poll(
        async () =>
          ((await (await api.get(`${base}/debates/${approvedId}`)).json()) as { status: string }).status,
        { timeout: 45_000 },
      )
      .toBe("done");
    await page.goto(`/workspace/${owner.workspace.id}/debates/${approvedId}`);
    await page.getByRole("button", { name: t("debates", "verdict.accept") }).click();
    const destinations = page.getByRole("group", { name: t("debates", "dest.title") });
    await destinations.getByRole("button", { name: t("debates", "dest.new") }).click();
    await destinations.getByRole("textbox", { name: t("debates", "dest.new.title") }).fill("Catalogue plan");
    await destinations
      .getByRole("textbox", { name: t("debates", "dest.new.body") })
      .fill("We print one this spring.");
    await destinations.getByRole("button", { name: t("debates", "dest.new.send") }).click();
    const proposal = destinations.getByRole("article", {
      name: `${t("debates", "dest.kind.wiki")}: Catalogue plan`,
    });
    await expect(proposal.getByText(t("debates", "dest.status.proposed"))).toBeVisible();
    expect(await pageTitles()).not.toContain("Catalogue plan");
    await proposal.getByRole("button", { name: t("debates", "dest.create.wiki") }).click();
    await expect(proposal.getByRole("link", { name: t("debates", "dest.open") })).toBeVisible();
    expect(await pageTitles()).toContain("Catalogue plan");
  });

  test("an agent suggests a debate in chat, one suggestion is dismissed, and an accepted one opens with its suggestion origin", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Suggestion Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const listed = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = listed.channels.find((channel) => channel.isGeneral)?.id ?? "";
    const agent = await principalAgent(api, owner, { name: "Arbiter", channelIds: [general] });

    const suggest = async (title: string, goal: string) => {
      const directive = JSON.stringify({ title, goal, agents: [agent.handle], open: false });
      const sent = await api.post(`${base}/channels/${general}/messages`, {
        data: {
          body: `@${agent.handle} propose this [[tool:open_debate ${directive}]]`,
          clientId: `suggest-${Date.now()}-${title}`,
        },
      });
      expect(sent.ok()).toBe(true);
      let messageId = "";
      await expect
        .poll(
          async () => {
            const { messages } = (await (await api.get(`${base}/channels/${general}/messages`)).json()) as {
              messages: { id: string; meta: { debateSuggestion?: { title: string; state?: string } } }[];
            };
            const found = messages.find((msg) => msg.meta.debateSuggestion?.title === title);
            if (found === undefined) return null;
            messageId = found.id;
            return found.meta.debateSuggestion?.state ?? "pending";
          },
          { timeout: 30_000 },
        )
        .toBe("pending");
      return messageId;
    };

    const dismissedMsgId = await suggest("Paint the lobby", "Should we paint it sage?");
    const acceptedMsgId = await suggest("Buy a cutter", "Should we buy a new paper cutter?");

    // The web chat UI does not render a suggestion card yet; exercise the suggestion endpoints directly.
    const dismissed = await api.post(`${base}/debate-suggestions/${dismissedMsgId}/dismiss`, { data: {} });
    expect(dismissed.ok()).toBe(true);
    expect(((await dismissed.json()) as { suggestion: { state: string } }).suggestion.state).toBe(
      "dismissed",
    );

    const accepted = await api.post(`${base}/debate-suggestions/${acceptedMsgId}/accept`, { data: {} });
    expect(accepted.status()).toBe(201);
    const body = (await accepted.json()) as {
      debate: { id: string };
      suggestion: { state: string; debateId: string | null };
    };
    expect(body.suggestion.state).toBe("accepted");
    expect(body.suggestion.debateId).toBe(body.debate.id);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/debates/${body.debate.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Buy a cutter" })).toBeVisible();
    await expect(page.getByText(t("debates", "page.fromSuggestion", { name: agent.name }))).toBeVisible();
  });
});
