// How an agent got to its answer: its plan, the notes it made and the tools it called, each tool with
// what it was asked and what came back, failures marked. Live, the steps come from the run's events; once
// it ended, from the steps the run saved. Everything comes in as props: a conversation and the floating
// run panel draw a run the same way.
import "../styles/terminal.css";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@vanr/client";
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { RunPlanStep, RunStep, RunTerminalStatus } from "@vanr/contract";
import { Button, Icon, Skeleton, Spinner } from "@vanr/ui";
import { ChevronRight, CircleAlert, Keyboard, LoaderCircle, Wrench } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { BrowserHistory } from "../areas/agents/BrowserHistory.tsx";
import type { LiveStep, StepTerminal } from "../areas/chat/live.ts";
import { useMessages } from "../i18n/react.tsx";

const TerminalView = lazy(() => import("../areas/chat/TerminalView.tsx"));

const PREVIEW = 4000;
const TERMINAL_POLL_MS = 3000;
const EMPTY_TERMINAL: StepTerminal = { text: "", end: 0, from: 0, cut: false };

const preview = (text: string) => (text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text);

function ToolStep({
  step,
  workspaceId,
  runId,
}: {
  step: Extract<LiveStep, { kind: "tool" }>;
  workspaceId?: string;
  runId?: string;
}) {
  const t = useMessages("chat");
  const [open, setOpen] = useState(false);
  const panel = useId();
  const state = step.running ? t("step.running") : step.isError ? t("step.failed") : t("step.done");
  const probeInteractive =
    open &&
    step.running &&
    step.terminal === null &&
    step.tool === "execute_code" &&
    workspaceId !== undefined &&
    runId !== undefined;
  const probed = useApiQuery(
    "getRunTerminal",
    { workspaceId: workspaceId ?? "", runId: runId ?? "" },
    { enabled: probeInteractive, retry: false, refetchInterval: TERMINAL_POLL_MS },
  );
  const activeTerminal = step.terminal ?? (probed.data?.interactive ? EMPTY_TERMINAL : null);
  return (
    <li className="chat-step chat-step--tool" data-error={step.isError || undefined}>
      <button
        type="button"
        className="chat-step__toggle"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        <Icon icon={step.running ? LoaderCircle : step.isError ? CircleAlert : Wrench} size="sm" />
        <span className="chat-step__tool">{step.tool}</span>
        {step.detail !== null && step.detail !== "" && (
          <span className="chat-step__detail">{step.detail}</span>
        )}
        <span className="vr-visually-hidden">{state}</span>
      </button>
      {open && (
        <div className="chat-step__out" id={panel}>
          {step.input !== null && (
            <section aria-label={t("step.input")}>
              <pre>{preview(step.input)}</pre>
            </section>
          )}
          {activeTerminal !== null && (
            <CallTerminal
              terminal={activeTerminal}
              running={step.running}
              workspaceId={workspaceId}
              runId={runId}
            />
          )}
          {step.output !== null ? (
            // With a terminal too: the result carries what the terminal doesn't (the exit code, an error).
            <section aria-label={step.isError ? t("step.error") : t("step.output")}>
              <pre>{preview(step.output)}</pre>
            </section>
          ) : (
            activeTerminal === null && (
              <p className="chat-note">{step.running ? t("step.waiting") : t("step.noOutput")}</p>
            )
          )}
        </div>
      )}
    </li>
  );
}

type LeaseHandle = { attemptId: string; leaseId: string };
type PendingAcquire = LeaseHandle & { startedAt: number };
type TerminalPollResult = { data: RunTerminalStatus; checkedLeaseId: string | null };
type LiveTerminalOutput = { attemptId: string; leaseId: string; text: string; end: number };

const PENDING_ACQUIRE_TTL_MS = 15_000;
const TERMINAL_LIVE_MAX_CHARS = 64 * 1024;
const STREAM_RECONNECT_BASE_MS = 100;
const STREAM_RECONNECT_MAX_MS = 2_000;
const STREAM_DRAIN_TIMEOUT_MS = 5_000;

const isLeaseEndedStatus = (status: number) => status === 403 || status === 409 || status === 410;

const isAuthRevokedError = (err: unknown): boolean =>
  err instanceof ApiError &&
  (err.status === 403 ||
    err.code === "unauthorized" ||
    err.code === "forbidden" ||
    (!err.retryable && err.status > 400 && err.status < 404));

const isNormalExitForAttempt = (data: RunTerminalStatus, attemptId: string | null) =>
  !data.interactive &&
  (data.reason === "exited" || data.reason === "inactive") &&
  (data.attemptId === null || (attemptId !== null && data.attemptId === attemptId));

const sleepWithAbort = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

const createLeaseId = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `lease_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

/** The command's terminal, with optional interactive keyboard takeover while the step runs. */
function CallTerminal({
  terminal,
  running = false,
  workspaceId,
  runId,
}: {
  terminal: StepTerminal;
  running?: boolean;
  workspaceId?: string;
  runId?: string;
}) {
  const t = useMessages("chat");
  const shell = useMessages("shell");
  const client = useVanrClient();
  const canQuery = running && workspaceId !== undefined && runId !== undefined;
  const [activeLease, setActiveLease] = useState<LeaseHandle | null>(null);
  const [streamLease, setStreamLease] = useState<LeaseHandle | null>(null);
  const [drainedAttemptId, setDrainedAttemptId] = useState<string | null>(null);
  const [liveOutput, setLiveOutput] = useState<LiveTerminalOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const [endedNotice, setEndedNotice] = useState(false);
  const [inputErrorNotice, setInputErrorNotice] = useState(false);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  /** Lease owned by THIS tab (distinct attemptId + leaseId prevents cross-attempt & multi-tab drift). */
  const activeLeaseRef = useRef<LeaseHandle | null>(null);
  /** SSE stream lease kept open across normal-exit drain even after interactive keyboard control ends. */
  const streamLeaseRef = useRef<LeaseHandle | null>(null);
  /** Attempt whose SSE stream finished with clean normal EOF (preserves drained liveOutput across polls). */
  const streamDrainedAttemptIdRef = useRef<string | null>(null);
  /** Last seen (workspaceId, runId) scope so switching runs clears drained liveOutput cleanly. */
  const prevScopeRef = useRef<string>(`${workspaceId ?? ""}:${runId ?? ""}`);
  /** Acquire attempt whose HTTP outcome is pending or uncertain (reconciled against polled status). */
  const pendingAcquireRef = useRef<PendingAcquire | null>(null);
  /** True while a release was initiated locally so reconciliation doesn't flash an unexpected ended notice. */
  const pendingReleaseRef = useRef(false);
  /** Monotonic generation incremented on every takeover/release/lease-loss so stale queued chunks drop. */
  const takeoverGenRef = useRef(0);
  /** Monotonic generation incremented on input delivery failure or takeover reset to abort queued paste chunks. */
  const inputQueueGenRef = useRef(0);
  /** Last seen attemptId so an attempt change clears stale input error alerts. */
  const lastAttemptIdRef = useRef<string | null>(null);
  /** Last live-only SSE offset received per (attemptId, leaseId) to avoid duplicate replay across reconnects. */
  const liveOffsetRef = useRef<{ attemptId: string; leaseId: string; offset: number }>({
    attemptId: "",
    leaseId: "",
    offset: 0,
  });
  const mountedRef = useRef(true);
  const runningRef = useRef(running);
  runningRef.current = running;
  const busyRef = useRef(false);
  const clientRef = useRef(client);
  clientRef.current = client;
  /** Serializes multi-chunk pastes so chunks > 4 KB reach the runner in strict FIFO order. */
  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  busyRef.current = busy;
  const takenOver = activeLease !== null;

  const status = useQuery<TerminalPollResult, ApiError>({
    queryKey: ["runTerminal", workspaceId ?? "", runId ?? ""],
    enabled: canQuery,
    retry: false,
    refetchInterval: TERMINAL_POLL_MS,
    queryFn: async ({ signal }) => {
      const candidateLeaseId =
        activeLeaseRef.current?.leaseId ??
        pendingAcquireRef.current?.leaseId ??
        streamLeaseRef.current?.leaseId ??
        null;
      const res = candidateLeaseId
        ? await client.call(
            "checkRunTerminal",
            { workspaceId: workspaceId ?? "", runId: runId ?? "", body: { leaseId: candidateLeaseId } },
            { signal },
          )
        : await client.call(
            "getRunTerminal",
            { workspaceId: workspaceId ?? "", runId: runId ?? "" },
            { signal },
          );
      return { data: res, checkedLeaseId: candidateLeaseId };
    },
  });

  const fallbackToReadOnly = useCallback((showNotice: boolean, clearInputError = false) => {
    const hadLease = activeLeaseRef.current !== null;
    takeoverGenRef.current += 1;
    inputQueueGenRef.current += 1;
    inputQueueRef.current = Promise.resolve();
    activeLeaseRef.current = null;
    streamLeaseRef.current = null;
    streamDrainedAttemptIdRef.current = null;
    pendingAcquireRef.current = null;
    pendingReleaseRef.current = false;
    liveOffsetRef.current = { attemptId: "", leaseId: "", offset: 0 };
    if (mountedRef.current) {
      if (hadLease && showNotice) setEndedNotice(true);
      if (clearInputError) setInputErrorNotice(false);
      setLiveOutput(null);
      setActiveLease(null);
      setStreamLease(null);
      setDrainedAttemptId(null);
      setExpiresAt(null);
    }
  }, []);

  const disableInteractiveOnly = useCallback((showNotice: boolean) => {
    const hadLease = activeLeaseRef.current !== null;
    inputQueueGenRef.current += 1;
    inputQueueRef.current = Promise.resolve();
    activeLeaseRef.current = null;
    pendingAcquireRef.current = null;
    pendingReleaseRef.current = false;
    if (mountedRef.current) {
      if (hadLease && showNotice) setEndedNotice(true);
      setActiveLease(null);
      setExpiresAt(null);
    }
  }, []);

  const finalizeCleanDrain = useCallback((attemptId: string) => {
    takeoverGenRef.current += 1;
    inputQueueGenRef.current += 1;
    inputQueueRef.current = Promise.resolve();
    activeLeaseRef.current = null;
    streamLeaseRef.current = null;
    streamDrainedAttemptIdRef.current = attemptId;
    pendingAcquireRef.current = null;
    pendingReleaseRef.current = false;
    liveOffsetRef.current = { attemptId: "", leaseId: "", offset: 0 };
    if (mountedRef.current) {
      setActiveLease(null);
      setStreamLease(null);
      setDrainedAttemptId(attemptId);
      setExpiresAt(null);
    }
  }, []);

  const reconcileStatus = useCallback(
    ({ data, checkedLeaseId }: TerminalPollResult) => {
      if (!mountedRef.current || !canQuery) return;
      if (
        data.attemptId !== null &&
        lastAttemptIdRef.current !== null &&
        data.attemptId !== lastAttemptIdRef.current
      ) {
        setInputErrorNotice(false);
        if (streamDrainedAttemptIdRef.current && data.attemptId !== streamDrainedAttemptIdRef.current) {
          streamDrainedAttemptIdRef.current = null;
          setDrainedAttemptId(null);
          setLiveOutput(null);
        }
      }
      if (data.attemptId !== null) lastAttemptIdRef.current = data.attemptId;
      if (!data.interactive) {
        const activeStream = streamLeaseRef.current;
        if (activeStream && isNormalExitForAttempt(data, activeStream.attemptId)) {
          disableInteractiveOnly(!pendingReleaseRef.current);
          return;
        }
        if (
          streamDrainedAttemptIdRef.current &&
          isNormalExitForAttempt(data, streamDrainedAttemptIdRef.current)
        ) {
          disableInteractiveOnly(false);
          return;
        }
        const showNotice = !pendingReleaseRef.current;
        fallbackToReadOnly(showNotice);
        return;
      }
      if (!data.canTakeover) {
        pendingAcquireRef.current = null;
        if (activeLeaseRef.current || streamLeaseRef.current) {
          const showNotice = !pendingReleaseRef.current;
          fallbackToReadOnly(showNotice);
        }
        return;
      }
      const pendingAcquire = pendingAcquireRef.current;
      if (!activeLeaseRef.current && pendingAcquire) {
        if (
          data.canTakeover &&
          data.heldByMe &&
          data.attemptId === pendingAcquire.attemptId &&
          checkedLeaseId === pendingAcquire.leaseId
        ) {
          const lease: LeaseHandle = {
            attemptId: pendingAcquire.attemptId,
            leaseId: pendingAcquire.leaseId,
          };
          pendingAcquireRef.current = null;
          pendingReleaseRef.current = false;
          takeoverGenRef.current += 1;
          inputQueueGenRef.current += 1;
          streamDrainedAttemptIdRef.current = null;
          activeLeaseRef.current = lease;
          streamLeaseRef.current = lease;
          setActiveLease(lease);
          setStreamLease(lease);
          setDrainedAttemptId(null);
          setExpiresAt(data.expiresAt);
          setEndedNotice(false);
          setInputErrorNotice(false);
          return;
        }
        // Keep pendingAcquireRef across negative polls while an uncertain acquire() may still be landing
        // on the server; clear only if the attempt changed or the short reconciliation window expired.
        if (
          data.attemptId !== pendingAcquire.attemptId ||
          (!busyRef.current && Date.now() - pendingAcquire.startedAt >= PENDING_ACQUIRE_TTL_MS)
        ) {
          pendingAcquireRef.current = null;
        }
        return;
      }
      const currentLease = activeLeaseRef.current;
      if (currentLease) {
        if (data.attemptId !== currentLease.attemptId) {
          const showNotice = !pendingReleaseRef.current;
          fallbackToReadOnly(showNotice);
          return;
        }
        // Ignore a stale poll that started before this tab sent its leaseId header.
        if (checkedLeaseId !== currentLease.leaseId) return;
        if (data.canTakeover && data.heldByMe) {
          pendingReleaseRef.current = false;
          setExpiresAt(data.expiresAt);
          setEndedNotice(false);
        } else if (!busyRef.current || !data.canTakeover) {
          const showNotice = !pendingReleaseRef.current;
          fallbackToReadOnly(showNotice);
        }
        return;
      }
      // Interactive control was already disabled (e.g. after 409 from resize/input), while the SSE stream
      // stayed open awaiting server confirmation. If the PTY is still interactive and we no longer hold
      // the lease (or attempt changed), stop draining immediately and clear liveOutput.
      const draining = streamLeaseRef.current;
      if (!draining) return;
      if (data.attemptId !== draining.attemptId) {
        fallbackToReadOnly(false);
        return;
      }
      if (!data.canTakeover || (checkedLeaseId === draining.leaseId && !data.heldByMe && !busyRef.current)) {
        fallbackToReadOnly(false);
      }
    },
    [canQuery, fallbackToReadOnly, disableInteractiveOnly],
  );

  // Sync with polled server state: drop back to read-only if the PTY ended or lease expired,
  // and reconcile uncertain acquire/release network errors against the server's (attemptId, leaseId).
  // Never auto-enable keyboard input in a tab that did not initiate takeover locally.
  useEffect(() => {
    const scopeKey = `${workspaceId ?? ""}:${runId ?? ""}`;
    if (!workspaceId || !runId || prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      fallbackToReadOnly(false, true);
      return;
    }
    if (!running) {
      // Tool finished: disable keyboard input and abort any queued paste chunks immediately,
      // while keeping an already-open SSE stream alive to finish normal-exit drain and preserving
      // liveOutput that already drained cleanly to EOF.
      disableInteractiveOnly(false);
      if (!streamLeaseRef.current && !streamDrainedAttemptIdRef.current) {
        fallbackToReadOnly(false, true);
      }
      return;
    }
    if (!status.data) return;
    reconcileStatus(status.data);
  }, [workspaceId, runId, running, status.data, fallbackToReadOnly, disableInteractiveOnly, reconcileStatus]);

  // Safety drain timeout: if interactive control ended while an SSE stream stayed open for normal-exit
  // drain and the server never closes it, abort and clean up after STREAM_DRAIN_TIMEOUT_MS.
  useEffect(() => {
    if (!streamLease || (running && activeLease !== null)) return;
    const timer = setTimeout(() => {
      fallbackToReadOnly(false);
    }, STREAM_DRAIN_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [running, activeLease, streamLease, fallbackToReadOnly]);

  // Re-check right when the controller lease is scheduled to expire.
  useEffect(() => {
    if (!takenOver || !expiresAt || !canQuery) return;
    const ms = Math.max(0, Date.parse(expiresAt) - Date.now());
    const timer = setTimeout(() => {
      void status.refetch();
    }, ms + 50);
    return () => clearTimeout(timer);
  }, [takenOver, expiresAt, canQuery, status]);

  // Release control cleanly on unmount only if this tab owns or initiated a lease.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      takeoverGenRef.current += 1;
      inputQueueGenRef.current += 1;
      inputQueueRef.current = Promise.resolve();
      const lease = activeLeaseRef.current ?? pendingAcquireRef.current;
      activeLeaseRef.current = null;
      streamLeaseRef.current = null;
      streamDrainedAttemptIdRef.current = null;
      pendingAcquireRef.current = null;
      pendingReleaseRef.current = false;
      if (!workspaceId || !runId || !lease || !runningRef.current) return;
      void client.api
        .takeoverRunTerminal({
          workspaceId,
          runId,
          body: { action: "release", attemptId: lease.attemptId, leaseId: lease.leaseId },
        })
        .catch(() => {});
    };
  }, [client, workspaceId, runId]);

  const acquire = useCallback(async () => {
    const attemptId = status.data?.data.attemptId ?? null;
    if (!workspaceId || !runId || !attemptId || busyRef.current) return;
    const lease: LeaseHandle =
      pendingAcquireRef.current?.attemptId === attemptId
        ? { attemptId: pendingAcquireRef.current.attemptId, leaseId: pendingAcquireRef.current.leaseId }
        : { attemptId, leaseId: createLeaseId() };
    pendingAcquireRef.current = { ...lease, startedAt: Date.now() };
    pendingReleaseRef.current = false;
    busyRef.current = true;
    setBusy(true);
    setEndedNotice(false);
    setInputErrorNotice(false);
    let uncertain = false;
    try {
      const next = await client.api.takeoverRunTerminal({
        workspaceId,
        runId,
        body: { action: "acquire", attemptId: lease.attemptId, leaseId: lease.leaseId },
      });
      // If unmounted while acquire was in-flight, release the lease immediately instead of leaking it.
      if (!mountedRef.current) {
        pendingAcquireRef.current = null;
        if (next.heldByMe && next.attemptId === lease.attemptId) {
          void client.api
            .takeoverRunTerminal({
              workspaceId,
              runId,
              body: { action: "release", attemptId: lease.attemptId, leaseId: lease.leaseId },
            })
            .catch(() => {});
        }
        return;
      }
      pendingAcquireRef.current = null;
      const active =
        next.active &&
        next.interactive &&
        next.canTakeover &&
        next.heldByMe &&
        next.attemptId === lease.attemptId;
      if (active) {
        takeoverGenRef.current += 1;
        inputQueueGenRef.current += 1;
        streamDrainedAttemptIdRef.current = null;
        activeLeaseRef.current = lease;
        streamLeaseRef.current = lease;
        setActiveLease(lease);
        setStreamLease(lease);
        setDrainedAttemptId(null);
        setExpiresAt(next.expiresAt);
      } else {
        fallbackToReadOnly(false);
      }
      void status.refetch();
    } catch (err) {
      if (!mountedRef.current) {
        pendingAcquireRef.current = null;
        void client.api
          .takeoverRunTerminal({
            workspaceId,
            runId,
            body: { action: "release", attemptId: lease.attemptId, leaseId: lease.leaseId },
          })
          .catch(() => {});
        return;
      }
      if (err instanceof ApiError && isLeaseEndedStatus(err.status)) {
        fallbackToReadOnly(true);
        void status.refetch();
      } else {
        // Uncertain network error: keep pendingAcquireRef and reconcile after busy clears.
        uncertain = true;
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        if (uncertain) {
          void status.refetch().then((refreshed) => {
            if (refreshed.data) reconcileStatus(refreshed.data);
          });
        }
      }
    }
  }, [client, workspaceId, runId, status, fallbackToReadOnly, reconcileStatus]);

  const release = useCallback(async () => {
    const lease = activeLeaseRef.current ?? pendingAcquireRef.current;
    if (!workspaceId || !runId || !lease || busyRef.current) return;
    // Immediately invalidate any queued/in-flight input chunks from this takeover session,
    // without incrementing takeoverGenRef yet so an uncertain network error does not permanently
    // kill the open SSE reader while the server still holds this tab's lease.
    inputQueueGenRef.current += 1;
    inputQueueRef.current = Promise.resolve();
    pendingReleaseRef.current = true;
    busyRef.current = true;
    setBusy(true);
    setInputErrorNotice(false);
    let uncertain = false;
    try {
      await client.api.takeoverRunTerminal({
        workspaceId,
        runId,
        body: { action: "release", attemptId: lease.attemptId, leaseId: lease.leaseId },
      });
      fallbackToReadOnly(false, true);
      if (mountedRef.current) void status.refetch();
    } catch (err) {
      if (err instanceof ApiError && isLeaseEndedStatus(err.status)) {
        fallbackToReadOnly(false, true);
        if (mountedRef.current) void status.refetch();
      } else {
        // Uncertain network error: keep Release visible and reconcile against server status once busy clears.
        uncertain = true;
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        if (uncertain) {
          void status.refetch().then((refreshed) => {
            if (refreshed.data) reconcileStatus(refreshed.data);
          });
        }
      }
    }
  }, [client, workspaceId, runId, status, fallbackToReadOnly, reconcileStatus]);

  const matchesCurrentOrDrainedLease = useCallback((lease: LeaseHandle) => {
    const active = activeLeaseRef.current;
    if (active && active.attemptId === lease.attemptId && active.leaseId === lease.leaseId) return true;
    const stream = streamLeaseRef.current;
    if (stream && stream.attemptId === lease.attemptId && stream.leaseId === lease.leaseId) return true;
    return streamDrainedAttemptIdRef.current === lease.attemptId;
  }, []);

  const sendInput = useCallback(
    (data: string) => {
      const lease = activeLeaseRef.current;
      if (!workspaceId || !runId || !lease || busyRef.current || !runningRef.current) return;
      const gen = takeoverGenRef.current;
      const queueGen = inputQueueGenRef.current;
      inputQueueRef.current = inputQueueRef.current.then(async () => {
        const cur = activeLeaseRef.current;
        if (
          !mountedRef.current ||
          !runningRef.current ||
          takeoverGenRef.current !== gen ||
          inputQueueGenRef.current !== queueGen ||
          !cur ||
          cur.attemptId !== lease.attemptId ||
          cur.leaseId !== lease.leaseId
        ) {
          return;
        }
        try {
          const res = await client.api.sendRunTerminalInput({
            workspaceId,
            runId,
            body: { attemptId: lease.attemptId, leaseId: lease.leaseId, data },
          });
          if (mountedRef.current && takeoverGenRef.current === gen && inputQueueGenRef.current === queueGen) {
            setExpiresAt(res.expiresAt);
            setInputErrorNotice(false);
          }
        } catch (err) {
          if (!mountedRef.current) return;
          // Auth revocation must fail closed immediately even if `running` already flipped false or
          // `inputQueueGenRef` incremented on step finish, aborting any draining SSE stream and
          // wiping liveOutput / drainedAttemptId for this lease.
          if (isAuthRevokedError(err) && matchesCurrentOrDrainedLease(lease)) {
            fallbackToReadOnly(true);
            void status.refetch();
            return;
          }
          if (takeoverGenRef.current !== gen || inputQueueGenRef.current !== queueGen) {
            return;
          }
          // Abort all remaining queued paste chunks so later chunks never land out of order after a failure.
          inputQueueGenRef.current += 1;
          inputQueueRef.current = Promise.resolve();
          if (err instanceof ApiError && (err.status === 409 || err.status === 410)) {
            if (!runningRef.current) return;
            if (streamLeaseRef.current?.attemptId === lease.attemptId) {
              disableInteractiveOnly(true);
            } else {
              fallbackToReadOnly(true);
            }
            void status.refetch();
          }
          setInputErrorNotice(true);
        }
      });
    },
    [
      client,
      workspaceId,
      runId,
      status,
      fallbackToReadOnly,
      disableInteractiveOnly,
      matchesCurrentOrDrainedLease,
    ],
  );

  const sendResize = useCallback(
    (cols: number, rows: number) => {
      const lease = activeLeaseRef.current;
      if (!workspaceId || !runId || !lease || busyRef.current || !runningRef.current) return;
      const gen = takeoverGenRef.current;
      void client.api
        .resizeRunTerminal({
          workspaceId,
          runId,
          body: { attemptId: lease.attemptId, leaseId: lease.leaseId, cols, rows },
        })
        .then((res) => {
          const cur = activeLeaseRef.current;
          if (
            mountedRef.current &&
            runningRef.current &&
            takeoverGenRef.current === gen &&
            cur !== null &&
            cur.attemptId === lease.attemptId &&
            cur.leaseId === lease.leaseId
          ) {
            setExpiresAt(res.expiresAt);
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          // Auth revocation must fail closed immediately even after step finish or clean drain.
          if (isAuthRevokedError(err) && matchesCurrentOrDrainedLease(lease)) {
            fallbackToReadOnly(true);
            void status.refetch();
            return;
          }
          if (takeoverGenRef.current !== gen) return;
          if (err instanceof ApiError && (err.status === 409 || err.status === 410)) {
            // In post-finish normal-exit drain mode, ignore late 409/410 from an in-flight resize
            // so the draining SSE reader keeps receiving final output until the server closes it.
            if (!runningRef.current) return;
            if (streamLeaseRef.current?.attemptId === lease.attemptId) {
              disableInteractiveOnly(true);
            } else {
              fallbackToReadOnly(true);
            }
            void status.refetch();
          }
        });
    },
    [
      client,
      workspaceId,
      runId,
      status,
      fallbackToReadOnly,
      disableInteractiveOnly,
      matchesCurrentOrDrainedLease,
    ],
  );

  const poll = status.data;
  const data = poll?.data;
  const canTakeover = data?.canTakeover === true;
  const interactiveReady = canQuery && data?.interactive === true && data.attemptId !== null;
  const streamAttemptId = streamLease?.attemptId ?? null;
  const streamLeaseId = streamLease?.leaseId ?? null;
  const ownedByThisTab =
    interactiveReady &&
    canTakeover &&
    activeLease !== null &&
    data.attemptId === activeLease.attemptId &&
    (poll?.checkedLeaseId === activeLease.leaseId ? data.heldByMe : true);
  const heldByOther = interactiveReady && data.controllerUserId !== null && !ownedByThisTab;
  const showControls = interactiveReady && (canTakeover || heldByOther);

  const refetchStatusRef = useRef(status.refetch);
  refetchStatusRef.current = status.refetch;
  const reconcileStatusRef = useRef(reconcileStatus);
  reconcileStatusRef.current = reconcileStatus;
  const fallbackToReadOnlyRef = useRef(fallbackToReadOnly);
  fallbackToReadOnlyRef.current = fallbackToReadOnly;
  const disableInteractiveOnlyRef = useRef(disableInteractiveOnly);
  disableInteractiveOnlyRef.current = disableInteractiveOnly;
  const finalizeCleanDrainRef = useRef(finalizeCleanDrain);
  finalizeCleanDrainRef.current = finalizeCleanDrain;

  // Stream ephemeral post-input PTY output exclusively while this tab holds the active lease.
  // Depends ONLY on stable primitives so parent rerenders, status polls, incoming chunks, and the
  // tool-finished transition (`running` -> `false`) never abort an in-flight server drain before EOF;
  // reconnects from the last received offset on transient EOF only while interactive control is still active.
  useEffect(() => {
    if (!streamAttemptId || !streamLeaseId || !workspaceId || !runId) return;
    const abort = new AbortController();
    const gen = takeoverGenRef.current;
    let active = true;
    let reconnectAttempt = 0;
    let attempted = false;

    const stillOwned = () => {
      const cur = streamLeaseRef.current;
      return (
        active &&
        !abort.signal.aborted &&
        mountedRef.current &&
        takeoverGenRef.current === gen &&
        cur !== null &&
        cur.attemptId === streamAttemptId &&
        cur.leaseId === streamLeaseId
      );
    };

    const canReconnect = () => runningRef.current && activeLeaseRef.current !== null;

    const consume = async () => {
      while (stillOwned() && (!attempted || canReconnect())) {
        attempted = true;
        const afterOffset =
          liveOffsetRef.current.attemptId === streamAttemptId &&
          liveOffsetRef.current.leaseId === streamLeaseId
            ? liveOffsetRef.current.offset
            : 0;
        try {
          const download = await clientRef.current.api.streamRunTerminal(
            {
              workspaceId,
              runId,
              body: { attemptId: streamAttemptId, leaseId: streamLeaseId, afterOffset },
            },
            { signal: abort.signal },
          );
          const reader = download.body.getReader();
          const decoder = new TextDecoder();
          let pending = "";
          let receivedAnyFrame = false;
          for (;;) {
            const { done, value } = await reader.read();
            if (done || !stillOwned()) break;
            pending += decoder.decode(value, { stream: true });
            const frames = pending.split(/\r?\n\r?\n/);
            pending = frames.pop() ?? "";
            for (const frame of frames) {
              const dataLines = frame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart());
              if (dataLines.length === 0) continue;
              let parsed: { offset?: number; data?: string };
              try {
                parsed = JSON.parse(dataLines.join("\n")) as { offset?: number; data?: string };
              } catch {
                continue;
              }
              if (typeof parsed.data !== "string" || typeof parsed.offset !== "number") continue;
              const nextOffset = parsed.offset;
              const chunkText = parsed.data;
              if (!stillOwned()) break;
              if (
                liveOffsetRef.current.attemptId === streamAttemptId &&
                liveOffsetRef.current.leaseId === streamLeaseId &&
                nextOffset <= liveOffsetRef.current.offset
              ) {
                continue;
              }
              receivedAnyFrame = true;
              reconnectAttempt = 0;
              liveOffsetRef.current = {
                attemptId: streamAttemptId,
                leaseId: streamLeaseId,
                offset: nextOffset,
              };
              setLiveOutput((prev) => {
                const base =
                  prev && prev.attemptId === streamAttemptId && prev.leaseId === streamLeaseId
                    ? prev.text
                    : "";
                const combined = `${base}${chunkText}`;
                const trimmed =
                  combined.length > TERMINAL_LIVE_MAX_CHARS
                    ? combined.slice(combined.length - TERMINAL_LIVE_MAX_CHARS)
                    : combined;
                return { attemptId: streamAttemptId, leaseId: streamLeaseId, text: trimmed, end: nextOffset };
              });
            }
          }
          if (!stillOwned()) break;
          if (!runningRef.current) {
            finalizeCleanDrainRef.current(streamAttemptId);
            break;
          }
          // Stream hit clean EOF while `running` is still true: confirm whether the lease is still active
          // (transient disconnect -> reconnect), ended normally (preserve drained liveOutput), or revoked/lost.
          const refreshed = await refetchStatusRef.current();
          if (!stillOwned()) break;
          const nextStatus = refreshed.data?.data;
          const stillHolding =
            nextStatus?.active === true &&
            nextStatus.interactive === true &&
            nextStatus.canTakeover === true &&
            nextStatus.attemptId === streamAttemptId &&
            refreshed.data?.checkedLeaseId === streamLeaseId &&
            nextStatus.heldByMe;
          if (!stillHolding) {
            if (nextStatus && isNormalExitForAttempt(nextStatus, streamAttemptId)) {
              finalizeCleanDrainRef.current(streamAttemptId);
            } else if (refreshed.data) {
              reconcileStatusRef.current(refreshed.data);
            } else {
              fallbackToReadOnlyRef.current(true);
            }
            break;
          }
          if (!canReconnect()) {
            fallbackToReadOnlyRef.current(false);
            break;
          }
          if (receivedAnyFrame) reconnectAttempt = 0;
        } catch (err) {
          if (!stillOwned()) break;
          // Any SSE open or body read error (including retryable network errors caused by server-side
          // controller.error() on revocation) MUST fail closed locally BEFORE any retry or re-check:
          // disable keyboard control and clear liveOutput immediately.
          const hadInteractiveControl = activeLeaseRef.current !== null;
          disableInteractiveOnlyRef.current(false);
          if (mountedRef.current) setLiveOutput(null);

          const isNonRetryable = err instanceof ApiError && !err.retryable;
          if (!runningRef.current || !hadInteractiveControl || isNonRetryable) {
            const showNotice =
              runningRef.current &&
              (hadInteractiveControl ||
                (err instanceof ApiError && (isLeaseEndedStatus(err.status) || err.status === 404)));
            fallbackToReadOnlyRef.current(showNotice);
            if (runningRef.current) void refetchStatusRef.current();
            break;
          }

          // Retryable transport/stream error while running: require fresh server checkRunTerminal()
          // confirmation of this exact (attemptId, leaseId) before restoring control or reconnecting.
          let verified: RunTerminalStatus;
          try {
            verified = await clientRef.current.call(
              "checkRunTerminal",
              { workspaceId, runId, body: { leaseId: streamLeaseId } },
              { signal: abort.signal },
            );
          } catch {
            if (stillOwned()) {
              fallbackToReadOnlyRef.current(true);
              void refetchStatusRef.current();
            }
            break;
          }
          if (!stillOwned() || !runningRef.current) {
            if (stillOwned()) fallbackToReadOnlyRef.current(false);
            break;
          }
          const verifiedActive =
            verified.active &&
            verified.interactive &&
            verified.canTakeover &&
            verified.heldByMe &&
            verified.attemptId === streamAttemptId;
          if (!verifiedActive) {
            fallbackToReadOnlyRef.current(!isNormalExitForAttempt(verified, streamAttemptId));
            void refetchStatusRef.current();
            break;
          }
          const restoredLease: LeaseHandle = { attemptId: streamAttemptId, leaseId: streamLeaseId };
          activeLeaseRef.current = restoredLease;
          if (mountedRef.current) {
            setActiveLease(restoredLease);
            setExpiresAt(verified.expiresAt);
          }
        }
        if (!canReconnect()) {
          fallbackToReadOnlyRef.current(false);
          break;
        }
        const delayMs = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * 2 ** reconnectAttempt);
        reconnectAttempt += 1;
        await sleepWithAbort(delayMs, abort.signal);
      }
    };

    void consume();
    return () => {
      active = false;
      abort.abort();
    };
  }, [workspaceId, runId, streamAttemptId, streamLeaseId]);

  const activeLiveOutput =
    liveOutput !== null &&
    (streamLease !== null
      ? liveOutput.attemptId === streamLease.attemptId && liveOutput.leaseId === streamLease.leaseId
      : drainedAttemptId !== null && liveOutput.attemptId === drainedAttemptId)
      ? liveOutput
      : null;

  return (
    <div className="chat-terminal-box">
      {(terminal.from > 0 || terminal.cut) && (
        <p className="chat-note">{terminal.cut ? t("step.terminalCut") : t("step.terminalLate")}</p>
      )}
      {showControls && (
        <div className="terminal-takeover__bar">
          {takenOver && canTakeover ? (
            <>
              <span className="terminal-takeover__status" role="status">
                {shell("terminal.active")}
              </span>
              <Button
                variant="secondary"
                size="sm"
                icon={<Icon icon={Keyboard} size="sm" />}
                disabled={busy}
                onClick={() => void release()}
              >
                {shell("terminal.release")}
              </Button>
            </>
          ) : heldByOther ? (
            <p className="terminal-takeover__note">{shell("terminal.busy")}</p>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon icon={Keyboard} size="sm" />}
              disabled={busy}
              onClick={() => void acquire()}
            >
              {shell("terminal.takeover")}
            </Button>
          )}
        </div>
      )}
      {endedNotice && !takenOver && (
        <p className="terminal-takeover__note" role="status">
          {shell("terminal.ended")}
        </p>
      )}
      {inputErrorNotice && (
        <p className="terminal-takeover__note chat-note--danger" role="alert">
          {shell("terminal.inputFailed")}
        </p>
      )}
      <Suspense fallback={<Spinner label={t("step.terminalLoading")} />}>
        <TerminalView
          terminal={terminal}
          label={t("step.terminal")}
          interactive={takenOver && interactiveReady && canTakeover}
          liveOutput={activeLiveOutput}
          onInput={sendInput}
          onResize={sendResize}
          onEscape={() => void release()}
        />
      </Suspense>
    </div>
  );
}

/** The agent's short plan: each step with where it stands, the current one marked. */
export function RunPlan({ steps, label }: { steps: readonly RunPlanStep[]; label: string }) {
  const t = useMessages("chat");
  if (steps.length === 0) return null;
  return (
    <ol className="chat-plan" aria-label={label}>
      {steps.map((step, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: a plan is replaced whole; its steps have no id.
          key={index}
          className="chat-plan__step"
          data-status={step.status}
          aria-current={step.status === "in_progress" ? "step" : undefined}
        >
          <span className="vr-visually-hidden">{t(`plan.${step.status}`)}</span>
          {step.text}
        </li>
      ))}
    </ol>
  );
}

/** The steps of a run, live or saved (`stepsOf`). */
export function RunStepsView({
  steps,
  label,
  workspaceId,
  runId,
}: {
  steps: readonly LiveStep[];
  label: string;
  workspaceId?: string;
  runId?: string;
}) {
  if (steps.length === 0) return null;
  return (
    <ol className="chat-steps" aria-label={label}>
      {steps.map((step) =>
        step.kind === "note" ? (
          <li key={step.key} className="chat-step chat-step--note">
            {step.text}
          </li>
        ) : (
          <ToolStep key={step.key} step={step} workspaceId={workspaceId} runId={runId} />
        ),
      )}
    </ol>
  );
}

/** The saved steps of a run in the shape the live ones have. */
export function stepsOf(saved: readonly RunStep[]): LiveStep[] {
  const out: LiveStep[] = [];
  for (const step of saved) {
    const { data } = step;
    if (step.kind === "tool_call") {
      if (data.commentary !== undefined && data.commentary !== "")
        out.push({ kind: "note", key: `note-${step.seq}`, text: data.commentary });
      out.push({
        kind: "tool",
        key: data.toolUseId ?? `tool-${step.seq}`,
        tool: data.name ?? "",
        detail: null,
        input: data.input === undefined ? null : JSON.stringify(data.input, null, 2),
        output: null,
        isError: false,
        running: false,
        terminal: null,
      });
    } else if (step.kind === "tool_result") {
      const index = out.findIndex((entry) => entry.kind === "tool" && entry.key === data.toolUseId);
      const call = out[index];
      if (call?.kind === "tool")
        out[index] = {
          ...call,
          output: data.content ?? "",
          isError: data.isError === true,
          terminal:
            data.terminal === undefined
              ? null
              : { text: data.terminal, end: data.terminal.length, from: 0, cut: data.terminalCut === true },
        };
    }
  }
  return out;
}

/** What an ended run did, read from the server, with its browser history when it browsed. */
export function SavedRunSteps({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const run = useApiQuery("getRun", { workspaceId, runId });
  if (run.isPending)
    return (
      <div aria-busy="true">
        <span className="vr-visually-hidden" role="status">
          {common("state.loading")}
        </span>
        <Skeleton />
      </div>
    );
  if (run.isError)
    return (
      <p className="chat-note chat-note--danger" role="alert">
        {t("steps.failed")}{" "}
        <button type="button" className="app-link-button" onClick={() => void run.refetch()}>
          {common("action.retry")}
        </button>
      </p>
    );
  const steps = stepsOf(run.data.steps);
  if (steps.length === 0) return <p className="chat-note">{t("steps.none")}</p>;
  const browsed = run.data.steps.some((step) => step.data.name?.startsWith("browser_"));
  return (
    <>
      <RunStepsView steps={steps} label={t("steps.label")} />
      {browsed && run.data.run.agentId !== null && (
        <BrowserHistory workspaceId={workspaceId} agentId={run.data.run.agentId} runId={runId} />
      )}
    </>
  );
}
