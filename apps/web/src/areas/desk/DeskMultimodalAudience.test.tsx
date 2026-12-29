import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { formOf, patchOf, problemsOf } from "./deskRuntime.ts";

const WS = "workspace_birchwood";
const DESK = `/workspace/${WS}/desk`;
const BRIDGES = `/workspace/${WS}/settings/bridges`;

describe("Desk open audience and multimodal attachments UI", () => {
  test("switches bridge to open mode with blocklist and updates stored configuration", async () => {
    const server = newServer();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });

    await app.user.click(await screen.findByRole("link", { name: /WhatsApp Comercial/i }));
    await app.user.click(await screen.findByRole("link", { name: /Connection/i }));

    const dialog = await screen.findByRole("dialog");
    await app.user.click(within(dialog).getByRole("tab", { name: "Open inbox" }));
    expect(within(dialog).getByText(/Group chats remain blocked/i)).toBeDefined();

    const blocklistInput = within(dialog).getByLabelText(/Blocked senders/i);
    await app.user.click(blocklistInput);
    await app.user.paste("5511999990000\n5511888881111");
    await app.user.click(within(dialog).getByRole("button", { name: "Save bridge" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = server.desk.bridges.find((b) => b.id === "brg_wa_uazapi");
    expect(saved?.audienceMode).toBe("open");
    expect(saved?.blocklist).toEqual(["5511999990000", "5511888881111"]);
  });

  test("renders stored image preview, audio transcript, document extract, and status states", async () => {
    const server = newServer();
    const conv = server.desk.conversations[0];
    if (!conv) throw new Error("expected seeded conversation");
    const targetMsg = server.desk.messages.find((m) => m.conversationId === conv.id);
    if (!targetMsg) throw new Error("expected seeded message");
    targetMsg.attachments = [
      {
        kind: "image",
        name: "fachada.jpg",
        mediaStatus: "ready",
        storedMimeType: "image/jpeg",
      },
      {
        kind: "audio",
        name: "nota.ogg",
        mediaStatus: "ready",
        extractedText: "Quero agendar visita no apartamento amanhã às 15h",
      },
      {
        kind: "document",
        name: "matricula.pdf",
        mediaStatus: "ready",
        extractedText: "Matrícula 12345 - Imóvel residencial 95m2",
      },
      {
        kind: "audio",
        name: "falhou.ogg",
        mediaStatus: "unsupported",
        mediaError: "transcription_unavailable",
      },
    ];

    await renderApp({ path: `${DESK}/${conv.id}`, signedInAs: "usr_ana", server });

    const img = (await screen.findByAltText("fachada.jpg")) as HTMLImageElement;
    expect(img.getAttribute("src")).toContain(
      `/api/v1/workspaces/${WS}/desk/conversations/${conv.id}/messages/${targetMsg.id}/attachments/0`,
    );
    expect(screen.getByText(/Quero agendar visita no apartamento/)).toBeDefined();
    expect(screen.getByText("View extracted document text")).toBeDefined();
    expect(screen.getByText(/Matrícula 12345/)).toBeDefined();
    expect(screen.getByText("Audio transcription unavailable")).toBeDefined();
  });

  test("validates openPolicy defaults and numeric ranges in deskRuntime form helpers", () => {
    const server = newServer();
    const bridge = server.desk.bridges[0];
    if (!bridge) throw new Error("expected seeded bridge");

    const allowlistForm = formOf({ ...bridge, audienceMode: "allowlist" });
    expect(allowlistForm.openPolicy.pauseOnHumanReply).toBe(false);

    const openBridge = { ...bridge, audienceMode: "open" as const };
    const openForm = formOf(openBridge);
    expect(openForm.openPolicy.pauseOnHumanReply).toBe(true);
    expect(patchOf(openBridge, openForm)).toEqual({});

    const bad = {
      ...openForm,
      openPolicy: {
        maxMessagesPerContactPerMin: 0,
        maxNewContactsPerDay: 99_999,
        pauseOnHumanReply: true,
      },
    };
    const probs = problemsOf(bad);
    expect(probs).toContain("deskRuntime.openPolicy.perMinOutOfRange");
    expect(probs).toContain("deskRuntime.openPolicy.dailyCapOutOfRange");

    const valid = {
      ...openForm,
      openPolicy: {
        maxMessagesPerContactPerMin: 20,
        maxNewContactsPerDay: 250,
        pauseOnHumanReply: false,
      },
    };
    expect(problemsOf(valid)).toEqual([]);
    expect(patchOf(openBridge, valid).deskConfig?.openPolicy).toEqual({
      maxMessagesPerContactPerMin: 20,
      maxNewContactsPerDay: 250,
      pauseOnHumanReply: false,
    });
  });
});
