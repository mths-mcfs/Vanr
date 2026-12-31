import { describe, expect, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../test/app.tsx";
import { decisionsServer, WORKSPACE } from "./testing.test.ts";

const page = (id: string) => `/workspace/${WORKSPACE}/decisions/${id}`;

async function openItem(
  id: string,
  options: { as?: string; setup?: (fake: ReturnType<typeof decisionsServer>) => void } = {},
) {
  const fake = decisionsServer();
  options.setup?.(fake);
  const app = await renderApp({ path: page(id), signedInAs: options.as ?? "usr_ana", server: fake.server });
  await screen.findByRole("heading", { level: 1 });
  return { app, ...fake };
}

type Fake = ReturnType<typeof decisionsServer>;
type StoredApproval = Fake["server"]["control"]["approvals"][number]["approval"];

function editApproval(fake: Pick<Fake, "server">, change: (approval: StoredApproval) => StoredApproval) {
  const stored = fake.server.control.approvals.find((each) => each.approval.id === "apr_post");
  if (stored === undefined) throw new Error("no apr_post");
  stored.approval = change(stored.approval);
}

describe("an item's page, by kind", () => {
  test("an approval shows the exact effect, its class, and approve or reject", async () => {
    await openItem("dec_approval");
    expect(screen.getByRole("heading", { level: 1, name: "Post in #print-queue" })).toBeDefined();
    expect(screen.getByText("Acts outside the workspace")).toBeDefined();
    const effect = within(await screen.findByRole("group", { name: "What would happen" }));
    expect(effect.getByText("post_message")).toBeDefined();
    expect(effect.getByText("The Hartley proofs are ready for pickup.")).toBeDefined();
    expect(await screen.findByRole("button", { name: "Approve post" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Refuse" })).toBeDefined();
  });

  test("A3: a waiting approval shows why the gate asks, the run's risk flags and a misleading link", async () => {
    await openItem("dec_approval", {
      setup: (fake) =>
        editApproval(fake, (approval) => ({
          ...approval,
          effect: "K3",
          gateReason: "untrusted_to_external",
          flags: [
            { flag: "A", source: "hartley.example/brief" },
            { flag: "C", source: "post_message" },
          ],
          preview: {
            ...approval.preview,
            title: approval.title,
            links: ["hartley.example/proofs → https://elsewhere.example/login", "hartley.example/pickup"],
          },
        })),
    });
    const effect = within(await screen.findByRole("group", { name: "What would happen" }));
    expect(
      await screen.findByText("The run read outside content and wants to send something outside."),
    ).toBeDefined();
    const gate = within(screen.getByRole("group", { name: "Why it needs you" }));
    expect(gate.getByText("Read outside content: hartley.example/brief")).toBeDefined();
    expect(gate.getByText("Acts outside: post_message")).toBeDefined();
    const misleading = effect.getByText(
      "hartley.example/proofs → https://elsewhere.example/login",
    ).parentElement;
    expect(misleading?.getAttribute("data-misleading")).toBe("true");
    expect(
      within(misleading as HTMLElement).getByText("The text shows one address and the link goes to another."),
    ).toBeDefined();
    expect(
      effect.getByText("hartley.example/pickup").parentElement?.getAttribute("data-misleading") === null,
    ).toBe(true);
    expect((await screen.findByRole("button", { name: "Approve post" })).className).toContain(
      "vr-button--danger",
    );
  });

  test("A3: a command the policy stopped says what it deletes", async () => {
    await openItem("dec_approval", {
      setup: (fake) =>
        editApproval(fake, (approval) => ({
          ...approval,
          params: {
            ...approval.params,
            commandPolicy: { why: ["delete"], deletes: ["/srv/proofs", "/srv/archive"], opaque: [] },
          },
        })),
    });
    expect(
      await screen.findByText(
        "The command deletes (/srv/proofs, /srv/archive). A delete the command reader recognizes asks a person.",
      ),
    ).toBeDefined();
  });

  test("a knowledge gap says what is missing and offers to write the rule down", async () => {
    await openItem("dec_gap");
    expect(screen.getByText("No rule covers this case")).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Decision" })).toBeDefined();
    expect(screen.getByRole("group", { name: "Write it down" })).toBeDefined();
    expect(screen.getByText("The refund policy says nothing about rush orders.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Conversation" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/channel/ch_general`,
    );
    expect(screen.getByRole("link", { name: "Process" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes`,
    );
  });

  test("a process question offers its options only, when it takes no free answer", async () => {
    await openItem("dec_ask");
    expect(screen.getByText("A process step waits for your answer.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Matte" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Gloss" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Your answer" }) === null).toBe(true);
    expect(screen.queryByRole("textbox", { name: "Decision" }) === null).toBe(true);
  });

  test("a process question that takes a free answer has a box for it", async () => {
    const { app, state } = await openItem("dec_ask", {
      setup: ({ state }) => {
        const ask = state.items.find((each) => each.id === "dec_ask");
        if (ask) ask.payload = { ...ask.payload, allowFreeText: true };
      },
    });
    expect(screen.getByRole("button", { name: "Matte" })).toBeDefined();
    await app.user.type(screen.getByRole("textbox", { name: "Your answer" }), "Linen");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.at(-1)?.body).toEqual({ choice: "Linen" }));
  });

  test("a debate between sectors shows the synthesis, the strongest objection and the sectors", async () => {
    await openItem("dec_debate");
    expect(screen.getByText("Take them, with a 30% surcharge.")).toBeDefined();
    expect(screen.getByText("Strongest objection")).toBeDefined();
    expect(screen.getByText("The night crew is already short.")).toBeDefined();
    const table = within(screen.getByRole("list", { name: "Sectors at the table" }));
    expect(await table.findByText("Sales")).toBeDefined();
    expect(screen.getByRole("button", { name: "Accept the synthesis" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Uphold the objection" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Debate" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/debates/deb_rush`,
    );
  });

  test("a process step's objection links to its run, never to a debate page (G13)", async () => {
    await openItem("dec_debate", {
      setup: ({ state }) => {
        const debate = state.items.find((each) => each.id === "dec_debate");
        if (debate)
          Object.assign(debate, {
            subjectKind: "process_step",
            subjectId: "step_check",
            processRunId: "prun_7",
            payload: { ...debate.payload, processId: "prc_rush", stepId: "step_check", attempt: 2 },
          });
      },
    });
    expect(screen.queryByRole("link", { name: "Debate" }) === null).toBe(true);
    expect(screen.getByRole("link", { name: "Process" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes/prc_rush/runs/prun_7`,
    );
    cleanup();
    await openItem("dec_gap", {
      setup: ({ state }) => {
        const gap = state.items.find((each) => each.id === "dec_gap");
        if (gap) gap.payload = { ...gap.payload, processId: "" };
      },
    });
    expect(screen.getByRole("link", { name: "Process" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes`,
    );
  });

  test("a process step's gap or objection offers approve or reject only (S1)", async () => {
    for (const id of ["dec_gap", "dec_debate"]) {
      const { app, state } = await openItem(id, {
        setup: ({ state }) => {
          const each = state.items.find((item) => item.id === id);
          if (each)
            Object.assign(each, { subjectKind: "process_step", subjectId: "step_x", processRunId: "prun_7" });
        },
      });
      expect(screen.getByRole("button", { name: "Approve step" })).toBeDefined();
      expect(screen.getByRole("button", { name: "Refuse" })).toBeDefined();
      expect(screen.queryByRole("textbox", { name: "Decision" }) === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Accept the synthesis" }) === null).toBe(true);
      await app.user.click(screen.getByRole("button", { name: "Approve step" }));
      await waitFor(() => expect(state.resolved.at(-1)?.body).toMatchObject({ choice: "approve" }));
      cleanup();
    }
  });

  test("a contradicted page shows the fact that contradicts it", async () => {
    await openItem("dec_premise");
    expect(screen.getByText("What the data shows now")).toBeDefined();
    expect(screen.getByText("Tinta Sul stopped selling cyan in October.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Update the page" })).toBeDefined();
  });

  test("a promotion conflict lists the pages it conflicts with", async () => {
    await openItem("dec_promote");
    expect(screen.getByText("Old press rules")).toBeDefined();
    expect(screen.getByText("Says to oil the rollers daily")).toBeDefined();
    expect(screen.getByText("Version checked")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Conflicts found when promoting" }) === null).toBe(true);
    cleanup();
    await openItem("dec_promote", {
      setup: ({ state }) => {
        const promote = state.items.find((each) => each.id === "dec_promote");
        if (promote)
          promote.payload = {
            ...promote.payload,
            conflicts: [
              { pageId: "pg_old", title: "Old press rules", reason: "Says to oil the rollers daily" },
              { pageId: "pg_ink", title: "Ink suppliers", reason: "Names a supplier that closed" },
            ],
          };
      },
    });
    expect(screen.getByText("Old press rules and 1 more")).toBeDefined();
    const all = within(screen.getByRole("group", { name: "Conflicts found when promoting" }));
    expect(all.getByText("Ink suppliers")).toBeDefined();
    expect(all.getByText("Names a supplier that closed")).toBeDefined();
    expect(screen.getByRole("switch", { name: /Save a precedent/ }).getAttribute("data-disabled")).toBe("");
  });

  test("a desk handoff links to the conversation and offers the three acts", async () => {
    await openItem("dec_handoff");
    expect(screen.getByText("Asked for a person twice.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Desk conversation" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/desk/dconv_1`,
    );
    expect(screen.getByRole("button", { name: "I'm handling it" })).toBeDefined();
    for (const name of ["Reply to the customer", "Update knowledge", "AI automation"])
      expect(screen.getByRole("group", { name })).toBeDefined();
    expect(screen.queryByRole("group", { name: "Write it down" }) === null).toBe(true);
  });

  test("a desk effect approval shows approve and refuse, hides GapResolver, and submits payloadHash", async () => {
    const { app, state } = await openItem("dec_handoff", {
      setup: ({ state }) => {
        const handoff = state.items.find((each) => each.id === "dec_handoff");
        if (handoff) {
          handoff.effect = "K2";
          handoff.payload = {
            tool: "desk.send_message",
            payloadHash: "hash_desk_1",
            bridgeId: "br_1",
            destination: "desk:br_1:e1:chat",
            reason: "rule_of_two",
            preview: {
              title: "Send desk message",
              body: "Private order update",
              recipients: ["5511900000001"],
            },
          };
        }
      },
    });
    expect(screen.getByText("Acts outside the workspace")).toBeDefined();
    expect(screen.getByText("5511900000001")).toBeDefined();
    expect(screen.getByText("Private order update")).toBeDefined();
    expect(screen.getByRole("button", { name: "Approve step" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Refuse" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "I'm handling it" }) === null).toBe(true);
    for (const name of ["Reply to the customer", "Update knowledge", "AI automation", "Write it down"])
      expect(screen.queryByRole("group", { name }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Approve step" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({
        decisionId: "dec_handoff",
        body: { choice: "approve", payloadHash: "hash_desk_1" },
      }),
    );
  });

  test("a desk effect approval renders the full untruncated body over 600 chars and attachments", async () => {
    const longBody = `${"B".repeat(690)}-TAIL-UNIQUE`;
    await openItem("dec_handoff", {
      setup: ({ state }) => {
        const handoff = state.items.find((each) => each.id === "dec_handoff");
        if (handoff) {
          handoff.effect = "K2";
          handoff.payload = {
            tool: "desk.send_message",
            payloadHash: "hash_desk_long",
            bridgeId: "br_1",
            destination: "desk:br_1:e1:chat",
            reason: "rule_of_two",
            body: longBody,
            attachments: [
              {
                kind: "file",
                name: "contract.pdf",
                mimeType: "application/pdf",
                size: 4096,
              },
            ],
            preview: {
              title: "Send desk message",
              body: longBody,
              recipients: ["5511900000001"],
            },
          };
        }
      },
    });
    const evidence = within(screen.getByRole("group", { name: "What would happen" }));
    expect(evidence.getByText(longBody)).toBeDefined();
    expect(evidence.getByText("contract.pdf")).toBeDefined();
    expect(evidence.getByText("file · application/pdf · 4096 B")).toBeDefined();
  });
});

describe("deciding", () => {
  test("approving sends the hash of the effect shown", async () => {
    const { app, state } = await openItem("dec_approval");
    await app.user.type(await screen.findByRole("textbox", { name: "Note" }), "Go ahead");
    await app.user.click(screen.getByRole("button", { name: "Approve post" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)).toEqual({
        decisionId: "dec_approval",
        body: { choice: "approve", note: "Go ahead", payloadHash: "hash_post_1" },
      }),
    );
    expect(await screen.findByText("Outcome")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Approve post" }) === null).toBe(true);
  });

  test("rejecting runs nothing, so it sends no hash", async () => {
    const { app, state } = await openItem("dec_approval");
    await app.user.click(await screen.findByRole("button", { name: "Refuse" }));
    await waitFor(() => expect(state.resolved.at(-1)?.body).toEqual({ choice: "reject" }));
  });

  test("an effect that changed is refused with a 409, said on the page, and reloading clears it", async () => {
    const { app, state } = await openItem("dec_approval", {
      setup: ({ state }) => state.hashes.set("apr_post", "hash_post_2"),
    });
    await app.user.click(await screen.findByRole("button", { name: "Approve post" }));
    const callout = await screen.findByRole("alert");
    expect(within(callout).getByText("This item changed since you opened it")).toBeDefined();
    expect(
      within(callout).getByText(
        "What would run is not what you saw. Reload and look at it again before you decide.",
      ),
    ).toBeDefined();
    expect(state.items.find((each) => each.id === "dec_approval")?.status).toBe("pending");
    const reads = app.server.calls.filter((call) => call.method === "getDecision").length;
    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(screen.queryByText("This item changed since you opened it") === null).toBe(true),
    );
    expect(app.server.calls.filter((call) => call.method === "getDecision").length).toBeGreaterThan(reads);
  });

  test("an item someone else decided first is a 409 too, not a silent failure", async () => {
    const { app, state } = await openItem("dec_ask");
    const ask = state.items.find((each) => each.id === "dec_ask");
    if (ask) ask.status = "resolved";
    await app.user.click(screen.getByRole("button", { name: "Gloss" }));
    const callout = await screen.findByRole("alert");
    expect(
      within(callout).getByText("Someone already decided this. Reload to see the outcome."),
    ).toBeDefined();
  });

  test("a process question takes the picked option", async () => {
    const { app, state } = await openItem("dec_ask");
    await app.user.type(screen.getByRole("textbox", { name: "Note" }), "Thicker stock");
    await app.user.click(screen.getByRole("button", { name: "Gloss" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)?.body).toEqual({ choice: "Gloss", note: "Thicker stock" }),
    );
    const outcome = within(await screen.findByRole("group", { name: "Outcome" }));
    expect(outcome.getByText("Gloss")).toBeDefined();
  });

  test("S4/A5: Reload reads the approval again, so the next approve sends the effect's current hash", async () => {
    const fake = await openItem("dec_approval", {
      setup: ({ state }) => state.hashes.set("apr_post", "hash_post_2"),
    });
    const { app, state } = fake;
    await app.user.click(await screen.findByRole("button", { name: "Approve post" }));
    const callout = await screen.findByRole("alert");
    editApproval(fake, (approval) => ({ ...approval, payloadHash: "hash_post_2" }));
    const reads = app.server.calls.filter((call) => call.method === "getApproval").length;
    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "getApproval").length).toBeGreaterThan(reads),
    );
    await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
    await app.user.click(screen.getByRole("button", { name: "Approve post" }));
    await waitFor(() => expect(state.resolved.at(-1)?.body.payloadHash).toBe("hash_post_2"));
    expect(await screen.findByText("Outcome")).toBeDefined();
  });

  test("S5/A8: a dismissal refused with a 409 closes its dialog and shows the reload on the page", async () => {
    const { app, state } = await openItem("dec_handoff");
    await app.user.click(screen.getByRole("button", { name: "Dismiss" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Dismiss this item?" }));
    const handoff = state.items.find((each) => each.id === "dec_handoff");
    if (handoff) handoff.status = "resolved";
    await app.user.click(dialog.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const callout = within(await screen.findByRole("alert"));
    expect(callout.getByText("Someone already decided this. Reload to see the outcome.")).toBeDefined();
    expect(callout.getByRole("button", { name: "Reload" })).toBeDefined();
  });

  test("dismissing closes the item with the note, writing nothing else", async () => {
    const { app, state } = await openItem("dec_handoff");
    await app.user.click(screen.getByRole("button", { name: "Dismiss" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Dismiss this item?" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Note" }), "Handled by phone");
    await app.user.click(dialog.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(state.dismissed).toEqual([{ decisionId: "dec_handoff", body: { note: "Handled by phone" } }]),
    );
    expect(await screen.findByText(/^Dismissed by /)).toBeDefined();
  });
});

describe("who answers", () => {
  test("a member who is not a lead of the sector reads the item without the form", async () => {
    await openItem("dec_gap", { as: "usr_iris" });
    expect(
      await screen.findByText("Only the sector's leads and workspace admins decide this."),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Decide" }) === null).toBe(true);
  });

  test("A10: a lead is not told the item is not theirs while the check loads, and a failed check retries", async () => {
    const fake = decisionsServer();
    fake.state.members.push({
      sectorId: "sec_print",
      userId: "usr_iris",
      role: "lead",
      createdAt: "2026-11-01T00:00:00Z",
    });
    const held = fake.server.hold("listSectorMembers");
    fake.server.force("listSectorMembers", { kind: "error", status: 500, code: "internal" });
    const app = await renderApp({ path: page("dec_gap"), signedInAs: "usr_iris", server: fake.server });
    expect(await screen.findByText("Checking whether you decide this…")).toBeDefined();
    expect(screen.queryByText("Only the sector's leads and workspace admins decide this.") === null).toBe(
      true,
    );
    held.release();
    expect(await screen.findByText("Could not check whether you decide this.")).toBeDefined();
    expect(screen.queryByText("Only the sector's leads and workspace admins decide this.") === null).toBe(
      true,
    );
    await app.user.click(within(screen.getByRole("main")).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Decide" })).toBeDefined();
  });

  test("a debate naming another sector: the calling sector's lead reads it without the form, an admin answers", async () => {
    const lead = {
      sectorId: "sec_print",
      userId: "usr_iris",
      role: "lead" as const,
      createdAt: "2026-11-01T00:00:00Z",
    };
    await openItem("dec_debate", {
      as: "usr_iris",
      setup: ({ state }) => state.members.push(lead),
    });
    expect(
      await screen.findByText("Only the sector's leads and workspace admins decide this."),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Accept the synthesis" }) === null).toBe(true);
    cleanup();
    await openItem("dec_debate", {
      as: "usr_iris",
      setup: ({ state }) => {
        state.members.push(lead);
        const debate = state.items.find((each) => each.id === "dec_debate");
        if (debate) debate.payload = { ...debate.payload, sectors: ["sec_print"] };
      },
    });
    expect(await screen.findByRole("button", { name: "Accept the synthesis" })).toBeDefined();
    cleanup();
    await openItem("dec_debate");
    expect(await screen.findByRole("button", { name: "Accept the synthesis" })).toBeDefined();
  });

  test("a lead of the item's sector answers it", async () => {
    await openItem("dec_gap", {
      as: "usr_iris",
      setup: ({ state }) =>
        state.members.push({
          sectorId: "sec_print",
          userId: "usr_iris",
          role: "lead",
          createdAt: "2026-11-01T00:00:00Z",
        }),
    });
    expect(await screen.findByRole("button", { name: "Decide" })).toBeDefined();
  });

  test("an approval is decided by its agent's owner only", async () => {
    await openItem("dec_approval", { as: "usr_iris" });
    expect(await screen.findByText("Only the agent's owner decides this request.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Approve post" }) === null).toBe(true);
  });

  test("a closed item reads only, with who decided, the answer and what was written", async () => {
    await openItem("dec_gap", {
      setup: ({ state }) => {
        const gap = state.items.find((each) => each.id === "dec_gap");
        if (gap)
          Object.assign(gap, {
            status: "resolved",
            resolvedBy: "usr_ana",
            resolvedAt: "2026-11-14T11:00:00.000Z",
            resolution: {
              choice: "Refund half",
              note: "Rush jobs share the risk",
              precedentId: "mem_1",
              wikiPageId: "pg_1",
            },
          });
      },
    });
    const outcome = within(screen.getByRole("group", { name: "Outcome" }));
    expect(await outcome.findByText(/^Decided by Ana Beatriz Souza/)).toBeDefined();
    expect(outcome.getByText("Refund half")).toBeDefined();
    expect(outcome.getByText("Rush jobs share the risk")).toBeDefined();
    expect(outcome.getByText("A precedent was saved with this decision.")).toBeDefined();
    expect(outcome.getByText("A wiki page was written with this decision.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Decide" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Dismiss" }) === null).toBe(true);
  });

  test("an item that does not exist says so", async () => {
    const fake = decisionsServer();
    const held = fake.server.hold("getDecision");
    await renderApp({ path: page("dec_nope"), signedInAs: "usr_ana", server: fake.server });
    expect(await screen.findByRole("heading", { level: 1, name: "Decision" })).toBeDefined();
    held.release();
    expect(await screen.findByText("This decision does not exist, or you can't see it")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Decision" })).toBeDefined();
  });

  test("A13: an approved action whose execution failed shows the failure callout", async () => {
    await openItem("dec_approval", {
      setup: (fake) => {
        const item = fake.state.items.find((each) => each.id === "dec_approval");
        if (item) {
          item.status = "resolved";
          item.resolvedAt = "2026-11-14T11:00:00.000Z";
          item.resolvedBy = "usr_ana";
          item.resolution = { choice: "approve", note: null };
        }
        editApproval(fake, (approval) => ({
          ...approval,
          status: "approved",
          appliedAt: "2026-11-14T11:00:05.000Z",
          result: { ok: false, text: "SMTP rejected" },
        }));
      },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("SMTP rejected");
  });

  test("S8: a receipt posted after the initial read and before the channel subscription is acked still appears", async () => {
    const fake = decisionsServer();
    const item = fake.state.items.find((each) => each.id === "dec_approval");
    if (item) {
      item.status = "resolved";
      item.resolvedAt = "2026-11-14T11:00:00.000Z";
      item.resolvedBy = "usr_ana";
      item.resolution = { choice: "approve", note: null };
    }
    editApproval(fake, (approval) => ({
      ...approval,
      status: "approved",
      channelId: "ch_general",
      threadId: null,
      runId: "run_receipt_gap",
      appliedAt: "2026-11-14T11:00:05.000Z",
      result: { ok: true, text: "Queued." },
    }));

    // Intercept channel subscribe: inject the receipt message right before the server sends `subscribed`
    // (simulating a message posted after the first HTTP read and before the subscription became active),
    // with NO live `message.created` event emitted.
    const originalFactory = fake.server.socketFactory.bind(fake.server);
    let injectedBeforeSubscribed = false;
    fake.server.socketFactory = (jar) => {
      const inner = originalFactory(jar);
      return (url) => {
        const socket = inner(url);
        const origSend = socket.send.bind(socket);
        socket.send = (data: string) => {
          const parsed = JSON.parse(data) as { type?: string; channelId?: string };
          if (parsed.type === "subscribe" && parsed.channelId === "ch_general" && !injectedBeforeSubscribed) {
            injectedBeforeSubscribed = true;
            fake.server.state.messages.push({
              id: "msg_run_receipt_gap",
              actions: [
                {
                  id: "act_receipt_gap",
                  agentId: "agt_scout",
                  createdAt: "2026-11-14T11:00:06.000Z",
                  kind: "message_posted",
                  messageId: "msg_run_receipt_gap",
                  params: { outboxId: "out_gap", sendAt: "2026-11-14T11:02:00.000Z" },
                  requesterUserId: "usr_ana",
                  revertedAt: null,
                  reverterUserId: null,
                  revertibleUntil: "2026-11-15T11:00:06.000Z",
                  target: { id: "out_gap", title: "#receipt-proof", type: "outbox" },
                },
              ],
              agentMentionIds: [],
              author: { type: "agent", id: "agt_scout" },
              body: "Done.",
              channelId: "ch_general",
              clientId: null,
              createdAt: "2026-11-14T11:00:06.000Z",
              editedAt: null,
              memories: [],
              meta: {},
              reactions: [],
              receipts: { claimedBy: [], handled: [], viewedBy: [] },
              replyCount: 0,
              runId: "run_receipt_gap",
              threadId: null,
              usage: null,
            });
          }
          origSend(data);
        };
        return socket;
      };
    };

    await renderApp({ path: page("dec_approval"), signedInAs: "usr_ana", server: fake.server });
    await waitFor(() => expect(injectedBeforeSubscribed).toBe(true));
    expect(await screen.findByText(/#receipt-proof/)).toBeDefined();
    expect(
      fake.server.calls.filter((call) => call.method === "listChannelMessages").length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("S12: a read-only viewer sees a failed approval outcome posted between the first read and subscribed ack", async () => {
    const fake = decisionsServer();
    const item = fake.state.items.find((each) => each.id === "dec_approval");
    if (item) {
      item.status = "resolved";
      item.resolvedAt = "2026-11-14T11:00:00.000Z";
      item.resolvedBy = "usr_ana";
      item.resolution = { choice: "approve", note: null };
    }
    editApproval(fake, (approval) => ({
      ...approval,
      status: "approved",
      channelId: "ch_general",
      threadId: null,
      runId: "run_fail_gap",
      appliedAt: null,
      result: null,
    }));

    const originalFactory = fake.server.socketFactory.bind(fake.server);
    let failedBeforeSubscribed = false;
    fake.server.socketFactory = (jar) => {
      const inner = originalFactory(jar);
      return (url) => {
        const socket = inner(url);
        const origSend = socket.send.bind(socket);
        socket.send = (data: string) => {
          const parsed = JSON.parse(data) as { type?: string; channelId?: string };
          if (parsed.type === "subscribe" && parsed.channelId === "ch_general" && !failedBeforeSubscribed) {
            failedBeforeSubscribed = true;
            editApproval(fake, (approval) => ({
              ...approval,
              appliedAt: "2026-11-14T11:00:06.000Z",
              result: { ok: false, text: "Gateway down" },
            }));
          }
          origSend(data);
        };
        return socket;
      };
    };

    // Signed in as usr_iris (read-only viewer of the approval, member of #general).
    await renderApp({ path: page("dec_approval"), signedInAs: "usr_iris", server: fake.server });
    await waitFor(() => expect(failedBeforeSubscribed).toBe(true));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Gateway down");
    expect(screen.queryByText("Running now.") === null).toBe(true);
    expect(fake.server.calls.filter((call) => call.method === "getApproval").length).toBeGreaterThanOrEqual(
      2,
    );
  });

  test("renders structured DecisionBrief with whyNow, ifIgnored, recommendation, option consequences and safe evidence links", async () => {
    await openItem("dec_ask", {
      setup: ({ state }) => {
        const ask = state.items.find((each) => each.id === "dec_ask");
        if (ask) {
          ask.payload = {
            ...ask.payload,
            processId: "prc_print",
            brief: {
              question: "Which paper stock for rush order?",
              whyNow: "Press slot opens in 20 minutes and awaits stock confirmation.",
              ifIgnored: "The batch misses today's shipping cutoff.",
              recommendation: "Matte",
              options: [
                {
                  choice: "Matte",
                  label: "Matte",
                  consequence: "In stock today, zero delay.",
                  recommended: true,
                },
                {
                  choice: "Gloss",
                  label: "Gloss",
                  consequence: "Requires restock from warehouse.",
                },
              ],
              evidence: [
                {
                  kind: "wiki_page",
                  label: "Paper stock guide",
                  refId: "pg_paper",
                  excerpt: "Matte is standard for rush orders.",
                },
                {
                  kind: "process_run",
                  label: "Print run #2",
                  refId: "prun_2",
                },
                {
                  kind: "desk_conversation",
                  label: "Customer thread",
                  refId: "dconv_42",
                },
                {
                  kind: "link",
                  label: "Internal report",
                  href: `/workspace/${WORKSPACE}/files`,
                },
                {
                  kind: "link",
                  label: "Unsafe script link",
                  href: "javascript:alert(1)",
                },
                {
                  kind: "link",
                  label: "Protocol-relative link",
                  href: "//evil.example/phish",
                },
                {
                  kind: "link",
                  label: "Tab bypass link",
                  href: "/\t/evil.example/x",
                },
                {
                  kind: "link",
                  label: "Dot segment link",
                  href: "/.//evil.example/x",
                },
              ],
            },
          };
        }
      },
    });
    const brief = within(screen.getByRole("group", { name: "Decision brief" }));
    expect(brief.getByText("Press slot opens in 20 minutes and awaits stock confirmation.")).toBeDefined();
    expect(brief.getByText("The batch misses today's shipping cutoff.")).toBeDefined();
    expect(brief.getByText("In stock today, zero delay.")).toBeDefined();
    expect(brief.getByText("Requires restock from warehouse.")).toBeDefined();
    expect(brief.getByText("Recommended")).toBeDefined();
    expect(brief.getByRole("link", { name: /Paper stock guide/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/wiki/pg_paper`,
    );
    expect(brief.getByRole("link", { name: /Print run #2/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes/prc_print/runs/prun_2`,
    );
    expect(brief.getByRole("link", { name: /Customer thread/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/desk/dconv_42`,
    );
    expect(brief.getByRole("link", { name: /Internal report/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/files`,
    );
    expect(brief.getByText("Unsafe script link")).toBeDefined();
    expect(brief.queryByRole("link", { name: /Unsafe script link/ })).toBeNull();
    expect(brief.getByText("Protocol-relative link")).toBeDefined();
    expect(brief.queryByRole("link", { name: /Protocol-relative link/ })).toBeNull();
    expect(brief.getByText("Tab bypass link")).toBeDefined();
    expect(brief.queryByRole("link", { name: /Tab bypass link/ })).toBeNull();
    expect(brief.getByText("Dot segment link")).toBeDefined();
    expect(brief.queryByRole("link", { name: /Dot segment link/ })).toBeNull();
  });

  test("renders live decision_outcomes with statuses and clickable wiki, process, desk links and hidden restricted wiki", async () => {
    await openItem("dec_handoff", {
      setup: ({ state }) => {
        const item = state.items.find((each) => each.id === "dec_handoff");
        if (item) {
          Object.assign(item, {
            status: "resolved",
            resolvedBy: "usr_ana",
            resolvedAt: "2026-11-14T11:00:00.000Z",
            processRunId: "prun_9",
            payload: { ...item.payload, processId: "prc_support" },
            resolution: {
              choice: "taken",
              note: "Handled directly",
              wikiPageId: "pg_faq_1",
              precedentId: "mem_9",
              deskActions: { replyCustomer: { text: "Order ships tomorrow." } },
            },
          });
        }
        state.outcomes.set("dec_handoff", [
          {
            id: "out_wiki",
            decisionItemId: "dec_handoff",
            effectKind: "wiki_write",
            targetKind: "wiki_page",
            targetId: "pg_faq_1",
            status: "succeeded",
            detail: "Shipping FAQ (official)",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:02.000Z",
          },
          {
            id: "out_prec",
            decisionItemId: "dec_handoff",
            effectKind: "precedent_write",
            targetKind: "precedent",
            targetId: "mem_9",
            status: "succeeded",
            detail: "shipping/rush: Confirm cutoff before noon",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:02.000Z",
          },
          {
            id: "out_desk",
            decisionItemId: "dec_handoff",
            effectKind: "desk_reply",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "ambiguous",
            detail: "gateway_timeout",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:05.000Z",
          },
          {
            id: "out_proc",
            decisionItemId: "dec_handoff",
            effectKind: "process_resume",
            targetKind: "process_run",
            targetId: "prun_9",
            status: "failed",
            detail: "prc_support (step_timeout)",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:08.000Z",
          },
        ]);
      },
    });
    const outcome = within(screen.getByRole("group", { name: "Outcome" }));
    expect(await outcome.findByText("Shipping FAQ (official)")).toBeDefined();
    expect(outcome.getByRole("link", { name: /Wiki page/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/wiki/pg_faq_1`,
    );
    expect(outcome.getByText("shipping/rush: Confirm cutoff before noon")).toBeDefined();
    expect(outcome.getByText("A precedent was saved with this decision.")).toBeDefined();
    expect(outcome.getByText("A wiki page was written with this decision.")).toBeDefined();
    expect(outcome.getByRole("link", { name: /Customer reply/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/desk/dconv_1`,
    );
    expect(outcome.getByText("Unconfirmed")).toBeDefined();
    expect(outcome.getByText("gateway_timeout")).toBeDefined();
    expect(outcome.getByRole("link", { name: /Process run/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes/prc_support/runs/prun_9`,
    );
    expect(outcome.getByText("Failed")).toBeDefined();
    expect(outcome.getByText("prc_support: step_timeout")).toBeDefined();

    cleanup();
    await openItem("dec_gap", {
      setup: ({ state }) => {
        const gap = state.items.find((each) => each.id === "dec_gap");
        if (gap) {
          Object.assign(gap, {
            status: "resolved",
            resolvedBy: "usr_ana",
            resolvedAt: "2026-11-14T11:00:00.000Z",
            resolution: { choice: "Refund", note: null, wikiPageId: "pg_secret" },
          });
        }
        state.outcomes.set("dec_gap", [
          {
            id: "out_hidden",
            decisionItemId: "dec_gap",
            effectKind: "wiki_write",
            targetKind: null,
            targetId: null,
            status: "succeeded",
            detail: null,
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
        ]);
      },
    });
    const restricted = within(screen.getByRole("group", { name: "Outcome" }));
    expect(await restricted.findByText("Restricted page")).toBeDefined();
    expect(restricted.queryByRole("link", { name: /Wiki page/ })).toBeNull();

    cleanup();
    await openItem("dec_handoff", {
      setup: ({ state }) => {
        const item = state.items.find((each) => each.id === "dec_handoff");
        if (item) {
          Object.assign(item, {
            status: "resolved",
            resolvedBy: "usr_ana",
            resolvedAt: "2026-11-14T11:00:00.000Z",
            payload: {
              ...item.payload,
              brief: {
                question: "Handoff",
                whyNow: "Customer waiting",
                ifIgnored: "SLA missed",
                recommendation: null,
                options: [],
                evidence: [],
              },
            },
            resolution: { choice: "taken", note: null },
          });
        }
        state.outcomes.set("dec_handoff", [
          {
            id: "out_desk_pending",
            decisionItemId: "dec_handoff",
            effectKind: "desk_reply",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "pending",
            detail: "pending",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_desk_sending",
            decisionItemId: "dec_handoff",
            effectKind: "desk_reply",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "pending",
            detail: "sending",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_desk_hidden",
            decisionItemId: "dec_handoff",
            effectKind: "desk_reply",
            targetKind: null,
            targetId: null,
            status: "failed",
            detail: null,
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_desk_resume",
            decisionItemId: "dec_handoff",
            effectKind: "desk_resume",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "succeeded",
            detail: "ai_resumed",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_desk_resume_pending",
            decisionItemId: "dec_handoff",
            effectKind: "desk_resume",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "pending",
            detail: null,
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_desk_chan_fail",
            decisionItemId: "dec_handoff",
            effectKind: "desk_reply",
            targetKind: "desk_conversation",
            targetId: "dconv_1",
            status: "failed",
            detail: "channel_delivery_failed",
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
          {
            id: "out_prec_missing",
            decisionItemId: "dec_handoff",
            effectKind: "precedent_write",
            targetKind: "precedent",
            targetId: null,
            status: "failed",
            detail: null,
            createdAt: "2026-11-14T11:00:01.000Z",
            recordedAt: "2026-11-14T11:00:01.000Z",
          },
        ]);
      },
    });
    const extra = within(screen.getByRole("group", { name: "Outcome" }));
    expect(await extra.findAllByText("Waiting for delivery")).toHaveLength(2);
    expect(extra.getByText("Waiting to resume AI")).toBeDefined();
    expect(extra.getByText("Delivery failed")).toBeDefined();
    expect(extra.queryByText("channel_delivery_failed")).toBeNull();
    expect(extra.getByText("Restricted conversation")).toBeDefined();
    expect(extra.getAllByText("AI automation")).toHaveLength(2);
    expect(extra.getByText("AI automation resumed")).toBeDefined();
    expect(extra.getByText("Precedent not found")).toBeDefined();
    expect(screen.queryByText("SLA missed")).toBeNull();

    cleanup();
    const ptFake = decisionsServer();
    const ptItem = ptFake.state.items.find((each) => each.id === "dec_handoff");
    if (ptItem) {
      Object.assign(ptItem, {
        status: "resolved",
        resolvedBy: "usr_ana",
        resolvedAt: "2026-11-14T11:00:00.000Z",
        resolution: { choice: "taken", note: null },
      });
    }
    ptFake.state.outcomes.set("dec_handoff", [
      {
        id: "out_pt_fail",
        decisionItemId: "dec_handoff",
        effectKind: "desk_reply",
        targetKind: "desk_conversation",
        targetId: "dconv_1",
        status: "failed",
        detail: "channel_delivery_failed",
        createdAt: "2026-11-14T11:00:01.000Z",
        recordedAt: "2026-11-14T11:00:01.000Z",
      },
      {
        id: "out_pt_resume_pending",
        decisionItemId: "dec_handoff",
        effectKind: "desk_resume",
        targetKind: "desk_conversation",
        targetId: "dconv_1",
        status: "pending",
        detail: null,
        createdAt: "2026-11-14T11:00:01.000Z",
        recordedAt: "2026-11-14T11:00:01.000Z",
      },
    ]);
    await renderApp({
      path: page("dec_handoff"),
      signedInAs: "usr_ana",
      server: ptFake.server,
      languages: ["pt-BR"],
    });
    const ptOutcome = within(await screen.findByRole("group", { name: "Desfecho" }));
    expect(await ptOutcome.findByText("Falha na entrega")).toBeDefined();
    expect(ptOutcome.queryByText("channel_delivery_failed")).toBeNull();
    expect(ptOutcome.getByText("Aguardando retomada da IA")).toBeDefined();
  });

  test("does not duplicate item.summary across DecisionHead and DecisionBriefCard", async () => {
    await openItem("dec_premise", {
      setup: ({ state }) => {
        const premise = state.items.find((each) => each.id === "dec_premise");
        if (premise) {
          premise.summary = "max(Discount) = 30 (expected <= 10)";
          premise.payload = {
            ...premise.payload,
            brief: {
              question: premise.title,
              whyNow: "max(Discount) = 30 (expected <= 10)",
              ifIgnored: "Agents may continue relying on an outdated cap.",
              recommendation: null,
              options: [
                {
                  choice: "update_page",
                  label: "Update page",
                  consequence: "Reviews and updates the wiki page.",
                },
              ],
              evidence: [
                {
                  kind: "wiki_page",
                  label: premise.title,
                  refId: "pg_cap",
                  excerpt: "max(Discount) = 30 (expected <= 10)",
                },
              ],
            },
          };
        }
      },
    });
    expect(screen.getAllByText(/= 30 \(expected <= 10\)/)).toHaveLength(1);
    const brief = within(screen.getByRole("group", { name: "Decision brief" }));
    expect(brief.getByText("Agents may continue relying on an outdated cap.")).toBeDefined();
    expect(brief.getByRole("link").getAttribute("href")).toBe(`/workspace/${WORKSPACE}/wiki/pg_cap`);
  });
});
