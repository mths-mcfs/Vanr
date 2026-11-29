// The Connectors section against the real server. A member is kept out of it. An owner adds an MCP
// server of the workspace's own (a double on a local port with one tool that only reads and one that
// moves money), reviews the access the server suggests for each tool, changes one, and saves. After a
// reload the server still lists the decisions. An agent then calls a tool of a server that speaks the
// 2026-07-28 protocol and asks a question first: the person who started the run answers on the card. And an
// outside agent with a member's token reads through the product's own MCP server only what that member reads.
import { expect, test } from "./fixtures.ts";
import { type McpDouble, startMcpDouble } from "./mcp-double.ts";
import { MODERN_TOOL, startMcpModernDouble } from "./mcp-modern-double.ts";

let double: McpDouble;
test.beforeEach(async () => {
  double = await startMcpDouble([
    { name: "lookup_invoice", description: "Finds an invoice by number", readOnly: true },
    { name: "refund_invoice", description: "Refunds an invoice" },
  ]);
});
test.afterEach(async () => {
  await double.stop();
});

test("a member is not offered the connectors and the server refuses their changes", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Connectors Closed Journey" });
  const member = await seedUser({ joins: { by: owner } });
  await signIn(member);
  await page.goto(`/workspace/${owner.workspace.id}/settings/connectors`);
  await expect(page.getByText(t("shell", "settings.locked.title"))).toBeVisible();
  const sections = page.getByRole("navigation", { name: t("shell", "settings.sections") });
  await expect(sections.getByRole("link", { name: t("shell", "settings.general") })).toBeVisible();
  await expect(sections.getByRole("link", { name: t("shell", "settings.connectors") })).toHaveCount(0);
  await expect(page.getByRole("list", { name: t("control", "svc.title") })).toHaveCount(0);
  const refused = await page.request.post(`/api/v1/workspaces/${owner.workspace.id}/connectors/custom`, {
    data: { serverUrl: double.url, nextPath: "/" },
  });
  expect(refused.status()).toBe(403);
});

test("an owner adds an MCP server, reviews what each tool may do, and the decision holds", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "Connectors Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/connectors`);
  const mine = page.getByRole("region", { name: t("control", "mcp.title") });
  await expect(mine.getByText(t("control", "mcp.none"))).toBeVisible();
  await expect(page.getByRole("list", { name: t("control", "svc.title") })).toBeVisible();

  await mine.getByRole("button", { name: t("control", "mcp.add") }).click();
  const add = page.getByRole("dialog", { name: t("control", "mcp.addTitle") });
  await add.getByLabel(t("control", "mcp.address")).fill(double.url);
  await add.getByLabel(t("control", "mcp.name")).fill("Ledger tools");
  await add.getByRole("button", { name: t("control", "mcp.addAction") }).click();

  const review = page.getByRole("dialog", {
    name: t("control", "mcp.reviewTitle", { name: "Ledger tools" }),
  });
  const tools = review.getByRole("list", { name: t("control", "mcp.tools") });
  const lookup = tools.getByRole("listitem").filter({ hasText: "lookup_invoice" });
  const refund = tools.getByRole("listitem").filter({ hasText: "refund_invoice" });
  await expect(lookup).toContainText(
    t("control", "mcp.suggested", { level: t("control", "mcp.access.read") }),
  );
  await expect(refund).toContainText(
    t("control", "mcp.suggested", { level: t("control", "mcp.access.approval") }),
  );
  await refund
    .getByRole("combobox", { name: t("control", "mcp.toolAccessFor", { tool: "refund_invoice" }) })
    .click();
  await page.getByRole("option", { name: t("control", "mcp.access.off") }).click();
  await review.getByRole("button", { name: t("control", "mcp.save") }).click();
  await expect(
    page.getByText(t("control", "mcp.saved", { name: "Ledger tools" }), { exact: true }),
  ).toBeVisible();
  await expect(review).toHaveCount(0);

  await page.reload();
  const listed = page
    .getByRole("list", { name: t("control", "mcp.title") })
    .getByRole("listitem")
    .filter({ hasText: "Ledger tools" });
  await expect(listed).toContainText(t("control", "mcp.toolCount", { count: 2 }));
  await expect(listed).not.toContainText(t("control", "mcp.waiting", { count: 2 }));

  const api = await apiAs(owner);
  const saved = (await (
    await api.get(`/api/v1/workspaces/${owner.workspace.id}/connectors/custom`)
  ).json()) as {
    servers: { label: string; tools: { name: string; access: string; confirmed: boolean }[] }[];
  };
  expect(saved.servers.map((server) => server.label)).toEqual(["Ledger tools"]);
  expect(saved.servers[0]?.tools.map((tool) => [tool.name, tool.access, tool.confirmed])).toEqual([
    ["lookup_invoice", "read", true],
    ["refund_invoice", "off", true],
  ]);
});

test("an agent calls a tool of a modern MCP server that asks first, and the person who asked answers on the card", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const modern = await startMcpModernDouble();
  try {
    const owner = await seedUser({ workspace: "Modern MCP Journey" });
    const api = await apiAs(owner);
    const workspaceId = owner.workspace.id;
    const listed = (await (await api.get(`/api/v1/workspaces/${workspaceId}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = listed.channels.find((channel) => channel.isGeneral);
    if (general === undefined) throw new Error("the workspace has no #general");
    const created = await api.post(`/api/v1/workspaces/${workspaceId}/agents`, {
      data: { name: "Dispatch", handle: "dispatch", role: "operations", channelIds: [general.id] },
    });
    expect(created.ok()).toBe(true);
    const added = await api.post(`/api/v1/workspaces/${workspaceId}/connectors/custom`, {
      data: { serverUrl: modern.url, label: "Shipping desk", nextPath: "/" },
    });
    expect(added.ok()).toBe(true);
    const started = (await added.json()) as { status: string; server?: { id: string } };
    expect(started.status).toBe("server");
    // The modern server was reached through `server/discover`, never `initialize`.
    expect(modern.methods).toContain("server/discover");
    expect(modern.methods).not.toContain("initialize");
    const decided = await api.put(
      `/api/v1/workspaces/${workspaceId}/connectors/custom/${started.server?.id ?? ""}/tools`,
      {
        data: {
          label: "Shipping desk",
          tools: [{ name: MODERN_TOOL, access: "read", label: "Ship an order", confirmed: true }],
        },
      },
    );
    expect(decided.ok()).toBe(true);

    const asked = await api.post(`/api/v1/workspaces/${workspaceId}/channels/${general.id}/messages`, {
      data: {
        body: `@dispatch ship it [[tool:mcp_shipping_desk__${MODERN_TOOL} {}]]`,
        clientId: `modern-${Date.now()}`,
      },
    });
    expect(asked.ok()).toBe(true);

    await signIn(owner);
    await page.goto(`/workspace/${workspaceId}/channel/${general.id}`);
    const card = page.getByRole("region", { name: t("control", "question.label", { agent: "Dispatch" }) });
    await expect(card).toContainText("Which carrier ships the order?");
    await card.getByRole("button", { name: "Courier" }).click();
    await expect
      .poll(() => modern.answers, { message: "the server got the answer", timeout: 15_000 })
      .toEqual(["Courier"]);
  } finally {
    await modern.stop();
  }
});

test("an outside agent with a member's token reads what the member reads, and never another's private channel", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "MCP Token Journey" });
  const member = await seedUser({ joins: { by: owner } });
  const api = await apiAs(owner);
  const workspaceId = owner.workspace.id;
  const secret = await api.post(`/api/v1/workspaces/${workspaceId}/channels`, {
    data: { name: "board-room", visibility: "private" },
  });
  expect(secret.ok()).toBe(true);

  await signIn(member);
  await page.goto(`/workspace/${workspaceId}/settings/mcp`);
  const part = page.getByRole("region", { name: t("control", "mcpToken.title") });
  await part.getByLabel(t("control", "mcpToken.name")).fill("Laptop");
  await part.getByRole("button", { name: t("control", "mcpToken.create") }).click();
  const command = await part.locator(".mcp-access__command").textContent();
  const token = /Bearer (\S+)"/.exec(command ?? "")?.[1];
  expect(token).toBeDefined();

  const listChannels = async (bearer: string) => {
    const res = await page.request.post("/api/mcp", {
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_channels", arguments: {} } },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { result: { content: { text: string }[] } };
    return body.result.content[0]?.text ?? "";
  };
  const seenByMember = await listChannels(token ?? "");
  expect(seenByMember).toContain("#general");
  expect(seenByMember).not.toContain("board-room");

  const mine = (await (
    await api.post(`/api/v1/workspaces/${workspaceId}/mcp-tokens`, { data: { name: "Owner laptop" } })
  ).json()) as { token: string };
  expect(await listChannels(mine.token)).toContain("#board-room (private)");

  await part.getByRole("button", { name: t("control", "mcpToken.done") }).click();
  await part.getByRole("button", { name: t("control", "mcpToken.revokeOne", { name: "Laptop" }) }).click();
  await expect(part.getByText(t("control", "mcpToken.empty"))).toBeVisible();
  const refused = await page.request.post("/api/mcp", {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    data: { jsonrpc: "2.0", id: 2, method: "tools/list" },
  });
  expect(refused.status()).toBe(401);
});
