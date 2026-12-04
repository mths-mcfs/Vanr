import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@vanr/client";
import type { RunTerminalStatus } from "@vanr/contract";
import { newTestRuntime } from "../../../test/app.tsx";
import { AppProviders } from "../../app/context.tsx";
import { RunStepsView } from "../../frame/RunStepsView.tsx";
import type { LiveStep } from "./live.ts";
import TerminalView, { chunkUtf8, measureTerminalSize } from "./TerminalView.tsx";

afterEach(cleanup);

describe("TerminalView helpers", () => {
  test("chunkUtf8 splits multi-byte strings without exceeding maxBytes", () => {
    const emoji = "🔥".repeat(5); // 20 bytes
    const chunks = chunkUtf8(emoji, 8);
    expect(chunks.join("")).toBe(emoji);
    for (const chunk of chunks) expect(new TextEncoder().encode(chunk).byteLength).toBeLessThanOrEqual(8);
  });

  test("measureTerminalSize clamps cols to 20..300 and rows to 5..120", () => {
    const el = document.createElement("div");
    Object.defineProperty(el, "clientWidth", { value: 50, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 20, configurable: true });
    expect(measureTerminalSize(el)).toEqual({ cols: 20, rows: 5 });

    Object.defineProperty(el, "clientWidth", { value: 10_000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 10_000, configurable: true });
    expect(measureTerminalSize(el)).toEqual({ cols: 300, rows: 120 });

    // xterm 6.x DOM fallback measures 32 characters in `.xterm-char-measure-element`.
    const measure = document.createElement("span");
    measure.className = "xterm-char-measure-element";
    measure.textContent = "W".repeat(32);
    measure.getBoundingClientRect = () =>
      ({
        width: 320,
        height: 20,
        top: 0,
        left: 0,
        right: 320,
        bottom: 20,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    el.appendChild(measure);
    Object.defineProperty(el, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
    expect(measureTerminalSize(el)).toEqual({ cols: 80, rows: 20 });
  });
});

describe("TerminalView", () => {
  test("stays read-only by default and toggles interactive amber border + Escape release", () => {
    const onEscape = mock(() => {});
    const { rerender } = render(
      <TerminalView
        terminal={{ text: "hello\r\n", end: 7, from: 0, cut: false }}
        label="Command output"
        onEscape={onEscape}
      />,
    );
    const region = screen.getByRole("region", { name: "Command output" });
    expect(region.getAttribute("data-interactive")).toBeNull();
    fireEvent.keyDown(region, { key: "Escape" });
    expect(onEscape).not.toHaveBeenCalled();

    rerender(
      <TerminalView
        terminal={{ text: "hello\r\n", end: 7, from: 0, cut: false }}
        label="Command output"
        interactive
        onEscape={onEscape}
      />,
    );
    expect(region.getAttribute("data-interactive")).toBe("true");
    fireEvent.keyDown(region, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);

    rerender(
      <TerminalView
        terminal={{ text: "hello\r\n", end: 7, from: 0, cut: false }}
        label="Command output"
        interactive={false}
        onEscape={onEscape}
      />,
    );
    expect(region.getAttribute("data-interactive")).toBeNull();
  });
});

describe("RunStepsView interactive terminal takeover", () => {
  const step: LiveStep = {
    kind: "tool",
    key: "call_1",
    tool: "execute_code",
    detail: "read -r answer",
    input: null,
    output: null,
    isError: false,
    running: true,
    terminal: { text: "Prompt: ", end: 8, from: 0, cut: false },
  };

  function mountSteps(
    status: RunTerminalStatus,
    overrides?: {
      onTakeover?: (action: "acquire" | "release") => Promise<RunTerminalStatus>;
      onInput?: (data: string) => Promise<{ ok: boolean; expiresAt: string }>;
    },
  ) {
    const { runtime } = newTestRuntime({ path: "/workspace/workspace_birchwood", signedInAs: "usr_ana" });
    let current = status;
    const calls: { method: string; body?: unknown }[] = [];
    const client = runtime.api.client;
    const origCall = client.call.bind(client);
    const handleCall = async (method: string, args: unknown, opts?: unknown) => {
      if (method === "getRunTerminal") {
        calls.push({ method });
        return current;
      }
      if (method === "takeoverRunTerminal") {
        const body = (args as { body: { action: "acquire" | "release" } }).body;
        calls.push({ method, body });
        if (overrides?.onTakeover) {
          current = await overrides.onTakeover(body.action);
          return current;
        }
        current = {
          ...current,
          heldByMe: body.action === "acquire",
          controllerUserId: body.action === "acquire" ? "usr_ana" : null,
          expiresAt: body.action === "acquire" ? new Date(Date.now() + 120_000).toISOString() : null,
        };
        return current;
      }
      if (method === "sendRunTerminalInput") {
        const body = (args as { body: { data: string } }).body;
        calls.push({ method, body });
        if (overrides?.onInput) return overrides.onInput(body.data);
        return { ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() };
      }
      if (method === "resizeRunTerminal") {
        const body = (args as { body: { cols: number; rows: number } }).body;
        calls.push({ method, body });
        return {
          cols: body.cols,
          rows: body.rows,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        };
      }
      return origCall(method as never, args as never, opts as never);
    };
    client.call = handleCall as typeof client.call;
    client.api.takeoverRunTerminal = ((args: unknown) =>
      handleCall("takeoverRunTerminal", args)) as typeof client.api.takeoverRunTerminal;
    client.api.sendRunTerminalInput = ((args: unknown) =>
      handleCall("sendRunTerminalInput", args)) as typeof client.api.sendRunTerminalInput;
    client.api.resizeRunTerminal = ((args: unknown) =>
      handleCall("resizeRunTerminal", args)) as typeof client.api.resizeRunTerminal;

    const view = render(
      <AppProviders runtime={runtime}>
        <RunStepsView steps={[step]} label="Steps" workspaceId="workspace_birchwood" runId="run_live_1" />
      </AppProviders>,
    );
    return { ...view, calls, setStatus: (next: RunTerminalStatus) => (current = next) };
  }

  test("acquires keyboard takeover, shows amber interactive state, and releases on button or Escape", async () => {
    const user = userEvent.setup();
    const { calls } = mountSteps({
      active: true,
      interactive: true,
      attemptId: "ta_1",
      reason: "pty",
      canTakeover: true,
      controllerUserId: null,
      heldByMe: false,
      expiresAt: null,
    });

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    const takeoverBtn = await screen.findByRole("button", { name: "Take over keyboard" });
    await user.click(takeoverBtn);

    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });
    expect(screen.getByRole("status").textContent).toBe("Keyboard active · Esc to release");
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    expect(termRegion.getAttribute("data-interactive")).toBe("true");

    // Releasing via button returns to read-only.
    await user.click(releaseBtn);
    await screen.findByRole("button", { name: "Take over keyboard" });
    expect(termRegion.getAttribute("data-interactive")).toBeNull();
    expect(calls.filter((c) => c.method === "takeoverRunTerminal").map((c) => c.body)).toEqual([
      { action: "acquire" },
      { action: "release" },
    ]);
  });

  test("hides takeover button when caller lacks permission and falls back cleanly on 409", async () => {
    const user = userEvent.setup();
    const first = mountSteps({
      active: true,
      interactive: true,
      attemptId: "ta_1",
      reason: "pty",
      canTakeover: false,
      controllerUserId: null,
      heldByMe: false,
      expiresAt: null,
    });
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await waitFor(() => expect(first.calls.some((c) => c.method === "getRunTerminal")).toBe(true));
    expect(screen.queryByRole("button", { name: "Take over keyboard" })).toBeNull();
    first.unmount();

    const second = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_2",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onTakeover: async () => {
          throw new ApiError({ status: 409, code: "http_409", message: "Exited" });
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    const btn = await screen.findByRole("button", { name: "Take over keyboard" });
    await act(async () => {
      await user.click(btn);
    });
    expect(screen.queryByRole("button", { name: "Release keyboard" })).toBeNull();
    second.unmount();
  });

  test("second tab does not auto-enable stdin or release lease on unmount, and in-flight acquire cleans up on unmount", async () => {
    const user = userEvent.setup();
    // Server says heldByMe: true (acquired in another tab of the same user).
    const otherTab = mountSteps({
      active: true,
      interactive: true,
      attemptId: "ta_3",
      reason: "pty",
      canTakeover: true,
      controllerUserId: "usr_ana",
      heldByMe: true,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await screen.findByRole("button", { name: "Take over keyboard" });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    expect(termRegion.getAttribute("data-interactive")).toBeNull();
    // Unmounting the second tab must NOT release the lease held by the first tab.
    otherTab.unmount();
    expect(otherTab.calls.filter((c) => c.method === "takeoverRunTerminal")).toEqual([]);

    // Unmounting while acquire() is in-flight releases the lease once acquire resolves.
    let resolveAcquire: (next: RunTerminalStatus) => void = () => {};
    const racing = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_4",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onTakeover: (action) => {
          if (action === "acquire") {
            return new Promise<RunTerminalStatus>((resolve) => {
              resolveAcquire = resolve;
            });
          }
          return Promise.resolve({
            active: true,
            interactive: true,
            attemptId: "ta_4",
            reason: "pty",
            canTakeover: true,
            controllerUserId: null,
            heldByMe: false,
            expiresAt: null,
          });
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    const btn = await screen.findByRole("button", { name: "Take over keyboard" });
    await act(async () => {
      fireEvent.click(btn);
    });
    racing.unmount();
    resolveAcquire({
      active: true,
      interactive: true,
      attemptId: "ta_4",
      reason: "pty",
      canTakeover: true,
      controllerUserId: "usr_ana",
      heldByMe: true,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await waitFor(() =>
      expect(racing.calls.filter((c) => c.method === "takeoverRunTerminal").map((c) => c.body)).toEqual([
        { action: "acquire" },
        { action: "release" },
      ]),
    );
  });
});
