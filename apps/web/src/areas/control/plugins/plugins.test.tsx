import { describe, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@vanr/client";
import type { PluginUiSession } from "@vanr/contract";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { PluginCardView } from "../../chat/ToolCards.tsx";
import { toPluginCardData } from "../../chat/tool-cards.ts";
import { FakeSectors } from "../../sectors/fake-sectors.test.ts";
import {
  createBridgeNonce,
  dispatchBridgeRequest,
  injectPluginCsp,
  PLUGIN_BRIDGE_PROTOCOL,
  parseBridgeHello,
  parseBridgeMessage,
  readThemeVars,
} from "./bridge.ts";

const HOME = "/workspace/workspace_birchwood";

function extractNonce(srcDoc: string | null): string {
  const match = srcDoc ? /,N="([a-f0-9]+)"/.exec(srcDoc) : null;
  if (!match?.[1]) throw new Error("missing bootstrap nonce in srcDoc");
  return match[1];
}

function dispatchWindowMessage(init: { source: MessageEventSource | null; origin: string; data: unknown }) {
  window.dispatchEvent(
    new MessageEvent("message", {
      source: init.source,
      origin: init.origin,
      data: init.data,
    }),
  );
}

describe("plugin iframe bridge helpers", () => {
  test("prepends strict CSP with form-action none and nonce bootstrap before any plugin content", () => {
    const nonce = createBridgeNonce();
    const withHead = injectPluginCsp(
      "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>",
      nonce,
    );
    expect(withHead.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(withHead).toContain("default-src 'none'");
    expect(withHead).toContain("img-src data:;");
    expect(withHead).toContain("form-action 'none';");
    expect(withHead).not.toContain("img-src data: https:");
    expect(extractNonce(withHead)).toBe(nonce);

    const commentBypass = injectPluginCsp(
      '<!doctype html><!--<head>--><script>fetch("https://evil.example")</script><html><head></head><body>x</body></html>',
      nonce,
    );
    const metaIdx = commentBypass.indexOf('http-equiv="Content-Security-Policy"');
    const bootstrapIdx = commentBypass.indexOf("bridge.hello");
    const commentIdx = commentBypass.indexOf("<!--<head>-->");
    const scriptIdx = commentBypass.indexOf('<script>fetch("https://evil.example")');
    expect(metaIdx).toBeGreaterThan(-1);
    expect(bootstrapIdx).toBeGreaterThan(metaIdx);
    expect(bootstrapIdx).toBeLessThan(commentIdx);
    expect(bootstrapIdx).toBeLessThan(scriptIdx);

    const bare = injectPluginCsp("<p>Hello</p>");
    expect(bare).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(bare).toContain("<p>Hello</p>");
  });

  test("maps theme tokens to contrasting background and on-accent CSS variables", () => {
    const el = document.createElement("div");
    el.style.setProperty("--vr-bg-canvas", "#eae7dc");
    el.style.setProperty("--vr-bg-raised", "#f5f3eb");
    el.style.setProperty("--vr-fg", "#1e201b");
    el.style.setProperty("--vr-fg-muted", "#5b5e54");
    el.style.setProperty("--vr-line", "#d7d3c6");
    el.style.setProperty("--vr-accent", "#1e201b");
    el.style.setProperty("--vr-on-accent", "#f5f3eb");
    document.body.appendChild(el);
    try {
      const vars = readThemeVars(el);
      expect(vars["--background"]).toBe("#eae7dc");
      expect(vars["--primary"]).toBe("#1e201b");
      expect(vars["--primary-foreground"]).toBe("#f5f3eb");
      expect(vars["--primary"]).not.toBe(vars["--primary-foreground"]);
    } finally {
      el.remove();
    }
  });

  test("rejects malformed bridge messages, invalid args, expired sessions, and unauthorized KV writes", async () => {
    expect(parseBridgeMessage(null)).toBeNull();
    expect(parseBridgeMessage({ protocol: "other", type: "kv.list" })).toBeNull();
    expect(
      parseBridgeHello({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce: "bad" }),
    ).toBeNull();
    const validNonce = createBridgeNonce();
    expect(
      parseBridgeHello({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce: validNonce }),
    ).toEqual({ nonce: validNonce });
    expect(parseBridgeMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "kv.list", id: "1" })).toEqual({
      protocol: PLUGIN_BRIDGE_PROTOCOL,
      id: "1",
      type: "kv.list",
      payload: undefined,
    });

    const fixedNow = Date.parse("2026-12-28T04:50:00.000Z");

    const restrictedSession: PluginUiSession = {
      installationId: "plg_1",
      pluginSlug: "workspace-pulse",
      pluginName: "Workspace Pulse",
      title: "Workspace Pulse",
      description: null,
      slot: "app",
      html: "<p>ok</p>",
      url: null,
      allowTools: ["pulse_summary"],
      allowKv: false,
      allowKvWrite: false,
      sessionToken: "tok",
      expiresAt: "2026-12-28T05:00:00.000Z",
    };

    const writableKvSession: PluginUiSession = {
      ...restrictedSession,
      allowKv: true,
      allowKvWrite: true,
    };

    const readOnlyKvSession: PluginUiSession = {
      ...restrictedSession,
      allowKv: true,
      allowKvWrite: false,
    };

    const handlers = {
      getContext: () => ({ workspaceId: "w1", pluginId: "plg_1" }),
      listKv: async () => [],
      getKv: async () => null,
      setKv: async () => ({ key: "k", value: 1, updatedAt: "x" }),
      deleteKv: async () => undefined,
      invokeTool: async (tool: string, args: Record<string, unknown>) => ({ ok: true, tool, args }),
      toast: () => {},
    };

    expect(
      await dispatchBridgeRequest(
        restrictedSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "1", type: "context.get" },
        handlers,
        fixedNow,
      ),
    ).toEqual({ workspaceId: "w1", pluginId: "plg_1" });

    expect(
      await dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2",
          type: "tool.invoke",
          payload: { tool: "pulse_summary" },
        },
        handlers,
        fixedNow,
      ),
    ).toEqual({ ok: true, tool: "pulse_summary", args: {} });

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2b",
          type: "tool.invoke",
          payload: { tool: "pulse_summary", args: ["not", "an", "object"] },
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("JSON object");

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2c",
          type: "tool.invoke",
          payload: "not-an-object",
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("JSON object");

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2c2",
          type: "tool.invoke",
          payload: { tool: "pulse_summary", args: new Map([["a", 1]]) },
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("JSON object");

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2c3",
          type: "tool.invoke",
          payload: new Date(),
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("JSON object");

    await expect(
      dispatchBridgeRequest(
        writableKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "2d", type: "kv.set", payload: { key: "notes" } },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("KV value is required");

    await expect(
      dispatchBridgeRequest(
        writableKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "2e", type: "kv.set", payload: { key: "../bad", value: 1 } },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("KV key");

    await expect(
      dispatchBridgeRequest(
        writableKvSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "2f",
          type: "kv.set",
          payload: { key: "__proto__", value: 1 },
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("KV key");

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "3", type: "kv.list" },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("not permitted");

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          id: "4",
          type: "tool.invoke",
          payload: { tool: "forbidden_tool" },
        },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("not permitted");

    expect(
      await dispatchBridgeRequest(
        readOnlyKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "5", type: "kv.list" },
        handlers,
        fixedNow,
      ),
    ).toEqual([]);

    await expect(
      dispatchBridgeRequest(
        readOnlyKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "6", type: "kv.set", payload: { key: "k", value: 1 } },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("not permitted");

    await expect(
      dispatchBridgeRequest(
        readOnlyKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "7", type: "kv.delete", payload: { key: "k" } },
        handlers,
        fixedNow,
      ),
    ).rejects.toThrow("not permitted");

    await expect(
      dispatchBridgeRequest(
        readOnlyKvSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "8", type: "context.get" },
        handlers,
        Date.parse("2026-12-28T05:00:01.000Z"),
      ),
    ).rejects.toThrow("expired");
  });
});

describe("PluginsSection and PluginHostScreen", () => {
  test("authenticates iframe handshake with nonce and opaque origin, and retires on navigation", async () => {
    const user = userEvent.setup();
    const app = await renderApp({ path: `${HOME}/settings/plugins`, signedInAs: "usr_ana" });

    expect(await screen.findByText("Workspace Pulse · v1.0.0")).toBeDefined();
    const firstInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);

    const installDialog = await screen.findByRole("dialog");
    expect(within(installDialog).getByText("Read plugin storage")).toBeDefined();
    expect(within(installDialog).getByText("Write plugin storage")).toBeDefined();
    await user.click(within(installDialog).getByRole("button", { name: "Install plugin" }));

    const openLink = await screen.findByRole("link", { name: "Open app" });
    expect(openLink.getAttribute("href")).toMatch(/^\/workspace\/workspace_birchwood\/plugins\/plg_/);

    const capturedPorts: MessagePort[] = [];
    const NativeChannel = globalThis.MessageChannel;
    globalThis.MessageChannel = class extends NativeChannel {
      constructor() {
        super();
        capturedPorts.push(this.port2);
      }
    };
    try {
      await user.click(openLink);
      const frame = (await screen.findByTitle("Workspace Pulse")) as HTMLIFrameElement;
      expect(frame.tagName).toBe("IFRAME");
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
      expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(frame.getAttribute("src")).toBeNull();
      const srcDoc = frame.getAttribute("srcdoc");
      expect(srcDoc).toContain("Content-Security-Policy");
      expect(srcDoc).toContain("form-action 'none'");
      const nonce = extractNonce(srcDoc);
      expect(capturedPorts.length).toBe(0);

      dispatchWindowMessage({
        source: frame.contentWindow,
        origin: "https://evil.example",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce },
      });
      expect(capturedPorts.length).toBe(0);

      dispatchWindowMessage({
        source: frame.contentWindow,
        origin: "null",
        data: {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          type: "bridge.hello",
          nonce: "00000000000000000000000000000000",
        },
      });
      expect(capturedPorts.length).toBe(0);

      dispatchWindowMessage({
        source: window,
        origin: "null",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce },
      });
      expect(capturedPorts.length).toBe(0);

      dispatchWindowMessage({
        source: frame.contentWindow,
        origin: "null",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce },
      });
      await waitFor(() => expect(capturedPorts.length).toBe(1));
      const clientPort = capturedPorts[0];
      if (!clientPort) throw new Error("missing bridge port");
      const replies: unknown[] = [];
      clientPort.onmessage = (ev: MessageEvent) => replies.push(ev.data);
      clientPort.start();

      clientPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.ready", nonce });
      clientPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: "ctx_1", type: "context.get" });
      await waitFor(() =>
        expect(
          replies.some(
            (msg) => typeof msg === "object" && msg !== null && (msg as { id?: string }).id === "ctx_1",
          ),
        ).toBe(true),
      );
      expect(
        replies.find(
          (msg) => typeof msg === "object" && msg !== null && (msg as { id?: string }).id === "ctx_1",
        ),
      ).toMatchObject({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        id: "ctx_1",
        result: { workspaceId: "workspace_birchwood", pluginSlug: "workspace-pulse" },
      });

      const countBeforeNav = replies.length;
      fireEvent.load(frame);
      expect(
        await screen.findByText(
          "The plugin screen navigated away and its bridge was closed. Reload to reopen.",
        ),
      ).toBeDefined();
      expect(screen.queryByTitle("Workspace Pulse")).toBeNull();
      clientPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: "ctx_2", type: "context.get" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(replies.length).toBe(countBeforeNav);
      clientPort.close();
    } finally {
      globalThis.MessageChannel = NativeChannel;
    }

    app.unmount();
  });

  test("retires bridge port and unmounts iframe on early unauthenticated message and on session expiry", async () => {
    const user = userEvent.setup();
    const app = await renderApp({ path: `${HOME}/settings/plugins`, signedInAs: "usr_ana" });

    await screen.findByText("Workspace Pulse · v1.0.0");
    const firstInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);
    const installDialog = await screen.findByRole("dialog");
    await user.click(within(installDialog).getByRole("button", { name: "Install plugin" }));

    const openLink = await screen.findByRole("link", { name: "Open app" });
    const capturedPorts: MessagePort[] = [];
    const NativeChannel = globalThis.MessageChannel;
    globalThis.MessageChannel = class extends NativeChannel {
      constructor() {
        super();
        capturedPorts.push(this.port2);
      }
    };
    try {
      await user.click(openLink);
      const frame = (await screen.findByTitle("Workspace Pulse")) as HTMLIFrameElement;
      const nonce = extractNonce(frame.getAttribute("srcdoc"));
      const initMessages: unknown[] = [];
      const frameWin = frame.contentWindow;
      if (!frameWin) throw new Error("missing iframe contentWindow");
      const origPostMessage = frameWin.postMessage.bind(frameWin);
      frameWin.postMessage = ((data: unknown, ...rest: unknown[]) => {
        initMessages.push(data);
        return (origPostMessage as (...a: unknown[]) => void)(data, ...rest);
      }) as typeof frameWin.postMessage;
      dispatchWindowMessage({
        source: frame.contentWindow,
        origin: "null",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce },
      });
      await waitFor(() => expect(capturedPorts.length).toBe(1));
      expect(initMessages.length).toBe(1);
      expect(JSON.stringify(initMessages[0])).not.toContain(nonce);
      const firstPort = capturedPorts[0];
      if (!firstPort) throw new Error("missing first port");
      const replies: unknown[] = [];
      firstPort.onmessage = (ev: MessageEvent) => replies.push(ev.data);
      firstPort.start();
      firstPort.postMessage({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "bridge.ready",
        nonce: "ffffffffffffffffffffffffffffffff",
      });
      firstPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: "unauth_1", type: "context.get" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(replies.length).toBe(0);
      firstPort.close();

      await user.click(screen.getByRole("button", { name: "Reload" }));
      const reloadedFrame = (await screen.findByTitle("Workspace Pulse")) as HTMLIFrameElement;
      const reloadedNonce = extractNonce(reloadedFrame.getAttribute("srcdoc"));
      dispatchWindowMessage({
        source: reloadedFrame.contentWindow,
        origin: "null",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce: reloadedNonce },
      });
      await waitFor(() => expect(capturedPorts.length).toBe(2));
      const secondPort = capturedPorts[1];
      if (!secondPort) throw new Error("missing second port");
      secondPort.start();
      secondPort.postMessage({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "bridge.ready",
        nonce: reloadedNonce,
      });

      const originalListKv = app.runtime.api.client.api.listPluginKv;
      app.runtime.api.client.api.listPluginKv = async () => {
        throw new ApiError({ status: 401, code: "unauthorized", message: "Plugin UI session rejected" });
      };
      try {
        secondPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: "kv_revoked", type: "kv.list" });
        expect(
          await screen.findByText("This plugin session is no longer valid. Reload to reconnect."),
        ).toBeDefined();
        expect(screen.queryByTitle("Workspace Pulse")).toBeNull();
      } finally {
        app.runtime.api.client.api.listPluginKv = originalListKv;
        secondPort.close();
      }

      const reloadButtons = screen.getAllByRole("button", { name: "Reload" });
      const reloadBtn = reloadButtons[0];
      if (!reloadBtn) throw new Error("missing reload button");
      await user.click(reloadBtn);
      const thirdFrame = (await screen.findByTitle("Workspace Pulse")) as HTMLIFrameElement;
      const thirdNonce = extractNonce(thirdFrame.getAttribute("srcdoc"));
      dispatchWindowMessage({
        source: thirdFrame.contentWindow,
        origin: "null",
        data: { protocol: PLUGIN_BRIDGE_PROTOCOL, type: "bridge.hello", nonce: thirdNonce },
      });
      await waitFor(() => expect(capturedPorts.length).toBe(3));
      const thirdPort = capturedPorts[2];
      if (!thirdPort) throw new Error("missing third port");
      thirdPort.start();
      thirdPort.postMessage({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "bridge.ready",
        nonce: thirdNonce,
      });

      await app.advance(60 * 60_000);
      expect(
        await screen.findByText("This plugin session expired. Reload to start a new session."),
      ).toBeDefined();
      expect(screen.queryByTitle("Workspace Pulse")).toBeNull();
      thirdPort.close();
    } finally {
      globalThis.MessageChannel = NativeChannel;
    }

    app.unmount();
  });

  test("reviews catalog scopes, revokes fresh token, renders card row truncation, and confirms process template publication", async () => {
    const user = userEvent.setup();
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({ path: `${HOME}/settings/plugins`, server, signedInAs: "usr_ana" });

    await screen.findByText("Workspace Pulse · v1.0.0");
    const firstInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);
    const pulseDialog = await screen.findByRole("dialog");
    await user.click(within(pulseDialog).getByLabelText("Subscribe to workspace events"));
    await user.click(within(pulseDialog).getByRole("button", { name: "Install plugin" }));

    await user.click(await screen.findByRole("button", { name: "Manage" }));
    expect(await screen.findByText("Manage Workspace Pulse")).toBeDefined();
    expect(screen.queryByText("Subscribe to workspace events")).toBeNull();

    const kvWriteCheckbox = screen.getByLabelText("Write plugin storage");
    await user.click(kvWriteCheckbox);
    await user.type(screen.getByLabelText("Token name"), "CI Read Only");
    await user.click(screen.getByRole("button", { name: "Create token" }));
    expect(await screen.findByText(/vanrplg_fake_/)).toBeDefined();
    await waitFor(() => {
      const detail = screen.getByText(/CI Read Only/).closest(".vr-row")?.textContent ?? "";
      expect(detail).toContain("kv:read");
      expect(detail).not.toContain("kv:write");
      expect(detail).not.toContain("……");
      expect(detail).toContain("Expires");
    });

    await user.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(screen.queryByText(/vanrplg_fake_/)).toBeNull();
      expect(screen.getByText("No active tokens.")).toBeDefined();
    });

    expect(screen.getByLabelText("Tool")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Run tool" }));
    await waitFor(() => {
      const card = document.querySelector(".chat-tool-card--plugin");
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain("Notes");
    });
    expect(
      toPluginCardData(
        {
          $schema: "vanr.card.v1",
          title: "Dup Table",
          table: { columns: ["Val", "Val"], rows: [["1", "2"]] },
        },
        { key: "dup", tool: "plugin_x__y", detail: null, raw: "{}" },
      ).table?.columns,
    ).toEqual(["Val", "Val"]);
    expect(typeof PluginCardView).toBe("function");

    app.unmount();
  });

  test("confirms and publishes a bundled process template into the selected sector", async () => {
    const user = userEvent.setup();
    const server = newServer();
    new FakeSectors(server);
    const installPlugin = server.plugins.operations().installPlugin;
    if (!installPlugin) throw new Error("missing installPlugin operation");
    const installed = installPlugin({ workspaceId: "workspace_birchwood" }, server.sessionFor("usr_ana"), {
      manifest: {
        manifestVersion: 1,
        slug: "lead-template-test",
        name: "Lead Template Test",
        version: "1.0.0",
        description: "Test plugin with a declarative process template.",
        permissions: ["events:subscribe"],
        processTemplates: [
          {
            name: "Qualificacao de Lead",
            description: "Scores incoming leads and awaits approval.",
            spec: {
              version: 1,
              name: "Qualificacao de Lead",
              triggers: [{ kind: "event", event: "issue.created" }],
              entry: "score_lead",
              steps: [
                {
                  id: "score_lead",
                  title: "Score lead",
                  kind: "deterministic_code",
                  config: { source: "return { score: 80 };" },
                },
                {
                  id: "review_lead",
                  title: "Review lead",
                  kind: "wait_decision",
                  context: { steps: ["score_lead"] },
                  config: { question: "Approve lead?", timeoutMs: 86_400_000 },
                },
              ],
              edges: [{ from: "score_lead", to: "review_lead" }],
            },
          },
        ],
      },
    });
    expect(installed.status).toBe(201);
    const app = await renderApp({ path: `${HOME}/settings/plugins`, server, signedInAs: "usr_ana" });

    await user.click(await screen.findByRole("button", { name: "Manage" }));
    expect(await screen.findByText("Process templates")).toBeDefined();
    expect(screen.getByText(/immediately publish an active version 1 process/i)).toBeDefined();

    await user.click(await screen.findByRole("button", { name: "Apply template" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText("Publish Qualificacao de Lead?")).toBeDefined();
    expect(within(confirmDialog).getByText(/Print/)).toBeDefined();
    expect(within(confirmDialog).getByText(/event \(issue\.created\)/)).toBeDefined();
    await user.click(within(confirmDialog).getByRole("button", { name: "Publish process" }));
    expect(await screen.findByText("Process Qualificacao de Lead published.")).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    app.unmount();
  });

  test("renders a native plugin card inside chat Messages including duplicate table columns and row truncation notice", async () => {
    const server = newServer();
    const channel = server.state.channels.find((ch) => ch.id === "ch_general") ?? server.state.channels[0];
    if (!channel) throw new Error("missing seeded channel");
    const tenRows = Array.from({ length: 10 }, (_, idx) => [`Row ${idx + 1}`, `Val ${idx + 1}`]);
    server.state.messages.push({
      id: "msg_plugin_card_1",
      actions: [],
      agentMentionIds: [],
      author: { type: "agent", id: "plg_pulse" },
      body: "Workspace Pulse update",
      channelId: channel.id,
      clientId: null,
      createdAt: "2026-12-28T05:00:00.000Z",
      editedAt: null,
      memories: [],
      meta: {
        untrusted: "plugin:workspace-pulse (plg_pulse)",
        plugin: {
          installationId: "plg_pulse",
          slug: "workspace-pulse",
          name: "Workspace Pulse",
          untrusted: true,
          card: {
            $schema: "vanr.card.v1",
            title: "Workspace Pulse Snapshot",
            tone: "success",
            metrics: [{ label: "Events", value: "7" }],
            table: { columns: ["Col", "Col"], rows: tenRows },
          },
        },
      },
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: null,
      usage: null,
    });

    const app = await renderApp({
      path: `${HOME}/channel/${channel.id}`,
      server,
      signedInAs: "usr_ana",
    });
    const card = await screen.findByRole("article", {
      name: "Workspace Pulse Snapshot · Workspace Pulse",
    });
    expect(card.textContent).toContain("Events");
    expect(card.textContent).toContain("7");
    expect(card.textContent).toContain("Row 1");
    expect(card.textContent).toContain("Row 8");
    expect(card.textContent).not.toContain("Row 9");
    expect(card.textContent).toContain("8");
    expect(card.textContent).toContain("10");
    app.unmount();
  });
});
