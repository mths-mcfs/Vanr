// The wiki in Portuguese: the index, a page and its history, by what a person reads on screen.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import sectorsEn from "../../messages/sectors/en.ts";
import sectorsPtBR from "../../messages/sectors/pt-BR.ts";
import en from "../../messages/wiki/en.ts";
import ptBR from "../../messages/wiki/pt-BR.ts";

const W = "/workspace/workspace_birchwood/wiki";
const pt = { signedInAs: "usr_ana", languages: ["pt-BR"] };

describe("a wiki em português", () => {
  test("todo texto da wiki existe em português, e nenhum está vazio", () => {
    expect(Object.keys(ptBR).sort()).toEqual(Object.keys(en).sort());
    expect(Object.entries(ptBR).filter(([, text]) => text === "")).toEqual([]);
    expect(Object.keys(sectorsPtBR).sort()).toEqual(Object.keys(sectorsEn).sort());
    expect(Object.entries(sectorsPtBR).filter(([, text]) => text === "")).toEqual([]);
    // S9: confirmações de mudança de tipo/setor de página oficial nunca prometem efeito imediato ("na hora").
    expect(ptBR["governance.confirm.kindBody"]).toContain("continua vigente");
    expect(ptBR["governance.confirm.kindBody"]).not.toContain("na hora");
    expect(ptBR["governance.confirm.scopeBody"]).toContain("continua vigente");
    expect(ptBR["governance.confirm.scopeBody"]).not.toContain("na hora");
    // S13: confirmações de página arquivada nunca afirmam versão oficial vigente ou revisão.
    expect(ptBR["governance.confirm.archivedKindBody"]).toContain("ainda arquivada");
    expect(ptBR["governance.confirm.archivedKindBody"]).not.toContain("continua vigente");
    expect(ptBR["governance.confirm.archivedScopeBody"]).toContain("ainda arquivada");
    expect(ptBR["governance.confirm.archivedScopeBody"]).not.toContain("continua vigente");
  });

  test("o índice marca páginas em revisão sem selo oficial na ponta", async () => {
    const server = newServer();
    const checklist = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (checklist !== undefined) {
      checklist.docStatus = "draft";
      checklist.officialVersion = 1;
    }
    await renderApp({ path: W, ...pt, server });
    const tree = await screen.findByRole("navigation", { name: "Páginas por pasta" });
    const item = within(tree).getByRole("link", { name: /Press checklist/ });
    expect(item.querySelector('[aria-label="Em revisão (Oficial: v1)"]')).not.toBeNull();
  });

  test("o índice mostra todas as páginas, com a nova página como ação", async () => {
    await renderApp({ path: W, ...pt });
    const tree = await screen.findByRole("navigation", { name: "Páginas por pasta" });
    expect(within(tree).getAllByRole("link")).toHaveLength(4);
    expect(screen.queryByRole("list", { name: "Alteradas há pouco" }) === null).toBe(true);
    expect(within(tree).getByRole("button", { name: /Print/ })).toBeDefined();
    expect(screen.getByRole("button", { name: "Nova página" })).toBeDefined();
  });

  test("a página diz quem alterou, o estado do rascunho e o histórico", async () => {
    const app = await renderApp({ path: `${W}/press-checklist`, ...pt });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByRole("button", { name: "Editar" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Conectando…");
    await app.user.click(screen.getByRole("button", { name: "Ações da página" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Sobre esta página" }));
    const about = await screen.findByRole("dialog", { name: "Sobre esta página" });
    expect(within(about).getByText("Scout, ontem")).toBeDefined();
    expect(within(about).getByText("Versão 2")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Ações da página" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Histórico de versões" }));
    const dialog = await screen.findByRole("dialog", { name: "Histórico de Press checklist" });
    expect(within(dialog).getByText("Publicada")).toBeDefined();
    expect(await within(dialog).findByText(/Versão 1 → 2: 3 acrescentadas, 1 removidas/)).toBeDefined();
  });
});
