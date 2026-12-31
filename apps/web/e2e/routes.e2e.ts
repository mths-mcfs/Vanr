import { createHmac } from "node:crypto";
import type { APIRequestContext, BrowserContext, Page, Request } from "@playwright/test";
import { fillPath, REDIRECTS, ROUTES, type RouteId, SETTINGS_SECTIONS } from "../src/routes.ts";
import { expect, type Text, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

async function json<T>(answer: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  if (!answer.ok()) throw new Error(`${what}: HTTP ${answer.status()} ${await answer.text()}`);
  return (await answer.json()) as T;
}

function signedWebhook(hookInput: string, id: string, phone: string, text: string) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-routes",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550001111", phone_number_id: "routes-phone-id" },
              contacts: [{ profile: { name: "Route Visitor" }, wa_id: phone }],
              messages: [
                {
                  id,
                  from: phone,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const sig = `sha256=${createHmac("sha256", hookInput).update(raw).digest("hex")}`;
  return {
    headers: { "content-type": "application/json", "x-hub-signature-256": sig },
    data: raw,
  };
}

function createRequestTracker(page: Page) {
  const inFlight = new Set<Request>();
  const waiters = new Set<{ onActivity: () => void; cancel: () => void }>();
  let awaitingInitialNav = true;
  const isTracked = (request: Request) => {
    const type = request.resourceType();
    return type !== "websocket" && type !== "eventsource" && /^https?:/.test(request.url());
  };
  const notify = () => {
    for (const waiter of waiters) waiter.onActivity();
  };
  const onRequest = (request: Request) => {
    if (awaitingInitialNav && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      awaitingInitialNav = false;
      inFlight.clear();
    }
    if (isTracked(request)) {
      inFlight.add(request);
      notify();
    }
  };
  const onDone = (request: Request) => {
    if (inFlight.delete(request)) notify();
  };
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  const waitForQuiet = (quietMs: number, deadline: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const clearQuiet = () => {
        if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
      };
      const finish = (settled: boolean) => {
        clearQuiet();
        clearTimeout(maxTimer);
        waiters.delete(waiter);
        resolve(settled);
      };
      const arm = () => {
        clearQuiet();
        if (inFlight.size === 0) {
          quietTimer = setTimeout(() => finish(true), quietMs);
        }
      };
      const waiter = { onActivity: arm, cancel: () => finish(false) };
      const maxTimer = setTimeout(() => finish(false), remaining);
      waiters.add(waiter);
      arm();
    });
  };
  return {
    async waitForSettled(timeoutMs = 5_000, quietMs = 200) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const quiet = await waitForQuiet(quietMs, deadline);
        if (!quiet) return false;
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        if (inFlight.size === 0) return true;
      }
      return false;
    },
    dispose() {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
      inFlight.clear();
      for (const waiter of [...waiters]) waiter.cancel();
    },
  };
}

async function checkRoute(
  page: Page,
  t: Text,
  path: string,
  options: { expectedUrl?: RegExp; allowGuest401?: boolean } = {},
) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  const requestFailures: string[] = [];
  const tracker = createRequestTracker(page);
  const onPageError = (error: Error) => pageErrors.push(error.message);
  const onConsole = (message: { type(): string; text(): string }) => {
    if (message.type() !== "error") return;
    if (
      options.allowGuest401 &&
      message.text().includes("Failed to load resource: the server responded with a status of 401")
    ) {
      return;
    }
    consoleErrors.push(message.text());
  };
  const onResponse = (response: { status(): number; url(): string }) => {
    const status = response.status();
    if (options.allowGuest401 && status === 401) return;
    if (status >= 400) httpErrors.push(`${status} ${response.url()}`);
  };
  const onRequestFailed = (request: { url(): string; failure(): { errorText: string } | null }) => {
    const reason = request.failure()?.errorText ?? "failed";
    if (reason === "net::ERR_ABORTED") return;
    requestFailures.push(`${reason} ${request.url()}`);
  };
  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  try {
    const response = await page.goto(path);
    expect(response?.status() ?? 0, `HTTP status for ${path}`).toBeLessThan(400);
    if (options.expectedUrl !== undefined) {
      await expect(page, `redirect for ${path}`).toHaveURL(options.expectedUrl);
    }
    await expect(page.locator('[aria-busy="true"]'), `loading settled on ${path}`).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect
      .poll(() => page.evaluate(() => document.body.innerText.trim().length), {
        message: `non-blank body for ${path}`,
        intervals: [25, 50, 50, 100],
      })
      .toBeGreaterThan(0);
    const settled = await tracker.waitForSettled(5_000, 200);
    if (!settled) {
      test.info().annotations.push({ type: "settle-timeout", description: path });
    }
    await expect(page.locator('[aria-busy="true"]'), `post-idle loading settled on ${path}`).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(page.getByText(t("common", "screen.reserved")), `reserved screen on ${path}`).toHaveCount(0);
    await expect(page.getByText(t("common", "screen.broken")), `error boundary on ${path}`).toHaveCount(0);
    await expect(page.getByText(t("common", "screen.failed")), `screen error on ${path}`).toHaveCount(0);
    expect(httpErrors, `HTTP 4xx/5xx on ${path}`).toEqual([]);
    expect(requestFailures, `failed requests on ${path}`).toEqual([]);
    expect(pageErrors, `page errors on ${path}`).toEqual([]);
    expect(consoleErrors, `console errors on ${path}`).toEqual([]);
  } finally {
    tracker.dispose();
    page.off("pageerror", onPageError);
    page.off("console", onConsole);
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
  }
}

const GUEST_ROUTE_IDS = [
  "root",
  "login",
  "signup",
  "forgotPassword",
  "resetPassword",
  "verifyEmail",
  "invitation",
] as const;

async function setupPrincipal(
  api: APIRequestContext,
  owner: { readonly workspace: { readonly id: string } },
) {
  const workspaceId = owner.workspace.id;
  const base = `/api/v1/workspaces/${workspaceId}`;
  const { channels } = await json<{ channels: { id: string; isGeneral: boolean }[] }>(
    await api.get(`${base}/channels`),
    "channels",
  );
  const general = channels.find((channel) => channel.isGeneral)?.id;
  if (general === undefined) throw new Error("no #general");
  const agent = await principalAgent(api, owner, { name: "Compass", channelIds: [general] });
  const principalDm = await json<{ channelId: string }>(
    await api.post(`${base}/dms`, { data: { agentId: agent.id } }),
    "principal dm",
  );
  const principalMsg = await json<{ id: string }>(
    await api.post(`${base}/channels/${principalDm.channelId}/messages`, {
      data: { body: "Principal thread root", clientId: `routes-principal-${Date.now()}` },
    }),
    "principal message",
  );
  const principalThread = await json<{ id: string }>(
    await api.post(`${base}/threads`, {
      data: { channelId: principalDm.channelId, messageId: principalMsg.id },
    }),
    "principal thread",
  );
  return { workspaceId, base, general, agent, principalThread };
}

test("guest, onboarding, and redirects open cleanly", async ({
  browser,
  server,
  locale,
  t,
  seedUser,
  signIn,
  apiAs,
  invite,
  page,
}) => {
  test.setTimeout(120_000);
  const owner = await seedUser({ workspace: "All Routes Journey" });
  const newcomer = await seedUser();
  const api = await apiAs(owner);
  const { workspaceId, agent, principalThread } = await setupPrincipal(api, owner);
  const invitation = await invite(owner, { email: `visitor-${Date.now()}@people.example`, role: "member" });

  const guestContext: BrowserContext = await browser.newContext({
    baseURL: server.url,
    ...(locale !== undefined && { locale }),
  });
  try {
    const guestPage = await guestContext.newPage();
    for (const id of GUEST_ROUTE_IDS) {
      const path = fillPath(ROUTES[id].path, id === "invitation" ? { token: invitation.token } : {});
      await checkRoute(guestPage, t, path, {
        allowGuest401: true,
        ...(id === "root" && { expectedUrl: /\/login$/ }),
      });
    }
  } finally {
    await guestContext.close();
  }

  const newcomerContext = await browser.newContext({
    baseURL: server.url,
    storageState: await (await apiAs(newcomer)).storageState(),
    ...(locale !== undefined && { locale }),
  });
  try {
    await checkRoute(await newcomerContext.newPage(), t, ROUTES.onboarding.path);
  } finally {
    await newcomerContext.close();
  }

  await signIn(owner);
  for (const redirect of REDIRECTS) {
    const from = fillPath(redirect.from, { workspaceId, agentId: agent.id });
    const to = fillPath(redirect.to, { workspaceId });
    const escaped = to.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await checkRoute(page, t, from, { expectedUrl: new RegExp(`${escaped}$`) });
  }

  const threadedFrom = fillPath(
    `/workspace/$workspaceId/dm/agent/$agentId`,
    { workspaceId, agentId: agent.id },
    { thread: principalThread.id },
  );
  const threadedTo = fillPath(ROUTES.principalThread.path, { workspaceId, threadId: principalThread.id });
  await checkRoute(page, t, threadedFrom, {
    expectedUrl: new RegExp(`${threadedTo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  });
});

test("every declared workspace route and settings section opens cleanly", async ({
  server,
  t,
  seedUser,
  signIn,
  apiAs,
  invite,
  page,
}) => {
  test.setTimeout(120_000);
  const owner = await seedUser({ workspace: "All Routes Journey" });
  const colleague = await seedUser({ joins: { by: owner } });
  const api = await apiAs(owner);
  const { workspaceId, base, general, agent, principalThread } = await setupPrincipal(api, owner);

  const { members } = await json<{ members: { email: string; userId: string }[] }>(
    await api.get(`${base}/members`),
    "members",
  );
  const colleagueId = members.find((member) => member.email === colleague.email)?.userId;
  if (colleagueId === undefined) throw new Error("colleague missing");

  const rootMsg = await json<{ id: string }>(
    await api.post(`${base}/channels/${general}/messages`, {
      data: { body: "Thread root for route check", clientId: `routes-root-${Date.now()}` },
    }),
    "channel message",
  );
  const channelThread = await json<{ id: string }>(
    await api.post(`${base}/threads`, { data: { channelId: general, messageId: rootMsg.id } }),
    "channel thread",
  );
  const wikiPage = await json<{ slug: string }>(
    await api.post(`${base}/wiki/pages`, { data: { title: "Route Guide", body: "Every path works." } }),
    "wiki page",
  );
  const importedBase = await json<{ id: string; tableId: string }>(
    await api.post(`${base}/bases/import`, { data: { title: "Route Items", csv: "Name\nAnchor" } }),
    "base import",
  );
  const baseRows = await json<{ rows: { id: string }[] }>(
    await api.post(`${base}/bases/${importedBase.id}/tables/${importedBase.tableId}/query`, { data: {} }),
    "base rows",
  );
  const rowId = baseRows.rows[0]?.id;
  if (rowId === undefined) throw new Error("missing base row");

  const assignment = await json<{ id: string }>(
    await api.post(`${base}/assignments`, {
      data: { agentId: agent.id, channelId: general, goal: "Check every route", title: "Route check" },
    }),
    "assignment",
  );
  const { project } = await json<{ project: { id: string } }>(
    await api.post(`${base}/projects`, { data: { name: "Route Project", visibility: "workspace" } }),
    "project",
  );
  const issue = await json<{ number: number }>(
    await api.post(`${base}/issues`, { data: { title: "Route issue", projectId: project.id } }),
    "issue",
  );
  const sector = await json<{ sector: { id: string } }>(
    await api.post(`${base}/sectors`, { data: { name: "Operations" } }),
    "sector",
  );
  const debate = await json<{ id: string }>(
    await api.post(`${base}/debates`, {
      data: {
        title: "Route debate",
        goal: "Confirm debate page loads",
        agentIds: [],
        sectorIds: [sector.sector.id],
        userIds: [colleagueId],
        rounds: 0,
      },
    }),
    "debate",
  );
  const createdProcess = await json<{ process: { id: string } }>(
    await api.post(`${base}/processes`, {
      data: {
        sectorId: sector.sector.id,
        name: "Route check process",
        spec: {
          version: 1,
          name: "Route check process",
          triggers: [{ kind: "manual" }],
          entry: "ask",
          steps: [
            {
              id: "ask",
              kind: "wait_decision",
              title: "Confirm routes",
              config: { question: "Do all routes load?", timeoutMs: 86_400_000 },
            },
          ],
          edges: [],
        },
      },
    }),
    "process",
  );
  await json(
    await api.post(`${base}/processes/${createdProcess.process.id}/publish`, { data: {} }),
    "publish",
  );
  const processRun = await json<{ run: { id: string } }>(
    await api.post(`${base}/processes/${createdProcess.process.id}/runs`, { data: {} }),
    "process run",
  );
  let decisionId = "";
  await expect
    .poll(
      async () => {
        const { decisions } = await json<{ decisions: { id: string }[] }>(
          await api.get(`${base}/decisions?status=open`),
          "decisions",
        );
        decisionId = decisions[0]?.id ?? "";
        return decisionId;
      },
      { timeout: 30_000 },
    )
    .not.toBe("");

  const hookInput = ["routes", "wh", "input", "01"].join("-");
  const phone = "5511999990001";
  const { bridge } = await json<{ bridge: { webhookUrl: string } }>(
    await api.post(`${base}/desk/bridges`, {
      data: {
        platform: "whatsapp",
        provider: "whatsapp_cloud",
        label: "Routes WA",
        baseUrl: "http://127.0.0.1:9/v21.0",
        accountRef: "routes-phone-id",
        apiToken: ["routes", "wa", "input", "01"].join("-"),
        webhookSecret: hookInput,
        autoReplyEnabled: false,
        allowlist: [phone],
        sectorId: sector.sector.id,
      },
    }),
    "bridge",
  );
  await json(
    await api.post(bridge.webhookUrl, signedWebhook(hookInput, "wamid.routes1", phone, "Hello desk")),
    "desk webhook",
  );
  let conversationId = "";
  await expect
    .poll(
      async () => {
        const { conversations } = await json<{ conversations: { id: string }[] }>(
          await api.get(`${base}/desk/conversations`),
          "desk conversations",
        );
        conversationId = conversations[0]?.id ?? "";
        return conversationId;
      },
      { timeout: 15_000 },
    )
    .not.toBe("");

  const runnerPairing = await json<{ userCode: string; deviceCode: string }>(
    await page.request.post(`${server.url}/api/v1/runner-pairings`, {
      data: { name: "Route Box", os: "linux", arch: "x64", hostname: "route.local", version: "1.0.0" },
    }),
    "runner pairing",
  );
  await signIn(owner);
  await page.goto(`/connect?code=${runnerPairing.userCode}`);
  await page.getByRole("button", { name: t("agents", "pair.accept") }).click();
  await expect(
    page.getByRole("heading", { name: t("agents", "pair.accepted", { name: "Route Box" }) }),
  ).toBeVisible();
  const { runners } = await json<{ runners: { id: string }[] }>(await api.get(`${base}/runners`), "runners");
  const runnerId = runners[0]?.id;
  if (runnerId === undefined) throw new Error("missing runner");
  const installedPlugin = await json<{ id: string }>(
    await api.post(`${base}/plugins`, { data: { catalogSlug: "workspace-pulse" } }),
    "plugin",
  );
  await invite(owner, { email: `visitor-${Date.now()}@people.example`, role: "member" });

  const paramsByRoute: Record<
    Exclude<RouteId, (typeof GUEST_ROUTE_IDS)[number] | "onboarding" | "settings">,
    Record<string, string>
  > = {
    runnerPairing: {},
    home: { workspaceId },
    notifications: { workspaceId },
    notificationSettings: { workspaceId },
    search: { workspaceId },
    channel: { workspaceId, channelId: general },
    dmPerson: { workspaceId, userId: colleagueId },
    threads: { workspaceId },
    thread: { workspaceId, threadId: channelThread.id },
    principal: { workspaceId },
    principalThread: { workspaceId, threadId: principalThread.id },
    desk: { workspaceId },
    deskConversation: { workspaceId, conversationId },
    agent: { workspaceId, agentId: agent.id },
    agentMemory: { workspaceId, agentId: agent.id },
    skills: { workspaceId },
    runner: { workspaceId, runnerId },
    wiki: { workspaceId },
    wikiPage: { workspaceId, pageId: wikiPage.slug },
    files: { workspaceId },
    bases: { workspaceId },
    base: { workspaceId, baseId: importedBase.id },
    baseRow: { workspaceId, baseId: importedBase.id, rowId },
    myWork: { workspaceId },
    assignments: { workspaceId },
    assignment: { workspaceId, assignmentId: assignment.id },
    issues: { workspaceId },
    issue: { workspaceId, issueSeq: String(issue.number) },
    project: { workspaceId, projectId: project.id },
    routines: { workspaceId },
    calendar: { workspaceId },
    debates: { workspaceId },
    debate: { workspaceId, debateId: debate.id },
    approvals: { workspaceId },
    proposals: { workspaceId },
    pluginView: { workspaceId, pluginId: installedPlugin.id },
    sectors: { workspaceId },
    sector: { workspaceId, sectorId: sector.sector.id },
    processes: { workspaceId },
    process: { workspaceId, processId: createdProcess.process.id },
    processRun: { workspaceId, processId: createdProcess.process.id, runId: processRun.run.id },
    decisions: { workspaceId },
    decision: { workspaceId, decisionId },
  };

  for (const [id, params] of Object.entries(paramsByRoute)) {
    await checkRoute(page, t, fillPath(ROUTES[id as RouteId].path, params));
    if (id === "pluginView") {
      const frame = page.frameLocator('iframe[title="Workspace Pulse"]');
      await expect(frame.locator("#status")).toHaveText("Atualizado.", { timeout: 15_000 });
      await frame.locator("#note-input").fill("E2E sandbox note");
      await frame.locator('#note-form button[type="submit"]').click();
      await expect(frame.locator("#notes-list")).toContainText("E2E sandbox note", { timeout: 15_000 });
    }
  }

  for (const section of Object.keys(SETTINGS_SECTIONS)) {
    await checkRoute(page, t, fillPath(ROUTES.settings.path, { workspaceId, section }));
  }
});
