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
  test("injects a strict CSP meta tag into head or wraps fragments", () => {
    const withHead = injectPluginCsp(
      "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>",
    );
    expect(withHead).toContain('http-equiv="Content-Security-Policy"');
    expect(withHead).toContain("default-src 'none'");

    const bare = injectPluginCsp("<p>Hello</p>");
    expect(bare).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(bare).toContain("<p>Hello</p>");
  });

  test("rejects malformed bridge messages and enforces session allowlists", async () => {
    expect(parseBridgeMessage(null)).toBeNull();
    expect(parseBridgeMessage({ protocol: "other", type: "kv.list" })).toBeNull();
    expect(parseBridgeMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "kv.list", id: "1" })).toEqual({
      protocol: PLUGIN_BRIDGE_PROTOCOL,
      id: "1",
      type: "kv.list",
      payload: undefined,
    });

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
      sessionToken: "tok",
      expiresAt: "2026-12-28T05:00:00.000Z",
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
      ),
    ).toEqual({ ok: true, tool: "pulse_summary" });

    await expect(
      dispatchBridgeRequest(
        restrictedSession,
        { protocol: PLUGIN_BRIDGE_PROTOCOL, id: "3", type: "kv.list" },
        handlers,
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
      ),
    ).rejects.toThrow("not permitted");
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
    expect(frame.getAttribute("srcdoc")).toContain("Content-Security-Policy");

    app.unmount();
  });

  test("manages secrets, creates a one-time API token, and invokes a sandbox tool", async () => {
    const user = userEvent.setup();
    const app = await renderApp({ path: `${HOME}/settings/plugins`, signedInAs: "usr_ana" });

    await screen.findByText("Workspace Pulse · v1.0.0");
    const firstInstall = screen.getAllByRole("button", { name: "Install" })[0];
    if (!firstInstall) throw new Error("missing install button");
    await user.click(firstInstall);
    await user.click(await screen.findByRole("button", { name: "Manage" }));

    expect(await screen.findByText("Manage Workspace Pulse")).toBeDefined();
    await user.type(screen.getByLabelText("Token name"), "CI Sync");
    await user.click(screen.getByRole("button", { name: "Create token" }));
    expect(await screen.findByText(/vanrplg_fake_/)).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Run tool" }));
    await waitFor(() => expect(screen.getByText(/vanr\.card\.v1/)).toBeDefined());

    app.unmount();
  });
});
