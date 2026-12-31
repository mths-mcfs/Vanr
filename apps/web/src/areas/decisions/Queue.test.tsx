import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../test/app.tsx";
import { item } from "./fixtures.ts";
import { decisionsServer, WORKSPACE } from "./testing.test.ts";

const QUEUE = `/workspace/${WORKSPACE}/decisions`;

const open = async (setup?: (fake: ReturnType<typeof decisionsServer>) => void, path: string = QUEUE) => {
  const fake = decisionsServer();
  setup?.(fake);
  const app = await renderApp({ path, signedInAs: "usr_ana", server: fake.server });
  return { app, ...fake };
};

const listCalls = (server: ReturnType<typeof decisionsServer>["server"]) =>
  server.calls
    .filter((call) => call.method === "listDecisions" && call.params.limit === "50")
    .map((call) => call.params);

const group = async (name: string) => within(await screen.findByRole("article", { name }));

describe("what waits for the person", () => {
  test("each waiting item is a group: what is asked, where it came from, why it stopped, and its answers", async () => {
    await open();
    const list = within(await screen.findByRole("list", { name: "Waiting for you" }));
    for (const title of [
      "Post in #print-queue",
      "Do we refund a misprinted rush order?",
      "Which paper for the Hartley job?",
      "Do we take weekend rush jobs?",
      "Ink suppliers",
      "Press checklist",
      "Customer wants to talk about an invoice",
    ])
      expect(await list.findByRole("heading", { level: 2, name: title })).toBeDefined();

    const gap = await group("Do we refund a misprinted rush order?");
    expect(await gap.findByText("Print room · Knowledge gap")).toBeDefined();
    expect(
      gap.getByRole("link", { name: "Do we refund a misprinted rush order?" }).getAttribute("href"),
    ).toBe(`/workspace/${WORKSPACE}/decisions/dec_gap`);
    expect(gap.getByRole("link", { name: /^Why it stopped/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/decisions/dec_gap`,
    );
    expect(gap.getByText("No rule covers this case")).toBeDefined();
    expect(gap.queryByRole("link", { name: "Conversation" }) === null).toBe(true);

    const ask = await group("Which paper for the Hartley job?");
    expect(ask.getByText("due today")).toBeDefined();
    const main = within(screen.getByRole("main"));
    expect(main.queryByRole("figure") === null).toBe(true);
    expect(main.queryByRole("tab") === null).toBe(true);
    const titles = main.getAllByRole("heading", { level: 1 });
    expect(titles.map((title) => [title.textContent, title.className])).toEqual([
      ["Decisions", "vr-visually-hidden"],
    ]);
  });

  test("an approval is approved or refused in place, sending the hash of the effect shown", async () => {
    const { app, state } = await open();
    const approval = await group("Post in #print-queue");
    expect(await approval.findByText("Acts outside the workspace")).toBeDefined();
    expect(
      await approval.findByText("The workspace asks a person before this kind of action."),
    ).toBeDefined();
    expect(approval.getByRole("button", { name: "Refuse" })).toBeDefined();
    await app.user.click(await approval.findByRole("button", { name: "Approve post" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({
        decisionId: "dec_approval",
        body: { choice: "approve", payloadHash: "hash_post_1" },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("article", { name: "Post in #print-queue" }) === null).toBe(true),
    );
  });

  test("an item with fixed answers is decided with one press; one that takes words, with a short answer", async () => {
    const { app, state } = await open();
    const debate = await group("Do we take weekend rush jobs?");
    await app.user.click(await debate.findByRole("button", { name: "Uphold the objection" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({
        decisionId: "dec_debate",
        body: { choice: "uphold_objection" },
      }),
    );

    const ask = await group("Which paper for the Hartley job?");
    await app.user.click(await ask.findByRole("button", { name: "Gloss" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({ decisionId: "dec_ask", body: { choice: "Gloss" } }),
    );

    const gap = await group("Do we refund a misprinted rush order?");
    const decide = await gap.findByRole("button", { name: "Decide" });
    await app.user.click(decide);
    expect(state.resolved.some((each) => each.decisionId === "dec_gap")).toBe(false);
    await app.user.type(gap.getByRole("textbox", { name: "Decision" }), "Refund half");
    await app.user.click(decide);
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({ decisionId: "dec_gap", body: { choice: "Refund half" } }),
    );
  });

  test("whoever may not decide an item reads it without the answers", async () => {
    const fake = decisionsServer();
    await renderApp({ path: QUEUE, signedInAs: "usr_iris", server: fake.server });
    const gap = await group("Do we refund a misprinted rush order?");
    expect(await gap.findByText("Only the sector's leads and workspace admins decide this.")).toBeDefined();
    expect(gap.queryByRole("button") === null).toBe(true);
    const approval = await group("Post in #print-queue");
    expect(await approval.findByText("Only the agent's owner decides this request.")).toBeDefined();
  });

  test("an item someone else decided first says so in its group, with a reload", async () => {
    const { app, state } = await open();
    const debate = await group("Do we take weekend rush jobs?");
    const row = state.items.find((each) => each.id === "dec_debate");
    if (row) row.status = "resolved";
    await app.user.click(await debate.findByRole("button", { name: "Accept the synthesis" }));
    const alert = within(await debate.findByRole("alert"));
    expect(alert.getByText("Someone already decided this. Reload to see the outcome.")).toBeDefined();
    expect(alert.getByRole("button", { name: "Reload" })).toBeDefined();
  });

  test("nothing waiting is one sentence, and the way to what was decided", async () => {
    const { app } = await open(({ state }) => {
      state.items = [
        item("dec_done", "knowledge_gap", { title: "Old refund question", status: "dismissed" }),
      ];
    });
    expect(await screen.findByText("Nothing waits for you.")).toBeDefined();
    await app.user.click(screen.getByRole("link", { name: "See what was decided" }));
    const decided = within(await screen.findByRole("list", { name: "Already decided" }));
    const row = await decided.findByRole("link", { name: /Old refund question/ });
    expect(row.textContent).toContain("Dismissed");
    expect(row.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/decisions/dec_done`);
    expect(listCalls(app.server).at(-1)?.status).toBe("closed");
  });

  test("the address narrows the queue to a sector or a kind", async () => {
    const { app } = await open(undefined, `${QUEUE}?sector=sec_sales&kind=process_ask`);
    await waitFor(() =>
      expect(listCalls(app.server).at(-1)).toMatchObject({ sectorId: "sec_sales", kind: "process_ask" }),
    );
    expect(await screen.findByText("No decision matches these filters.")).toBeDefined();
  });
});

describe("paging", () => {
  test("Load more adds the next page after the last one", async () => {
    const { app } = await open(({ state }) => {
      state.items = Array.from({ length: 60 }, (_, n) =>
        item(`dec_${String(n).padStart(2, "0")}`, "knowledge_gap", { title: `Question ${n}` }),
      );
    });
    await screen.findByRole("article", { name: "Question 49" });
    expect(screen.queryByRole("article", { name: "Question 50" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("article", { name: "Question 59" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Load more" }) === null).toBe(true);
    expect(listCalls(app.server).at(-1)?.cursor).toBe("dec_49");
  });

  test("S6: an item that leaves the first page moves the next page's start, so no row shows twice", async () => {
    const { app, state } = await open(({ state }) => {
      state.items = Array.from({ length: 60 }, (_, n) =>
        item(`dec_${String(n).padStart(2, "0")}`, "knowledge_gap", { title: `Question ${n}` }),
      );
    });
    await screen.findByRole("article", { name: "Question 49" });
    await app.user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("article", { name: "Question 59" });
    state.items = state.items.filter((each) => each.id !== "dec_10");
    await act(async () => {
      app.server.emit(WORKSPACE, { type: "approval.resolved", approvalId: "apr_x", agentId: "agt_scout" });
    });
    await waitFor(() => expect(screen.queryByRole("article", { name: "Question 10" }) === null).toBe(true));
    await waitFor(() => expect(listCalls(app.server).at(-1)?.cursor).toBe("dec_50"));
    await screen.findByRole("article", { name: "Question 59" });
    expect(screen.getAllByRole("article", { name: "Question 50" })).toHaveLength(1);
    expect(screen.getAllByRole("article")).toHaveLength(59);
  });

  test("desk effect approvals omit inline queue approve buttons until the detail page is opened", async () => {
    await open(({ state }) => {
      state.items = [
        item("dec_desk_eff", "desk_handoff", {
          title: "Approve external reply",
          effect: "K2",
          subjectKind: "desk_conversation",
          subjectId: "conv_1",
          payload: {
            tool: "desk.send_message",
            payloadHash: "hash_queue_1",
            bridgeId: "br_1",
            destination: "desk:br_1:e1:chat",
            reason: "rule_of_two",
            body: "Full message body with attachment",
            attachments: [{ kind: "file", name: "quote.pdf", mimeType: "application/pdf", size: 2048 }],
            preview: {
              title: "Approve external reply",
              body: "Full message body with attachment",
              recipients: ["5511900000001"],
            },
          },
        }),
      ];
    });
    const card = await screen.findByRole("article", { name: "Approve external reply" });
    expect(within(card).queryByRole("button", { name: "Approve step" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Refuse" })).toBeNull();
    expect(within(card).getByRole("link", { name: "Approve external reply" })).toBeDefined();
  });
});

describe("filters and oldest-first ordering", () => {
  test("open queue defaults to oldest-first and closed queue defaults to newest-first", async () => {
    const { app } = await open();
    const list = within(await screen.findByRole("list", { name: "Waiting for you" }));
    const headings = list.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings[0]).toBe("Customer wants to talk about an invoice");
    expect(headings.at(-1)).toBe("Post in #print-queue");
    expect(listCalls(app.server).at(-1)).toMatchObject({ status: "open", order: "oldest" });

    const bar = within(screen.getByRole("group", { name: "Filter decisions" }));
    await chooseOption(app, bar.getByRole("combobox", { name: "Status" }), "Already decided");
    await waitFor(() => expect(app.address()).toBe(`${QUEUE}?status=closed`));
    await waitFor(() =>
      expect(listCalls(app.server).at(-1)).toMatchObject({ status: "closed", order: "newest" }),
    );
  });

  test("selecting sector, type, urgency, and order preserves URL params and filters the queue", async () => {
    const { app } = await open();
    await screen.findByRole("list", { name: "Waiting for you" });
    const bar = within(screen.getByRole("group", { name: "Filter decisions" }));

    await chooseOption(app, bar.getByRole("combobox", { name: "Urgency" }), "Urgent only");
    await waitFor(() => expect(app.address()).toBe(`${QUEUE}?urgent=1`));
    await waitFor(() =>
      expect(listCalls(app.server).at(-1)).toMatchObject({ status: "open", order: "oldest", urgent: "1" }),
    );
    const urgentTitles = within(screen.getByRole("list", { name: "Waiting for you" }))
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(urgentTitles).toEqual(["Which paper for the Hartley job?", "Post in #print-queue"]);

    await chooseOption(app, bar.getByRole("combobox", { name: "Order" }), "Newest first");
    await waitFor(() => expect(app.address()).toBe(`${QUEUE}?urgent=1&order=newest`));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Waiting for you" }))
          .getAllByRole("heading", { level: 2 })
          .map((h) => h.textContent),
      ).toEqual(["Post in #print-queue", "Which paper for the Hartley job?"]),
    );

    await chooseOption(app, bar.getByRole("combobox", { name: "Sector" }), "Print room");
    await waitFor(() => expect(app.address()).toBe(`${QUEUE}?sector=sec_print&urgent=1&order=newest`));

    await chooseOption(app, bar.getByRole("combobox", { name: "Type" }), "Process question");
    await waitFor(() =>
      expect(app.address()).toBe(`${QUEUE}?sector=sec_print&kind=process_ask&urgent=1&order=newest`),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Waiting for you" }))
          .getAllByRole("heading", { level: 2 })
          .map((h) => h.textContent),
      ).toEqual(["Which paper for the Hartley job?"]),
    );
  });

  test("narrowed empty state shows filter-specific text, offers Clear filters, and keeps keyboard focus in the filter bar", async () => {
    const { app } = await open(undefined, `${QUEUE}?sector=sec_sales&kind=process_ask&urgent=1`);
    expect(await screen.findByText("No decision matches these filters.")).toBeDefined();
    expect(screen.queryByText("Nothing waits for you.")).toBeNull();
    await app.user.click(screen.getByRole("link", { name: "Clear filters" }));
    await waitFor(() => expect(app.address()).toBe(QUEUE));
    expect(await screen.findByRole("article", { name: "Post in #print-queue" })).toBeDefined();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Status" }));
  });
});

describe("grouped failure incidents and homogeneous batch resolution", () => {
  test("displays grouped failure occurrence count and blocks K3, browser intervention, and effect_unknown from batch selection", async () => {
    await open(({ state }) => {
      state.items = [
        item("dec_inc_ok", "process_ask", {
          title: "Connector timeout on stripe",
          summary: "40 occurrences on stripe (connector.timeout)",
          subjectKind: "process_failure_group",
          subjectId: "connector.timeout:stripe",
          payload: {
            errorCode: "connector.timeout",
            resource: "stripe",
            bulkRetryAllowed: true,
            options: ["retry_all", "dismiss"],
            allowFreeText: false,
            incidentGroup: {
              errorCode: "connector.timeout",
              resource: "stripe",
              occurrenceCount: 40,
              affectedRunIds: ["prun_1", "prun_2"],
              firstSeenAt: "2026-11-14T08:00:00.000Z",
              lastSeenAt: "2026-11-14T09:50:00.000Z",
              bulkRetryAllowed: true,
            },
          },
        }),
        item("dec_inc_unknown", "process_ask", {
          title: "Unknown effect on payments",
          summary: "3 occurrences on payments (process.effect_unknown)",
          subjectKind: "process_failure_group",
          subjectId: "process.effect_unknown:payments",
          payload: {
            errorCode: "process.effect_unknown",
            resource: "payments",
            bulkRetryAllowed: false,
            options: ["inspect_manually", "dismiss"],
            allowFreeText: false,
            incidentGroup: {
              errorCode: "process.effect_unknown",
              resource: "payments",
              occurrenceCount: 3,
              affectedRunIds: ["prun_3"],
              firstSeenAt: "2026-11-14T08:00:00.000Z",
              lastSeenAt: "2026-11-14T09:55:00.000Z",
              bulkRetryAllowed: false,
            },
          },
        }),
        item("dec_k3", "knowledge_gap", {
          title: "Delete production ledger",
          effect: "K3",
          payload: { gap: "gap_criterion" },
        }),
        item("dec_browser", "knowledge_gap", {
          title: "Complete bank captcha",
          subjectKind: "browser_intervention",
          payload: { profileId: "prof_1" },
        }),
        item("dec_step_hash", "process_ask", {
          title: "Approve outgoing step",
          subjectKind: "process_step",
          effect: "K2",
          payload: {
            options: ["approve", "reject"],
            allowFreeText: false,
            effect: "K2",
            payloadHash: "hash_step_1",
            tool: "mail.send",
          },
        }),
      ];
    });

    const okCard = await group("Connector timeout on stripe");
    expect(okCard.getByText("40 occurrences")).toBeDefined();
    const okBox = okCard.getByRole("checkbox", { name: "Select Connector timeout on stripe for batch" });
    expect((okBox as HTMLButtonElement).disabled).toBe(false);

    const unknownCard = await group("Unknown effect on payments");
    expect(unknownCard.getByText("3 occurrences")).toBeDefined();
    expect(
      unknownCard.getByText("External effect is unknown. Inspect individually instead of retrying in bulk."),
    ).toBeDefined();
    expect(unknownCard.getByText("External effect is unknown. Bulk resolution is blocked.")).toBeDefined();
    const unknownBox = unknownCard.getByRole("checkbox", {
      name: "Select Unknown effect on payments for batch",
    });
    expect((unknownBox as HTMLButtonElement).disabled).toBe(true);

    const k3Card = await group("Delete production ledger");
    expect(k3Card.getByText("Irreversible K3 decisions must be decided individually.")).toBeDefined();
    expect(
      (
        k3Card.getByRole("checkbox", {
          name: "Select Delete production ledger for batch",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    const browserCard = await group("Complete bank captcha");
    expect(
      browserCard.getByText("Personal browser interventions must be handled individually."),
    ).toBeDefined();
    expect(
      (
        browserCard.getByRole("checkbox", {
          name: "Select Complete bank captcha for batch",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    const stepHashCard = await group("Approve outgoing step");
    expect(
      (
        stepHashCard.getByRole("checkbox", {
          name: "Select Approve outgoing step for batch",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("homogeneous batch selection restricts other kinds, sends explicit updatedAt, and reports stale conflicts", async () => {
    const { app, state } = await open(({ state }) => {
      state.items = [
        item("dec_gap_1", "knowledge_gap", {
          title: "Refund policy A",
          updatedAt: "2026-11-14T10:00:00.000Z",
          payload: { gap: "gap_criterion" },
        }),
        item("dec_gap_2", "knowledge_gap", {
          title: "Refund policy B",
          updatedAt: "2026-11-14T10:01:00.000Z",
          payload: { gap: "gap_criterion" },
        }),
        item("dec_other_kind", "premise_challenged", {
          title: "Supplier changed price",
          updatedAt: "2026-11-14T10:02:00.000Z",
          payload: { watcherId: "kw_1", eventId: "evt_1" },
        }),
      ];
    });

    const gap1 = await group("Refund policy A");
    const gap2 = await group("Refund policy B");
    const other = await group("Supplier changed price");

    await app.user.click(gap1.getByRole("checkbox", { name: "Select Refund policy A for batch" }));
    expect(
      (other.getByRole("checkbox", { name: "Select Supplier changed price for batch" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(other.getByText("Different type from the current batch selection.")).toBeDefined();

    await app.user.click(gap2.getByRole("checkbox", { name: "Select Refund policy B for batch" }));
    const bar = within(await screen.findByRole("region", { name: "Batch resolution" }));
    expect(bar.getByText(/2 items selected/)).toBeDefined();

    const row2 = state.items.find((each) => each.id === "dec_gap_2");
    if (row2) row2.updatedAt = "2026-11-14T10:05:00.000Z";

    await app.user.type(bar.getByRole("textbox", { name: "Batch action" }), "Apply standard refund");
    await app.user.click(bar.getByRole("button", { name: "Apply to selected" }));

    await waitFor(() =>
      expect(state.batched.at(-1)).toEqual({
        items: [
          { id: "dec_gap_1", updatedAt: "2026-11-14T10:00:00.000Z" },
          { id: "dec_gap_2", updatedAt: "2026-11-14T10:01:00.000Z" },
        ],
        outcome: "resolved",
        choice: "Apply standard refund",
      }),
    );

    expect(
      await screen.findByText(/1 updated, 1 could not be updated\..*1 changed since you loaded the queue/),
    ).toBeDefined();

    await waitFor(() => {
      const box = within(screen.getByRole("article", { name: "Refund policy B" })).getByRole("checkbox", {
        name: "Select Refund policy B for batch",
      });
      expect(box.getAttribute("aria-checked")).toBe("false");
    });

    const refreshedGap2 = await group("Refund policy B");
    await app.user.click(refreshedGap2.getByRole("checkbox", { name: "Select Refund policy B for batch" }));
    const retryBar = within(await screen.findByRole("region", { name: "Batch resolution" }));
    const retryInput = retryBar.getByRole("textbox", { name: "Batch action" }) as HTMLInputElement;
    expect(retryInput.value).toBe("");
    await app.user.type(retryInput, "Apply standard refund");
    await app.user.click(retryBar.getByRole("button", { name: "Apply to selected" }));
    await waitFor(() =>
      expect(state.batched.at(-1)).toEqual({
        items: [{ id: "dec_gap_2", updatedAt: "2026-11-14T10:05:00.000Z" }],
        outcome: "resolved",
        choice: "Apply standard refund",
      }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "Batch resolution" })).getByText("1 decided."),
      ).toBeDefined(),
    );
  });

  test("caps batch selection at 50 items across pages and re-enables the 51st when one is cleared", async () => {
    const { app } = await open(({ state }) => {
      state.items = Array.from({ length: 51 }, (_, n) =>
        item(`dec_cap_${String(n).padStart(2, "0")}`, "knowledge_gap", {
          title: `Cap question ${n}`,
          payload: { gap: "gap_criterion" },
        }),
      );
    });
    await screen.findByRole("article", { name: "Cap question 49" });
    await app.user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("article", { name: "Cap question 50" });

    for (let n = 0; n < 50; n++) {
      const card = within(screen.getByRole("article", { name: `Cap question ${n}` }));
      await app.user.click(card.getByRole("checkbox", { name: `Select Cap question ${n} for batch` }));
    }
    const bar = within(await screen.findByRole("region", { name: "Batch resolution" }));
    expect(bar.getByText(/Maximum of 50 items selected/)).toBeDefined();

    const extra = within(screen.getByRole("article", { name: "Cap question 50" }));
    const extraBox = extra.getByRole("checkbox", {
      name: "Select Cap question 50 for batch",
    }) as HTMLButtonElement;
    expect(extraBox.disabled).toBe(true);
    expect(extra.getByText("Maximum of 50 items selected for this batch.")).toBeDefined();

    const first = within(screen.getByRole("article", { name: "Cap question 0" }));
    await app.user.click(first.getByRole("checkbox", { name: "Select Cap question 0 for batch" }));
    await waitFor(() => expect(extraBox.disabled).toBe(false));
  });

  test("clears batch free-text draft and validation error when selection is cleared", async () => {
    const { app } = await open(({ state }) => {
      state.items = [
        item("dec_d1", "knowledge_gap", { title: "Draft gap A", payload: { gap: "gap_criterion" } }),
        item("dec_d2", "knowledge_gap", { title: "Draft gap B", payload: { gap: "gap_criterion" } }),
      ];
    });
    const gapA = await group("Draft gap A");
    await app.user.click(gapA.getByRole("checkbox", { name: "Select Draft gap A for batch" }));
    const bar = within(await screen.findByRole("region", { name: "Batch resolution" }));
    await app.user.click(bar.getByRole("button", { name: "Apply to selected" }));
    expect(await bar.findByText("Pick or write an answer first.")).toBeDefined();
    await app.user.type(bar.getByRole("textbox", { name: "Batch action" }), "Temporary draft");
    await app.user.click(bar.getByRole("button", { name: "Clear selection" }));

    const gapB = await group("Draft gap B");
    await app.user.click(gapB.getByRole("checkbox", { name: "Select Draft gap B for batch" }));
    const nextBar = within(await screen.findByRole("region", { name: "Batch resolution" }));
    expect((nextBar.getByRole("textbox", { name: "Batch action" }) as HTMLInputElement).value).toBe("");
    expect(nextBar.queryByText("Pick or write an answer first.")).toBeNull();
  });
});
