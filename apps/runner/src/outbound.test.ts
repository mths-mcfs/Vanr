import { expect, test } from "bun:test";
import vm from "node:vm";
import { type RunnerFrame, runnerFrame } from "@vanr/core/runner-protocol";
import type { z } from "zod";
import { RunnerClient } from "./client";
import {
  assemble,
  EXEMPT_IDS,
  Flows,
  FRAME_BYTES_MAX,
  framePaths,
  INVALID,
  maskDeep,
  NO_NEUTRAL,
  PROTOCOL_KEYS,
  prepare,
  serialize,
  toWireFast,
} from "./outbound";
import { maskSecrets, secretTextForms } from "./secrets";
import { seeded } from "./testing/random";

const SECRET = 'Zq9"x\\y\nTAIL-7731';
const MASKS: [string, string][] = [[SECRET, "[secret:S]"]];
const FORMS = secretTextForms(SECRET);

type Def = {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  options?: z.ZodType[];
  values?: unknown[];
  entries?: Record<string, unknown>;
  checks?: { _zod: { def: { check: string; minimum?: number; format?: string } } }[];
};
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: Def } })._zod.def;
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional"]);

interface Position {
  path: string;
  closed: boolean;
}

function generate(
  schema: z.ZodType,
  path: string,
  plant: (path: string) => string | undefined,
  positions: Position[],
): unknown {
  const d = defOf(schema);
  const at = (k: string) => (path ? `${path}.${k}` : k);
  if (WRAPPERS.has(d.type) && d.innerType) return generate(d.innerType, path, plant, positions);
  if (d.type === "literal" || d.type === "enum") {
    positions.push({ path, closed: true });
    const values = d.type === "literal" ? (d.values ?? []) : Object.values(d.entries ?? {});
    return plant(path) ?? values[0];
  }
  switch (d.type) {
    case "string": {
      positions.push({ path, closed: false });
      const planted = plant(path);
      if (planted !== undefined) return planted;
      const checks = (d.checks ?? []).map((c) => c._zod.def);
      if (checks.some((c) => c.format === "regex")) return "example.com";
      const min = checks.find((c) => c.check === "min_length")?.minimum ?? 1;
      return "v".repeat(Math.max(min, 1));
    }
    case "number":
      return 1;
    case "boolean":
      return false;
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(d.shape ?? {})) out[k] = generate(v, at(k), plant, positions);
      return out;
    }
    case "array":
      return d.element ? [generate(d.element, `${path}[]`, plant, positions)] : [];
    case "union":
      return generate((d.options ?? [])[0] as z.ZodType, path, plant, positions);
    default: {
      positions.push({ path: `${path}{key}`, closed: false }, { path: `${path}{}`, closed: false });
      return {
        [plant(`${path}{key}`) ?? "k"]: plant(`${path}{}`) ?? "v",
        list: [[plant(`${path}{}`) ?? "w"]],
      };
    }
  }
}

function frameSchemas(): z.ZodType[] {
  const out: z.ZodType[] = [];
  const add = (s: z.ZodType) => {
    const d = defOf(s);
    if (d.type === "union") for (const o of d.options ?? []) add(o);
    else out.push(s);
  };
  add(runnerFrame);
  return out;
}

type Knowing = "unknown" | "empty" | "known";

function client(knowing: Knowing = "known") {
  const sent: string[] = [];
  const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
  const maskState =
    knowing === "known"
      ? { kind: "known", byAgent: new Map([["agt_1", MASKS]]), all: MASKS }
      : { kind: knowing };
  Object.assign(c, {
    ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(s) },
    maskState,
    heldFrames: [],
    log: () => {},
    opts: { log: () => {} },
  });
  const send = Reflect.get(c, "send") as (
    frame: RunnerFrame,
    masks: [string, string][],
    onSent?: () => void,
  ) => boolean;
  return {
    send: (frame: RunnerFrame, masks: [string, string][] = [], onSent?: () => void) =>
      send.call(c, frame, masks, onSent),
    sent,
    held: () => (c.heldFrames as unknown[]).length,
  };
}

const leaks = (json: string) => FORMS.some((f) => json.includes(JSON.stringify(f).slice(1, -1)));
const typeOf = (schema: z.ZodType) => {
  const t = defOf(defOf(schema).shape?.type as z.ZodType);
  return String((t.values ?? [])[0]);
};

test("schema-driven, in the three states: what the runner does not know as safe never goes out but in an id", () => {
  for (const knowing of ["unknown", "empty", "known"] as const) {
    const counts: Record<string, number> = {};
    const leaked = new Set<string>();
    let frames = 0;
    let wire = 0;
    let held = 0;
    for (const schema of frameSchemas()) {
      const type = typeOf(schema);
      const positions: Position[] = [];
      generate(schema, "", () => undefined, positions);
      const plain = generate(schema, "", () => undefined, []);
      expect([type, runnerFrame.safeParse(plain).success]).toEqual([type, true]);
      counts[type] = (counts[type] ?? 0) + positions.length;
      const tries: { plant: (path: string) => string | undefined; free: boolean }[] = [];
      for (const form of FORMS) {
        for (const p of positions)
          tries.push({
            plant: (path) => (path === p.path ? form : undefined),
            free: !p.closed && !(`${type}:${p.path}` in EXEMPT_IDS),
          });
        tries.push({ plant: () => form, free: false });
      }
      for (const { plant, free } of tries) {
        const { send, sent, held: holding } = client(knowing);
        const frame = generate(schema, "", plant, []) as RunnerFrame;
        send(frame);
        frames++;
        held += holding();
        wire += sent.length;
        if (free) expect([knowing, type, sent.length + holding()]).toEqual([knowing, type, 1]);
        for (const json of sent) {
          expect(runnerFrame.safeParse(JSON.parse(json)).success).toBe(true);
          if (!leaks(json)) continue;
          for (const p of positions) {
            const one = client(knowing);
            one.send(
              generate(schema, "", (path) => (path === p.path ? SECRET : undefined), []) as RunnerFrame,
            );
            if (one.sent.some(leaks)) leaked.add(`${type}:${p.path}`);
          }
        }
      }
    }
    console.log(
      `[schema:${knowing}] ${frames} frames, ${wire} on the wire, ${held} held; positions by type ${JSON.stringify(counts)}; kept: ${[...leaked].sort().join(", ")}`,
    );
    expect(Object.keys(counts).length).toBe(16);
    const ids = [...Object.keys(EXEMPT_IDS), ...[...PROTOCOL_KEYS].map((k) => `${k}{key}`)];
    if (knowing === "known") {
      expect([...leaked].sort()).toEqual(ids.sort());
    } else if (knowing === "unknown") {
      for (const k of leaked) expect([k, ids.includes(k)]).toEqual([k, true]);
      expect(held).toBeGreaterThan(0);
    } else expect(held).toBe(0);
  }
});

test("each id kept as it is names a plain string field of the schema; every other string is masked", () => {
  const paths = framePaths();
  for (const key of Object.keys(EXEMPT_IDS)) {
    const [type, path] = key.split(/:(.*)/s) as [string, string];
    expect([key, paths.get(type)?.get(path)]).toEqual([key, "id"]);
  }
  const { send, sent } = client();
  send({ type: "output", id: "req_1", stream: "stdout", chunk: "stdout" });
  const MASK_STDOUT: [string, string][] = [["stdout", "[secret:O]"]];
  expect(JSON.parse(sent[0] as string)).toMatchObject({ stream: "stdout" });
  expect(assemble({ type: "output", id: "req_1", stream: "stdout", chunk: "stdout" }, MASK_STDOUT)).toEqual({
    type: "output",
    id: "req_1",
    stream: "stdout",
    chunk: "[secret:O]",
  });
});

test("every frame type, invalid, becomes its minimal valid form or is dropped, as INVALID says", () => {
  const long = "x".repeat(100);
  const cases: [RunnerFrame["type"], unknown, "minimal" | "dropped"][] = [
    [
      "hello",
      {
        type: "hello",
        version: "1",
        protocol: 2.5,
        os: "l",
        arch: "x",
        hostname: "h",
        workDir: null,
        paused: false,
        access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: false } },
        browser: false,
        executors: [],
        jobs: [],
      },
      "minimal",
    ],
    ["pong", { type: "pong", at: "now" }, "minimal"],
    ["result", { type: "result", id: "req_1", ok: false, error: { code: "nope", message: "m" } }, "minimal"],
    ["result", { type: "result", id: long, ok: true, data: 1 }, "dropped"],
    ["output", { type: "output", id: "req_1", stream: "stdout", chunk: 5 }, "minimal"],
    ["job.event", { type: "job.event", jobId: "job_1", kind: "line", line: "l", at: 5 }, "minimal"],
    [
      "job.done",
      {
        type: "job.done",
        job: {
          jobId: "job_1",
          status: "done",
          exitCode: 0.5,
          result: null,
          files: [],
          session: null,
          startedAt: null,
          endedAt: null,
        },
      },
      "minimal",
    ],
    ["inference.done", { type: "inference.done", requestId: "inf_req_1", status: "bogus" }, "minimal"],
    ["inference.done", { type: "inference.done", requestId: "", status: "bogus" }, "dropped"],
    ["runner.state", { type: "runner.state", paused: "yes" }, "dropped"],
    [
      "cli.changed",
      { type: "cli.changed", cli: { codex: { version: "1", login: "maybe", plan: null } } },
      "dropped",
    ],
    ["harness.event", { type: "harness.event", id: "req_1", event: { kind: "other", text: "t" } }, "minimal"],
    ["harness.tool", { type: "harness.tool", id: "req_1", callId: "c1", name: 5, input: 1 }, "minimal"],
    [
      "access.changed",
      {
        type: "access.changed",
        access: {
          folders: [{ path: "", agents: [] }],
          tools: { claude: true, codex: true, commands: true, browser: true },
        },
      },
      "minimal",
    ],
    [
      "sandbox.changed",
      { type: "sandbox.changed", sandbox: { state: "on", engine: "other", reason: null } },
      "minimal",
    ],
    [
      "live_view.frame",
      { type: "live_view.frame", agentId: "agt_1", data: "Zm9v", width: 0.5, height: 1 },
      "dropped",
    ],
    [
      "live_view.stream_ended",
      { type: "live_view.stream_ended", agentId: "agt_1", reason: "gone" },
      "minimal",
    ],
    [
      "live_view.dialog",
      { type: "live_view.dialog", agentId: "agt_1", dialog: { id: "dlg_1", type: "popup", message: "" } },
      "minimal",
    ],
  ];
  const seen = new Set<string>();
  for (const [type, frame, expected] of cases) {
    seen.add(type);
    const out = assemble(frame as RunnerFrame, MASKS);
    if (expected === "dropped") expect([type, out]).toEqual([type, null]);
    else {
      expect([type, out?.type]).toEqual([type, type]);
      expect([type, runnerFrame.safeParse(out).success]).toEqual([type, true]);
    }
  }
  expect([...seen].sort()).toEqual(Object.keys(INVALID).sort());
  const access = assemble(cases.find(([t]) => t === "access.changed")?.[1] as RunnerFrame, []);
  expect(access?.type === "access.changed" && access.access).toEqual({
    folders: [],
    tools: { claude: true, codex: true, commands: true, browser: true },
  });
  const cli = assemble(
    {
      type: "cli.changed",
      cli: {
        claude_code: { version: "2", login: "subscription", plan: "max" },
        codex: { version: "1", login: "maybe" as "none", plan: null },
      },
    },
    [],
  );
  expect(cli).toEqual({
    type: "cli.changed",
    cli: { claude_code: { version: "2", login: "subscription", plan: "max" } },
  });
  const repaired = assemble(
    {
      type: "job.done",
      job: {
        jobId: "job_1",
        status: "done",
        exitCode: 0,
        result: "ok",
        files: [],
        session: null,
        startedAt: null,
        endedAt: null,
        denied: [],
        blocked: [],
        usage: {
          model: null,
          inputTokens: 1e20,
          outputTokens: 0,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          costUsd: null,
        },
      },
    },
    [],
  );
  expect(
    repaired?.type === "job.done" && [repaired.job.status, repaired.job.result, repaired.job.usage],
  ).toEqual(["done", "ok", null]);
  const hello = assemble(cases.find(([t]) => t === "hello")?.[1] as RunnerFrame, []);
  expect(hello?.type === "hello" && [hello.protocol, hello.paused, hello.access.tools.claude]).toEqual([
    0,
    false,
    true,
  ]);
});

test("the error text of a minimal frame is masked like any text (a secret equal to a field name)", () => {
  const out = assemble(
    {
      type: "job.done",
      job: {
        jobId: "job_00000001",
        status: "finished",
        exitCode: 0,
        result: "ok",
        files: [],
        session: null,
        startedAt: null,
        endedAt: null,
        denied: [],
        blocked: [],
      },
    } as unknown as RunnerFrame,
    [["status", "[secret:S]"]],
  );
  expect(out?.type === "job.done" && [out.job.status, out.job.result]).toEqual([
    "failed",
    "The runner could not send this job.done (job.[secret:S]: invalid_value)",
  ]);
});

test("property: an assembled frame is always valid and holds no secret in any of its text forms", () => {
  const secrets = ["abcd-SECRET-0001", "line one\nline two", 'quo"te\\back', "AAAA"];
  const masks = secrets.map((v, i): [string, string] => [v, `[secret:S${i}]`]);
  const r = seeded(20261114);
  const pieces = [...secrets.flatMap(secretTextForms), "x", " ", "é", "\n", "[", "😀"];
  const text = (max: number) => {
    let s = "";
    const n = r.int(4, "size") === 0 ? 2000 : r.int(40, "pieces");
    for (let i = 0; i < n && s.length < max * 2; i++) s += r.pick(pieces, "piece");
    return s;
  };
  const nested = (depth: number): unknown =>
    depth === 0 ? text(50) : r.int(2, "branch") ? [nested(depth - 1)] : { [text(10)]: nested(depth - 1) };
  let frames = 0;
  for (let i = 0; i < 2000; i++) {
    const kind = r.int(5, "frame");
    const frame: RunnerFrame =
      kind === 0
        ? {
            type: "job.done",
            job: {
              jobId: "job_00000001",
              status: "done",
              exitCode: 0,
              result: text(25_000),
              files: Array.from({ length: r.int(5) }, () => text(1500)),
              session: text(400),
              startedAt: text(10),
              endedAt: null,
              denied: [],
              usage: {
                model: text(300),
                inputTokens: 1234,
                outputTokens: 1,
                cachedTokens: 0,
                cacheWriteTokens: 0,
                costUsd: null,
              },
              diff: text(1000),
              blocked: [],
            },
          }
        : kind === 1
          ? {
              type: "result",
              id: "req_1",
              ok: true,
              data: {
                text: text(3000),
                model: text(50),
                entries: Array.from({ length: r.int(4) }, () => ({ name: text(80), kind: "file" })),
              },
            }
          : kind === 2
            ? {
                type: "cli.changed",
                cli: { claude_code: { version: text(100), login: "subscription", plan: text(60) } },
              }
            : kind === 3
              ? {
                  type: "harness.tool",
                  id: "req_1",
                  callId: "c1",
                  name: text(300),
                  input: nested(r.int(90, "depth")),
                }
              : {
                  type: "live_view.frame",
                  agentId: "agt_1",
                  data: "Zm9v",
                  width: 1,
                  height: 1,
                  url: text(5000),
                };
    const out = assemble(frame, masks);
    expect(runnerFrame.safeParse(out).success).toBe(true);
    const sent = JSON.stringify(out);
    for (const v of secrets)
      for (const f of secretTextForms(v))
        expect([v, sent.includes(JSON.stringify(f).slice(1, -1))]).toEqual([v, false]);
    if (out?.type === "job.done") expect(out.job.usage?.inputTokens).toBe(1234);
    frames++;
  }
  console.log(`[frames] ${frames} frames by type ${JSON.stringify(r.spread("frame"))}`);
  expect(Math.min(...r.spread("frame"))).toBeGreaterThan(300);
});

test("a value nested a hundred thousand times is masked without recursion, cut at a fixed depth", () => {
  let deep: unknown = "abcd-SECRET-0001";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  const out = JSON.stringify(maskDeep(deep, [["abcd-SECRET-0001", "[secret:S]"]]));
  expect(out).toContain("[too deep]");
  expect(out).not.toContain("abcd-SECRET-0001");
});

test("property: a frame of any size goes within the socket's limit, valid, or (a browser frame, a bad id) not at all", () => {
  const r = seeded(4242);
  const fill = ["x", "\u0001", "😀", "é", '"'];
  const sizes = [10, 300_000, 1_200_000, 5_000_000];
  let frames = 0;
  const cut: Record<string, number> = {};
  for (const schema of frameSchemas()) {
    const type = typeOf(schema);
    const positions: Position[] = [];
    generate(schema, "", () => undefined, positions);
    for (const p of positions.filter((q) => !q.closed)) {
      const size = r.pick(sizes, "size");
      const big = r.pick(fill, "fill").repeat(Math.ceil(size / 2));
      const frame = generate(schema, "", (path) => (path === p.path ? big : undefined), []) as RunnerFrame;
      const json = serialize(frame, MASKS);
      frames++;
      if (json === null) {
        expect([type, p.path, type === "live_view.frame" || `${type}:${p.path}` in EXEMPT_IDS]).toEqual([
          type,
          p.path,
          true,
        ]);
        continue;
      }
      expect([type, p.path, Buffer.byteLength(json) <= FRAME_BYTES_MAX]).toEqual([type, p.path, true]);
      expect(runnerFrame.safeParse(JSON.parse(json)).success).toBe(true);
      if (json.includes("over the size limit")) cut[type] = (cut[type] ?? 0) + 1;
    }
  }
  const chunk = serialize(
    { type: "output", id: "req_1", stream: "stdout", chunk: "\u0001".repeat(1_100_000) },
    [],
  );
  expect(Buffer.byteLength(chunk ?? "") <= FRAME_BYTES_MAX && chunk?.includes("over the size limit")).toBe(
    true,
  );
  const input = serialize(
    { type: "harness.tool", id: "req_1", callId: "c1", name: "n", input: { text: "x".repeat(6_000_000) } },
    [],
  );
  expect(Buffer.byteLength(input ?? "") <= FRAME_BYTES_MAX && input?.includes("over the size limit")).toBe(
    true,
  );
  const result = JSON.parse(
    serialize({ type: "result", id: "req_1", ok: true, data: { content: "x".repeat(6_000_000) } }, []) ??
      "null",
  );
  expect(result).toMatchObject({ type: "result", id: "req_1", ok: false, error: { code: "too_large" } });
  const job = (i: number) => ({
    jobId: `job_${String(i).padStart(8, "0")}`,
    status: "done" as const,
    exitCode: 0,
    result: "ok",
    files: [],
    session: null,
    startedAt: null,
    endedAt: null,
    denied: [],
    blocked: [],
    diff: "\u0001".repeat(199_000),
  });
  const hello = generate(
    frameSchemas().find((s) => typeOf(s) === "hello") as z.ZodType,
    "",
    () => undefined,
    [],
  ) as RunnerFrame;
  const json = serialize({ ...hello, jobs: Array.from({ length: 30 }, (_, i) => job(i)) } as RunnerFrame, []);
  const sent = JSON.parse(json ?? "null");
  expect(Buffer.byteLength(json ?? "") <= FRAME_BYTES_MAX).toBe(true);
  expect(sent.jobs.map((j: { jobId: string }) => j.jobId)).toEqual(
    Array.from({ length: sent.jobs.length }, (_, i) => job(i).jobId),
  );
  expect(sent.jobs.every((j: { diff: string }) => j.diff.length === 199_000)).toBe(true);
  console.log(
    `[size] ${frames} frames, sizes ${JSON.stringify(r.spread("size"))}; cut and marked by type ${JSON.stringify(cut)}; hello kept ${sent.jobs.length} of 30 heavy jobs`,
  );
}, 120_000);

test("property: a secret that appears at any point of a flow masks everything the flow had not let go yet", () => {
  const r = seeded(777);
  const secret = "ABCD-SECRET";
  const words = ["ABCD-", "SECRET", "AB", "CD-SEC", "RET", "x", " ", "\n", secret];
  let cases = 0;
  for (let round = 0; round < 3000; round++) {
    let list: [string, string][] = [];
    const flows = new Flows(() => list);
    const pieces = Array.from({ length: 1 + r.int(12) }, () => r.pick(words, "word"));
    const at = r.int(pieces.length + 1, "change");
    let before = "";
    let after = "";
    let input = "";
    pieces.forEach((piece, i) => {
      if (i === at) list = [[secret, "[secret:S]"]];
      const out = flows.push("text", piece);
      input += piece;
      if (i < at) before += out;
      else after += out;
    });
    if (at >= pieces.length) list = [[secret, "[secret:S]"]];
    after += flows.end("text");
    expect(input.startsWith(before)).toBe(true);
    expect(after).toBe(maskSecrets(input.slice(before.length), list));
    cases++;
  }
  console.log(`[rotate] ${cases} flows; the secret appeared at piece ${JSON.stringify(r.spread("change"))}`);
});

type Key = string | number;
interface LeafAt {
  path: Key[];
  kind: string;
  unit: Key[] | null;
}

function leavesOf(
  schema: z.ZodType,
  value: unknown,
  path: Key[],
  unit: Key[] | null,
  type: string,
  out: LeafAt[],
) {
  let d = defOf(schema);
  while (WRAPPERS.has(d.type) && d.innerType) d = defOf(d.innerType);
  const removable = (s: z.ZodType) => {
    for (let c: Def | undefined = defOf(s); c && WRAPPERS.has(c.type); c = c.innerType && defOf(c.innerType))
      if (["optional", "nullable", "default"].includes(c.type)) return true;
    return false;
  };
  if (d.type === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      const child = d.shape?.[k];
      if (!child) continue;
      const inJob = type === "hello" && path[0] === "jobs";
      const completedResult =
        type === "inference.done" &&
        (path[0] === "result" ||
          (path.length === 0 && k === "result" && (value as Record<string, unknown>).status === "completed"));
      const own = inJob
        ? unit
        : completedResult
          ? null
          : removable(child)
            ? [...path, k]
            : type === "hello" && path.length === 0
              ? [k]
              : unit;
      leavesOf(child, v, [...path, k], own, type, out);
    }
  } else if (d.type === "array" && Array.isArray(value) && d.element) {
    const element = d.element;
    const inJob = type === "hello" && path[0] === "jobs" && path.length > 1;
    for (const [i, v] of value.entries())
      leavesOf(element, v, [...path, i], inJob ? unit : [...path, i], type, out);
  } else if (d.type !== "unknown") out.push({ path, kind: d.type, unit });
}

const at = (v: unknown, path: Key[]) =>
  path.reduce<unknown>((o, k) => (o as Record<Key, unknown> | null)?.[k], v);
const under = (prefix: Key[], path: Key[]) => prefix.every((k, i) => path[i] === k);

test("property: a repair takes out only what failed; every field valid on its own survives, a job's status too", () => {
  const r = seeded(31337);
  let frames = 0;
  let checked = 0;
  for (const schema of frameSchemas()) {
    const type = typeOf(schema);
    const base = generate(schema, "", () => undefined, []);
    const leaves: LeafAt[] = [];
    leavesOf(schema, base, [], null, type, leaves);
    const corruptible = leaves.filter((l) => l.path[0] !== "type" && l.path[0] !== "ok");
    if (!corruptible.length) continue;
    for (let round = 0; round < 150; round++) {
      const frame = structuredClone(base) as Record<Key, unknown>;
      const bad = new Set<LeafAt>();
      for (let i = 0, n = 1 + r.int(3, "bad"); i < n; i++) bad.add(r.pick(corruptible, "leaf"));
      for (const leaf of bad) {
        const holder = at(frame, leaf.path.slice(0, -1)) as Record<Key, unknown>;
        holder[leaf.path.at(-1) as Key] = leaf.kind === "number" ? "x" : leaf.kind === "string" ? 42 : "zzz";
      }
      const out = assemble(frame as unknown as RunnerFrame, []);
      frames++;
      const whole = [...bad].some((b) => b.unit === null);
      if (out === null) {
        expect([type, whole || type === "cli.changed"]).toEqual([type, true]);
        continue;
      }
      expect(runnerFrame.safeParse(out).success).toBe(true);
      if (whole) continue;
      for (const leaf of leaves) {
        if (bad.has(leaf) || [...bad].some((b) => b.unit && under(b.unit, leaf.path))) continue;
        expect([type, leaf.path.join("."), at(out, leaf.path)]).toEqual([
          type,
          leaf.path.join("."),
          at(base, leaf.path),
        ]);
        checked++;
      }
    }
  }
  const job = {
    jobId: "job_00000001",
    status: "done",
    exitCode: 0,
    result: "ok",
    files: ["keep.txt", ...Array(5000).fill(42), "also.txt"],
    session: null,
    startedAt: null,
    endedAt: null,
    denied: [],
    blocked: [],
  };
  const out = assemble({ type: "job.done", job } as unknown as RunnerFrame, []);
  expect(
    out?.type === "job.done" && [out.job.status, out.job.result, out.job.exitCode, out.job.files],
  ).toEqual(["done", "ok", 0, ["keep.txt"]]);
  console.log(`[repair] ${frames} frames with 1-3 bad fields; ${checked} valid fields checked, all kept`);
});

test("what is validated is what goes on the wire: undefined, NaN, BigInt, Date, Map, functions, toJSON, cycles", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const cases: unknown[] = [
    { type: "result", id: "req_1", ok: true, data: undefined },
    { type: "harness.tool", id: "req_1", callId: "c1", name: "t", input: undefined },
    { type: "pong", at: Number.NaN },
    { type: "pong", at: Number.POSITIVE_INFINITY },
    { type: "pong", at: -0 },
    {
      type: "result",
      id: "req_1",
      ok: true,
      data: { n: 10n, d: new Date(0), m: new Map([["k", "v"]]), f: () => 1, s: Symbol("x") },
    },
    { type: "result", id: "req_1", ok: true, data: { toJSON: () => `${SECRET}` } },
    { type: "result", id: "req_1", ok: true, data: cycle },
    {
      type: "job.done",
      job: {
        jobId: "job_1",
        status: "done",
        exitCode: Number.NaN,
        result: "ok",
        files: [],
        session: null,
        startedAt: null,
        endedAt: null,
      },
    },
  ];
  for (const frame of cases) {
    const json = serialize(frame as RunnerFrame, MASKS);
    expect(json).not.toBeNull();
    expect(runnerFrame.safeParse(JSON.parse(json as string)).success).toBe(true);
    expect(leaks(json as string)).toBe(false);
  }
});

interface NodeAt {
  path: Key[];
  kind: string;
  unit: Key[] | null;
}

function hasNeutral(schema: z.ZodType): boolean {
  let d = defOf(schema);
  while (WRAPPERS.has(d.type) && d.innerType) d = defOf(d.innerType);
  if (["array", "record", "string", "number"].includes(d.type)) return true;
  if (d.type !== "object") return false;
  return Object.values(d.shape ?? {}).every((f) => {
    const w = defOf(f).type;
    return w === "optional" || w === "default" || w === "nullable" || hasNeutral(f);
  });
}

function nodesOf(
  schema: z.ZodType,
  value: unknown,
  path: Key[],
  removable: Key[] | null,
  type: string,
  out: NodeAt[],
) {
  let d = defOf(schema);
  const wrappers: string[] = [];
  while (WRAPPERS.has(d.type) && d.innerType) {
    wrappers.push(d.type);
    d = defOf(d.innerType);
  }
  const inJob = type === "hello" && path[0] === "jobs" && path.length > 1;
  const own =
    inJob || removable
      ? removable
      : wrappers.some((w) => ["optional", "nullable", "default"].includes(w))
        ? path
        : null;
  const at = path
    .map((k) => (typeof k === "number" ? "[]" : k))
    .join(".")
    .replace(/\.\[\]/g, "[]");
  const id = `${type}:${at}` in EXEMPT_IDS || NO_NEUTRAL.has(`${type}:${at}`);
  const neutral = hasNeutral(schema) && !id;
  const completedResult =
    type === "inference.done" &&
    (path[0] === "result" ||
      (path.length === 0 && (value as Record<string, unknown>).status === "completed"));
  const unit =
    completedResult && path.length > 0
      ? null
      : (own ?? (neutral ? path : type === "hello" && path.length ? [path[0] as Key] : null));
  if (path.length) out.push({ path, kind: d.type, unit });
  if (d.type === "object" && value !== null && typeof value === "object" && !Array.isArray(value))
    for (const [k, v] of Object.entries(value)) {
      const child = d.shape?.[k];
      if (child) nodesOf(child, v, [...path, k], own, type, out);
    }
  else if (d.type === "array" && Array.isArray(value) && d.element)
    for (const [i, v] of value.entries())
      nodesOf(d.element, v, [...path, i], inJob ? own : (own ?? [...path, i]), type, out);
}

const OUTCOME = [["job", "status"], ["job", "exitCode"], ["ok"], ["type"]];

test("property: one invalid field that is not the outcome keeps the outcome and every other valid field (no case skipped)", () => {
  const seen: Record<string, number> = {};
  let checked = 0;
  for (const schema of frameSchemas()) {
    const type = typeOf(schema);
    const base = generate(schema, "", () => undefined, []);
    const nodes: NodeAt[] = [];
    nodesOf(schema, base, [], null, type, nodes);
    const leaves = nodes.filter((n) => !["object", "array"].includes(n.kind));
    for (const node of nodes) {
      if (OUTCOME.some((o) => o.join(".") === node.path.join("."))) continue;
      for (const bad of [null, 42, "x", {}, [], true]) {
        const frame = structuredClone(base) as Record<Key, unknown>;
        (at(frame, node.path.slice(0, -1)) as Record<Key, unknown>)[node.path.at(-1) as Key] = bad;
        if (runnerFrame.safeParse(frame).success) continue;
        const kind =
          node.unit === null ? "whole" : node.unit.length === node.path.length ? "neutral" : "removed";
        const shape = `${node.kind}:${kind}`;
        seen[shape] = (seen[shape] ?? 0) + 1;
        const out = assemble(frame as unknown as RunnerFrame, []);
        if (node.unit === null) {
          if (out) expect(runnerFrame.safeParse(out).success).toBe(true);
          continue;
        }
        const label = [type, node.path.join("."), JSON.stringify(bad)];
        if (type === "cli.changed" && node.path.length === 1 && out === null) continue;
        expect([...label, out === null]).toEqual([...label, false]);
        for (const o of OUTCOME)
          expect([...label, o.join("."), at(out, o)]).toEqual([...label, o.join("."), at(base, o)]);
        for (const leaf of leaves) {
          if (under(node.unit, leaf.path)) continue;
          expect([...label, leaf.path.join("."), at(out, leaf.path)]).toEqual([
            ...label,
            leaf.path.join("."),
            at(base, leaf.path),
          ]);
          checked++;
        }
      }
    }
  }
  console.log(
    `[repair-one] cases by node kind and what they cost ${JSON.stringify(seen)}; ${checked} valid fields checked`,
  );
  for (const k of ["array:neutral", "object:neutral", "string:neutral", "string:removed", "number:neutral"])
    expect([k, (seen[k] ?? 0) > 0]).toEqual([k, true]);
});

test("a required list, text or record that fails takes its neutral value; the job keeps done and its exit code", () => {
  const job = {
    jobId: "job_00000001",
    status: "done",
    exitCode: 0,
    result: "ok",
    files: [],
    session: null,
    startedAt: null,
    endedAt: null,
    denied: [],
    blocked: [],
  };
  for (const files of [null, 42, {}]) {
    const out = assemble({ type: "job.done", job: { ...job, files } } as unknown as RunnerFrame, []);
    expect(
      out?.type === "job.done" && [out.job.status, out.job.exitCode, out.job.result, out.job.files],
    ).toEqual(["done", 0, "ok", []]);
  }
});

test("StreamMasker (Flows) followed by serialize never double-expands a self-referential mask label", () => {
  const selfMasks: [string, string][] = [["TOKEN", "[secret TOKEN]"]];
  const flows = new Flows(() => selfMasks);
  const chunk = flows.push("stdout", "val=TOK") + flows.push("stdout", "EN!") + flows.end("stdout");
  expect(chunk).toBe("val=[secret TOKEN]!");

  const raw = serialize({ type: "output", id: "req_1", stream: "stdout", chunk }, selfMasks);
  expect(raw).not.toBeNull();
  expect(JSON.parse(raw as string)).toEqual({
    type: "output",
    id: "req_1",
    stream: "stdout",
    chunk: "val=[secret TOKEN]!",
  });

  const rawMixed = serialize(
    { type: "harness.event", id: "req_1", event: { kind: "text", text: `${chunk} TOKEN` } },
    selfMasks,
  );
  expect(JSON.parse(rawMixed as string)).toEqual({
    type: "harness.event",
    id: "req_1",
    event: { kind: "text", text: "val=[secret TOKEN]! [secret TOKEN]" },
  });

  const overlapping: [string, string][] = [
    ["TOKEN", "[secret:TOKEN]"],
    ["TOKEN]tail", "[secret:OTHER]"],
  ];
  const rawOverlap = serialize(
    { type: "output", id: "req_1", stream: "stdout", chunk: "[secret:TOKEN]tail" },
    overlapping,
  );
  expect(rawOverlap).not.toContain("TOKEN]tail");
  expect(JSON.parse(rawOverlap as string)).toEqual({
    type: "output",
    id: "req_1",
    stream: "stdout",
    chunk: "[secret:[secret:OTHER]",
  });

  const sharedLabelMasks: [string, string][] = [
    ["TOKEN", "[secret:TOKEN]"],
    ["secret:TOKEN", "[secret:TOKEN]"],
  ];
  const sharedFlows = new Flows(() => sharedLabelMasks);
  const streamedShared =
    sharedFlows.push("stdout", "a=[secret:TO") +
    sharedFlows.push("stdout", "KEN] b=TOKEN c=secret:TOKEN") +
    sharedFlows.end("stdout");
  expect(streamedShared).not.toContain("TOKEN");
  expect(streamedShared).not.toContain("secret:TOKEN");
  const wireShared = serialize(
    { type: "output", id: "req_1", stream: "stdout", chunk: "[secret:TOKEN]" },
    sharedLabelMasks,
  );
  expect(wireShared).not.toBeNull();
  expect(wireShared).not.toContain("TOKEN");
  expect(wireShared).not.toContain("secret:TOKEN");

  const agent1Flows = new Flows(() => [["old-val", "[secret:API_KEY]"]]);
  const agent1Chunk = agent1Flows.push("stdout", "val=old-val") + agent1Flows.end("stdout");
  expect(agent1Chunk).toBe("val=[secret:API_KEY]");
  const combinedMasks: [string, string][] = [
    ["old-val", "[secret:API_KEY]"],
    ["API_KEY", "[secret:API_KEY]"],
  ];
  const wireCombined = serialize(
    { type: "output", id: "req_1", stream: "stdout", chunk: `${agent1Chunk} old-val` },
    combinedMasks,
  );
  expect(wireCombined).not.toBeNull();
  expect(wireCombined).not.toContain("old-val");
  expect(wireCombined).not.toContain("API_KEY");

  const boundaryMasks: [string, string][] = [
    ["cred1", "[secret:TOKEN]"],
    ["cred2", "[secret:TOKEN]"],
    ["]tail", "[secret:TAIL]"],
  ];
  const boundaryFlows = new Flows(() => boundaryMasks);
  const streamedBoundary =
    boundaryFlows.push("stdout", "cr") +
    boundaryFlows.push("stdout", "ed1tail") +
    boundaryFlows.end("stdout");
  expect(streamedBoundary).not.toContain("cred1");
  expect(streamedBoundary).not.toContain("]tail");
  const wireBoundary = serialize(
    { type: "output", id: "req_1", stream: "stdout", chunk: `${streamedBoundary} cred2tail` },
    boundaryMasks,
  );
  expect(wireBoundary).not.toBeNull();
  expect(wireBoundary).not.toContain("cred1");
  expect(wireBoundary).not.toContain("cred2");
  expect(wireBoundary).not.toContain("]tail");
});

test("toWireFast accepts shared DAG references, rejects true cycles at any depth, and handles 100k nesting", () => {
  const sharedObj = { label: `token=${SECRET}`, n: 10n };
  const sharedArr = [1, SECRET];
  const dagJson = serialize(
    {
      type: "result",
      id: "req_dag",
      ok: true,
      data: { first: sharedObj, second: sharedObj, list: [sharedObj, sharedArr, sharedArr] },
    },
    MASKS,
  );
  expect(dagJson).not.toBeNull();
  expect(leaks(dagJson as string)).toBe(false);
  expect(JSON.parse(dagJson as string)).toEqual({
    type: "result",
    id: "req_dag",
    ok: true,
    data: {
      first: { label: "token=[secret:S]", n: "10" },
      second: { label: "token=[secret:S]", n: "10" },
      list: [{ label: "token=[secret:S]", n: "10" }, [1, "[secret:S]"], [1, "[secret:S]"]],
    },
  });

  const deepLeaf = { k: "v" };
  let deepDag: unknown = [deepLeaf, deepLeaf];
  for (let i = 0; i < 600; i++) deepDag = [deepDag];
  let cursor = toWireFast(deepDag);
  expect(cursor).not.toBeNull();
  for (let i = 0; i < 600; i++) cursor = (cursor as unknown[])[0];
  expect(cursor).toEqual([{ k: "v" }, { k: "v" }]);

  const shallowCycle: Record<string, unknown> = { a: {} };
  (shallowCycle.a as Record<string, unknown>).back = shallowCycle;
  expect(toWireFast(shallowCycle)).toBeNull();

  const deepRootCycle: unknown[] = [];
  let node: unknown[] = deepRootCycle;
  for (let i = 0; i < 600; i++) {
    const next: unknown[] = [];
    node.push(next);
    node = next;
  }
  node.push(deepRootCycle);
  expect(toWireFast(deepRootCycle)).toBeNull();
  const deepCycleWire = JSON.parse(
    serialize({ type: "result", id: "req_cyc", ok: true, data: deepRootCycle }, MASKS) as string,
  );
  expect(deepCycleWire).toMatchObject({
    type: "result",
    id: "req_cyc",
    ok: false,
    error: { code: "internal" },
  });

  const deepInnerCycle: unknown[] = [];
  let inner: unknown[] = deepInnerCycle;
  let midAnchor: unknown[] = deepInnerCycle;
  for (let i = 0; i < 600; i++) {
    const next: unknown[] = [];
    inner.push(next);
    inner = next;
    if (i === 550) midAnchor = inner;
  }
  inner.push(midAnchor);
  expect(toWireFast(deepInnerCycle)).toBeNull();

  let veryDeep: unknown = SECRET;
  for (let i = 0; i < 100_000; i++) veryDeep = [veryDeep];
  const deepJson = serialize({ type: "result", id: "req_100k", ok: true, data: veryDeep }, MASKS);
  expect(deepJson).not.toBeNull();
  expect(leaks(deepJson as string)).toBe(false);
  const parsedDeep = JSON.parse(deepJson as string);
  expect(parsedDeep).toMatchObject({ type: "result", id: "req_100k", ok: true });
  expect(deepJson).toContain("[too deep]");
});

test("toWireFast matches JSON wire semantics on sparse arrays, boxed primitives, Set/Map, and toJSON keys", () => {
  const sparse: unknown[] = [];
  sparse[2] = "kept";
  sparse[4] = SECRET;
  sparse[5] = undefined;
  sparse[6] = () => 1;
  sparse[7] = Symbol("s");
  const sparseWire = JSON.parse(
    serialize({ type: "result", id: "req_sparse", ok: true, data: sparse }, MASKS) as string,
  );
  expect(sparseWire.data).toEqual([null, null, "kept", null, "[secret:S]", null, null, null]);

  const deepSparseLeaf: unknown[] = [];
  deepSparseLeaf[3] = 7;
  let deepSparse: unknown = deepSparseLeaf;
  for (let i = 0; i < 600; i++) deepSparse = [deepSparse];
  let cursor = toWireFast(deepSparse);
  for (let i = 0; i < 600; i++) cursor = (cursor as unknown[])[0];
  expect(cursor).toEqual([null, null, null, 7]);

  expect(Object.is(toWireFast(-0), 0)).toBe(true);
  expect(Object.is(toWireFast(new Number(-0)), 0)).toBe(true);
  expect(toWireFast(new Number(Number.NaN))).toBeNull();
  expect(toWireFast(new Number(Number.POSITIVE_INFINITY))).toBeNull();
  expect(toWireFast(Object(10n))).toBeNull();
  const boxedJson = serialize(
    {
      type: "result",
      id: "req_boxed",
      ok: true,
      data: {
        num: new Number(42),
        str: new String(SECRET),
        bool: new Boolean(false),
        set: new Set([1, 2]),
        map: Object.assign(new Map([["a", "b"]]), { own: 1 }),
        keyed: { toJSON: (k: string) => `k=${k}` },
        arrKeyed: [{ toJSON: (k: string) => `idx=${k}` }],
      },
    },
    MASKS,
  );
  expect(boxedJson).not.toBeNull();
  expect(leaks(boxedJson as string)).toBe(false);
  expect(JSON.parse(boxedJson as string).data).toEqual({
    num: 42,
    str: "[secret:S]",
    bool: false,
    set: {},
    map: { own: 1 },
    keyed: "k=keyed",
    arrKeyed: ["idx=0"],
  });

  const crossMasks: [string, string][] = [["ABCD-SECRET", "[secret:S]"]];
  const vmStr = vm.runInNewContext("new String('ABCD-SECRET')");
  const vmNum = vm.runInNewContext("new Number(42)");
  const vmNegZero = vm.runInNewContext("new Number(-0)");
  const vmNaN = vm.runInNewContext("new Number(NaN)");
  const vmBool = vm.runInNewContext("new Boolean(false)");
  const vmBigInt = vm.runInNewContext("Object(1n)");
  const spoofTag = { [Symbol.toStringTag]: "String", keep: "ABCD-SECRET" };

  expect(Object.is(toWireFast(vmNegZero), 0)).toBe(true);
  expect(toWireFast(vmNaN)).toBeNull();
  expect(toWireFast(vmBigInt)).toBeNull();

  const vmJson = serialize(
    {
      type: "result",
      id: "req_vm_boxed",
      ok: true,
      data: { str: vmStr, num: vmNum, bool: vmBool, spoof: spoofTag },
    },
    crossMasks,
  );
  expect(vmJson).not.toBeNull();
  expect(vmJson).not.toContain("ABCD-SECRET");
  expect(JSON.parse(vmJson as string).data).toEqual({
    str: "[secret:S]",
    num: 42,
    bool: false,
    spoof: { keep: "[secret:S]" },
  });
});

test("post-fit too_large result suppresses onSent hook without re-parsing serialized frames", () => {
  const fired: string[] = [];

  const oversizedFrame: RunnerFrame = {
    type: "result",
    id: "req_big",
    ok: true,
    data: { payload: "x".repeat(FRAME_BYTES_MAX + 1024) },
  };
  const preparedBig = prepare(oversizedFrame, MASKS);
  expect(preparedBig?.frame).toMatchObject({
    type: "result",
    id: "req_big",
    ok: false,
    error: { code: "too_large" },
  });

  const c1 = client("known");
  c1.send(oversizedFrame, [], () => fired.push("big"));
  expect(c1.sent.length).toBe(1);
  expect(JSON.parse(c1.sent[0] as string)).toMatchObject({
    type: "result",
    id: "req_big",
    ok: false,
    error: { code: "too_large" },
  });
  expect(fired).toEqual([]);

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const c2 = client("known");
  c2.send({ type: "result", id: "req_cycle", ok: true, data: cycle }, [], () => fired.push("cycle"));
  expect(c2.sent.length).toBe(1);
  expect(JSON.parse(c2.sent[0] as string)).toMatchObject({
    type: "result",
    id: "req_cycle",
    ok: false,
    error: { code: "internal" },
  });
  expect(fired).toEqual([]);

  const c3 = client("known");
  c3.send({ type: "result", id: "req_ok_known", ok: true, data: { text: SECRET } }, [], () =>
    fired.push("ok_known"),
  );
  expect(leaks(c3.sent[0] as string)).toBe(false);
  expect(JSON.parse(c3.sent[0] as string)).toMatchObject({
    type: "result",
    id: "req_ok_known",
    ok: true,
    data: { text: "[secret:S]" },
  });

  const c4 = client("empty");
  c4.send({ type: "result", id: "req_ok_caller", ok: true, data: { text: SECRET } }, MASKS, () =>
    fired.push("ok_caller"),
  );
  expect(leaks(c4.sent[0] as string)).toBe(false);
  expect(JSON.parse(c4.sent[0] as string)).toMatchObject({
    type: "result",
    id: "req_ok_caller",
    ok: true,
    data: { text: "[secret:S]" },
  });
  expect(fired).toEqual(["ok_known", "ok_caller"]);
});

test("assemble downgrades completed inference.done with invalid result.usage to failed while preserving attemptId", () => {
  const invalidCompleted = {
    type: "inference.done",
    requestId: "inf_req_00001",
    attemptId: "inf_att_00001",
    status: "completed",
    result: {
      text: "done",
      usage: { inputTokens: -1, outputTokens: 2, cachedTokens: 0 },
      model: "claude-sonnet-4",
    },
    error: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
  } as unknown as RunnerFrame;

  const out = assemble(invalidCompleted, []);
  expect(out).toMatchObject({
    type: "inference.done",
    requestId: "inf_req_00001",
    attemptId: "inf_att_00001",
    status: "failed",
    result: null,
    error: { code: "internal", failureClass: "unknown" },
  });
  expect(runnerFrame.safeParse(out).success).toBe(true);
});

test("completed inference.done refuses to truncate oversized text, model, or UTF-8 frame and preserves attemptId", () => {
  const cases = [
    {
      name: "text over 400000 chars",
      result: {
        text: "x".repeat(400_001),
        usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
        model: "claude-sonnet-4",
      },
    },
    {
      name: "model over 200 chars",
      result: {
        text: "ok",
        usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
        model: "m".repeat(201),
      },
    },
    {
      name: "frame over 4 MiB UTF-8",
      result: {
        text: "é".repeat(2_200_000),
        usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
        model: "claude-sonnet-4",
      },
    },
  ];
  for (const item of cases) {
    const frame: RunnerFrame = {
      type: "inference.done",
      requestId: "inf_req_oversize",
      attemptId: "inf_att_oversize",
      status: "completed",
      result: item.result,
      error: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:01.000Z",
    };
    const assembled = assemble(frame, []);
    expect([item.name, assembled?.type]).toEqual([item.name, "inference.done"]);
    expect(assembled).toMatchObject({
      type: "inference.done",
      requestId: "inf_req_oversize",
      attemptId: "inf_att_oversize",
      status: "failed",
      result: null,
      error: { failureClass: "unknown" },
    });
    expect(runnerFrame.safeParse(assembled).success).toBe(true);
    const prepared = prepare(frame, []);
    expect(prepared).not.toBeNull();
    expect(prepared?.frame).toMatchObject({
      type: "inference.done",
      requestId: "inf_req_oversize",
      attemptId: "inf_att_oversize",
      status: "failed",
      result: null,
      error: { failureClass: "unknown" },
    });
    expect(Buffer.byteLength(prepared?.json ?? "") <= FRAME_BYTES_MAX).toBe(true);
    expect(runnerFrame.safeParse(JSON.parse(prepared?.json ?? "null")).success).toBe(true);
  }
});
