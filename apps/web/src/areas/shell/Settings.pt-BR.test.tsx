// The settings and the inbox in Portuguese: the same screens, read in the other language.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../test/app.tsx";

const languages = ["pt-BR"];

describe("em português", () => {
  test("um membro não vê Armazenamento, e o endereço diz por quê", async () => {
    await renderApp({
      path: "/workspace/workspace_birchwood/settings/storage",
      signedInAs: "usr_iris",
      languages,
    });
    expect(await screen.findByText("Esta seção é para admins")).toBeDefined();
    const column = await screen.findByRole("complementary", { name: "Barra do espaço de trabalho" });
    expect(within(column).getByRole("link", { name: "Geral" })).toBeDefined();
    expect(within(column).queryByRole("link", { name: "Armazenamento" }) === null).toBe(true);
    expect(within(screen.getByRole("main")).queryByRole("navigation") === null).toBe(true);
  });

  test("um admin muda o papel de alguém", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/settings/members",
      signedInAs: "usr_jonas",
      languages,
    });
    expect(await screen.findByRole("list", { name: "Pessoas" })).toBeDefined();
    await app.user.click(await screen.findByRole("button", { name: /^Tomás Eriksen tomas@/ }));
    const dialog = await screen.findByRole("dialog", { name: "Tomás Eriksen" });
    await chooseOption(
      app,
      within(dialog).getByRole("combobox", { name: "Mudar o papel de Tomás Eriksen" }),
      "Admin",
    );
    expect(await screen.findByText("Tomás Eriksen agora é Admin.")).toBeDefined();
  });

  test("a caixa de entrada lê e adia um aviso", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/notifications",
      signedInAs: "usr_ana",
      languages,
    });
    expect(await screen.findByRole("list", { name: "Hoje" })).toBeDefined();
    const mention = screen.getByRole("link", { name: /Não lido:\s*Jonas Lind mencionou você/ });
    const row = mention.closest('[role="listitem"]') as HTMLElement;
    await app.user.click(within(row).getByRole("button", { name: "Mais para este aviso" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Por uma hora" }));
    expect(await screen.findByText(/^Adiado até /)).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("link", { name: /mencionou você/ }) === null).toBe(true));
  });
});
