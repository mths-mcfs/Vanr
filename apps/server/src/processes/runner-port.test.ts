// The runner port's mapping (a check's answer to a Business CI outcome, the staged write a step asks for, the pin a
// person approves) and the motor's use of it on PGlite with a scripted runner: checks block or wait for a person,
// and a staged write is promoted once on a yes, discarded on a no, a cancel, a refusal or a conflict, and replayed
// under its key after an answer that never came back, without writing twice.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId, sha256Hex } from "@vanr/engine/ids";
import type { ProcessStep } from "@vanr/engine/process-spec";
import type { StagingPromoteResult, ValidateRunResult } from "@vanr/engine/runner-protocol";
import { and, eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { resolveDecision } from "../decisions/service";
import { createWorkspace } from "../members";
import { RunnerCallError } from "../runners/hub";
import { runnerFolderResource } from "../runners/sector-scope";
import { wikiTxWriter } from "../wiki-official";
import { ProcessMotor } from "./motor";
import {
  type CheckRun,
  checkFindings,
  checkRunOf,
  pinOf,
  type RunnerPort,
  RunnerPortError,
  runnerPort,
  type StagingPin,
  samePin,
  stagedMismatch,
  stagedWriteOf,
} from "./runner-port";
import { processAccess, publishProcess } from "./service";

const { processes, processRuns, processRunSteps, decisionItems, effectKeys } = schema;

const result = (over: Partial<ValidateRunResult> = {}): ValidateRunResult => ({
  outcome: "passed",
  started: true,
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  outputTruncated: false,
  assertions: [],
  snapshot: { sha256: "0", files: 0, bytes: 0, intact: true, excluded: 0 },
  durationMs: 1,
  ...over,
});

describe("mapping", () => {
  test("only a check that started and finished passes or fails; anything else can't answer", () => {
    expect(checkRunOf("unit", result())).toMatchObject({ outcome: "passed", exitCode: 0 });
    expect(
      checkRunOf(
        "unit",
        result({
          outcome: "failed",
          exitCode: 2,
          stderr: `${"x".repeat(1_000)}boom`,
          assertions: [
            { kind: "exit_code", passed: false },
            { kind: "stdout_includes", passed: true },
          ],
        }),
      ),
    ).toMatchObject({ outcome: "failed", exitCode: 2, failedAssertions: ["exit_code"] });
    const failed = checkRunOf("unit", result({ outcome: "failed", stderr: `${"x".repeat(1_000)}boom` }));
    expect(failed.outcome === "failed" && failed.output.length).toBeLessThanOrEqual(401);
    for (const r of [
      result({ outcome: "failed", started: false, exitCode: null }),
      result({ outcome: "timed_out", exitCode: null }),
      result({ outcome: "canceled", exitCode: null }),
    ])
      expect(checkRunOf("unit", r).outcome).toBe("unavailable");
  });

  test("a failed check blocks, one that can't run is a gap, a pass says nothing", () => {
    const runs: CheckRun[] = [
      { name: "a", outcome: "passed", exitCode: 0, durationMs: 1 },
      {
        name: "b",
        outcome: "failed",
        exitCode: 1,
        failedAssertions: ["exit_code"],
        output: "nope",
        durationMs: 1,
      },
      { name: "c", outcome: "unavailable", reason: "the runner is offline" },
    ];
    expect(checkFindings(runs)).toEqual([
      {
        outcome: "blocked",
        message: 'Check "b" failed: exit code 1; assertion exit_code failed; output: nope',
        policyId: null,
        ruleId: null,
        check: "b",
      },
      {
        outcome: "gap_evidence",
        message: 'Check "c" could not run: the runner is offline',
        policyId: null,
        ruleId: null,
        check: "c",
      },
    ]);
  });

  test("a runner step's write is read strictly; any other service is no runner step", () => {
    const step = (config: Record<string, unknown>) =>
      ({ id: "w", title: "W", kind: "connector_action", config: { effect: "K2", ...config } }) as Extract<
        ProcessStep,
        { kind: "connector_action" }
      >;
    expect(stagedWriteOf(step({ service: "slack", action: "post" }))).toBeNull();
    expect(stagedWriteOf(step({ service: "runner:rnr_1", action: "exec", input: {} }))).toMatchObject({
      ok: false,
    });
    expect(stagedWriteOf(step({ service: "runner:rnr_1", action: "write_files", input: {} }))).toMatchObject({
      ok: false,
    });
    const files = [{ path: "a.txt", content: "x" }];
    expect(
      stagedWriteOf(
        step({ service: "runner:rnr_1", action: "write_files", input: { folder: "/srv", files } }),
      ),
    ).toEqual({ ok: true, write: { runnerId: "rnr_1", folder: "/srv", files } });
  });

  test("a runner write names each file one plain way: no ., .. or empty part, so no two names are one file", () => {
    const of = (paths: string[]) =>
      stagedWriteOf({
        id: "w",
        title: "W",
        kind: "connector_action",
        config: {
          effect: "K2",
          service: "runner:rnr_1",
          action: "write_files",
          input: { folder: "/srv", files: paths.map((path) => ({ path, content: "x" })) },
        },
      } as Extract<ProcessStep, { kind: "connector_action" }>)?.ok;
    expect(of(["a.txt", "sub/b.txt", "sub/.env"])).toBe(true);
    for (const bad of [
      ["sub/./a.txt"],
      ["./a.txt"],
      ["a.txt", "./a.txt"],
      ["sub//a.txt"],
      ["/a.txt"],
      ["sub/"],
      ["../a"],
    ])
      expect(of(bad)).toBe(false);
  });

  test("the runner must stage exactly the step's files with their content", () => {
    const write = {
      runnerId: "r",
      folder: "/srv",
      files: [
        { path: "a.txt", content: "a" },
        { path: "gone.txt", content: null },
      ],
    };
    const entry = (path: string, staged: string | null) => ({
      path,
      change: staged === null ? ("deleted" as const) : ("added" as const),
      baseSha256: null,
      stagedSha256: staged === null ? null : sha256Hex(staged),
      size: 0,
    });
    expect(stagedMismatch(write, [entry("a.txt", "a"), entry("gone.txt", null)])).toBeNull();
    expect(stagedMismatch(write, [entry("a.txt", "A")])).toContain("other content");
    expect(stagedMismatch(write, [entry("b.txt", "a")])).toContain("does not write");
    expect(stagedMismatch(write, [entry("gone.txt", "back")])).toContain("other content");
  });

  test("a pin read back from jsonb, keys reordered, is the same pin; any changed file or diff is not", () => {
    const pin: StagingPin = {
      runnerId: "r",
      folder: "/srv",
      stagingId: "staging-abcdef",
      diffSha256: "a".repeat(64),
      manifest: [{ path: "a.txt", change: "added", baseSha256: null, stagedSha256: "b".repeat(64), size: 1 }],
    };
    // Keys in another order, as jsonb gives them back.
    const reordered = JSON.parse(
      JSON.stringify({
        staging: {
          manifest: pin.manifest.map((m) => ({
            size: m.size,
            stagedSha256: m.stagedSha256,
            path: m.path,
            change: m.change,
            baseSha256: m.baseSha256,
          })),
          stagingId: pin.stagingId,
          folder: pin.folder,
          diffSha256: pin.diffSha256,
          runnerId: pin.runnerId,
        },
      }),
    );
    const back = pinOf(reordered);
    if (!back) throw new Error("no pin");
    expect(samePin(back, pin)).toBe(true);
    expect(samePin({ ...pin, diffSha256: "c".repeat(64) }, pin)).toBe(false);
    const other = { ...pin.manifest[0], stagedSha256: "d".repeat(64) } as StagingPin["manifest"][number];
    expect(samePin({ ...pin, manifest: [other] }, pin)).toBe(false);
    expect(pinOf({ staging: { ...pin, stagingId: "../../etc" } })).toBeNull();
  });
});

// ---- the motor with a scripted runner ----

let opened: OpenDb;
let deps: AppDeps;
let ws = "";
const sector = "sec_dev";
const ana = { id: "u_ana", name: "Ana" };
let me: WorkspaceMember;
let motor: ProcessMotor;

const status = (sectorId: string): SectorBudgetStatus => ({
  sectorId,
  limitUsd: 10,
  paused: false,
  period: "2026-12",
  remainingUsd: 10,
  reservedUsd: 0,
  spentUsd: 0,
});
const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => status(sectorId),
  check: async ({ sectorId }) => ({ ok: true, status: status(sectorId) }),
};

/** A runner in memory: the folder's files, its stagings, its keyed promote answers, and what it was asked. */
const runner = {
  disk: new Map<string, string>(),
  stagings: new Map<string, Map<string, string | null>>(),
  ledger: new Map<string, { stagingId: string; result: StagingPromoteResult }>(),
  calls: [] as string[],
  applied: 0,
  /**
   * The next promotes' fates, one each (then "ok"): run and answer, run but lose the answer, refused before it
   * reaches (a revoked grant), the runner offline (never reached), or conflict.
   */
  promoteAs: [] as ("ok" | "lost" | "refused" | "offline" | "conflict")[],
  /** Discards that fail (the runner offline) before one goes through. */
  discardFailures: 0,
};
let seq = 0;

const port: RunnerPort = {
  async check(_where, check) {
    runner.calls.push(`check:${check.argv[0]}`);
    const argv0 = check.argv[0];
    if (argv0 === "offline")
      return { name: check.name, outcome: "unavailable", reason: "the runner is offline" };
    return checkRunOf(
      check.name,
      argv0 === "fail" ? result({ outcome: "failed", exitCode: 1, stderr: "lint: 2 errors" }) : result(),
    );
  },
  async stage(_where, write, key) {
    runner.calls.push(`stage:${key}`);
    const stagingId = `staging-${String(++seq).padStart(6, "0")}`;
    runner.stagings.set(stagingId, new Map(write.files.map((f) => [f.path, f.content])));
    return port.diff(_where, {
      runnerId: write.runnerId,
      folder: write.folder,
      stagingId,
      diffSha256: "",
      manifest: [],
    });
  },
  async diff(_where, pin) {
    const files = runner.stagings.get(pin.stagingId);
    if (!files) throw new RunnerPortError("runner.not_found", "No staging there", true);
    const diff = [...files].map(([p, c]) => `+++ ${p}\n+${c}`).join("\n");
    return {
      pin: {
        ...pin,
        diffSha256: sha256Hex(diff),
        manifest: [...files].map(([path, c]) => ({
          path,
          change: c === null ? "deleted" : "added",
          baseSha256: null,
          stagedSha256: c === null ? null : sha256Hex(c),
          size: c?.length ?? 0,
        })),
      },
      diff,
      truncated: false,
    };
  },
  async promote(_where, pin, key) {
    runner.calls.push(`promote:${key}`);
    const fate = runner.promoteAs.shift() ?? "ok";
    // Refused on the server or never sent: the runner's ledger is not asked.
    if (fate === "refused") throw new RunnerPortError("runner.no_folder_grant", "The runner refuses", false);
    if (fate === "offline") throw new RunnerPortError("runner.offline", "The runner is offline", false);
    const kept = runner.ledger.get(key);
    if (kept) {
      if (kept.stagingId !== pin.stagingId)
        throw new RunnerPortError("runner.bad_request", "Key reused", true);
      return kept.result;
    }
    if (fate === "conflict")
      return {
        status: "conflicted",
        promoted: [],
        rolledBack: [],
        conflicts: [{ path: "a.txt", phase: "preflight", reason: "modified", message: "a.txt changed" }],
      };
    for (const [p, c] of runner.stagings.get(pin.stagingId) ?? []) {
      if (c === null) runner.disk.delete(p);
      else runner.disk.set(p, c);
    }
    runner.applied += 1;
    const res: StagingPromoteResult = {
      status: "promoted",
      promoted: [...(runner.stagings.get(pin.stagingId)?.keys() ?? [])],
      rolledBack: [],
      conflicts: [],
    };
    runner.ledger.set(key, { stagingId: pin.stagingId, result: res });
    if (fate === "lost")
      throw new RunnerPortError("runner.timeout", "The runner did not answer in time", true);
    return res;
  },
  async discard(_where, pin) {
    runner.calls.push(`discard:${pin.stagingId}`);
    if (runner.discardFailures > 0) {
      runner.discardFailures -= 1;
      throw new RunnerPortError("runner.offline", "The runner is offline", false);
    }
    runner.stagings.delete(pin.stagingId);
  },
};

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values({ ...ana, email: "ana@runner-port.test" });
  ws = (await createWorkspace(db, { name: "Dev", context: "", user: ana })).workspaceId;
  await db.insert(schema.sectors).values({ id: sector, workspaceId: ws, name: "Dev", slug: "dev" });
  me = { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" };
  await db.insert(schema.knowledgePages).values({
    id: "pg_ship",
    workspaceId: ws,
    slug: "ship-policy",
    title: "Ship policy",
    docKind: "policy",
    docStatus: "official",
    officialVersion: 1,
    sectorId: sector,
    updatedBy: { type: "person", id: ana.id } as never,
    policySpec: {
      version: 1,
      rules: [
        {
          kind: "compare",
          id: "cap",
          left: { fact: "amount" },
          op: "<=",
          right: { value: 100 },
          message: "Up to 100",
        },
      ],
    } as never,
  });
  deps = { db, now: () => new Date() } as unknown as AppDeps;
});
afterAll(() => opened.close());

beforeEach(async () => {
  runner.calls.length = 0;
  runner.applied = 0;
  runner.disk.clear();
  runner.promoteAs = [];
  runner.discardFailures = 0;
  motor = new ProcessMotor(() => deps, {
    budget,
    executors: { runner: port },
    sweepEveryMs: 0,
    stepsPerSector: 1,
  });
  await motor.start();
});
afterEach(() => motor.stop());

async function run(steps: Record<string, unknown>[], caps?: Record<string, unknown>) {
  const id = newId("prc");
  const edges = steps.slice(1).map((s, i) => ({ from: steps[i]?.id as string, to: s.id as string }));
  const spec = {
    version: 1,
    name: "P",
    triggers: [{ kind: "manual" }],
    entry: steps[0]?.id,
    steps,
    edges,
    ...(caps ? { caps } : {}),
  };
  await deps.db
    .insert(processes)
    .values({ id, workspaceId: ws, sectorId: sector, name: "P", draftSpec: spec as never });
  await publishProcess(deps.db, await processAccess(deps.db, me, id), {
    by: ana.id,
    note: null,
    at: new Date(),
  });
  const go = await motor.launch({
    workspaceId: ws,
    processId: id,
    input: { amount: 1 },
    trigger: "manual",
    startedBy: { type: "person", id: ana.id },
  });
  if (!go.ok) throw new Error(go.reason);
  await motor.idle();
  return go.run.id;
}
const runOf = async (id: string) =>
  (await deps.db.select().from(processRuns).where(eq(processRuns.id, id)))[0];
const stepOf = async (id: string, stepId: string) =>
  (
    await deps.db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, id), eq(processRunSteps.stepId, stepId)))
  ).sort((a, b) => b.attempt - a.attempt)[0];
const itemsOf = (id: string) =>
  deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, id));
async function decide(id: string, choice: "approve" | "reject") {
  const [item] = await itemsOf(id);
  if (!item) throw new Error("no item");
  const noMemory = { writePrecedent: async (): Promise<never> => Promise.reject(new Error("none")) };
  await resolveDecision(deps, { wiki: wikiTxWriter(deps), memory: noMemory }, me, item.id, {
    outcome: "resolved",
    choice,
    note: null,
  });
  await motor.wake(id, "decision");
  await motor.idle();
}

const ci = (argv0: string) => ({
  id: "ci",
  title: "Lint",
  kind: "business_ci",
  config: {
    action: "Ship",
    policyPageIds: ["pg_ship"],
    checks: [{ name: "lint", runnerId: "rnr_1", folder: "/srv/app", argv: [argv0] }],
  },
});
const done = { id: "done", title: "Done", kind: "deterministic_code", config: { source: '{"ok":true}' } };
const write = {
  id: "edit",
  title: "Edit",
  kind: "connector_action",
  config: {
    service: "runner:rnr_1",
    action: "write_files",
    effect: "K2",
    input: { folder: "/srv/app", files: [{ path: "a.txt", content: "new" }] },
  },
};

describe("business_ci checks in the motor", () => {
  test("a pass goes on, a failure blocks with the check's words, one that can't run waits for a person", async () => {
    const ok = await run([ci("pass"), done]);
    expect((await runOf(ok))?.status).toBe("succeeded");
    expect((await stepOf(ok, "ci"))?.output).toMatchObject({
      outcome: "approved",
      checks: [{ name: "lint", outcome: "passed" }],
    });

    const blocked = await run([ci("fail"), done]);
    expect(await runOf(blocked)).toMatchObject({ status: "failed", errorCode: "business_ci.blocked" });
    expect((await runOf(blocked))?.error).toContain(
      'Check "lint" failed: exit code 1; output: lint: 2 errors',
    );
    expect(await itemsOf(blocked)).toEqual([]);

    const gap = await run([ci("offline"), done]);
    expect((await runOf(gap))?.status).toBe("waiting");
    expect((await stepOf(gap, "ci"))?.output).toMatchObject({ outcome: "gap_evidence" });
    const [item] = await itemsOf(gap);
    expect(item).toMatchObject({ kind: "knowledge_gap" });
    expect(JSON.stringify(item)).toContain("could not run: the runner is offline");
    // A yes runs the checks again; one that still can't run fails the step instead of asking twice.
    await decide(gap, "approve");
    expect(await runOf(gap)).toMatchObject({ status: "failed", errorCode: "business_ci.gap_unresolved" });
    expect(runner.calls.filter((c) => c === "check:offline")).toHaveLength(2);
  });
});

describe("staged writes in the motor", () => {
  test("a yes promotes once under process:<run>:<step> and drops what is left of the staging", async () => {
    const id = await run([write]);
    expect((await runOf(id))?.status).toBe("waiting");
    const [item] = await itemsOf(id);
    expect(item).toMatchObject({ kind: "process_ask" });
    const preview = (item?.payload as { preview?: { diff?: string } } | undefined)?.preview;
    expect(preview?.diff).toContain("+new");
    expect(runner.disk.size).toBe(0);
    await decide(id, "approve");
    expect((await runOf(id))?.status).toBe("succeeded");
    expect(runner.disk.get("a.txt")).toBe("new");
    expect(runner.calls.filter((c) => c.startsWith("promote:"))).toEqual([`promote:process:${id}:edit`]);
    expect(runner.calls.at(-1)).toMatch(/^discard:staging-/);
  });

  test("a no discards the staging and promotes nothing", async () => {
    const id = await run([write]);
    await decide(id, "reject");
    expect(await runOf(id)).toMatchObject({ status: "failed", errorCode: "process.effect_rejected" });
    expect(runner.calls.some((c) => c.startsWith("promote:"))).toBe(false);
    expect(runner.calls.filter((c) => c.startsWith("discard:"))).toHaveLength(1);
    expect(runner.disk.size).toBe(0);
  });

  test("a staging whose discard failed stays named on the failed step, and the run's end drops it", async () => {
    const id = await run([write]);
    runner.discardFailures = 1;
    await decide(id, "reject");
    expect(await runOf(id)).toMatchObject({ status: "failed", errorCode: "process.effect_rejected" });
    // The first discard failed; the ended run's sweep read the pin back (an added file: null hashes kept) and
    // dropped it, then forgot it.
    const discards = runner.calls.filter((c) => c.startsWith("discard:"));
    expect(discards).toHaveLength(2);
    expect(runner.stagings.has(String(discards[0]?.slice("discard:".length)))).toBe(false);
    expect(pinOf((await stepOf(id, "edit"))?.output)).toBeNull();
    expect((await stepOf(id, "edit"))?.output).toEqual({
      errorCode: "process.effect_rejected",
      retryable: false,
    });
  });

  test("a cancel discards the staging and promotes nothing", async () => {
    const id = await run([write]);
    await motor.cancel({ id, workspaceId: ws }, { type: "person", id: ana.id });
    await motor.idle();
    expect((await runOf(id))?.status).toBe("canceled");
    expect(runner.calls.filter((c) => c.startsWith("discard:"))).toHaveLength(1);
    expect(runner.calls.some((c) => c.startsWith("promote:"))).toBe(false);
    // The waiting step no longer names a staging: a later look at the ended run asks the runner nothing.
    expect(pinOf((await stepOf(id, "edit"))?.output)).toBeNull();
  });

  test("a staging changed after the person's card is not the one approved: no promote, and it goes", async () => {
    const id = await run([write]);
    const pin = pinOf((await stepOf(id, "edit"))?.output);
    if (!pin) throw new Error("no pin");
    runner.stagings.get(pin.stagingId)?.set("a.txt", "something else");
    await decide(id, "approve");
    expect(await runOf(id)).toMatchObject({ status: "failed", errorCode: "process.staging_changed" });
    expect(runner.calls.some((c) => c.startsWith("promote:"))).toBe(false);
    expect(runner.calls.at(-1)).toBe(`discard:${pin.stagingId}`);
    expect(runner.applied).toBe(0);
  });

  test("a promote refused before it reached the runner releases the key and discards the staging", async () => {
    const id = await run([write]);
    runner.promoteAs = ["refused"];
    await decide(id, "approve");
    expect(await runOf(id)).toMatchObject({ status: "failed", errorCode: "runner.no_folder_grant" });
    expect(
      await deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, `process:${id}:edit`)),
    ).toEqual([]);
    expect(runner.calls.at(-1)).toMatch(/^discard:/);
    expect(runner.applied).toBe(0);
  });

  test("a conflicted promote writes nothing, fails the step and discards the staging", async () => {
    const id = await run([write]);
    runner.promoteAs = ["conflict"];
    await decide(id, "approve");
    expect(await runOf(id)).toMatchObject({ status: "failed", errorCode: "process.staging_conflicted" });
    expect((await runOf(id))?.error).toContain("a.txt changed");
    expect(runner.calls.at(-1)).toMatch(/^discard:/);
    expect(runner.applied).toBe(0);
  });

  test("a promote whose answer was lost is asked again under the same key and never applied twice", async () => {
    const id = await run([write], { maxAttempts: 2 });
    runner.promoteAs = ["lost"];
    await decide(id, "approve");
    for (let i = 0; i < 200 && (await runOf(id))?.status !== "succeeded"; i++) {
      await motor.idle();
      await Bun.sleep(20);
    }
    expect((await runOf(id))?.status).toBe("succeeded");
    const promotes = runner.calls.filter((c) => c.startsWith("promote:"));
    expect(promotes).toEqual([`promote:process:${id}:edit`, `promote:process:${id}:edit`]);
    expect(runner.applied).toBe(1);
    // The second attempt took the claimed key's pin: it staged nothing new and asked no one again.
    expect(runner.calls.filter((c) => c.startsWith("stage:"))).toHaveLength(1);
    expect(await itemsOf(id)).toHaveLength(1);
    const [key] = await deps.db
      .select()
      .from(effectKeys)
      .where(eq(effectKeys.key, `process:${id}:edit`));
    expect(key?.status).toBe("done");
  });

  const settled = async (id: string, statuses: string[]) => {
    for (let i = 0; i < 300 && !statuses.includes(String((await runOf(id))?.status)); i++) {
      await motor.idle();
      await Bun.sleep(20);
    }
  };
  const keyOf = async (id: string) =>
    (
      await deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, `process:${id}:edit`))
    )[0];

  test("a lost promote, then an offline runner on the replay: the key and the staging stay, and a later attempt confirms once", async () => {
    const id = await run([write], { maxAttempts: 3 });
    runner.promoteAs = ["lost", "offline"];
    await decide(id, "approve");
    await settled(id, ["succeeded", "failed"]);
    expect((await runOf(id))?.status).toBe("succeeded");
    const promotes = runner.calls.filter((c) => c.startsWith("promote:"));
    expect(promotes).toEqual(Array(3).fill(`promote:process:${id}:edit`));
    expect(runner.applied).toBe(1);
    expect(runner.disk.get("a.txt")).toBe("new");
    // Nothing was discarded while the write's fate was open: only what is left after the confirmed promote.
    const lastPromote = runner.calls.lastIndexOf(`promote:process:${id}:edit`);
    expect(runner.calls.findIndex((c) => c.startsWith("discard:"))).toBeGreaterThan(lastPromote);
    expect((await keyOf(id))?.status).toBe("done");
  });

  test("a lost promote whose replay is refused or never reaches says the write's fate is unknown and keeps the key and the staging", async () => {
    const refused = await run([write], { maxAttempts: 2 });
    runner.promoteAs = ["lost", "refused"];
    await decide(refused, "approve");
    await settled(refused, ["succeeded", "failed"]);
    expect(await runOf(refused)).toMatchObject({ status: "failed", errorCode: "process.effect_unknown" });
    expect((await runOf(refused))?.error).not.toContain("not written");
    expect((await keyOf(refused))?.status).toBe("pending");
    expect(runner.calls.some((c) => c.startsWith("discard:"))).toBe(false);
    expect(runner.applied).toBe(1);

    runner.calls.length = 0;
    const offline = await run([write], { maxAttempts: 2 });
    runner.promoteAs = ["lost", "offline"];
    await decide(offline, "approve");
    await settled(offline, ["succeeded", "failed"]);
    expect(await runOf(offline)).toMatchObject({ status: "failed", errorCode: "process.runner_unanswered" });
    expect((await keyOf(offline))?.status).toBe("pending");
    // The run's end sweep leaves it too: the staging may hold what the runner could not confirm.
    expect(runner.calls.some((c) => c.startsWith("discard:"))).toBe(false);
  });
});

describe("the hub-backed port", () => {
  /** A runner behind the hub: `staging.create` answers a key it kept with the staging it made then, even a gone one. */
  const box = {
    ledger: new Map<string, string>(),
    stagings: new Map<string, Map<string, string | null>>(),
    calls: [] as { op: string; key?: string }[],
    failWrites: 0,
  };
  let made = 0;
  const hub = {
    async call(
      _runnerId: string,
      op: string,
      args: Record<string, unknown>,
      opts: { idempotencyKey?: string },
    ) {
      box.calls.push({ op, ...(opts.idempotencyKey ? { key: opts.idempotencyKey } : {}) });
      const id = args.stagingId as string;
      switch (op) {
        case "staging.create": {
          const kept = opts.idempotencyKey ? box.ledger.get(opts.idempotencyKey) : undefined;
          if (kept) return { stagingId: kept };
          const stagingId = `staging-p${String(++made).padStart(5, "0")}`;
          box.stagings.set(stagingId, new Map());
          if (opts.idempotencyKey) box.ledger.set(opts.idempotencyKey, stagingId);
          return { stagingId };
        }
        case "staging.write": {
          const files = box.stagings.get(id);
          if (!files) throw new RunnerCallError("not_found", "No staging there");
          if (box.failWrites > 0) {
            box.failWrites -= 1;
            throw new RunnerCallError("internal", "The disk is full");
          }
          files.set(args.path as string, args.content as string | null);
          return {};
        }
        case "staging.diff": {
          const files = box.stagings.get(id);
          if (!files) throw new RunnerCallError("not_found", "No staging there");
          return {
            diff: [...files].map(([p, c]) => `+++ ${p}\n+${c}`).join("\n"),
            truncated: false,
            manifest: [...files].map(([path, c]) => ({
              path,
              change: c === null ? "deleted" : "added",
              baseSha256: null,
              stagedSha256: c === null ? null : sha256Hex(c),
              size: c?.length ?? 0,
            })),
          };
        }
        case "staging.discard":
          if (!box.stagings.delete(id)) throw new RunnerCallError("not_found", "No staging there");
          return {};
        default:
          throw new RunnerCallError("bad_request", `Not here: ${op}`);
      }
    },
  };

  test("a staging discarded under its attempt's key, then the attempt run again: a fresh staging, not the gone one", async () => {
    const { db } = deps;
    await db.insert(schema.runners).values({
      id: "rnr_port",
      workspaceId: ws,
      name: "Box",
      tokenHash: "hash_port",
      storeKey: "k",
      pairedByUserId: ana.id,
    });
    for (const [resourceKind, resourceId] of [
      ["runner", "rnr_port"],
      ["runner_folder", runnerFolderResource("rnr_port", "/srv/app")],
    ] as const)
      await db.insert(schema.sectorGrants).values({
        id: newId("sgr"),
        workspaceId: ws,
        sectorId: sector,
        resourceKind,
        resourceId,
        mode: "write",
      });
    const real = runnerPort(() => ({ ...deps, runners: hub }) as unknown as AppDeps);
    const where = { workspaceId: ws, sectorId: sector };
    const files = [{ path: "sub/a.txt", content: "new" }];
    const write = { runnerId: "rnr_port", folder: "/srv/app", files };
    const key = "process:prun_crash:edit:1:stage";

    // The first run of the attempt fails after creating its staging, and drops it; the step's failure is never
    // recorded (a crash), so the same attempt runs again with the same key.
    box.failWrites = 1;
    const first = await real.stage(where, write, key).catch((err: unknown) => err);
    expect(first).toBeInstanceOf(RunnerPortError);
    const gone = box.ledger.get(key);
    expect(gone && box.stagings.has(gone)).toBe(false);

    const change = await real.stage(where, write, key);
    expect(change.pin.stagingId).not.toBe(gone);
    expect(box.stagings.get(change.pin.stagingId)?.get("sub/a.txt")).toBe("new");
    expect(change.pin.manifest.map((f) => f.path)).toEqual(["sub/a.txt"]);
    // The fresh staging is made without the key, whose ledger entry still names the gone one.
    const creates = box.calls.filter((c) => c.op === "staging.create");
    expect(creates).toEqual([
      { op: "staging.create", key },
      { op: "staging.create", key },
      { op: "staging.create" },
    ]);
  });
});
