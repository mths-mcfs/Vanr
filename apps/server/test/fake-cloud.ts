// A fake cloud machine for the tests: each machine is a temporary folder and the commands really run in a shell,
// with the machine's folder in place of /home/user. It pauses when idle by the test's clock, as E2B does, and logs
// what the server asked, to check the session and the network. The screen keeps the mouse, what was typed and the
// keys, and the shot is a real PNG of the screen's size.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { SCREEN } from "@vanr/engine/models/computer";
import type { ExecResult, NetworkPolicyFrame, OpArgs } from "@vanr/engine/runner-protocol";
import {
  CLOUD_HOME,
  type CloudCallOpts,
  type CloudOp,
  type CloudResults,
  type ComputerProvider,
  cloudPath,
  readResult,
  type ScreenAction,
  ScreenActionError,
  type ScreenResult,
} from "../src/runners/cloud-provider";

/** A PNG of one color, `width`×`height` (header, compressed rows, end). */
export function solidPng(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3, 0x33);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

let shot: string | null = null;
const screenshotData = () => {
  shot ??= Buffer.from(solidPng(SCREEN.width, SCREEN.height)).toString("base64");
  return shot;
};

/** What the fake screen saw: the mouse's position, clicks, typed text and keys. */
export interface FakeScreen {
  cursor: [number, number];
  clicks: string[];
  typed: string;
  keys: string[];
}

interface Vm {
  dir: string;
  screen: FakeScreen;
  state: "running" | "paused" | "gone";
  pauseAt: number;
  network: NetworkPolicyFrame;
  metadata: Record<string, string>;
}

export class FakeCloud implements ComputerProvider {
  readonly name = "fake";
  /** Tests turn it off to see a provider without a screen. */
  hasScreen = true;
  /** Keys that fail on the fake xdotool (for the test of the batch that stops at the first failure). */
  readonly badKeys = new Set<string>();
  /** Calls the provider refuses for now (a provider outage). */
  readonly refusing = new Set<"pause" | "kill" | "network">();
  /** While set, creating a machine waits for it (a slow start, to race a stop against). */
  creating: Promise<void> | null = null;
  /** How many creates are waiting on `creating`. */
  waitingToCreate = 0;
  readonly vms = new Map<string, Vm>();
  readonly log: string[] = [];
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** E2B pauses on its own when the time runs out. */
  private tick(vm: Vm) {
    if (vm.state === "running" && this.now() >= vm.pauseAt) vm.state = "paused";
  }

  private vm(id: string): Vm {
    const vm = this.vms.get(id);
    if (!vm || vm.state === "gone")
      throw Object.assign(new Error(`sandbox ${id} not found`), { name: "NotFoundError" });
    this.tick(vm);
    return vm;
  }

  /** The machine's state now, with the idle pause applied. */
  stateOf(id: string) {
    const vm = this.vms.get(id);
    if (vm) this.tick(vm);
    return vm?.state;
  }

  /** The machine's path on the test's disk. */
  local(id: string, path: string) {
    return join(this.vm(id).dir, cloudPath(path).slice(CLOUD_HOME.length));
  }

  async create(input: { idleMs: number; network: NetworkPolicyFrame; metadata: Record<string, string> }) {
    if (this.creating) {
      this.waitingToCreate++;
      await this.creating;
      this.waitingToCreate--;
    }
    const id = `sbx_${++this.seq}`;
    this.vms.set(id, {
      dir: mkdtempSync(join(tmpdir(), "fake-cloud-")),
      screen: { cursor: [0, 0], clicks: [], typed: "", keys: [] },
      state: "running",
      pauseAt: this.now() + input.idleMs,
      network: input.network,
      metadata: input.metadata,
    });
    this.log.push(`create ${id}`);
    return id;
  }

  async resume(id: string, idleMs: number) {
    const vm = this.vms.get(id);
    if (!vm || vm.state === "gone") return false;
    vm.state = "running";
    vm.pauseAt = this.now() + idleMs;
    this.log.push(`resume ${id}`);
    return true;
  }

  async keepAlive(id: string, idleMs: number) {
    const vm = this.vm(id);
    if (vm.state !== "running") throw new Error(`sandbox ${id} is paused`);
    vm.pauseAt = this.now() + idleMs;
  }

  async setNetwork(id: string, network: NetworkPolicyFrame) {
    if (this.refusing.has("network")) throw new Error("provider unavailable");
    this.vm(id).network = network;
  }

  async pause(id: string) {
    if (this.refusing.has("pause")) throw new Error("provider unavailable");
    this.vm(id).state = "paused";
    this.log.push(`pause ${id}`);
  }

  async kill(id: string) {
    if (this.refusing.has("kill")) throw new Error("provider unavailable");
    this.vm(id).state = "gone";
    this.log.push(`kill ${id}`);
  }

  /** E2B losing the machine (it expired for good): the server has to create another. */
  lose(id: string) {
    const vm = this.vms.get(id);
    if (vm) vm.state = "gone";
  }

  screenOf(id: string): FakeScreen {
    return this.vm(id).screen;
  }

  async screen(id: string, a: ScreenAction): Promise<ScreenResult> {
    const vm = this.vm(id);
    if (vm.state !== "running") throw new Error(`sandbox ${id} is paused`);
    this.log.push(`screen ${a.action} ${id}`);
    const sc = vm.screen;
    if (a.coordinate && a.action !== "left_click_drag") sc.cursor = a.coordinate;
    switch (a.action) {
      case "screenshot":
        return {
          text: `Screenshot ${SCREEN.width}x${SCREEN.height}`,
          image: { mediaType: "image/png", data: screenshotData(), ...SCREEN },
        };
      case "cursor_position":
        return { text: `[${sc.cursor[0]}, ${sc.cursor[1]}]` };
      case "type":
        sc.typed += a.text ?? "";
        return { text: "OK" };
      case "key":
        if (this.badKeys.has(a.text ?? "")) throw new ScreenActionError(`key failed: no such key ${a.text}`);
        sc.keys.push(a.text ?? "");
        return { text: "OK" };
      case "left_click_drag":
        sc.clicks.push(`drag ${a.start_coordinate?.join(",")} -> ${a.coordinate?.join(",")}`);
        if (a.coordinate) sc.cursor = a.coordinate;
        return { text: "OK" };
      default:
        if (a.action.endsWith("_click")) sc.clicks.push(`${a.action} ${sc.cursor.join(",")}`);
        return { text: "OK" };
    }
  }

  async call<O extends CloudOp>(
    id: string,
    op: O,
    args: OpArgs<O>,
    opts: CloudCallOpts,
  ): Promise<CloudResults[O]> {
    const vm = this.vm(id);
    if (vm.state !== "running") throw new Error(`sandbox ${id} is paused`);
    this.log.push(`${op} ${id}`);
    if (op === "exec") {
      const a = args as OpArgs<"exec">;
      const started = Date.now();
      const cwd = this.local(id, a.cwd ?? ".");
      mkdirSync(cwd, { recursive: true });
      const proc = Bun.spawn(["/bin/sh", "-c", a.command], {
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: vm.dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const read = async (stream: ReadableStream<Uint8Array>) => {
        let text = "";
        const dec = new TextDecoder();
        for await (const chunk of stream) {
          const s = dec.decode(chunk, { stream: true });
          text += s;
          opts.onOutput?.(s);
        }
        return text;
      };
      const timer = setTimeout(() => proc.kill(), (a.timeoutSeconds ?? 60) * 1000);
      const [stdout, stderr, code] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited]);
      clearTimeout(timer);
      const result: ExecResult = {
        exitCode: proc.signalCode ? 124 : code,
        stdout,
        stderr,
        truncated: false,
        timedOut: proc.signalCode !== null,
        durationMs: Date.now() - started,
        blocked: [],
      };
      return result as CloudResults[O];
    }
    if (op === "read") {
      const a = args as OpArgs<"read">;
      const file = this.local(id, a.path);
      if (!existsSync(file)) throw new Error(`${a.path} does not exist`);
      return readResult(
        cloudPath(a.path),
        new Uint8Array(readFileSync(file)),
        a.maxBytes ?? 1_000_000,
      ) as CloudResults[O];
    }
    if (op === "write") {
      const a = args as OpArgs<"write">;
      const file = this.local(id, a.path);
      mkdirSync(dirname(file), { recursive: true });
      const bytes = a.encoding === "base64" ? Buffer.from(a.content, "base64") : Buffer.from(a.content);
      if (a.append) appendFileSync(file, bytes);
      else writeFileSync(file, bytes);
      return { path: cloudPath(a.path), bytes: bytes.length } as CloudResults[O];
    }
    const a = args as OpArgs<"list">;
    const dir = this.local(id, a.path);
    const entries = readdirSync(dir, { withFileTypes: true }).map((e) => ({
      name: e.name,
      kind: e.isDirectory() ? ("dir" as const) : ("file" as const),
      size: e.isDirectory() ? 0 : statSync(join(dir, e.name)).size,
    }));
    return { path: cloudPath(a.path), entries, truncated: false } as CloudResults[O];
  }
}
