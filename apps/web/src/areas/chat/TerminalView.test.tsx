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
      initialHeldLeaseId?: string | null;
      onTakeover?: (body: {
        action: "acquire" | "release";
        attemptId: string;
        leaseId: string;
      }) => Promise<RunTerminalStatus>;
      onInput?: (body: {
        attemptId: string;
        leaseId: string;
        data: string;
      }) => Promise<{ ok: boolean; expiresAt: string }>;
      onResize?: (body: {
        attemptId: string;
        leaseId: string;
        cols: number;
        rows: number;
      }) => Promise<{ cols: number; rows: number; expiresAt: string }>;
      onCheckStatus?: (leaseId: string | null) => Promise<RunTerminalStatus>;
      onStream?: (
        body: { attemptId: string; leaseId: string; afterOffset?: number },
        signal?: AbortSignal,
      ) => Promise<{
        body: ReadableStream<Uint8Array>;
        contentType: string | null;
        size: number | null;
        fileName: string | null;
        blob: () => Promise<Blob>;
      }>;
    },
  ) {
    const { runtime } = newTestRuntime({ path: "/workspace/workspace_birchwood", signedInAs: "usr_ana" });
    let current = status;
    let serverHeldLeaseId: string | null = overrides?.initialHeldLeaseId ?? null;
    const calls: { method: string; body?: unknown; headerLeaseId?: string | null }[] = [];
    const statusForCaller = (callerLeaseId: string | null): RunTerminalStatus => ({
      ...current,
      heldByMe:
        current.controllerUserId === "usr_ana" &&
        callerLeaseId !== null &&
        serverHeldLeaseId !== null &&
        callerLeaseId === serverHeldLeaseId,
    });
    const client = runtime.api.client;
    const origCall = client.call.bind(client);
    const handleCall = async (method: string, args: unknown, opts?: { signal?: AbortSignal }) => {
      if (method === "getRunTerminal") {
        calls.push({ method, headerLeaseId: null });
        return statusForCaller(null);
      }
      if (method === "checkRunTerminal") {
        const body = (args as { body?: { leaseId?: string } }).body;
        const leaseId = body?.leaseId ?? null;
        calls.push({ method: "getRunTerminal", body, headerLeaseId: leaseId });
        if (overrides?.onCheckStatus) return overrides.onCheckStatus(leaseId);
        return statusForCaller(leaseId);
      }
      if (method === "takeoverRunTerminal") {
        const body = (args as { body: { action: "acquire" | "release"; attemptId: string; leaseId: string } })
          .body;
        calls.push({ method, body });
        if (overrides?.onTakeover) {
          current = await overrides.onTakeover(body);
          return { ...current };
        }
        serverHeldLeaseId = body.action === "acquire" ? body.leaseId : null;
        current = {
          ...current,
          heldByMe: body.action === "acquire",
          controllerUserId: body.action === "acquire" ? "usr_ana" : null,
          expiresAt: body.action === "acquire" ? new Date(Date.now() + 120_000).toISOString() : null,
        };
        return { ...current };
      }
      if (method === "sendRunTerminalInput") {
        const body = (args as { body: { attemptId: string; leaseId: string; data: string } }).body;
        calls.push({ method, body });
        if (overrides?.onInput) return overrides.onInput(body);
        return { ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() };
      }
      if (method === "resizeRunTerminal") {
        const body = (args as { body: { attemptId: string; leaseId: string; cols: number; rows: number } })
          .body;
        calls.push({ method, body });
        if (overrides?.onResize) return overrides.onResize(body);
        return {
          cols: body.cols,
          rows: body.rows,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        };
      }
      if (method === "streamRunTerminal") {
        const body = (args as { body: { attemptId: string; leaseId: string; afterOffset?: number } }).body;
        calls.push({ method, body });
        if (overrides?.onStream) return overrides.onStream(body, opts?.signal);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const onAbort = () => {
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
            if (opts?.signal?.aborted) onAbort();
            else opts?.signal?.addEventListener("abort", onAbort, { once: true });
          },
        });
        return {
          body: stream,
          contentType: "text/event-stream",
          size: null,
          fileName: null,
          blob: async () => new Blob([]),
        };
      }
      return origCall(method as never, args as never, opts as never);
    };
    client.call = handleCall as typeof client.call;
    client.api.takeoverRunTerminal = ((args: unknown, opts?: { signal?: AbortSignal }) =>
      handleCall("takeoverRunTerminal", args, opts)) as typeof client.api.takeoverRunTerminal;
    client.api.sendRunTerminalInput = ((args: unknown, opts?: { signal?: AbortSignal }) =>
      handleCall("sendRunTerminalInput", args, opts)) as typeof client.api.sendRunTerminalInput;
    client.api.resizeRunTerminal = ((args: unknown, opts?: { signal?: AbortSignal }) =>
      handleCall("resizeRunTerminal", args, opts)) as typeof client.api.resizeRunTerminal;
    client.api.streamRunTerminal = ((args: unknown, opts?: { signal?: AbortSignal }) =>
      handleCall("streamRunTerminal", args, opts)) as typeof client.api.streamRunTerminal;

    const view = render(
      <AppProviders runtime={runtime}>
        <RunStepsView steps={[step]} label="Steps" workspaceId="workspace_birchwood" runId="run_live_1" />
      </AppProviders>,
    );
    return {
      ...view,
      calls,
      queryClient: runtime.queryClient,
      setStep: (nextStep: LiveStep) => {
        view.rerender(
          <AppProviders runtime={runtime}>
            <RunStepsView
              steps={[nextStep]}
              label="Steps"
              workspaceId="workspace_birchwood"
              runId="run_live_1"
            />
          </AppProviders>,
        );
      },
      setStatus: (next: RunTerminalStatus, heldLeaseId?: string | null) => {
        current = next;
        if (heldLeaseId !== undefined) serverHeldLeaseId = heldLeaseId;
      },
    };
  }

  test("acquires keyboard takeover with attemptId + leaseId, shows amber state, and releases", async () => {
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

    // Releasing via button returns to read-only and sends matching attemptId + leaseId.
    await user.click(releaseBtn);
    await screen.findByRole("button", { name: "Take over keyboard" });
    expect(termRegion.getAttribute("data-interactive")).toBeNull();
    const takeoverBodies = calls
      .filter((c) => c.method === "takeoverRunTerminal")
      .map((c) => c.body as { action: string; attemptId: string; leaseId: string });
    expect(takeoverBodies).toHaveLength(2);
    expect(takeoverBodies[0]?.action).toBe("acquire");
    expect(takeoverBodies[1]?.action).toBe("release");
    expect(takeoverBodies[0]?.attemptId).toBe("ta_1");
    expect(takeoverBodies[1]?.attemptId).toBe("ta_1");
    expect(takeoverBodies[0]?.leaseId).toBeTruthy();
    expect(takeoverBodies[1]?.leaseId).toBe(takeoverBodies[0]?.leaseId);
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

  test("second tab of same user sees busy note, stays read-only, never releases on unmount; in-flight acquire cleans up on unmount", async () => {
    const user = userEvent.setup();
    // Server says another tab of the same user holds the lease (heldByMe: false without disclosing leaseId).
    const otherTab = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_3",
        reason: "pty",
        canTakeover: true,
        controllerUserId: "usr_ana",
        heldByMe: false,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      },
      { initialHeldLeaseId: "lease-from-tab-1" },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await screen.findByText("Another person controls this terminal");
    expect(screen.queryByRole("button", { name: "Take over keyboard" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Release keyboard" })).toBeNull();
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    expect(termRegion.getAttribute("data-interactive")).toBeNull();
    // Unmounting the second tab must NOT release the lease held by the first tab.
    otherTab.unmount();
    expect(otherTab.calls.filter((c) => c.method === "takeoverRunTerminal")).toEqual([]);

    // Unmounting while acquire() is in-flight releases the lease once acquire resolves.
    let resolveAcquire: (next: RunTerminalStatus) => void = () => {};
    let acquiredLeaseId = "";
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
        onTakeover: (body) => {
          if (body.action === "acquire") {
            acquiredLeaseId = body.leaseId;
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
    const takeoverBodies = () =>
      racing.calls
        .filter((c) => c.method === "takeoverRunTerminal")
        .map((c) => c.body as { action: string; attemptId: string; leaseId: string });
    const preResolveCount = takeoverBodies().length;
    expect(takeoverBodies().map((b) => b.action)).toEqual(["acquire", "release"]);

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
    // The delayed post-acquire release MUST happen strictly after the deferred acquire resolves.
    await waitFor(() => expect(takeoverBodies()).toHaveLength(preResolveCount + 1));
    expect(takeoverBodies().at(-1)).toEqual({
      action: "release",
      attemptId: "ta_4",
      leaseId: acquiredLeaseId,
    });
  });

  test("uncertain network error on release keeps Release button while server still holds lease, and uncertain acquire reconciles", async () => {
    const user = userEvent.setup();
    let failNextRelease = true;
    const held: RunTerminalStatus = {
      active: true,
      interactive: true,
      attemptId: "ta_5",
      reason: "pty",
      canTakeover: true,
      controllerUserId: null,
      heldByMe: false,
      expiresAt: null,
    };
    let serverState: RunTerminalStatus = { ...held };
    const first = mountSteps(held, {
      onTakeover: async (body) => {
        if (body.action === "acquire") {
          serverState = {
            ...serverState,
            controllerUserId: "usr_ana",
            heldByMe: true,
            expiresAt: new Date(Date.now() + 120_000).toISOString(),
          };
          first.setStatus(serverState, body.leaseId);
          return serverState;
        }
        if (failNextRelease) {
          failNextRelease = false;
          // Simulate dropped connection before server processed release: serverState still holds lease.
          throw new TypeError("Failed to fetch");
        }
        serverState = {
          ...serverState,
          controllerUserId: null,
          heldByMe: false,
          expiresAt: null,
        };
        first.setStatus(serverState, null);
        return serverState;
      },
    });
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });

    // First release fails with uncertain network error -> Release button MUST remain visible so user can retry.
    await user.click(releaseBtn);
    await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Release keyboard" }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    // Retry succeeds cleanly.
    await user.click(screen.getByRole("button", { name: "Release keyboard" }));
    await screen.findByRole("button", { name: "Take over keyboard" });
    first.unmount();

    // Uncertain network error on acquire where server DID grant the lease reconciles via X-Terminal-Lease-Id header.
    const second = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_6",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onTakeover: async (body) => {
          if (body.action === "acquire") {
            // Server granted the lease, then response dropped on the wire.
            second.setStatus(
              {
                active: true,
                interactive: true,
                attemptId: "ta_6",
                reason: "pty",
                canTakeover: true,
                controllerUserId: "usr_ana",
                heldByMe: false,
                expiresAt: new Date(Date.now() + 120_000).toISOString(),
              },
              body.leaseId,
            );
            throw new TypeError("Failed to fetch");
          }
          const released: RunTerminalStatus = {
            active: true,
            interactive: true,
            attemptId: "ta_6",
            reason: "pty",
            canTakeover: true,
            controllerUserId: null,
            heldByMe: false,
            expiresAt: null,
          };
          second.setStatus(released, null);
          return released;
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    // Reconciliation poll sends X-Terminal-Lease-Id and shows Release button instead of stranding lease.
    await screen.findByRole("button", { name: "Release keyboard" });
    expect(second.calls.some((c) => c.method === "getRunTerminal" && Boolean(c.headerLeaseId))).toBe(true);
    second.unmount();
  });

  test("queued paste chunks are invalidated across release and re-acquire", async () => {
    const user = userEvent.setup();
    let releaseFirstChunk: () => void = () => {};
    const sentChunks: { leaseId: string; data: string }[] = [];
    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_7",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onInput: (body) => {
          sentChunks.push({ leaseId: body.leaseId, data: body.data });
          if (sentChunks.length === 1) {
            return new Promise((resolve) => {
              releaseFirstChunk = () =>
                resolve({ ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() });
            });
          }
          return Promise.resolve({ ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });

    // Paste > 4 KB so TerminalView splits into two sequential chunks on the input queue.
    const helper = termRegion.querySelector("textarea");
    expect(helper).not.toBeNull();
    const bigPaste = `${"a".repeat(4096)}${"b".repeat(128)}`;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? bigPaste : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(pasteEvent);
    });
    await waitFor(() => expect(sentChunks).toHaveLength(1));

    // Release and immediately re-acquire while chunk 1 is still in flight and chunk 2 is queued.
    await user.click(releaseBtn);
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });

    // Now unblock chunk 1: stale chunk 2 from generation 1 MUST NOT be sent under the new lease!
    await act(async () => {
      releaseFirstChunk();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentChunks).toHaveLength(1);
    expect(sentChunks[0]?.data).toBe("a".repeat(4096));
    view.unmount();
  });

  test("aborts remaining queued paste chunks when chunk 2 fails, shows error notice, and keeps lease active", async () => {
    const user = userEvent.setup();
    const sentChunks: string[] = [];
    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_8",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onInput: async (body) => {
          sentChunks.push(body.data);
          if (sentChunks.length === 2) {
            throw new ApiError({ status: 429, code: "http_429", message: "Slow down" });
          }
          return { ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() };
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });

    // Paste > 8 KB so TerminalView splits into 3 sequential chunks: chunk 1 succeeds, chunk 2 fails, chunk 3 must abort.
    const helper = termRegion.querySelector("textarea");
    expect(helper).not.toBeNull();
    const threeChunkPaste = `${"a".repeat(4096)}${"b".repeat(4096)}${"c".repeat(128)}`;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? threeChunkPaste : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(pasteEvent);
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Input delivery was interrupted; remaining text was not sent");
    // Drain microtasks to prove chunk 3 is never dispatched and chunk 2 is never retried.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentChunks).toEqual(["a".repeat(4096), "b".repeat(4096)]);
    // Lease stays active on non-403/409/410 failure so user can continue typing.
    expect(screen.getByRole("button", { name: "Release keyboard" })).toBeTruthy();
    expect(termRegion.getAttribute("data-interactive")).toBe("true");

    // Subsequent fresh input succeeds and clears the interrupted-delivery alert.
    const followUp = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(followUp, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? "ok" : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(followUp);
    });
    await waitFor(() => expect(sentChunks).toEqual(["a".repeat(4096), "b".repeat(4096), "ok"]));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    view.unmount();
  });

  test("keeps pendingAcquireRef across a negative poll so a delayed server acquire still reconciles", async () => {
    const user = userEvent.setup();
    let pendingLeaseId = "";
    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_9",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onTakeover: async (body) => {
          if (body.action === "acquire") {
            pendingLeaseId = body.leaseId;
            // Network error before server finishes committing the acquire (first poll still sees heldByMe: false).
            throw new TypeError("Failed to fetch");
          }
          return {
            active: true,
            interactive: true,
            attemptId: "ta_9",
            reason: "pty",
            canTakeover: true,
            controllerUserId: null,
            heldByMe: false,
            expiresAt: null,
          };
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));

    // Wait for the immediate post-error negative poll to complete.
    await waitFor(() =>
      expect(view.calls.filter((c) => c.method === "getRunTerminal").length).toBeGreaterThanOrEqual(2),
    );
    expect(screen.getByRole("button", { name: "Take over keyboard" })).toBeTruthy();

    // Now the delayed acquire finishes landing on the server; the next poll must still reconcile to Release.
    view.setStatus(
      {
        active: true,
        interactive: true,
        attemptId: "ta_9",
        reason: "pty",
        canTakeover: true,
        controllerUserId: "usr_ana",
        heldByMe: false,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      },
      pendingLeaseId,
    );
    await act(async () => {
      await view.queryClient.refetchQueries();
    });
    await screen.findByRole("button", { name: "Release keyboard" });
    view.unmount();
  });

  test("preserves input error alert across follow-up status polls after 409 fallback", async () => {
    const user = userEvent.setup();
    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_10",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onInput: async () => {
          // Simulate lease ended on server before returning 409.
          view.setStatus(
            {
              active: true,
              interactive: true,
              attemptId: "ta_10",
              reason: "pty",
              canTakeover: true,
              controllerUserId: null,
              heldByMe: false,
              expiresAt: null,
            },
            null,
          );
          throw new ApiError({ status: 409, code: "http_409", message: "Not controller" });
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    const helper = termRegion.querySelector("textarea");
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? "lost" : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(pasteEvent);
    });

    await screen.findByRole("button", { name: "Take over keyboard" });
    // Trigger an additional GET /terminal status poll and confirm the interrupted-delivery alert stays visible.
    await act(async () => {
      await view.queryClient.refetchQueries();
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Input delivery was interrupted; remaining text was not sent");
    view.unmount();
  });

  test("streams live-only post-input output into TerminalView while holding lease and aborts on release", async () => {
    const user = userEvent.setup();
    let streamAborted = false;
    let pushSse: ((text: string) => void) | null = null;
    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_11",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onStream: async (_body, signal) => {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              pushSse = (text: string) => controller.enqueue(encoder.encode(text));
              const onAbort = () => {
                streamAborted = true;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(view.calls.some((c) => c.method === "streamRunTerminal")).toBe(true));
    expect(pushSse).not.toBeNull();

    await act(async () => {
      pushSse?.(
        `event: output\ndata: ${JSON.stringify({ offset: 25, data: "Confirm deploy? [y/N]: " })}\n\n`,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    await waitFor(() => expect(termRegion.textContent).toContain("Confirm deploy? [y/N]: "));

    await user.click(releaseBtn);
    await screen.findByRole("button", { name: "Take over keyboard" });
    await waitFor(() => expect(streamAborted).toBe(true));
    view.unmount();
  });

  test("does not restart streamRunTerminal on status refetches or incoming chunks, and reconnects from last offset on transient EOF without duplicates", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    const streamCalls: { attemptId: string; leaseId: string; afterOffset?: number }[] = [];
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let abortCount = 0;

    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_12",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onStream: async (body, signal) => {
          streamCalls.push({ ...body });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller;
              const onAbort = () => {
                abortCount += 1;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(streamCalls).toHaveLength(1));
    expect(streamCalls[0]?.afterOffset).toBe(0);

    // Push chunk 1 AND force multiple status refetches (causing rerenders with fresh TanStack status objects).
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 10\nevent: output\ndata: ${JSON.stringify({ offset: 10, data: "Step 1... " })}\n\n`,
        ),
      );
      await view.queryClient.refetchQueries();
      await view.queryClient.refetchQueries();
    });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    await waitFor(() => expect(termRegion.textContent).toContain("Step 1... "));
    // Stream MUST NOT have been aborted or restarted by incoming chunks or status refetches!
    expect(streamCalls).toHaveLength(1);
    expect(abortCount).toBe(0);

    // Simulate a transient transport EOF while the lease is still held: must reconnect with afterOffset: 10.
    await act(async () => {
      activeController?.close();
    });
    await waitFor(() => expect(streamCalls).toHaveLength(2));
    expect(streamCalls[1]?.afterOffset).toBe(10);

    // Push a duplicate offset (<= 10) followed by chunk 2 (offset 20): duplicate is ignored, chunk 2 appends cleanly.
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 10\nevent: output\ndata: ${JSON.stringify({ offset: 10, data: "Step 1... " })}\n\n` +
            `id: 20\nevent: output\ndata: ${JSON.stringify({ offset: 20, data: "Step 2 OK!" })}\n\n`,
        ),
      );
    });
    await waitFor(() => expect(termRegion.textContent).toContain("Step 2 OK!"));
    expect(termRegion.textContent?.match(/Step 1\.\.\. /g)?.length).toBe(1);

    await user.click(releaseBtn);
    await screen.findByRole("button", { name: "Take over keyboard" });
    view.unmount();
  });

  test("keeps live SSE output streaming after an uncertain release failure when server still holds the lease", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    let failFirstRelease = true;
    let streamAborted = false;
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let serverState: RunTerminalStatus = {
      active: true,
      interactive: true,
      attemptId: "ta_13",
      reason: "pty",
      canTakeover: true,
      controllerUserId: null,
      heldByMe: false,
      expiresAt: null,
    };

    const view = mountSteps(serverState, {
      onTakeover: async (body) => {
        if (body.action === "acquire") {
          serverState = {
            ...serverState,
            controllerUserId: "usr_ana",
            heldByMe: true,
            expiresAt: new Date(Date.now() + 120_000).toISOString(),
          };
          view.setStatus(serverState, body.leaseId);
          return serverState;
        }
        if (failFirstRelease) {
          failFirstRelease = false;
          throw new TypeError("Failed to fetch");
        }
        serverState = {
          ...serverState,
          controllerUserId: null,
          heldByMe: false,
          expiresAt: null,
        };
        view.setStatus(serverState, null);
        return serverState;
      },
      onStream: async (_body, signal) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            activeController = controller;
            const onAbort = () => {
              streamAborted = true;
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          },
        });
        return {
          body: stream,
          contentType: "text/event-stream",
          size: null,
          fileName: null,
          blob: async () => new Blob([]),
        };
      },
    });

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    const releaseBtn = await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(activeController).not.toBeNull());

    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 15\nevent: output\ndata: ${JSON.stringify({ offset: 15, data: "BEFORE-RELEASE " })}\n\n`,
        ),
      );
    });
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    await waitFor(() => expect(termRegion.textContent).toContain("BEFORE-RELEASE "));

    // Trigger uncertain release failure while server still holds the lease.
    await user.click(releaseBtn);
    await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Release keyboard" }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    expect(streamAborted).toBe(false);

    // Live SSE chunks MUST continue arriving and rendering after the failed release!
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 36\nevent: output\ndata: ${JSON.stringify({ offset: 36, data: "AFTER-FAILED-RELEASE!" })}\n\n`,
        ),
      );
    });
    await waitFor(() => expect(termRegion.textContent).toContain("AFTER-FAILED-RELEASE!"));

    // Confirmed retry release cleanly aborts the SSE stream.
    await user.click(screen.getByRole("button", { name: "Release keyboard" }));
    await screen.findByRole("button", { name: "Take over keyboard" });
    await waitFor(() => expect(streamAborted).toBe(true));
    view.unmount();
  });

  test("disables keyboard input immediately when running flips false while letting open SSE reader drain final chunk to EOF", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    const streamCalls: { attemptId: string; leaseId: string; afterOffset?: number }[] = [];
    const inputCalls: string[] = [];
    let streamAborted = false;
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_14",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onInput: async (body) => {
          inputCalls.push(body.data);
          return { ok: true, expiresAt: new Date(Date.now() + 120_000).toISOString() };
        },
        onStream: async (body, signal) => {
          streamCalls.push({ ...body });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller;
              const onAbort = () => {
                streamAborted = true;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(streamCalls).toHaveLength(1));
    expect(activeController).not.toBeNull();

    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    expect(termRegion.getAttribute("data-interactive")).toBe("true");

    // Tool-finished event arrives (`running: false`) BEFORE the open SSE stream delivers its final chunk & EOF.
    view.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });

    // Keyboard input & takeover controls are disabled immediately, while the open SSE reader stays alive!
    await waitFor(() => expect(termRegion.getAttribute("data-interactive")).toBeNull());
    expect(screen.queryByRole("button", { name: "Release keyboard" })).toBeNull();
    expect(streamAborted).toBe(false);

    // Attempting to paste after `running` flipped false MUST NOT dispatch sendRunTerminalInput.
    const helper = termRegion.querySelector("textarea");
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? "blocked-after-finish" : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(pasteEvent);
      await Promise.resolve();
    });
    expect(inputCalls).toEqual([]);

    // Server drains final authorized PTY chunk and closes cleanly with EOF.
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 13\nevent: output\ndata: ${JSON.stringify({ offset: 13, data: "DEPLOYED: ok\n" })}\n\n`,
        ),
      );
      activeController?.close();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Final chunk renders and remains visible after clean server EOF, with zero reconnect attempts!
    await waitFor(() => expect(termRegion.textContent).toContain("DEPLOYED: ok"));
    expect(streamCalls).toHaveLength(1);
    view.unmount();
  });

  test("does not abort draining SSE reader when an in-flight resize rejects with 409 after running flips false", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    let streamAborted = false;
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let rejectResize: (err: unknown) => void = () => {};
    let resizeStarted = false;

    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_15",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onResize: () => {
          resizeStarted = true;
          return new Promise((_resolve, reject) => {
            rejectResize = reject;
          });
        },
        onStream: async (_body, signal) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller;
              const onAbort = () => {
                streamAborted = true;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    const termRegion = await screen.findByRole("region", { name: "The command's terminal" });
    // Give the terminal container non-zero dimensions so TerminalView triggers sendResize on takeover.
    Object.defineProperty(termRegion, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(termRegion, "clientHeight", { value: 320, configurable: true });

    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(activeController).not.toBeNull());
    await waitFor(() => expect(resizeStarted).toBe(true));

    // Step finishes (`running: false`) while both resize and the SSE drain are still in flight.
    view.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });
    await waitFor(() => expect(termRegion.getAttribute("data-interactive")).toBeNull());

    // Now the in-flight resize resolves with 409: MUST NOT abort the draining SSE reader!
    await act(async () => {
      rejectResize(new ApiError({ status: 409, code: "http_409", message: "Terminal exited" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(streamAborted).toBe(false);

    // Server emits final chunk and clean EOF -> final chunk renders and stays visible!
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 13\nevent: output\ndata: ${JSON.stringify({ offset: 13, data: "DEPLOYED: ok\n" })}\n\n`,
        ),
      );
      activeController?.close();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(termRegion.textContent).toContain("DEPLOYED: ok"));
    view.unmount();
  });

  test("preserves drained liveOutput across post-EOF status polls and when clean SSE EOF arrives before running flips false", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();

    // Ordering (a): clean SSE EOF arrives BEFORE `running` flips false, triggering a status poll
    // returning `{ active: false, interactive: false, reason: "inactive", heldByMe: false }`,
    // followed by a second status poll AND THEN `running` flipping false.
    let controllerA: ReadableStreamDefaultController<Uint8Array> | null = null;
    const viewA = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_16",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onStream: async (_body, signal) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerA = controller;
              const onAbort = () => {
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(controllerA).not.toBeNull());

    // Server ends the attempt normally BEFORE `running` flips false on the client.
    viewA.setStatus(
      {
        active: false,
        interactive: false,
        attemptId: null,
        reason: "inactive",
        canTakeover: false,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      null,
    );
    await act(async () => {
      controllerA?.enqueue(
        encoder.encode(
          `id: 16\nevent: output\ndata: ${JSON.stringify({ offset: 16, data: "EOF-BEFORE-DONE\n" })}\n\n`,
        ),
      );
      controllerA?.close();
      await Promise.resolve();
      await Promise.resolve();
    });
    const regionA = await screen.findByRole("region", { name: "The command's terminal" });
    await waitFor(() => expect(regionA.textContent).toContain("EOF-BEFORE-DONE"));
    await waitFor(() => expect(regionA.getAttribute("data-interactive")).toBeNull());

    // Additional status poll returning inactive/heldByMe:false MUST NOT wipe the drained liveOutput.
    await act(async () => {
      await viewA.queryClient.refetchQueries();
    });
    expect(regionA.textContent).toContain("EOF-BEFORE-DONE");

    // Now `running` transitions true -> false: drained liveOutput MUST remain visible!
    viewA.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });
    await waitFor(() => expect(regionA.textContent).toContain("EOF-BEFORE-DONE"));
    viewA.unmount();

    // Ordering (b): `running` flips false first, clean SSE EOF completes, and a previously in-flight
    // status poll resolves AFTER clean SSE EOF with `{ active: false, interactive: false, heldByMe: false }`.
    let controllerB: ReadableStreamDefaultController<Uint8Array> | null = null;
    const viewB = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_17",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onStream: async (_body, signal) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerB = controller;
              const onAbort = () => {
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(controllerB).not.toBeNull());

    // Push final chunk and clean EOF after `running` flips false.
    viewB.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });
    await act(async () => {
      controllerB?.enqueue(
        encoder.encode(
          `id: 14\nevent: output\ndata: ${JSON.stringify({ offset: 14, data: "POST-EOF-POLL\n" })}\n\n`,
        ),
      );
      controllerB?.close();
      await Promise.resolve();
      await Promise.resolve();
    });
    const regionB = await screen.findByRole("region", { name: "The command's terminal" });
    await waitFor(() => expect(regionB.textContent).toContain("POST-EOF-POLL"));

    // Simulate a late status poll settling in query cache after clean EOF with inactive/heldByMe:false.
    viewB.setStatus(
      {
        active: false,
        interactive: false,
        attemptId: null,
        reason: "inactive",
        canTakeover: false,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      null,
    );
    await act(async () => {
      viewB.queryClient.setQueryData(["runTerminal", "workspace_birchwood", "run_live_1"], {
        data: {
          active: false,
          interactive: false,
          attemptId: null,
          reason: "inactive",
          canTakeover: false,
          controllerUserId: null,
          heldByMe: false,
          expiresAt: null,
        },
        checkedLeaseId: null,
      });
      await Promise.resolve();
    });
    expect(regionB.textContent).toContain("POST-EOF-POLL");
    viewB.unmount();
  });

  test("honors late 403 from both sendInput and sendResize after running flips false by aborting draining SSE and clearing liveOutput", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();

    // Case 1: late 403 from in-flight sendInput arriving AFTER `running` flips false.
    let streamAbortedInput = false;
    let controllerInput: ReadableStreamDefaultController<Uint8Array> | null = null;
    let rejectInput: (err: unknown) => void = () => {};
    let inputStarted = false;

    const viewInput = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_18",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onInput: () => {
          inputStarted = true;
          return new Promise((_resolve, reject) => {
            rejectInput = reject;
          });
        },
        onStream: async (_body, signal) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerInput = controller;
              const onAbort = () => {
                streamAbortedInput = true;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(controllerInput).not.toBeNull());

    const regionInput = await screen.findByRole("region", { name: "The command's terminal" });
    await act(async () => {
      controllerInput?.enqueue(
        encoder.encode(
          `id: 18\nevent: output\ndata: ${JSON.stringify({ offset: 18, data: "SECRET-BEFORE-403\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(regionInput.textContent).toContain("SECRET-BEFORE-403"));

    // Start an in-flight sendInput, then flip `running` to false BEFORE the 403 arrives.
    const helper = regionInput.querySelector("textarea");
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? "cmd" : "") },
    });
    await act(async () => {
      helper?.dispatchEvent(pasteEvent);
    });
    await waitFor(() => expect(inputStarted).toBe(true));

    viewInput.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });
    await waitFor(() => expect(regionInput.getAttribute("data-interactive")).toBeNull());
    expect(streamAbortedInput).toBe(false);

    // Late 403 arrives from sendInput: MUST abort the draining SSE stream and clear liveOutput!
    await act(async () => {
      rejectInput(new ApiError({ status: 403, code: "forbidden", message: "Demoted" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(streamAbortedInput).toBe(true));
    await waitFor(() => expect(regionInput.textContent).not.toContain("SECRET-BEFORE-403"));
    viewInput.unmount();

    // Case 2: late 403 from in-flight sendResize arriving AFTER `running` flips false.
    let streamAbortedResize = false;
    let controllerResize: ReadableStreamDefaultController<Uint8Array> | null = null;
    let rejectResize: (err: unknown) => void = () => {};
    let resizeStarted = false;

    const viewResize = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_19",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onResize: () => {
          resizeStarted = true;
          return new Promise((_resolve, reject) => {
            rejectResize = reject;
          });
        },
        onStream: async (_body, signal) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerResize = controller;
              const onAbort = () => {
                streamAbortedResize = true;
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    const regionResize = await screen.findByRole("region", { name: "The command's terminal" });
    Object.defineProperty(regionResize, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(regionResize, "clientHeight", { value: 320, configurable: true });

    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(controllerResize).not.toBeNull());
    await waitFor(() => expect(resizeStarted).toBe(true));

    await act(async () => {
      controllerResize?.enqueue(
        encoder.encode(
          `id: 18\nevent: output\ndata: ${JSON.stringify({ offset: 18, data: "RESIZE-BEFORE-403\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(regionResize.textContent).toContain("RESIZE-BEFORE-403"));

    viewResize.setStep({
      ...step,
      running: false,
      output: "[interactive output omitted after human keyboard input]",
    });
    await waitFor(() => expect(regionResize.getAttribute("data-interactive")).toBeNull());
    expect(streamAbortedResize).toBe(false);

    // Late 403 arrives from sendResize: MUST abort the draining SSE stream and clear liveOutput!
    await act(async () => {
      rejectResize(new ApiError({ status: 403, code: "forbidden", message: "Demoted" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(streamAbortedResize).toBe(true));
    await waitFor(() => expect(regionResize.textContent).not.toContain("RESIZE-BEFORE-403"));
    viewResize.unmount();
  });

  test("fails closed immediately on SSE body rejection and requires fresh checkRunTerminal confirmation before restoring control or reconnecting", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();

    // Case 1: SSE body rejects (simulating server revocation controller.error) and checkRunTerminal returns heldByMe: false.
    const streamCallsRevoked: { attemptId: string; leaseId: string; afterOffset?: number }[] = [];
    let controllerRevoked: ReadableStreamDefaultController<Uint8Array> | null = null;
    let resolvePendingCheck: ((next: RunTerminalStatus) => void) | null = null;
    let holdNextCheck = false;

    const viewRevoked = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_20",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onCheckStatus: (leaseId) => {
          if (holdNextCheck) {
            holdNextCheck = false;
            return new Promise<RunTerminalStatus>((resolve) => {
              resolvePendingCheck = resolve;
            });
          }
          return Promise.resolve({
            active: true,
            interactive: true,
            attemptId: "ta_20",
            reason: "pty",
            canTakeover: true,
            controllerUserId: leaseId ? "usr_ana" : null,
            heldByMe: Boolean(leaseId),
            expiresAt: leaseId ? new Date(Date.now() + 120_000).toISOString() : null,
          });
        },
        onStream: async (body, signal) => {
          streamCallsRevoked.push({ ...body });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerRevoked = controller;
              const onAbort = () => {
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(streamCallsRevoked).toHaveLength(1));

    const regionRevoked = await screen.findByRole("region", { name: "The command's terminal" });
    await act(async () => {
      controllerRevoked?.enqueue(
        encoder.encode(
          `id: 21\nevent: output\ndata: ${JSON.stringify({ offset: 21, data: "REVOKED-LIVE-SECRET!\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(regionRevoked.textContent).toContain("REVOKED-LIVE-SECRET!"));
    expect(regionRevoked.getAttribute("data-interactive")).toBe("true");

    // Hold the fresh checkRunTerminal() validation and error the SSE body stream (server revocation).
    holdNextCheck = true;
    await act(async () => {
      controllerRevoked?.error(new TypeError("terminal stream revoked"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // IMMEDIATELY while checkRunTerminal is still pending: keyboard MUST be disabled and liveOutput cleared!
    await waitFor(() => expect(resolvePendingCheck).not.toBeNull());
    await waitFor(() => expect(regionRevoked.getAttribute("data-interactive")).toBeNull());
    await waitFor(() => expect(regionRevoked.textContent).not.toContain("REVOKED-LIVE-SECRET!"));
    expect(streamCallsRevoked).toHaveLength(1);

    // Server check confirms lease is gone (`heldByMe: false`): control stays disabled, liveOutput empty, zero reconnect!
    viewRevoked.setStatus(
      {
        active: true,
        interactive: true,
        attemptId: "ta_20",
        reason: "pty",
        canTakeover: false,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      null,
    );
    await act(async () => {
      resolvePendingCheck?.({
        active: true,
        interactive: true,
        attemptId: "ta_20",
        reason: "pty",
        canTakeover: false,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await Bun.sleep(150);
    expect(regionRevoked.getAttribute("data-interactive")).toBeNull();
    expect(regionRevoked.textContent).not.toContain("REVOKED-LIVE-SECRET!");
    expect(streamCallsRevoked).toHaveLength(1);
    viewRevoked.unmount();

    // Case 2: Transient body error where fresh checkRunTerminal confirms `heldByMe: true` restores control and reconnects from afterOffset.
    const streamCallsTransient: { attemptId: string; leaseId: string; afterOffset?: number }[] = [];
    let controllerTransient: ReadableStreamDefaultController<Uint8Array> | null = null;
    let resolveTransientCheck: ((next: RunTerminalStatus) => void) | null = null;
    let holdTransientCheck = false;

    const viewTransient = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_21",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onCheckStatus: (leaseId) => {
          if (holdTransientCheck) {
            holdTransientCheck = false;
            return new Promise<RunTerminalStatus>((resolve) => {
              resolveTransientCheck = resolve;
            });
          }
          return Promise.resolve({
            active: true,
            interactive: true,
            attemptId: "ta_21",
            reason: "pty",
            canTakeover: true,
            controllerUserId: leaseId ? "usr_ana" : null,
            heldByMe: Boolean(leaseId),
            expiresAt: leaseId ? new Date(Date.now() + 120_000).toISOString() : null,
          });
        },
        onStream: async (body, signal) => {
          streamCallsTransient.push({ ...body });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerTransient = controller;
              const onAbort = () => {
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(streamCallsTransient).toHaveLength(1));

    const regionTransient = await screen.findByRole("region", { name: "The command's terminal" });
    await act(async () => {
      controllerTransient?.enqueue(
        encoder.encode(
          `id: 10\nevent: output\ndata: ${JSON.stringify({ offset: 10, data: "PART-ONE!\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(regionTransient.textContent).toContain("PART-ONE!"));

    holdTransientCheck = true;
    await act(async () => {
      controllerTransient?.error(new TypeError("transient network drop"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveTransientCheck).not.toBeNull());
    // Fail-closed while validation is pending.
    await waitFor(() => expect(regionTransient.getAttribute("data-interactive")).toBeNull());
    await waitFor(() => expect(regionTransient.textContent).not.toContain("PART-ONE!"));

    // Fresh server check confirms lease is still held -> control restores and SSE reconnects from offset 10.
    await act(async () => {
      resolveTransientCheck?.({
        active: true,
        interactive: true,
        attemptId: "ta_21",
        reason: "pty",
        canTakeover: true,
        controllerUserId: "usr_ana",
        heldByMe: true,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(regionTransient.getAttribute("data-interactive")).toBe("true"));
    await waitFor(() => expect(streamCallsTransient).toHaveLength(2));
    expect(streamCallsTransient[1]?.afterOffset).toBe(10);

    await act(async () => {
      controllerTransient?.enqueue(
        encoder.encode(
          `id: 20\nevent: output\ndata: ${JSON.stringify({ offset: 20, data: "PART-TWO!\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(regionTransient.textContent).toContain("PART-TWO!"));
    viewTransient.unmount();
  });

  test("fails closed on SSE recovery when status reports heldByMe true with canTakeover false", async () => {
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    const streamCalls: { attemptId: string; leaseId: string; afterOffset?: number }[] = [];
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let resolvePendingCheck: ((next: RunTerminalStatus) => void) | null = null;
    let holdNextCheck = false;
    let denyTakeoverNow = false;

    const view = mountSteps(
      {
        active: true,
        interactive: true,
        attemptId: "ta_22",
        reason: "pty",
        canTakeover: true,
        controllerUserId: null,
        heldByMe: false,
        expiresAt: null,
      },
      {
        onCheckStatus: (leaseId) => {
          if (holdNextCheck) {
            holdNextCheck = false;
            return new Promise<RunTerminalStatus>((resolve) => {
              resolvePendingCheck = resolve;
            });
          }
          return Promise.resolve({
            active: true,
            interactive: true,
            attemptId: "ta_22",
            reason: "pty",
            canTakeover: !denyTakeoverNow,
            controllerUserId: leaseId ? "usr_ana" : null,
            heldByMe: Boolean(leaseId),
            expiresAt: leaseId ? new Date(Date.now() + 120_000).toISOString() : null,
          });
        },
        onStream: async (body, signal) => {
          streamCalls.push({ ...body });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller;
              const onAbort = () => {
                try {
                  controller.close();
                } catch {
                  // Already closed.
                }
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener("abort", onAbort, { once: true });
            },
          });
          return {
            body: stream,
            contentType: "text/event-stream",
            size: null,
            fileName: null,
            blob: async () => new Blob([]),
          };
        },
      },
    );

    await user.click(screen.getByRole("button", { name: /execute_code/ }));
    await user.click(await screen.findByRole("button", { name: "Take over keyboard" }));
    await screen.findByRole("button", { name: "Release keyboard" });
    await waitFor(() => expect(streamCalls).toHaveLength(1));

    const region = await screen.findByRole("region", { name: "The command's terminal" });
    await act(async () => {
      activeController?.enqueue(
        encoder.encode(
          `id: 21\nevent: output\ndata: ${JSON.stringify({ offset: 21, data: "DENIED-AFTER-ARCHIVE\n" })}\n\n`,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(region.textContent).toContain("DENIED-AFTER-ARCHIVE"));
    expect(region.getAttribute("data-interactive")).toBe("true");

    // Transport interruption triggers fresh checkRunTerminal(), which answers heldByMe: true + canTakeover: false
    // (e.g., agent archived or caller demoted while hub still holds the lease record).
    holdNextCheck = true;
    denyTakeoverNow = true;
    await act(async () => {
      activeController?.error(new TypeError("transport interrupted"));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(resolvePendingCheck).not.toBeNull());
    await waitFor(() => expect(region.getAttribute("data-interactive")).toBeNull());
    await waitFor(() => expect(region.textContent).not.toContain("DENIED-AFTER-ARCHIVE"));

    await act(async () => {
      resolvePendingCheck?.({
        active: true,
        interactive: true,
        attemptId: "ta_22",
        reason: "pty",
        canTakeover: false,
        controllerUserId: "usr_ana",
        heldByMe: true,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await Bun.sleep(150);
    expect(region.getAttribute("data-interactive")).toBeNull();
    expect(region.textContent).not.toContain("DENIED-AFTER-ARCHIVE");
    expect(screen.queryByRole("button", { name: "Release keyboard" })).toBeNull();
    expect(streamCalls).toHaveLength(1);
    view.unmount();
  });
});
