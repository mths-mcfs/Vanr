// The agent's own mailbox on its access tab, against the fake server. Ana owns Scout; Íris is a member.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const tab = (agentId: string) => `/workspace/workspace_birchwood/agents/${agentId}?tab=access`;
const section = () => screen.findByRole("region", { name: "The agent's own mailbox" });

describe("the agent's own mailbox", () => {
  test("the owner creates the address; incoming mail shows as plain text; the address can be removed", async () => {
    const server = newServer();
    const app = await renderApp({ path: tab("agt_scout"), signedInAs: "usr_ana", server });
    const part = await section();
    await app.user.click(within(part).getByRole("button", { name: "Create an address for Scout" }));
    expect(await within(part).findByText(/@inbox\.test$/)).toBeDefined();
    expect(within(part).getByText("No mail yet.")).toBeDefined();

    const view = server.agentAccess.inboxes.get("agt_scout");
    if (view?.inbox == null) throw new Error("no mailbox");
    view.messages.push({
      id: "mm_1",
      direction: "in",
      from: "codes@service.example",
      to: [view.inbox.address],
      cc: [],
      subject: "Your code",
      text: '<a href="https://evil.example">click</a> code 123456',
      at: "2026-11-14T11:00:00.000Z",
    });
    await app.user.click(within(part).getByRole("button", { name: "Remove the address" }));
    await app.user.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(server.agentAccess.inboxes.has("agt_scout")).toBe(false));
    expect(await within(part).findByRole("button", { name: "Create an address for Scout" })).toBeDefined();
  });

  test("mail shows as text, without links", async () => {
    const server = newServer();
    server.agentAccess.inboxes.set("agt_scout", {
      available: true,
      inbox: {
        id: "inb_scout",
        agentId: "agt_scout",
        address: "scout-x1@inbox.test",
        provider: "memory",
        dailySendCap: 20,
        createdAt: "2026-11-10T09:00:00.000Z",
      },
      messages: [
        {
          id: "mm_1",
          direction: "in",
          from: "codes@service.example",
          to: ["scout-x1@inbox.test"],
          cc: [],
          subject: "Your code",
          text: '<a href="https://evil.example">click</a> code 123456',
          at: "2026-11-14T11:00:00.000Z",
        },
      ],
    });
    await renderApp({ path: tab("agt_scout"), signedInAs: "usr_ana", server });
    const part = await section();
    const list = await within(part).findByRole("list", { name: "Mail" });
    expect(list.textContent).toContain("Your code");
    expect(list.textContent).toContain('<a href="https://evil.example">click</a>');
    expect(list.querySelectorAll("a")).toHaveLength(0);
    expect(within(part).getByText("Sends up to 20 messages a day")).toBeDefined();
  });

  test("a member who doesn't edit the agent doesn't see it; without a provider it says so", async () => {
    const server = newServer();
    await renderApp({ path: tab("agt_scout"), signedInAs: "usr_iris", server });
    await screen.findByRole("list", { name: "The agent's own accounts" });
    expect(screen.queryAllByRole("region", { name: "The agent's own mailbox" })).toHaveLength(0);
  });

  test("without a mailbox provider the owner reads that it isn't set up", async () => {
    const server = newServer();
    server.agentAccess.inboxAvailable = false;
    await renderApp({ path: tab("agt_scout"), signedInAs: "usr_ana", server });
    const part = await section();
    expect(await within(part).findByText("Agent mailboxes are not set up on this server.")).toBeDefined();
    expect(within(part).queryAllByRole("button", { name: /Create an address/ })).toHaveLength(0);
  });
});
