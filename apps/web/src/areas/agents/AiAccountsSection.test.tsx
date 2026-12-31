import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { AiAccountRunnerSummary } from "@vanr/client";
import type { AiExecutionAccount, AiExecutionGrant } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const WORKSPACE = "workspace_birchwood";
const RUNNERS_PATH = `/workspace/${WORKSPACE}/settings/runners`;

interface FakeAiAccountsStore {
  accounts: AiExecutionAccount[];
  grants: AiExecutionGrant[];
  runners: AiAccountRunnerSummary[];
}

function attachAiAccountsApi(server: FakeServer, store: FakeAiAccountsStore) {
  const originalFetch = server.fetch.bind(server);
  let seq = 10;

  server.fetch = (jar) => {
    const delegate = originalFetch(jar);
    return async (url, init) => {
      const target = new URL(url, "http://vanr.test");
      const prefix = `/api/v1/workspaces/${WORKSPACE}/ai-accounts`;
      if (!target.pathname.startsWith(prefix)) return delegate(url, init);

      const user = server.userOf(jar.session);
      if (user === undefined) {
        return Response.json(
          { error: { code: "unauthorized", message: "Sign in to continue" } },
          { status: 401 },
        );
      }
      const isAdmin = user.id === "usr_jonas" || user.id === "usr_ana";
      const verb = (init.method ?? "GET").toUpperCase();
      const rest = target.pathname.slice(prefix.length);

      if (verb === "GET" && rest === "") {
        const visibleAccounts = store.accounts.filter((account) =>
          isAdmin
            ? account.sharing === "workspace" || account.ownerUserId === user.id
            : account.ownerUserId === user.id,
        );
        const linkedRunners = new Set(
          visibleAccounts.map((item) => item.runnerId).filter((value): value is string => value !== null),
        );
        const visibleRunners = store.runners.filter(
          (runner) =>
            runner.scope === "workspace" || runner.pairedByUserId === user.id || linkedRunners.has(runner.id),
        );
        return Response.json({
          accounts: visibleAccounts.map((account) => ({
            account,
            grants: store.grants.filter((grant) => grant.accountId === account.id),
          })),
          runners: visibleRunners,
          policy: { allowPaidFallbackByDefault: false },
        });
      }

      if (verb === "POST" && rest === "") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const now = "2026-11-14T12:00:00.000Z";
        const created: AiExecutionAccount = {
          id: `aia_${++seq}`,
          label: String(body.label ?? ""),
          kind: (body.kind as AiExecutionAccount["kind"]) ?? "runner_harness",
          sharing: (body.sharing as AiExecutionAccount["sharing"]) ?? "personal",
          status: "active",
          ownerUserId: user.id,
          runnerId: typeof body.runnerId === "string" ? body.runnerId : null,
          credentialId: typeof body.credentialId === "string" ? body.credentialId : null,
          executor: (body.executor as AiExecutionAccount["executor"]) ?? null,
          model: typeof body.model === "string" ? body.model : null,
          maxConcurrency: typeof body.maxConcurrency === "number" ? body.maxConcurrency : null,
          ownerConsentAt: null,
          ownerRevokedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        store.accounts.push(created);
        return Response.json({ account: created }, { status: 201 });
      }

      const consentMatch = /^\/([^/]+)\/consent$/.exec(rest);
      if (consentMatch !== null) {
        const account = store.accounts.find((item) => item.id === consentMatch[1]);
        if (!account) {
          return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
        }
        if (account.ownerUserId !== user.id) {
          return Response.json({ error: { code: "forbidden", message: "Owner only" } }, { status: 403 });
        }
        const now = "2026-11-14T12:05:00.000Z";
        if (verb === "POST") {
          account.sharing = "workspace";
          account.ownerConsentAt = now;
          account.ownerRevokedAt = null;
          account.updatedAt = now;
          return Response.json({ account });
        }
        if (verb === "DELETE") {
          account.ownerRevokedAt = now;
          account.updatedAt = now;
          return Response.json({ account });
        }
      }

      const grantCreateMatch = /^\/([^/]+)\/grants$/.exec(rest);
      if (verb === "POST" && grantCreateMatch !== null) {
        if (!isAdmin) {
          return Response.json({ error: { code: "forbidden", message: "Admin only" } }, { status: 403 });
        }
        const account = store.accounts.find((item) => item.id === grantCreateMatch[1]);
        if (!account) {
          return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
        }
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const now = "2026-11-14T12:10:00.000Z";
        const created: AiExecutionGrant = {
          id: `aig_${++seq}`,
          accountId: account.id,
          sectorId: typeof body.sectorId === "string" ? body.sectorId : null,
          purposes: (body.purposes as AiExecutionGrant["purposes"]) ?? ["sector"],
          maxConcurrency: typeof body.maxConcurrency === "number" ? body.maxConcurrency : null,
          maxDailyRuns: typeof body.maxDailyRuns === "number" ? body.maxDailyRuns : null,
          maxMonthlyUsd: typeof body.maxMonthlyUsd === "number" ? body.maxMonthlyUsd : null,
          grantedByUserId: user.id,
          revokedAt: null,
          revokedByUserId: null,
          createdAt: now,
          updatedAt: now,
        };
        store.grants.push(created);
        return Response.json({ grant: created }, { status: 201 });
      }

      const grantRevokeMatch = /^\/([^/]+)\/grants\/([^/]+)$/.exec(rest);
      if (verb === "DELETE" && grantRevokeMatch !== null) {
        if (!isAdmin) {
          return Response.json({ error: { code: "forbidden", message: "Admin only" } }, { status: 403 });
        }
        const grant = store.grants.find(
          (item) => item.id === grantRevokeMatch[2] && item.accountId === grantRevokeMatch[1],
        );
        if (!grant) {
          return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
        }
        grant.revokedAt = "2026-11-14T12:15:00.000Z";
        grant.revokedByUserId = user.id;
        return Response.json({ grant });
      }

      return Response.json({ error: { code: "route_not_found", message: "Not found" } }, { status: 404 });
    };
  };
}

function seedStore(): FakeAiAccountsStore {
  return {
    accounts: [
      {
        id: "aia_iris_personal",
        label: "Iris Claude Personal",
        kind: "runner_harness",
        sharing: "personal",
        status: "active",
        ownerUserId: "usr_iris",
        runnerId: "rnr_iris",
        credentialId: null,
        executor: "claude_code",
        model: null,
        maxConcurrency: 2,
        ownerConsentAt: null,
        ownerRevokedAt: null,
        createdAt: "2026-11-10T10:00:00.000Z",
        updatedAt: "2026-11-10T10:00:00.000Z",
      },
      {
        id: "aia_jonas_personal",
        label: "Jonas Private Codex",
        kind: "runner_harness",
        sharing: "personal",
        status: "active",
        ownerUserId: "usr_jonas",
        runnerId: "rnr_studio",
        credentialId: null,
        executor: "codex",
        model: null,
        maxConcurrency: 1,
        ownerConsentAt: null,
        ownerRevokedAt: null,
        createdAt: "2026-11-10T10:05:00.000Z",
        updatedAt: "2026-11-10T10:05:00.000Z",
      },
      {
        id: "aia_ws_api",
        label: "Workspace Anthropic API",
        kind: "api_credential",
        sharing: "workspace",
        status: "active",
        ownerUserId: "usr_jonas",
        runnerId: null,
        credentialId: "cred_anthropic",
        executor: null,
        model: "claude-sonnet-4-6",
        maxConcurrency: 4,
        ownerConsentAt: "2026-11-11T09:00:00.000Z",
        ownerRevokedAt: null,
        createdAt: "2026-11-11T08:00:00.000Z",
        updatedAt: "2026-11-11T09:00:00.000Z",
      },
    ],
    grants: [],
    runners: [
      {
        id: "rnr_iris",
        name: "Iris Laptop",
        scope: "personal",
        maxConcurrentHarnesses: 2,
        pairedByUserId: "usr_iris",
        online: true,
        paused: false,
        revokedAt: null,
        executors: ["claude_code"],
      },
      {
        id: "rnr_studio",
        name: "Studio Fleet",
        scope: "workspace",
        maxConcurrentHarnesses: 6,
        pairedByUserId: "usr_jonas",
        online: true,
        paused: false,
        revokedAt: null,
        executors: ["claude_code", "codex"],
      },
    ],
  };
}

describe("AI execution accounts UI", () => {
  test("renders personal isolation, paid-fallback-off notice, and runner fleet scope and concurrency", async () => {
    const server = newServer();
    attachAiAccountsApi(server, seedStore());

    await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", server });

    const section = await screen.findByRole("region", { name: "AI execution accounts" });
    expect(within(section).getByText(/Subscription to paid API fallback is off by default/)).toBeDefined();
    expect(section.textContent).not.toContain("—");

    const personalList = within(section).getByRole("list", { name: "Personal accounts" });
    expect(personalList.textContent).toContain("Iris Claude Personal");
    expect(personalList.textContent).toContain("Personal (only you)");
    expect(personalList.textContent).toContain("Private to owner");
    expect(section.textContent).not.toContain("Jonas Private Codex");

    const fleetList = within(section).getByRole("list", { name: "Execution fleet capacity" });
    expect(fleetList.textContent).toContain("Iris Laptop");
    expect(fleetList.textContent).toContain("Personal scope");
    expect(fleetList.textContent).toContain("Up to 2 concurrent harnesses");
    expect(fleetList.textContent).toContain("Studio Fleet");
    expect(fleetList.textContent).toContain("Workspace scope");
    expect(fleetList.textContent).toContain("Up to 6 concurrent harnesses");
  });

  test("executes the two-key flow and independent revocations across owner and admin", async () => {
    const server = newServer();
    const store = seedStore();
    attachAiAccountsApi(server, store);

    const ownerApp = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", server });
    const ownerSection = await screen.findByRole("region", { name: "AI execution accounts" });

    await ownerApp.user.click(within(ownerSection).getByRole("button", { name: "Offer to workspace" }));
    const offerDialog = await screen.findByRole("alertdialog", {
      name: "Offer Iris Claude Personal to this workspace?",
    });
    expect(offerDialog.textContent).toContain("provider terms and workspace privacy rules");
    await ownerApp.user.click(within(offerDialog).getByRole("button", { name: "Offer to workspace" }));

    expect(await screen.findByText("Iris Claude Personal offered to workspace")).toBeDefined();
    const workspaceListAsOwner = await within(ownerSection).findByRole("list", {
      name: "Workspace accounts",
    });
    expect(workspaceListAsOwner.textContent).toContain("Iris Claude Personal");
    expect(workspaceListAsOwner.textContent).toContain("Offered to workspace");
    ownerApp.unmount();

    const adminApp = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_jonas", server });
    const adminSection = await screen.findByRole("region", { name: "AI execution accounts" });
    const adminWorkspaceList = within(adminSection).getByRole("list", { name: "Workspace accounts" });
    const irisRow = within(adminWorkspaceList)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Iris Claude Personal"));
    expect(irisRow).toBeDefined();

    await adminApp.user.click(within(irisRow as HTMLElement).getByRole("button", { name: "Grant access" }));
    const grantDialog = await screen.findByRole("dialog", {
      name: "Grant workspace access for Iris Claude Personal",
    });
    await adminApp.user.click(within(grantDialog).getByRole("checkbox", { name: "Principal" }));
    await adminApp.user.type(within(grantDialog).getByLabelText("Max concurrent runs (optional)"), "2");
    await adminApp.user.type(within(grantDialog).getByLabelText("Daily run limit (optional)"), "30");
    await adminApp.user.type(within(grantDialog).getByLabelText("Monthly spend cap in USD (optional)"), "50");
    await adminApp.user.click(within(grantDialog).getByRole("button", { name: "Grant access" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Access granted for Iris Claude Personal")).toBeDefined();

    const updatedIrisRow = within(within(adminSection).getByRole("list", { name: "Workspace accounts" }))
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Iris Claude Personal"));
    expect(updatedIrisRow?.textContent).toContain("1 active grant");
    expect(updatedIrisRow?.textContent).toContain("30 runs/day");
    expect(updatedIrisRow?.textContent).toContain("USD 50/month cap");

    await adminApp.user.click(
      within(updatedIrisRow as HTMLElement).getByRole("button", { name: "Revoke grant" }),
    );
    const revokeGrantDialog = await screen.findByRole("alertdialog", {
      name: "Revoke this workspace grant?",
    });
    await adminApp.user.click(within(revokeGrantDialog).getByRole("button", { name: "Revoke grant" }));
    expect(await screen.findByText("Grant revoked")).toBeDefined();
    expect(store.accounts.find((item) => item.id === "aia_iris_personal")?.ownerRevokedAt).toBeNull();
    adminApp.unmount();

    const ownerRevokeApp = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", server });
    const ownerSectionAgain = await screen.findByRole("region", { name: "AI execution accounts" });
    await ownerRevokeApp.user.click(
      within(ownerSectionAgain).getByRole("button", { name: "Revoke consent" }),
    );
    const revokeConsentDialog = await screen.findByRole("alertdialog", {
      name: "Revoke workspace consent for Iris Claude Personal?",
    });
    await ownerRevokeApp.user.click(
      within(revokeConsentDialog).getByRole("button", { name: "Revoke consent" }),
    );
    expect(await screen.findByText("Workspace consent revoked for Iris Claude Personal")).toBeDefined();
    expect(ownerSectionAgain.textContent).toContain("Consent revoked by owner");
    expect(ownerSectionAgain.textContent).toContain("Blocked while owner consent is revoked");
  });

  test("registers a new API credential execution account as admin", async () => {
    const server = newServer();
    server.agentWork.credentials.push({
      id: "cred_anthropic",
      workspaceId: WORKSPACE,
      label: "Anthropic Main",
      provider: "anthropic",
      keyPreview: "sk-a…1234",
      createdAt: "2026-11-02T09:00:00.000Z",
      revokedAt: null,
    });
    attachAiAccountsApi(server, seedStore());

    const app = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_jonas", server });
    const section = await screen.findByRole("region", { name: "AI execution accounts" });
    await app.user.click(within(section).getByRole("button", { name: "Register account" }));
    const dialog = await screen.findByRole("dialog", { name: "Register AI execution account" });
    await app.user.type(within(dialog).getByLabelText(/Account label/), "Shared Claude API");
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Account source" }), "API key");
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Initial scope" }), "Workspace");
    await app.user.click(within(dialog).getByRole("button", { name: "Register account" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Shared Claude API registered")).toBeDefined();
    expect(within(section).getByRole("list", { name: "Workspace accounts" }).textContent).toContain(
      "Shared Claude API",
    );
  });

  test("renders localized Portuguese (pt-BR) copy without em-dashes", async () => {
    const server = newServer();
    attachAiAccountsApi(server, seedStore());

    await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", languages: ["pt-BR"], server });

    const section = await screen.findByRole("region", { name: "Contas de execução de IA" });
    expect(section.textContent).not.toContain("—");
    expect(
      within(section).getByText(/O fallback de assinatura para API paga vem desligado por padrão/),
    ).toBeDefined();
    expect(within(section).getByRole("list", { name: "Contas pessoais" }).textContent).toContain(
      "Pessoal (só você)",
    );
    expect(
      within(section).getByRole("list", { name: "Capacidade da frota de execução" }).textContent,
    ).toContain("Escopo pessoal");
    expect(within(section).getByRole("button", { name: "Oferecer ao espaço" })).toBeDefined();
  });

  test("filters unbindable and executorless runners in registration and lets members bind their own runner", async () => {
    const server = newServer();
    const store = seedStore();
    store.runners.push({
      id: "rnr_no_exec",
      name: "Iris No Harness",
      scope: "personal",
      maxConcurrentHarnesses: 1,
      pairedByUserId: "usr_iris",
      online: true,
      paused: false,
      revokedAt: null,
      executors: [],
    });
    attachAiAccountsApi(server, store);

    const memberApp = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", server });
    const memberSection = await screen.findByRole("region", { name: "AI execution accounts" });
    await memberApp.user.click(within(memberSection).getByRole("button", { name: "Register account" }));
    const memberDialog = await screen.findByRole("dialog", { name: "Register AI execution account" });
    const memberRunnerSelect = within(memberDialog).getByRole("combobox", { name: /Paired runner/ });
    expect(memberRunnerSelect.textContent).toBe("Iris Laptop");
    memberRunnerSelect.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(await screen.findByRole("option", { name: "Iris Laptop" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Studio Fleet" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Iris No Harness" })).toBeNull();
    await memberApp.user.click(screen.getByRole("option", { name: "Iris Laptop" }));
    await memberApp.user.type(within(memberDialog).getByLabelText(/Account label/), "Iris Second Account");
    await memberApp.user.click(within(memberDialog).getByRole("button", { name: "Register account" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Iris Second Account registered")).toBeDefined();
    memberApp.unmount();

    const irisShared = store.accounts.find((item) => item.id === "aia_iris_personal");
    if (irisShared) {
      irisShared.sharing = "workspace";
      irisShared.ownerConsentAt = "2026-11-12T10:00:00.000Z";
    }
    const adminApp = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_jonas", server });
    const adminSection = await screen.findByRole("region", { name: "AI execution accounts" });
    await adminApp.user.click(within(adminSection).getByRole("button", { name: "Register account" }));
    const adminDialog = await screen.findByRole("dialog", { name: "Register AI execution account" });
    const adminRunnerSelect = within(adminDialog).getByRole("combobox", { name: /Paired runner/ });
    expect(adminRunnerSelect.textContent).toBe("Studio Fleet");
    adminRunnerSelect.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(await screen.findByRole("option", { name: "Studio Fleet" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Iris Laptop" })).toBeNull();
  });

  test("allows owners to revoke consent while paused and warns about immediate grant reactivation on re-offer", async () => {
    const server = newServer();
    const store = seedStore();
    store.accounts.push(
      {
        id: "aia_paused_consented",
        label: "Iris Paused Shared",
        kind: "runner_harness",
        sharing: "workspace",
        status: "paused",
        ownerUserId: "usr_iris",
        runnerId: "rnr_iris",
        credentialId: null,
        executor: "claude_code",
        model: null,
        maxConcurrency: 1,
        ownerConsentAt: "2026-11-10T10:00:00.000Z",
        ownerRevokedAt: null,
        createdAt: "2026-11-10T10:00:00.000Z",
        updatedAt: "2026-11-10T10:00:00.000Z",
      },
      {
        id: "aia_revoked_with_grant",
        label: "Iris Reoffer Account",
        kind: "runner_harness",
        sharing: "workspace",
        status: "active",
        ownerUserId: "usr_iris",
        runnerId: "rnr_iris",
        credentialId: null,
        executor: "claude_code",
        model: null,
        maxConcurrency: 2,
        ownerConsentAt: "2026-11-10T10:00:00.000Z",
        ownerRevokedAt: "2026-11-11T10:00:00.000Z",
        createdAt: "2026-11-10T10:00:00.000Z",
        updatedAt: "2026-11-11T10:00:00.000Z",
      },
    );
    store.grants.push({
      id: "aig_existing_1",
      accountId: "aia_revoked_with_grant",
      sectorId: null,
      purposes: ["sector", "process"],
      maxConcurrency: 2,
      maxDailyRuns: null,
      maxMonthlyUsd: null,
      grantedByUserId: "usr_jonas",
      revokedAt: null,
      revokedByUserId: null,
      createdAt: "2026-11-10T11:00:00.000Z",
      updatedAt: "2026-11-10T11:00:00.000Z",
    });
    attachAiAccountsApi(server, store);

    const app = await renderApp({ path: RUNNERS_PATH, signedInAs: "usr_iris", server });
    const section = await screen.findByRole("region", { name: "AI execution accounts" });
    const workspaceList = within(section).getByRole("list", { name: "Workspace accounts" });

    const pausedRow = within(workspaceList)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Iris Paused Shared"));
    expect(pausedRow).toBeDefined();
    await app.user.click(within(pausedRow as HTMLElement).getByRole("button", { name: "Revoke consent" }));
    const revokePausedDialog = await screen.findByRole("alertdialog", {
      name: "Revoke workspace consent for Iris Paused Shared?",
    });
    await app.user.click(within(revokePausedDialog).getByRole("button", { name: "Revoke consent" }));
    expect(await screen.findByText("Workspace consent revoked for Iris Paused Shared")).toBeDefined();

    const reofferRow = within(workspaceList)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Iris Reoffer Account"));
    expect(reofferRow).toBeDefined();
    await app.user.click(
      within(reofferRow as HTMLElement).getByRole("button", { name: "Offer to workspace" }),
    );
    const reofferDialog = await screen.findByRole("alertdialog", {
      name: "Re-offer Iris Reoffer Account to this workspace?",
    });
    expect(reofferDialog.textContent).toContain(
      "immediately reactivates 1 existing workspace grant (Sector, Process (All sectors))",
    );
    await app.user.click(within(reofferDialog).getByRole("button", { name: "Offer to workspace" }));
    expect(await screen.findByText("Iris Reoffer Account offered to workspace")).toBeDefined();
  });
});
