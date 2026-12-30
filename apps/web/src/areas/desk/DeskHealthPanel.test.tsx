import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type * as T from "@vanr/contract";
import { newServer, renderApp } from "../../../test/app.tsx";

const WS = "workspace_birchwood";
const DESK = `/workspace/${WS}/desk`;

function healthFixture(): T.DeskHealthSummary {
  return {
    generatedAt: "2026-12-30T07:00:00.000Z",
    windowHours: 24,
    windowStart: "2026-12-29T07:00:00.000Z",
    openIncidents: 1,
    credentials: [
      {
        credentialKey: "cred:sales",
        label: "Sales Anthropic Key",
        state: "open",
        consecutiveFailures: 3,
        lastErrorCode: "auth",
        lastErrorStatus: 401,
        incidentId: "dci_1",
        openedAt: "2026-12-30T06:00:00.000Z",
        cooldownUntil: "2026-12-30T06:01:00.000Z",
        recoveredAt: null,
      },
      {
        credentialKey: "cred:support",
        label: "Support Key",
        state: "healthy",
        consecutiveFailures: 0,
        lastErrorCode: null,
        lastErrorStatus: null,
        incidentId: null,
        openedAt: null,
        cooldownUntil: null,
        recoveredAt: null,
      },
    ],
    turns: {
      pending: 2,
      running: 1,
      waitingProvider: 3,
      waitingConfig: 1,
      done: 18,
      escalated: 4,
      canceled: 0,
    },
    deliveries: {
      sent: 10,
      delivered: 8,
      read: 6,
      failed: 2,
      ambiguous: 1,
    },
    quality: {
      repeatedQuestionDetected: 5,
      repeatedQuestionResolved: 4,
      noReply: 3,
      consultTeam: 2,
      intentsRejected: 1,
      intentsFailed: 1,
      pendingEffectApprovals: 2,
      driftedCatalogBridges: 1,
    },
    driftedCatalogBridges: 1,
    pendingEffectApprovals: 2,
    sectors: [
      {
        sectorId: "sec_sales",
        sectorName: "Sales",
        bridgeCount: 1,
        openIncidents: 1,
        credentials: [
          {
            credentialKey: "cred:sales",
            label: "Sales Anthropic Key",
            state: "open",
            consecutiveFailures: 3,
            lastErrorCode: "auth",
            lastErrorStatus: 401,
            incidentId: "dci_1",
            openedAt: "2026-12-30T06:00:00.000Z",
            cooldownUntil: "2026-12-30T06:01:00.000Z",
            recoveredAt: null,
          },
        ],
        turns: {
          pending: 2,
          running: 1,
          waitingProvider: 3,
          waitingConfig: 1,
          done: 10,
          escalated: 3,
          canceled: 0,
        },
        deliveries: { sent: 5, delivered: 4, read: 3, failed: 2, ambiguous: 1 },
        quality: {
          repeatedQuestionDetected: 3,
          repeatedQuestionResolved: 3,
          noReply: 2,
          consultTeam: 1,
          intentsRejected: 1,
          intentsFailed: 0,
          pendingEffectApprovals: 2,
          driftedCatalogBridges: 1,
        },
        bridges: [
          {
            bridgeId: "brg_wa_sales",
            label: "WhatsApp Sales",
            platform: "whatsapp",
            provider: "uazapi",
            sectorId: "sec_sales",
            sectorName: "Sales",
            enabled: true,
            autoReplyEnabled: true,
            viewFilterDrifted: true,
            driftedViewIds: ["vw_public"],
            turns: {
              pending: 2,
              running: 1,
              waitingProvider: 3,
              waitingConfig: 1,
              done: 10,
              escalated: 3,
              canceled: 0,
            },
            deliveries: { sent: 5, delivered: 4, read: 3, failed: 2, ambiguous: 1 },
            quality: {
              repeatedQuestionDetected: 3,
              repeatedQuestionResolved: 3,
              noReply: 2,
              consultTeam: 1,
              intentsRejected: 1,
              intentsFailed: 0,
              pendingEffectApprovals: 2,
              driftedCatalogBridges: 1,
            },
          },
        ],
      },
      {
        sectorId: "sec_support",
        sectorName: "Support",
        bridgeCount: 1,
        openIncidents: 0,
        credentials: [
          {
            credentialKey: "cred:support",
            label: "Support Key",
            state: "healthy",
            consecutiveFailures: 0,
            lastErrorCode: null,
            lastErrorStatus: null,
            incidentId: null,
            openedAt: null,
            cooldownUntil: null,
            recoveredAt: null,
          },
        ],
        turns: {
          pending: 0,
          running: 0,
          waitingProvider: 0,
          waitingConfig: 0,
          done: 8,
          escalated: 1,
          canceled: 0,
        },
        deliveries: { sent: 5, delivered: 4, read: 3, failed: 0, ambiguous: 0 },
        quality: {
          repeatedQuestionDetected: 2,
          repeatedQuestionResolved: 1,
          noReply: 1,
          consultTeam: 1,
          intentsRejected: 0,
          intentsFailed: 1,
          pendingEffectApprovals: 0,
          driftedCatalogBridges: 0,
        },
        bridges: [
          {
            bridgeId: "brg_ig_support",
            label: "Instagram Support",
            platform: "instagram",
            provider: "instagram_meta",
            sectorId: "sec_support",
            sectorName: "Support",
            enabled: true,
            autoReplyEnabled: true,
            viewFilterDrifted: false,
            driftedViewIds: [],
            turns: {
              pending: 0,
              running: 0,
              waitingProvider: 0,
              waitingConfig: 0,
              done: 8,
              escalated: 1,
              canceled: 0,
            },
            deliveries: { sent: 5, delivered: 4, read: 3, failed: 0, ambiguous: 0 },
            quality: {
              repeatedQuestionDetected: 2,
              repeatedQuestionResolved: 1,
              noReply: 1,
              consultTeam: 1,
              intentsRejected: 0,
              intentsFailed: 1,
              pendingEffectApprovals: 0,
              driftedCatalogBridges: 0,
            },
          },
        ],
      },
    ],
  };
}

function serverWithHealth(payload: T.DeskHealthSummary, startFailing = false) {
  const server = newServer();
  const original = server.fetch.bind(server);
  const healthUrls: string[] = [];
  const state = { fail: startFailing };
  server.fetch = (jar) => {
    const fetch = original(jar);
    return async (url, init) => {
      const parsed = new URL(String(url), "https://vanr.test");
      if (parsed.pathname === `/api/v1/workspaces/${WS}/desk/health`) {
        healthUrls.push(`${parsed.pathname}${parsed.search}`);
        if (state.fail) {
          return Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 });
        }
        return Response.json(payload);
      }
      return fetch(url, init);
    };
  };
  return { server, healthUrls, state };
}

describe("DeskHealthPanel", () => {
  test("opens health view from Desk queue, shows incidents, drift, failures, and filters by sector and window", async () => {
    const { server, healthUrls } = serverWithHealth(healthFixture());
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });

    await app.user.click(within(queue).getByRole("link", { name: "Health" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?view=health`));

    const panel = await screen.findByRole("region", { name: "Desk health" });
    expect(await within(panel).findByText("Sales Anthropic Key")).toBeDefined();
    expect(within(panel).getByText("Open incident")).toBeDefined();
    expect(within(panel).getByText(/auth \(401\)/)).toBeDefined();
    expect(within(panel).getByText("1 view drifted")).toBeDefined();
    expect(within(panel).getByText("Delivery alert")).toBeDefined();
    expect(within(panel).getByText("4/5")).toBeDefined();

    await app.user.click(within(panel).getByRole("button", { name: "All sectors" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Support" }));
    await waitFor(() => expect(within(panel).queryByText("WhatsApp Sales") === null).toBe(true));
    expect(within(panel).getByText("Instagram Support")).toBeDefined();
    expect(within(panel).queryByText("Sales Anthropic Key") === null).toBe(true);

    await app.user.click(within(panel).getByRole("button", { name: "Last 24h" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Last 72h" }));
    await waitFor(() => expect(healthUrls.some((u) => u.includes("windowHours=72"))).toBe(true));
  });

  test("shows error state with retry and renders in pt-BR", async () => {
    const { server, state } = serverWithHealth(healthFixture(), true);
    const app = await renderApp({
      path: `${DESK}?view=health`,
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
      server,
    });

    expect(await screen.findByText("Não foi possível carregar a saúde do Atendimento")).toBeDefined();
    state.fail = false;
    await app.user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Sales Anthropic Key")).toBeDefined();
    expect(screen.getByText("Incidente aberto")).toBeDefined();
    expect(screen.getByText("1 view com drift")).toBeDefined();
  });
});
