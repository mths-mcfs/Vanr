import { describe, expect, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type * as T from "@vanr/contract";
import { Suspense } from "react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { LocaleProvider } from "../../i18n/react.tsx";
import { memoryStore } from "../../platform/storage.ts";
import { AttachmentList } from "./AttachmentList.tsx";
import { configOf, formOf, openPolicyOf, patchOf, problemsOf, rebaseForm } from "./deskRuntime.ts";

const WS = "workspace_birchwood";
const DESK = `/workspace/${WS}/desk`;
const BRIDGES = `/workspace/${WS}/settings/bridges`;

function captureBridgeWrites(server: ReturnType<typeof newServer>) {
  const posts: Record<string, unknown>[] = [];
  const patches: { bridgeId: string; body: Record<string, unknown> }[] = [];
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = original(jar);
    return async (url, init) => {
      const u = new URL(String(url), "https://vanr.test");
      const path = u.pathname.replace(`/api/v1/workspaces/${WS}`, "");
      const verb = (init?.method ?? "GET").toUpperCase();
      if (verb === "POST" && path === "/desk/bridges") {
        posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      }
      if (verb === "PATCH" && path.startsWith("/desk/bridges/")) {
        const bridgeId = path.split("/")[3] ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push({ bridgeId, body });
        const stored = server.desk.bridges.find((b) => b.id === bridgeId);
        if (typeof body.expectedVersion === "number" && stored && stored.version !== body.expectedVersion) {
          return Response.json(
            {
              error: { code: "version.stale", message: "Someone else changed this bridge since you read it" },
            },
            { status: 409 },
          );
        }
      }
      return inner(url, init);
    };
  };
  return { posts, patches };
}

describe("Desk open audience and multimodal attachments UI", () => {
  test("switches bridge to open mode via radio keyboard navigation and updates blocklist", async () => {
    const server = newServer();
    const { patches } = captureBridgeWrites(server);
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });

    await app.user.click(await screen.findByRole("link", { name: /WhatsApp Comercial/i }));
    await app.user.click(await screen.findByRole("link", { name: /Connection/i }));

    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("radiogroup", { name: "Who receives automatic replies" });
    const hintId = group.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId ?? "")?.textContent).toBeTruthy();
    const allowlistRadio = within(group).getByRole("radio", { name: "Allowlist only" });
    const openRadio = within(group).getByRole("radio", { name: "Open inbox" });
    expect(allowlistRadio.getAttribute("aria-checked")).toBe("true");
    act(() => allowlistRadio.focus());
    await app.user.keyboard("{ArrowRight>}");
    await waitFor(() => expect(openRadio.getAttribute("aria-checked")).toBe("true"));
    await app.user.keyboard("{/ArrowRight}");
    expect(within(dialog).getByText(/Group chats remain blocked/i)).toBeDefined();

    await app.user.keyboard("{ArrowDown>}");
    await waitFor(() => expect(allowlistRadio.getAttribute("aria-checked")).toBe("true"));
    await app.user.keyboard("{/ArrowDown}");
    await app.user.keyboard("{ArrowDown>}");
    await waitFor(() => expect(openRadio.getAttribute("aria-checked")).toBe("true"));
    await app.user.keyboard("{/ArrowDown}");

    const blocklistInput = within(dialog).getByLabelText(/Blocked senders/i);
    await app.user.click(blocklistInput);
    await app.user.paste("5511999990000\n5511888881111");
    await app.user.click(within(dialog).getByRole("button", { name: "Save bridge" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = server.desk.bridges.find((b) => b.id === "brg_wa_uazapi");
    expect(saved?.audienceMode).toBe("open");
    expect(saved?.blocklist).toEqual(["5511999990000", "5511888881111"]);
    expect(patches[0]?.body.audienceMode).toBe("open");
    expect(patches[0]?.body.blocklist).toEqual(["5511999990000", "5511888881111"]);
  });

  test("omits default audience fields on create and freezes baseline with expectedVersion on edit", async () => {
    const server = newServer();
    const { posts, patches } = captureBridgeWrites(server);
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });

    await app.user.click(await screen.findByRole("button", { name: "Connect a bridge" }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Connect a bridge" })).getByRole("button", {
        name: /^WhatsApp/,
      }),
    );
    const createDialog = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await app.user.type(within(createDialog).getByLabelText("Bridge name"), "WhatsApp Default");
    await app.user.type(within(createDialog).getByLabelText("Server URL"), "https://default.uazapi.example");
    await app.user.type(within(createDialog).getByLabelText("API token"), "uaz-default-token-123");
    await app.user.click(within(createDialog).getByRole("button", { name: "Create bridge" }));
    await app.user.click(await screen.findByRole("button", { name: "Done, hide secrets" }));

    expect(posts).toHaveLength(1);
    expect("audienceMode" in (posts[0] ?? {})).toBe(false);
    expect("blocklist" in (posts[0] ?? {})).toBe(false);

    const created = server.desk.bridges.find((b) => b.label === "WhatsApp Default");
    if (!created) throw new Error("expected created bridge");
    const openedVersion = created.version;

    await app.user.click(await screen.findByRole("link", { name: /^WhatsApp Default/ }));
    await app.user.click(await screen.findByRole("link", { name: /^Connection/ }));
    const editDialog = await screen.findByRole("dialog", { name: "Connection" });

    await act(async () => {
      Object.assign(created, {
        version: openedVersion + 1,
        audienceMode: "open",
        blocklist: ["5511777776666"],
      });
      server.emit(WS, { type: "desk.bridge_updated", bridgeId: created.id });
    });

    const labelInput = within(editDialog).getByLabelText("Bridge name");
    await app.user.clear(labelInput);
    await app.user.type(labelInput, "WhatsApp Default Renamed");
    await app.user.click(within(editDialog).getByRole("button", { name: "Save bridge" }));

    expect(await screen.findByText("Someone else changed this bridge")).toBeDefined();
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body.expectedVersion).toBe(openedVersion);
    expect("audienceMode" in (patches[0]?.body ?? {})).toBe(false);
    expect("blocklist" in (patches[0]?.body ?? {})).toBe(false);
  });

  test("renders stored image preview, audio transcript, document extract, safe fallback rows, and status states", async () => {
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
        kind: "image",
        name: "   ",
        mediaStatus: "ready",
        storedMimeType: "image/png; charset=binary",
      },
      {
        kind: "image",
        name: "vetor.svg",
        mediaStatus: "ready",
        storedMimeType: "image/svg+xml",
      },
      {
        kind: "image",
        name: "foto.heic",
        mediaStatus: "ready",
        storedMimeType: "image/heic",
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
      {
        kind: "audio",
        name: "aguardando.ogg",
        mediaStatus: "pending",
      },
      {
        kind: "document",
        name: "erro.pdf",
        mediaStatus: "failed",
      },
      {
        kind: "document",
        name: "gigante.pdf",
        mediaStatus: "failed",
        mediaError: "media_too_large",
      },
    ];

    await renderApp({ path: `${DESK}/${conv.id}`, signedInAs: "usr_ana", server });

    const img = (await screen.findByAltText("fachada.jpg")) as HTMLImageElement;
    expect(img.getAttribute("src")).toContain(
      `/api/v1/workspaces/${WS}/desk/conversations/${conv.id}/messages/${targetMsg.id}/attachments/0`,
    );
    expect(img.closest("a")?.getAttribute("rel")).toBe("noopener noreferrer");

    const fallbackLabelImg = screen.getByAltText("Image") as HTMLImageElement;
    expect(fallbackLabelImg.getAttribute("src")).toContain("/attachments/1");

    const svgRow = screen.getByText("vetor.svg").closest("li");
    expect(svgRow?.querySelector("img")).toBeNull();
    expect(svgRow?.querySelector("a")).toBeNull();

    const heicRow = screen.getByText("foto.heic").closest("li");
    expect(heicRow?.querySelector("img")).toBeNull();
    expect(heicRow?.querySelector("a")).toBeNull();

    expect(screen.getByText(/Quero agendar visita no apartamento/)).toBeDefined();
    expect(screen.getByText("View extracted document text")).toBeDefined();
    expect(screen.getByText(/Matrícula 12345/)).toBeDefined();
    expect(screen.getByText("Audio transcription unavailable")).toBeDefined();
    expect(screen.getByText("Processing media...")).toBeDefined();
    expect(screen.getByText("Could not process attachment")).toBeDefined();
    expect(screen.getByText("File exceeds size limit")).toBeDefined();
  });

  test.each([
    { label: "traversal id", messageId: "../bad" },
    { label: "empty id", messageId: "" },
  ])("degrades safely when AttachmentList receives $label", async ({ messageId }) => {
    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <Suspense fallback={null}>
          <AttachmentList
            workspaceId={WS}
            conversationId="conv_1"
            messageId={messageId}
            attachments={[
              {
                kind: "image",
                name: "safe.png",
                mediaStatus: "ready",
                storedMimeType: "image/png",
              },
            ]}
          />
        </Suspense>
      </LocaleProvider>,
    );
    expect(await view.findByText("safe.png")).toBeDefined();
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("a")).toBeNull();
    view.unmount();
  });

  test("validates openPolicy defaults, field-level rebase, explicit pause preservation, and numeric ranges", () => {
    const server = newServer();
    const bridge = server.desk.bridges[0];
    if (!bridge) throw new Error("expected seeded bridge");

    const allowlistBridge: T.DeskBridge = { ...bridge, audienceMode: "allowlist", deskConfig: {} };
    const allowlistForm = formOf(allowlistBridge);
    expect(allowlistForm.openPolicy.pauseOnHumanReply).toBeNull();

    const openBridge: T.DeskBridge = { ...bridge, audienceMode: "open", deskConfig: {} };
    const openForm = formOf(openBridge);
    expect(openForm.openPolicy.pauseOnHumanReply).toBeNull();
    expect(patchOf(openBridge, openForm)).toEqual({});

    const bad = {
      ...openForm,
      openPolicy: {
        maxMessagesPerContactPerMin: 0,
        maxNewContactsPerDay: 99_999,
        pauseOnHumanReply: true,
      },
    };
    const probs = problemsOf(bad, "open");
    expect(probs).toContain("deskRuntime.openPolicy.perMinOutOfRange");
    expect(probs).toContain("deskRuntime.openPolicy.dailyCapOutOfRange");
    expect(problemsOf(bad, "allowlist")).toEqual([]);
    expect(openPolicyOf(bad, "allowlist")).toEqual({ pauseOnHumanReply: true });
    expect(
      problemsOf({
        ...openForm,
        openPolicy: { ...openForm.openPolicy, maxMessagesPerContactPerMin: Number.NaN },
      }),
    ).toContain("deskRuntime.openPolicy.perMinOutOfRange");

    const valid = {
      ...openForm,
      openPolicy: {
        maxMessagesPerContactPerMin: 20,
        maxNewContactsPerDay: 250,
        pauseOnHumanReply: false,
      },
    };
    expect(problemsOf(valid, "open")).toEqual([]);
    expect(patchOf(openBridge, valid).deskConfig?.openPolicy).toEqual({
      maxMessagesPerContactPerMin: 20,
      maxNewContactsPerDay: 250,
      pauseOnHumanReply: false,
    });

    const liveConcurrent: T.DeskBridge = {
      ...openBridge,
      version: openBridge.version + 1,
      deskConfig: {
        openPolicy: {
          maxNewContactsPerDay: 400,
          pauseOnHumanReply: false,
        },
      },
    };
    const mineConcurrent = {
      ...openForm,
      openPolicy: {
        ...openForm.openPolicy,
        maxMessagesPerContactPerMin: 15,
      },
    };
    expect(rebaseForm(openBridge, liveConcurrent, mineConcurrent).openPolicy).toEqual({
      maxMessagesPerContactPerMin: 15,
      maxNewContactsPerDay: 400,
      pauseOnHumanReply: false,
    });

    const explicitAllowlist: T.DeskBridge = {
      ...allowlistBridge,
      deskConfig: { openPolicy: { pauseOnHumanReply: true } },
    };
    const movedToOpen: T.DeskBridge = {
      ...explicitAllowlist,
      audienceMode: "open",
    };
    const editedDebounce = { ...formOf(movedToOpen), debounceMs: 3000 };
    const savedConfig = configOf(editedDebounce, "open");
    expect(savedConfig.openPolicy).toEqual({ pauseOnHumanReply: true });
    const backToAllowlist: T.DeskBridge = {
      ...movedToOpen,
      audienceMode: "allowlist",
      deskConfig: savedConfig,
    };
    expect(formOf(backToAllowlist).openPolicy.pauseOnHumanReply).toBe(true);

    const untouchedToAllowlist = rebaseForm(openBridge, allowlistBridge, openForm);
    expect(untouchedToAllowlist.openPolicy.pauseOnHumanReply).toBeNull();
    expect(openPolicyOf(untouchedToAllowlist, "allowlist")).toBeUndefined();

    const withPauseAndGreeting: T.DeskBridge = {
      ...openBridge,
      deskConfig: {
        debounceMs: 1500,
        humanReplyPauseTtlMinutes: 45,
        pauseSlaMinutes: 20,
        autoGreetingPatterns: ["Estamos ausentes", "Horario de atendimento"],
      },
    };
    const editedWithPause = { ...formOf(withPauseAndGreeting), debounceMs: 3000 };
    const serialized = configOf(editedWithPause, "open");
    expect(serialized.humanReplyPauseTtlMinutes).toBe(45);
    expect(serialized.pauseSlaMinutes).toBe(20);
    expect(serialized.autoGreetingPatterns).toEqual(["Estamos ausentes", "Horario de atendimento"]);
    const liveUpdatedPause: T.DeskBridge = {
      ...withPauseAndGreeting,
      version: withPauseAndGreeting.version + 1,
      deskConfig: {
        ...withPauseAndGreeting.deskConfig,
        humanReplyPauseTtlMinutes: 90,
        pauseSlaMinutes: 30,
        autoGreetingPatterns: ["Fora do expediente"],
      },
    };
    const rebased = rebaseForm(withPauseAndGreeting, liveUpdatedPause, editedWithPause);
    expect(rebased.debounceMs).toBe(3000);
    expect(rebased.humanReplyPauseTtlMinutes).toBe(90);
    expect(rebased.pauseSlaMinutes).toBe(30);
    expect(rebased.autoGreetingPatterns).toEqual(["Fora do expediente"]);
  });

  test("shows footer error when Advanced is collapsed and clears invalid limits on rebase to allowlist", async () => {
    const server = newServer();
    const { patches } = captureBridgeWrites(server);
    const wa = server.desk.bridges.find((b) => b.id === "brg_wa_uazapi");
    if (!wa) throw new Error("expected seeded bridge");
    wa.audienceMode = "open";
    wa.deskConfig = { debounceMs: 1500 };

    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    await app.user.click(await screen.findByRole("link", { name: /^WhatsApp Comercial/ }));
    await app.user.click(await screen.findByRole("link", { name: /^Limits/ }));
    const dialog = await screen.findByRole("dialog", { name: "Limits" });
    const save = within(dialog).getByRole("button", { name: "Save" });

    await app.user.click(within(dialog).getByRole("button", { name: /^Advanced/ }));
    const perMin = within(dialog).getByRole("spinbutton", { name: /Messages per contact per minute/i });
    fireEvent.change(perMin, { target: { value: "0" } });
    expect(save.hasAttribute("disabled")).toBe(true);

    await app.user.click(within(dialog).getByRole("button", { name: /^Advanced/ }));
    expect(within(dialog).queryByRole("spinbutton", { name: /Messages per contact per minute/i })).toBeNull();
    expect(within(dialog).getByText("Enter a whole number from 1 to 120.")).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      wa.audienceMode = "allowlist";
      wa.version += 1;
      server.emit(WS, { type: "desk.bridge_updated", bridgeId: wa.id });
    });

    await app.user.click(await within(dialog).findByRole("button", { name: "Review the latest settings" }));
    await waitFor(() => expect(within(dialog).queryByText("Enter a whole number from 1 to 120.")).toBeNull());
    expect(save.hasAttribute("disabled")).toBe(false);

    await app.user.click(within(dialog).getByRole("button", { name: /^Wait before replying/ }));
    await app.user.click(await within(dialog).findByRole("button", { name: /^3 s/ }));
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");

    const sentConfig = patches.at(-1)?.body.deskConfig as T.DeskConfig | undefined;
    expect(sentConfig?.debounceMs).toBe(3000);
    expect(sentConfig?.openPolicy?.maxMessagesPerContactPerMin).toBeUndefined();
  });
});
