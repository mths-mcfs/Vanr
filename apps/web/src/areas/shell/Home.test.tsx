import { describe, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const GENERAL = "/workspace/workspace_birchwood/settings/general";

describe("operational readiness strip on home", () => {
  test("renders nothing when AI is ready and mail uses resend", async () => {
    const server = newServer();
    server.mailProvider = "resend";
    const app = await renderApp({ path: HOME, signedInAs: "usr_jonas", server });
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    await waitFor(() =>
      expect(
        app.runtime.queryClient
          .getQueryCache()
          .getAll()
          .some((query) => query.queryKey[2] === "getWorkspaceReadiness" && query.state.status === "success"),
      ).toBe(true),
    );
    expect(screen.queryByRole("complementary", { name: "Operational readiness" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Providers" })).toBeNull();
    expect(screen.queryByText(/MAIL_PROVIDER=file/)).toBeNull();
  });

  test.each([
    [
      "no_credential",
      {
        aiReady: false,
        hasActiveCredential: false,
        hasPrimaryCredential: false,
        principalModelCompatible: false,
      },
      "AI is not configured yet",
      "Add a provider API key so the Principal Agent can answer.",
    ],
    [
      "no_primary_credential",
      {
        aiReady: false,
        hasActiveCredential: true,
        hasPrimaryCredential: false,
        principalModelCompatible: false,
      },
      "No primary provider selected",
      "Choose a primary credential in Providers so the Principal Agent can answer.",
    ],
    [
      "incompatible_principal_model",
      {
        aiReady: false,
        hasActiveCredential: true,
        hasPrimaryCredential: true,
        principalModelCompatible: false,
      },
      "Principal Agent model is incompatible",
      "The active provider does not run the Principal Agent's current model. Update the model in Principal Agent settings or reselect the primary credential in Providers.",
    ],
  ] as const)(
    "shows actionable warning and Providers link to admin for %s",
    async (issue, state, title, body) => {
      const server = newServer();
      server.mailProvider = "resend";
      server.readiness.set("workspace_birchwood", { ...state, issue });
      await renderApp({ path: HOME, signedInAs: "usr_jonas", server });
      expect(await screen.findByText(title)).toBeDefined();
      expect(screen.getByText(body)).toBeDefined();
      const link = screen.getByRole("link", { name: "Open Providers" });
      expect(link.getAttribute("href")).toBe("/workspace/workspace_birchwood/settings/providers");
    },
  );

  test("shows admin guidance without Providers link to member", async () => {
    const server = newServer();
    server.mailProvider = "file";
    server.readiness.set("workspace_birchwood", {
      aiReady: false,
      hasActiveCredential: false,
      hasPrimaryCredential: false,
      principalModelCompatible: false,
      issue: "no_credential",
    });
    await renderApp({ path: HOME, signedInAs: "usr_iris", server });
    expect(await screen.findByText("AI is not configured yet")).toBeDefined();
    expect(
      screen.getByText(
        "Ask a workspace admin to configure an AI provider so the Principal Agent can answer.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("link", { name: "Open Providers" })).toBeNull();
    expect(screen.queryByText(/MAIL_PROVIDER=file/)).toBeNull();
  });

  test("masks no_primary_credential and file mail notice for member even if returned directly", async () => {
    const server = newServer();
    server.mailProvider = "resend";
    const originalFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const inner = originalFetch(jar);
      return async (url, init) => {
        if (url.endsWith("/overview")) {
          return Response.json({
            people: 4,
            agents: 1,
            myApprovalQueue: 0,
            budgetSpentPct: null,
            readiness: {
              mailProvider: "file",
              aiReady: false,
              hasActiveCredential: null,
              hasPrimaryCredential: null,
              principalModelCompatible: false,
              issue: "no_primary_credential",
            },
          });
        }
        return inner(url, init);
      };
    };
    await renderApp({ path: HOME, signedInAs: "usr_iris", server });
    expect(await screen.findByText("AI is not configured yet")).toBeDefined();
    expect(screen.queryByText(/Choose a primary credential/)).toBeNull();
    expect(screen.queryByText(/MAIL_PROVIDER=file/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Providers" })).toBeNull();
  });

  test("shows MAIL_PROVIDER=file notice to admin on home", async () => {
    const server = newServer();
    server.mailProvider = "file";
    await renderApp({ path: HOME, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("Emails are being saved to disk (MAIL_PROVIDER=file)")).toBeDefined();
  });

  test("shows MAIL_PROVIDER=file notice to admin on general settings", async () => {
    const server = newServer();
    server.mailProvider = "file";
    await renderApp({ path: GENERAL, signedInAs: "usr_jonas", server });
    expect(await screen.findByRole("button", { name: /^Birchwood Labs You/ })).toBeDefined();
    expect(await screen.findByText("Emails are being saved to disk (MAIL_PROVIDER=file)")).toBeDefined();
  });

  test("hides MAIL_PROVIDER=file notice from member on general settings", async () => {
    const server = newServer();
    server.mailProvider = "file";
    const app = await renderApp({ path: GENERAL, signedInAs: "usr_iris", server });
    expect(await screen.findByRole("heading", { level: 3, name: "Birchwood Labs" })).toBeDefined();
    expect(screen.queryByText(/MAIL_PROVIDER=file/)).toBeNull();
    expect(
      app.runtime.queryClient
        .getQueryCache()
        .getAll()
        .some((query) => query.queryKey[2] === "getWorkspaceReadiness"),
    ).toBe(false);
  });

  test("renders readiness warnings in pt-BR", async () => {
    const server = newServer();
    server.mailProvider = "file";
    server.readiness.set("workspace_birchwood", {
      aiReady: false,
      hasActiveCredential: false,
      hasPrimaryCredential: false,
      principalModelCompatible: false,
      issue: "no_credential",
    });
    await renderApp({ path: HOME, signedInAs: "usr_jonas", server, languages: ["pt-BR"] });
    expect(await screen.findByText("A IA ainda não está configurada")).toBeDefined();
    expect(screen.getByRole("link", { name: "Abrir Provedores" })).toBeDefined();
    expect(screen.getByText("Os e-mails estão sendo gravados em disco (MAIL_PROVIDER=file)")).toBeDefined();
  });
});
