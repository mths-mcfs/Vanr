// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Server Code Mode:
// - Serialized host `onCall` dispatch strictly FIFO so `RiskTracker` updates apply before admitting the next call.
// - Added per-session `AbortController` and `settleInFlight()` to cancel queued calls and await in-flight settlement on every exit.
// - Added bounded `describe` frame handling for on-demand single-tool schema lookup.
// - Counted every call attempt against `maxCalls` before enqueueing.

import {
  type CallReply,
  type ChildMessage,
  childMessageSchema,
  errorMessage,
  type LogLevel,
  maxWireLogBytes,
  OOM_EXIT_CODE,
  type ParentMessage,
  type SandboxLimits,
  type SandboxOutcome,
} from "./protocol";

/** What a `ChildSession` needs from the outside world. */
export interface SessionHooks {
  /** Forwards a binding call to the FIFO host dispatcher. Untrusted `tool` and `args`. */
  onCall(tool: string, args: unknown, signal: AbortSignal): Promise<CallReply>;
  /** Handles an on-demand `describeTool(name)` lookup (pure in-memory metadata). */
  onDescribe?(tool: string): CallReply;
  onLog(level: LogLevel, text: string): void;
  /** Writes one message to the child. */
  send(message: ParentMessage): void;
  /** Kills the child (SIGKILL). Called at most once, when the session ends. */
  kill(): void;
}

export interface SessionOptions {
  readonly limits: SandboxLimits;
  /** Longest line accepted from the child, in bytes. A longer line kills the child. */
  readonly maxFrameBytes: number;
  /** Most bytes accepted from the child's stdout over the whole run; past it the run ends with outcome `oom`. */
  readonly maxTotalBytes: number;
  /** `performance.now()` time past which no frame is handled; the run ends with outcome `timeout`. */
  readonly deadline: number;
  readonly timeoutMs: number;
  readonly hooks: SessionHooks;
}

/** Bytes of log output tolerated above `maxLogBytes` (the child's own "truncated" note). */
const LOG_SLACK_BYTES = 1_024;
const STDERR_TAIL_CHARS = 2_000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Builds a `killed` outcome. */
export function killedOutcome(message: string): SandboxOutcome {
  return { ok: false, kind: "killed", error: { name: "Killed", message } };
}

interface QueuedCall {
  readonly id: number;
  readonly tool: string;
  readonly args: unknown;
}

/**
 * Parent side of one sandbox run. It reads the child's stdout as
 * newline-delimited JSON and treats every message as hostile: an oversize
 * line, invalid JSON, an unknown message type, an unexpected call id, more
 * calls than the cap or invalid argument JSON kills the child with outcome
 * `killed`.
 *
 * Valid `call` frames are executed strictly FIFO (one at a time) through
 * `onCall` so host-side state such as `RiskTracker` updates before the next
 * binding is admitted. On session end (`finish`), all queued calls are dropped
 * immediately, the in-flight call's `AbortSignal` is aborted, and callers can
 * await `settleInFlight()` to wait for the in-flight call to settle.
 */
export class ChildSession {
  readonly outcome: Promise<SandboxOutcome>;
  readonly #limits: SandboxLimits;
  readonly #maxFrameBytes: number;
  readonly #maxTotalBytes: number;
  readonly #deadline: number;
  readonly #timeoutMs: number;
  readonly #hooks: SessionHooks;
  readonly #schema: ReturnType<typeof childMessageSchema>;
  readonly #callController = new AbortController();
  #resolve!: (outcome: SandboxOutcome) => void;
  #finished = false;
  #chunks: Buffer[] = [];
  #chunkBytes = 0;
  #totalBytes = 0;
  #nextCallId = 1;
  #callAttempts = 0;
  #nextDescribeId = 1;
  #describeAttempts = 0;
  #logBytes = 0;
  #stderr = "";
  #callQueue: QueuedCall[] = [];
  #drainingCalls = false;
  #inFlightCall: Promise<void> | null = null;

  constructor(options: SessionOptions) {
    this.#limits = options.limits;
    this.#maxFrameBytes = options.maxFrameBytes;
    this.#maxTotalBytes = options.maxTotalBytes;
    this.#deadline = options.deadline;
    this.#timeoutMs = options.timeoutMs;
    this.#hooks = options.hooks;
    this.#schema = childMessageSchema(options.limits);
    this.outcome = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  get finished(): boolean {
    return this.#finished;
  }

  /** Number of binding call attempts seen from the child. */
  get callCount(): number {
    return this.#callAttempts;
  }

  /** Feeds raw bytes from the child's stdout. */
  feed(chunk: Buffer): void {
    if (this.#finished) return;
    const remaining = this.#maxTotalBytes - this.#totalBytes;
    const overflow = chunk.length > remaining;
    let rest = chunk.subarray(0, remaining);
    this.#totalBytes += rest.length;
    while (!this.#finished && rest.length > 0) {
      const nl = rest.indexOf(0x0a);
      if (nl === -1) {
        this.#chunkBytes += rest.length;
        if (this.#chunkBytes > this.#maxFrameBytes) {
          this.kill(`sandbox sent a message larger than ${this.#maxFrameBytes} bytes`);
          return;
        }
        if (!overflow) this.#chunks.push(rest);
        break;
      }
      const head = rest.subarray(0, nl);
      if (this.#chunkBytes + head.length > this.#maxFrameBytes) {
        this.kill(`sandbox sent a message larger than ${this.#maxFrameBytes} bytes`);
        return;
      }
      const line = this.#chunks.length === 0 ? head : Buffer.concat([...this.#chunks, head]);
      this.#chunks = [];
      this.#chunkBytes = 0;
      rest = rest.subarray(nl + 1);
      let text: string;
      try {
        text = utf8.decode(line);
      } catch {
        this.kill("sandbox sent a message that is not UTF-8");
        return;
      }
      this.handleLine(text);
    }
    if (overflow && !this.#finished) {
      this.finish({
        ok: false,
        kind: "oom",
        error: {
          name: "OutputLimit",
          message: `the script sent more than ${this.#maxTotalBytes} bytes of child output`,
        },
      });
    }
  }

  /** Handles one complete line from the child. */
  handleLine(line: string): void {
    if (this.#finished) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.kill("sandbox sent a message that is not JSON");
      return;
    }
    const parsed = this.#schema.safeParse(raw);
    if (!parsed.success) {
      this.kill(`sandbox sent an invalid message: ${parsed.error.issues[0]?.message ?? "unknown issue"}`);
      return;
    }
    // Checked per frame: one stdout chunk can carry many frames that arrive after the deadline.
    if (this.expired()) return;
    this.#handle(parsed.data);
  }

  /** Keeps the tail of the child's stderr for the `killed` message of an unexpected exit. */
  stderr(chunk: Buffer): void {
    this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  }

  /** The child exited. Before an outcome, that is a crash, unless the child reports that its engine ran out of memory. */
  exited(code: number | null, signal: string | null): void {
    if (this.#finished) return;
    if (code === OOM_EXIT_CODE && signal === null) {
      if (this.expired()) return;
      this.finish({
        ok: false,
        kind: "oom",
        error: {
          name: "InternalError",
          message: "out of memory: the script needed more memory than memoryBytes allows",
        },
      });
      return;
    }
    const how = signal !== null ? `signal ${signal}` : `code ${String(code)}`;
    const tail = this.#stderr.trim();
    this.kill(`sandbox process exited unexpectedly (${how})${tail ? `: ${tail}` : ""}`);
  }

  /** Ends the session with `outcome`, drops queued calls, aborts in-flight work, and kills the child. Idempotent. */
  finish(outcome: SandboxOutcome): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#chunks = [];
    this.#callQueue = [];
    this.#callController.abort(new Error("sandbox session ended"));
    try {
      this.#hooks.kill();
    } finally {
      this.#resolve(outcome);
    }
  }

  /** Waits for any currently executing host `onCall` binding to settle. */
  async settleInFlight(): Promise<void> {
    while (this.#inFlightCall) {
      const pending = this.#inFlightCall;
      await pending.catch(() => undefined);
    }
  }

  kill(reason: string): void {
    this.finish(killedOutcome(reason));
  }

  timeOut(): void {
    this.finish({
      ok: false,
      kind: "timeout",
      error: { name: "Timeout", message: `the script did not finish within ${this.#timeoutMs} ms` },
    });
  }

  /** Times the run out once the deadline has passed. Checked right before anything is forwarded, written or settled. */
  expired(): boolean {
    if (performance.now() < this.#deadline) return false;
    this.timeOut();
    return true;
  }

  #handle(message: ChildMessage): void {
    switch (message.type) {
      case "call":
        this.#call(message.id, message.tool, message.args);
        break;
      case "describe":
        this.#describe(message.id, message.tool);
        break;
      case "log":
        this.#log(message.level, message.text);
        break;
      case "done":
        this.#done(message.outcome);
        break;
    }
  }

  #call(id: number, tool: string, argsJson: string): void {
    // Count every attempt BEFORE enqueueing or parsing, including invalid/refused calls.
    this.#callAttempts++;
    if (id !== this.#nextCallId) {
      this.kill(`sandbox sent call id ${id}, expected ${this.#nextCallId}`);
      return;
    }
    if (this.#callAttempts > this.#limits.maxCalls || id > this.#limits.maxCalls) {
      this.kill(`sandbox exceeded the limit of ${this.#limits.maxCalls} binding calls`);
      return;
    }
    let args: unknown;
    try {
      args = JSON.parse(argsJson);
    } catch {
      this.kill("sandbox sent call arguments that are not JSON");
      return;
    }
    if (this.expired()) return;
    this.#nextCallId++;
    this.#callQueue.push({ id, tool, args });
    void this.#drainCalls();
  }

  async #drainCalls(): Promise<void> {
    if (this.#drainingCalls) return;
    this.#drainingCalls = true;
    try {
      while (!this.#finished && this.#callQueue.length > 0) {
        if (this.expired()) break;
        const next = this.#callQueue.shift();
        if (!next) break;
        let reply: CallReply;
        const work = Promise.resolve()
          .then(() => this.#hooks.onCall(next.tool, next.args, this.#callController.signal))
          .catch(
            (err: unknown): CallReply => ({
              ok: false,
              error: { name: "ToolError", code: "tool-error", message: errorMessage(err) },
            }),
          );
        const tracked = work.then((r) => {
          reply = r;
        });
        this.#inFlightCall = tracked;
        await tracked;
        if (this.#inFlightCall === tracked) this.#inFlightCall = null;
        if (this.#finished || this.expired()) break;
        try {
          // biome-ignore lint/style/noNonNullAssertion: assigned in `tracked` above before await resolves
          this.#hooks.send({ type: "reply", id: next.id, reply: reply! });
        } catch (err) {
          this.kill(`could not send a reply to the sandbox: ${errorMessage(err)}`);
          break;
        }
      }
    } finally {
      this.#drainingCalls = false;
    }
  }

  #describe(id: number, tool: string): void {
    this.#describeAttempts++;
    if (id !== this.#nextDescribeId) {
      this.kill(`sandbox sent describe id ${id}, expected ${this.#nextDescribeId}`);
      return;
    }
    if (this.#describeAttempts > this.#limits.maxDescribeCalls) {
      this.kill(`sandbox exceeded the limit of ${this.#limits.maxDescribeCalls} describeTool lookups`);
      return;
    }
    if (this.expired()) return;
    this.#nextDescribeId++;
    let reply: CallReply;
    try {
      reply = this.#hooks.onDescribe
        ? this.#hooks.onDescribe(tool)
        : {
            ok: false,
            error: { name: "ToolError", code: "unknown-tool", message: `Unknown tool: ${tool}` },
          };
    } catch (err) {
      reply = { ok: false, error: { name: "ToolError", code: "tool-error", message: errorMessage(err) } };
    }
    if (this.#finished || this.expired()) return;
    try {
      this.#hooks.send({ type: "describe_reply", id, reply });
    } catch (err) {
      this.kill(`could not send a describe reply to the sandbox: ${errorMessage(err)}`);
    }
  }

  #log(level: LogLevel, text: string): void {
    const bytes = Buffer.byteLength(text, "utf8") + 1;
    const wireLimit = maxWireLogBytes(this.#limits.maxLogBytes);
    if (this.#logBytes + bytes > wireLimit + LOG_SLACK_BYTES) {
      this.kill(`sandbox sent more than ${wireLimit} bytes of console output`);
      return;
    }
    this.#logBytes += bytes;
    if (this.expired()) return;
    this.#hooks.onLog(level, text);
  }

  #done(outcome: Extract<ChildMessage, { type: "done" }>["outcome"]): void {
    if (!outcome.ok) {
      const { name, message, stack } = outcome.error;
      this.finish({
        ok: false,
        kind: outcome.kind,
        error: stack === undefined ? { name, message } : { name, message, stack },
      });
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(outcome.value);
    } catch {
      this.kill("sandbox sent a return value that is not JSON");
      return;
    }
    if (this.expired()) return;
    this.finish({ ok: true, value });
  }
}
