// An agent's budget and operational connectors belong to the sectors: its Access and Settings tabs say so
// and link to the sectors active in the workspace, a paused one marked, an archived one left out.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import type { Sector } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import { sectorTone } from "./SectorLinks.tsx";

const WS = "/workspace/workspace_birchwood";
const tab = (name: string) => `${WS}/agents/agt_scout?tab=${name}`;

function sector(id: string, name: string, fields: Partial<Sector> = {}): Sector {
  return {
    id,
    name,
    archivedAt: null,
    budgetPerMonthUsd: 200,
    createdAt: "2026-11-01T09:00:00.000Z",
    description: "",
    executionProfile: {},
    pausedAt: null,
    pausedReason: null,
    policy: {},
    slug: name.toLowerCase(),
    status: "active",
    updatedAt: "2026-11-01T09:00:00.000Z",
    ...fields,
  };
}

const SECTORS = [
  sector("sec_sales", "Sales"),
  sector("sec_ops", "Operations", { status: "paused", pausedAt: "2026-11-10T09:00:00.000Z" }),
  sector("sec_old", "Retired", { archivedAt: "2026-11-05T09:00:00.000Z" }),
];

/** The fake server has no sectors yet: this one answers their list. */
function withSectors(server: FakeServer, sectors: Sector[]) {
  const fetch = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetch(jar);
    return (url, init) =>
      new URL(url, "http://vanr.test").pathname.endsWith("/sectors") && (init.method ?? "GET") === "GET"
        ? Promise.resolve(Response.json({ sectors }))
        : inner(url, init);
  };
  return server;
}

const linksIn = async (region: string) => {
  const section = await screen.findByRole("region", { name: region });
  const list = await within(section).findByRole("list", { name: "Sectors" });
  await within(list).findByRole("link", { name: "Open the Sales sector" });
  return { section, list };
};

describe("the sectors own an agent's budget and connectors", () => {
  test("the Access tab links to the sectors active in the workspace, a paused one marked", async () => {
    await renderApp({
      path: tab("access"),
      signedInAs: "usr_iris",
      server: withSectors(newServer(), SECTORS),
    });
    const { section, list } = await linksIn("Budget and connectors");
    expect(within(section).getByText(/granted to the sector, not to each agent/)).toBeDefined();
    expect(within(list).getByRole("link", { name: "Open sectors" }).getAttribute("href")).toBe(
      `${WS}/sectors`,
    );
    expect(within(list).getByRole("link", { name: "Open the Sales sector" }).getAttribute("href")).toBe(
      `${WS}/sectors/sec_sales`,
    );
    const paused = within(list).getByRole("link", { name: "Open the Operations sector, paused" });
    expect(paused.getAttribute("href")).toBe(`${WS}/sectors/sec_ops`);
    expect(paused.textContent).toContain("Paused");
    expect(within(list).queryByRole("link", { name: /Retired/ }) === null).toBe(true);
    // The agent's own reach and accounts stay on the tab.
    expect(screen.getByRole("region", { name: "What it reaches" })).toBeDefined();
  });

  test("the Settings tab says the sectors set the budget, and links to them", async () => {
    await renderApp({
      path: tab("settings"),
      signedInAs: "usr_jonas",
      server: withSectors(newServer(), SECTORS),
    });
    const { section, list } = await linksIn("Budget and connectors");
    expect(within(section).getByText(/Operational budgets and connectors live in each sector/)).toBeDefined();
    expect(within(list).getAllByRole("link")).toHaveLength(3);
  });

  test("when the sectors can't be listed, the link to them stays", async () => {
    await renderApp({ path: tab("access"), signedInAs: "usr_iris" });
    const section = await screen.findByRole("region", { name: "Budget and connectors" });
    expect(within(section).getByRole("link", { name: "Open sectors" }).getAttribute("href")).toBe(
      `${WS}/sectors`,
    );
  });

  test("a sector keeps its tone wherever it shows", () => {
    expect(sectorTone("sec_sales")).toBe(sectorTone("sec_sales"));
    expect(new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map(sectorTone)).size).toBeGreaterThan(1);
  });
});
