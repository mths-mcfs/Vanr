// Browser entrypoint for the bundled local `views://setup/index.html` first-run setup and
// explicit embedded-runner pairing UI. Communicates exclusively over Electrobun RPC.
import { Electroview } from "electrobun/view";
import type { SetupActionResult, SetupViewState } from "../../setup-rpc.ts";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing setup element #${id}`);
  return el as T;
}

const connectForm = byId<HTMLFormElement>("connect-form");
const serverUrlInput = byId<HTMLInputElement>("server-url");
const workspaceIdInput = byId<HTMLInputElement>("workspace-id");
const saveConnectBtn = byId<HTMLButtonElement>("save-connect-btn");
const openWorkspaceBtn = byId<HTMLButtonElement>("open-workspace-btn");
const connectError = byId<HTMLParagraphElement>("connect-error");
const connectOk = byId<HTMLParagraphElement>("connect-ok");

const runnerStatusEl = byId<HTMLDivElement>("runner-status");
const runnerNameInput = byId<HTMLInputElement>("runner-name");
const runnerWorkDirInput = byId<HTMLInputElement>("runner-workdir");
const pairBtn = byId<HTMLButtonElement>("pair-btn");
const startRunnerBtn = byId<HTMLButtonElement>("start-runner-btn");
const pauseRunnerBtn = byId<HTMLButtonElement>("pause-runner-btn");
const resumeRunnerBtn = byId<HTMLButtonElement>("resume-runner-btn");
const stopRunnerBtn = byId<HTMLButtonElement>("stop-runner-btn");
const pairPromptBox = byId<HTMLDivElement>("pair-prompt");
const pairCodeEl = byId<HTMLDivElement>("pair-code");
const pairUrlEl = byId<HTMLDivElement>("pair-url");
const openVerifyBtn = byId<HTMLButtonElement>("open-verify-btn");
const runnerError = byId<HTMLParagraphElement>("runner-error");

let initializedInputs = false;
let pairingPollTimer: ReturnType<typeof setInterval> | null = null;

function stopPairingPoll(): void {
  if (pairingPollTimer !== null) {
    clearInterval(pairingPollTimer);
    pairingPollTimer = null;
  }
}

function ensurePairingPoll(): void {
  if (pairingPollTimer !== null) return;
  pairingPollTimer = setInterval(() => {
    void callHost<SetupViewState>("getState")
      .then((state) => renderState(state))
      .catch(() => {
        // Ignore transient poll errors while waiting for pushed state updates.
      });
  }, 1_000);
}

function showMessage(el: HTMLElement, text: string | null): void {
  if (!text) {
    el.textContent = "";
    el.hidden = true;
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

function renderState(state: SetupViewState): void {
  if (!initializedInputs) {
    initializedInputs = true;
    if (state.serverUrl) serverUrlInput.value = state.serverUrl;
    if (state.workspaceId) workspaceIdInput.value = state.workspaceId;
  }

  openWorkspaceBtn.hidden = !state.serverUrl;

  const runner = state.runner;
  const pausedSuffix = runner.paused ? " (paused)" : "";
  const identity = runner.runnerName ? ` (${runner.runnerName})` : "";
  const pairingSuffix =
    state.pairingInProgress || runner.state === "pairing"
      ? " - awaiting approval"
      : state.pairingStatus === "paired"
        ? " - paired"
        : "";
  runnerStatusEl.textContent = `Status: ${runner.state}${pausedSuffix}${identity}${pairingSuffix}`;

  const isRunning = runner.state === "running";
  const isActive = isRunning || runner.state === "starting" || runner.state === "restarting";
  const isPairing = state.pairingInProgress || runner.state === "pairing";
  pairBtn.disabled = isPairing;
  startRunnerBtn.hidden = !runner.paired || isActive || isPairing || runner.state === "stopping";
  stopRunnerBtn.hidden = !isActive;
  pauseRunnerBtn.hidden = !isRunning || runner.paused;
  resumeRunnerBtn.hidden = !isRunning || !runner.paused;

  if (isPairing) {
    ensurePairingPoll();
  } else {
    stopPairingPoll();
  }

  if (state.pairingPrompt && (state.pairingPrompt.userCode || state.pairingPrompt.verificationUrl)) {
    pairPromptBox.hidden = false;
    pairCodeEl.textContent = state.pairingPrompt.userCode ?? "";
    pairUrlEl.textContent = state.pairingPrompt.verificationUrl ?? "";
    openVerifyBtn.hidden = !state.pairingPrompt.verificationUrl;
  } else {
    pairPromptBox.hidden = true;
  }

  showMessage(runnerError, state.pairingError ?? runner.lastError);
}

const rpc = Electroview.defineRPC({
  handlers: {
    requests: {},
    messages: {
      stateChanged: (payload) => {
        if (payload && typeof payload === "object") {
          renderState(payload as SetupViewState);
        }
      },
    },
  },
});

const electroview = new Electroview({ rpc });

async function callHost<T>(method: string, params?: unknown): Promise<T> {
  const fn = electroview.rpc?.request?.[method];
  if (typeof fn !== "function") {
    throw new Error(`Host RPC method unavailable: ${method}`);
  }
  return (await fn(params)) as T;
}

connectForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  saveConnectBtn.disabled = true;
  showMessage(connectError, null);
  showMessage(connectOk, null);
  try {
    const workspaceVal = workspaceIdInput.value.trim();
    const res = await callHost<SetupActionResult>("saveConnection", {
      serverUrl: serverUrlInput.value.trim(),
      workspaceId: workspaceVal ? workspaceVal : null,
    });
    renderState(res.state);
    if (!res.ok) {
      showMessage(connectError, res.error ?? "Could not save server configuration.");
    } else {
      showMessage(connectOk, "Saved server configuration.");
    }
  } catch (err) {
    showMessage(connectError, err instanceof Error ? err.message : String(err));
  } finally {
    saveConnectBtn.disabled = false;
  }
});

openWorkspaceBtn.addEventListener("click", async () => {
  showMessage(connectError, null);
  const res = await callHost<{ ok: boolean; error?: string }>("openWorkspace");
  if (!res.ok) showMessage(connectError, res.error ?? "Configure a server URL first.");
});

pairBtn.addEventListener("click", async () => {
  showMessage(runnerError, null);
  pairBtn.disabled = true;
  try {
    // Returns immediately with `{ ok: true, started: true, state }` while pairing runs in the main
    // process, avoiding Electrobun's 1-second default RPC deadline during the approval flow.
    const res = await callHost<SetupActionResult>("startPairing", {
      serverUrl: serverUrlInput.value.trim() || undefined,
      name: runnerNameInput.value.trim() || undefined,
      workDir: runnerWorkDirInput.value.trim() || undefined,
    });
    renderState(res.state);
    if (!res.ok) {
      showMessage(runnerError, res.error ?? "Could not start pairing.");
      pairBtn.disabled = false;
    }
  } catch (err) {
    showMessage(runnerError, err instanceof Error ? err.message : String(err));
    pairBtn.disabled = false;
  }
});

openVerifyBtn.addEventListener("click", async () => {
  const res = await callHost<{ ok: boolean; error?: string }>("openVerificationUrl");
  if (!res.ok) showMessage(runnerError, res.error ?? "Could not open verification link.");
});

for (const [btn, method] of [
  [startRunnerBtn, "startRunner"],
  [stopRunnerBtn, "stopRunner"],
  [pauseRunnerBtn, "pauseRunner"],
  [resumeRunnerBtn, "resumeRunner"],
] as const) {
  btn.addEventListener("click", async () => {
    showMessage(runnerError, null);
    const res = await callHost<SetupActionResult>(method);
    renderState(res.state);
    if (!res.ok) showMessage(runnerError, res.error ?? `Failed to run ${method}.`);
  });
}

void callHost<SetupViewState>("getState")
  .then((state) => renderState(state))
  .catch((err) => {
    showMessage(connectError, err instanceof Error ? err.message : String(err));
  });
