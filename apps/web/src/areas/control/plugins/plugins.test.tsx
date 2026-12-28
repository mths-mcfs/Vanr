import { describe, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PluginUiSession } from "@vanr/contract";
import { renderApp } from "../../../../test/app.tsx";
import {
  dispatchBridgeRequest,
  injectPluginCsp,
  PLUGIN_BRIDGE_PROTOCOL,
  parseBridgeMessage,
} from "./bridge.ts";

const HOME = "/workspace/workspace_birchwood";

describe("plugin iframe bridge helpers", () => {
  test("prepends a strict CSP meta tag before any plugin content, blocking comment and script bypasses", () => {
    const withHead = injectPluginCsp(
      "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>",
    );
    expect(withHead.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(withHead).toContain("default-src 'none'");

    const commentBypass = injectPluginCsp(
      '<!doctype html><!--<head>--><script>fetch("https://evil.example")</script><html><head></head><body>x</body></html>',
    );
    const metaIdx = commentBypass.indexOf('http-equiv="Content-Security-Policy"');
    const commentIdx = commentBypass.indexOf("<!--<head>-->");
    const scriptIdx = commentBypass.indexOf("<script>");
    expect(metaIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBeLessThan(commentIdx);
    expect(metaIdx).toBeLessThan(scriptIdx);

    const bare = injectPluginCsp("<p>Hello</p>");
    expect(bare).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(bare).toContain("<p>Hello</p>");
  });

  test("rejects malformed bridge messages, expired sessions, and unauthorized KV writes", async () => {
    expect(parseBridgeMessage(null)).toBeNull();
    expect(parseBridgeMessage({ protocol: "other", type: "kv.list" })).toBeNull();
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
      invokeTool: async (tool: string) => ({ ok: true, tool }),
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
          payload: { tool: "pulse_summary", args: {} },
        },
        handlers,
        fixedNow,
      ),
    ).toEqual({ ok: true, tool: "pulse_summary" });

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
  test("installs Workspace Pulse from catalog, manages it, and opens its isolated iframe screen", async () => {
    const user = userEvent.setup();
    const app = await renderApp({ path: `${HOME}/settings/plugins`, signedInAs: "usr_ana" });

    expect(await screen.findByText("Workspace Pulse · v1.0.0")).toBeDefined();
    const firstInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);

    const openLink = await screen.findByRole("link", { name: "Open app" });
    expect(openLink.getAttribute("href")).toMatch(/^\/workspace\/workspace_birchwood\/plugins\/plg_/);

    await user.click(openLink);
    const frame = await screen.findByTitle("Workspace Pulse");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBeNull();
    expect(frame.getAttribute("srcdoc")).toContain("Content-Security-Policy");

    app.unmount();
  });

  test("creates a scoped read-only token, runs a tool, and applies a bundled process template", async () => {
    const user = userEvent.setup();
    const app = await renderApp({ path: `${HOME}/settings/plugins`, signedInAs: "usr_ana" });

    await screen.findByText("Workspace Pulse · v1.0.0");
    const installButtons = screen.getAllByRole("button", { name: "Install" });
    const firstInstall = installButtons[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);
    await user.click(await screen.findByRole("button", { name: "Manage" }));

    expect(await screen.findByText("Manage Workspace Pulse")).toBeDefined();
    const kvWriteCheckbox = screen.getByLabelText("Write plugin storage");
    await user.click(kvWriteCheckbox);
    await user.type(screen.getByLabelText("Token name"), "CI Read Only");
    await user.click(screen.getByRole("button", { name: "Create token" }));
    expect(await screen.findByText(/vanrplg_fake_/)).toBeDefined();
    await waitFor(() => {
      const detail = screen.getByText(/CI Read Only/).closest(".vr-row")?.textContent ?? "";
      expect(detail).toContain("kv:read");
      expect(detail).not.toContain("kv:write");
      expect(detail).toContain("Expires");
    });

    expect(screen.getByLabelText("Tool")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Run tool" }));
    await waitFor(() => expect(screen.getByText(/vanr\.card\.v1/)).toBeDefined());

    await user.click(screen.getByRole("button", { name: "Close" }));
    const crmInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!crmInstall) throw new Error("missing crm install button");
    await user.click(crmInstall);
    const manageButtons = await screen.findAllByRole("button", { name: "Manage" });
    const crmManage = manageButtons[1];
    if (!crmManage) throw new Error("missing crm manage button");
    await user.click(crmManage);
    expect(await screen.findByText("Process templates")).toBeDefined();

    app.unmount();
  });
});
