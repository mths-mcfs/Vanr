// A sector's process on a real runner (G11), end to end on PGlite: the server's motor and executors, the hub, and a
// paired `RunnerClient` with a folder the person opened. No agent is granted to any sector and none runs: the sector
// itself is the runner's principal. Business CI checks go through `validate.run` (a scripted validator stands in for
// the sandbox, which the runner's own tests cover): a pass goes on, a failure blocks, a check that can't run is a
// gap. A staged write shows a person the runner's real diff; a no, a cancel or a revoked grant discards the staging
// and leaves the folder as it was; a yes promotes it once, under `process:<run>:<step>`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { SECTOR_PRINCIPAL_FEATURE } from "@vanr/engine/runner-protocol";
import { RunnerClient } from "@vanr/runner/client";
import { readConfig, writeConfig } from "@vanr/runner/config";
import { type DeviceStart, pair } from "@vanr/runner/pair";
import { type ValidateRunInput, type ValidateRunResult, Validator } from "@vanr/runner/validate-run";
import { and, eq } from "drizzle-orm";
import type { SectorCompleteInput } from "../src/context";
import { resolveDecision } from "../src/decisions/service";
import type { ProcessMotor } from "../src/processes/motor";
import { RunnerCallError } from "../src/runners/hub";
import { authorizeSectorPrincipal, runnerFolderResource } from "../src/runners/sector-scope";
import type { RunningServer } from "../src/server";
import { wikiTxWriter } from "../src/wiki-official";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { type Person, seedWorkspace } from "./seed";
import { passThroughSandbox } from "./tool-run";

const {
  decisionItems,
  effectKeys,
  knowledgePages,
  processes,
  processRuns,
  processRunSteps,
  processVersions,
} = schema;
const { runners, sectorGrants, sectors } = schema;

let server: RunningServer;
let motor: ProcessMotor;
let ana: Person;
let workspaceId = "";
let runnerId = "";
let client: RunnerClient;
let home = "";
let folder = "";
let policyId = "";
let n = 0;

/** What each check asks the sandbox, and the answer its first argument scripts. */
const validations: ValidateRunInput[] = [];
const answer = (argv0: string): ValidateRunResult => {
  const base: ValidateRunResult = {
    outcome: "passed",
    started: true,
    exitCode: 0,
    signal: null,
    stdout: "ok",
    stderr: "",
    outputTruncated: false,
    assertions: [],
    snapshot: { sha256: "0".repeat(64), files: 1, bytes: 1, excluded: [], intact: true },
    durationMs: 5,
  };
  if (argv0 === "fail") return { ...base, outcome: "failed", exitCode: 1, stderr: "3 tests failed" };
  if (argv0 === "nostart") return { ...base, outcome: "failed", started: false, exitCode: null };
  if (argv0 === "slow") return { ...base, outcome: "timed_out", exitCode: null };
  return base;
};
const validator = Object.assign(Object.create(Validator.prototype) as Validator, {
  status: () => ({ state: "on" as const, engine: "bubblewrap" as const, reason: null }),
  run: async (input: ValidateRunInput) => {
    validations.push(input);
    return answer(input.argv[0] ?? "");
  },
});

/** Every runner call the server makes, by op. */
const sent: string[] = [];

beforeAll(async () => {
  server = await startTestServer();
  motor = server.deps.processes as ProcessMotor;
  ana = await signedIn(server, "Ana", "ana@process-runner.test");
  ({ workspaceId } = await seedWorkspace(server, ana));
  home = mkdtempSync(join(tmpdir(), "process-runner-"));
  folder = join(home, "project");
  mkdirSync(folder);
  let confirmed: Promise<unknown> = Promise.resolve();
  const config = await pair({
    server: server.url,
    home,
    workDir: join(home, "work"),
    print: () => {},
    onCode: (start: DeviceStart) => {
      confirmed = ana.browser.json(
        `/api/v1/workspaces/${workspaceId}/runner-pairings/${start.userCode}/confirm`,
        "POST",
        {},
      );
    },
    sleep: async () => {
      await confirmed;
    },
  });
  runnerId = config.runnerId;
  // The person opens the project folder to every agent of the runner, and turns commands on.
  const current = readConfig(home);
  if (!current) throw new Error("no runner config");
  writeConfig(home, {
    ...current,
    access: {
      ...current.access,
      folders: [{ path: folder, agents: [] }],
      tools: { ...current.access.tools, commands: true },
    },
  });
  client = new RunnerClient({
    sandbox: passThroughSandbox(),
    home,
    executors: [],
    browser: null,
    backoffBaseMs: 50,
    validator,
  });
  client.start();
  await client.ready();
  for (let i = 0; i < 500 && !server.deps.runners.has(runnerId, SECTOR_PRINCIPAL_FEATURE); i++)
    await Bun.sleep(10);
  expect(server.deps.runners.has(runnerId, SECTOR_PRINCIPAL_FEATURE)).toBe(true);
  const hub = server.deps.runners;
  const call = hub.call.bind(hub);
  hub.call = ((...args: Parameters<typeof call>) => {
    sent.push(args[1]);
    return call(...args);
  }) as typeof hub.call;
  // A workspace-wide official policy the checks' steps name; its semantic stage approves: only the checks decide.
  policyId = newId("wiki");
  await server.deps.db.insert(knowledgePages).values({
    id: policyId,
    workspaceId,
    slug: "ci-policy",
    title: "Code policy",
    docKind: "policy",
    docStatus: "official",
    officialVersion: 1,
    updatedBy: by() as never,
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
  const complete = server.deps.runtime.completeForSector;
  server.deps.runtime.completeForSector = async (input: SectorCompleteInput) => {
    const res = await complete(input);
    if (input.source !== "review" || !res.ok) return res;
    return {
      ...res,
      text: JSON.stringify({ outcome: "approved", reason: "Within policy", citations: [policyId] }),
    };
  };
}, SERVER_TEST_MS);

afterAll(async () => {
  await client?.stop();
  await server.stop();
  rmSync(home, { recursive: true, force: true });
}, SERVER_TEST_MS);

const by = () => ({ type: "person" as const, id: ana.user.id });
const me = () => ({ workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" });

/** A sector holding the runner and the project folder, and nothing else: no agent, no connection. */
async function grantedSector(grants: { runner?: boolean; folder?: string | null } = {}) {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({ id, workspaceId, name: `S${++n}`, slug: `s-${n}` });
  const add = async (resourceKind: "runner" | "runner_folder", resourceId: string) => {
    const gid = newId("sgr");
    await server.deps.db.insert(sectorGrants).values({
      id: gid,
      workspaceId,
      sectorId: id,
      resourceKind,
      resourceId,
      mode: "use",
      createdBy: ana.user.id,
    });
    return gid;
  };
  const runner = grants.runner === false ? null : await add("runner", runnerId);
  const target = grants.folder === undefined ? folder : grants.folder;
  const folderGrant =
    target === null ? null : await add("runner_folder", runnerFolderResource(runnerId, target));
  return { id, runner, folderGrant };
}

/** Publishes and launches a process of `sectorId` with `steps` in a line, and lets the motor run it as far as it goes. */
async function launch(sectorId: string, steps: Record<string, unknown>[]) {
  const { db } = server.deps;
  const processId = newId("proc");
  await db
    .insert(processes)
    .values({ id: processId, workspaceId, sectorId, name: `P${++n}`, status: "active", version: 1 });
  const edges = steps.slice(1).map((s, i) => ({ from: steps[i]?.id, to: s.id }));
  const spec = { version: 1, name: "P", triggers: [{ kind: "manual" }], entry: steps[0]?.id, steps, edges };
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId,
    processId,
    n: 1,
    spec: spec as never,
    specHash: "0",
    author: by(),
  });
  const go = await motor.launch({
    workspaceId,
    processId,
    input: { amount: 1 },
    startedBy: by(),
    trigger: "manual",
  });
  if (!go.ok) throw new Error(`launch: ${go.reason}`);
  await motor.idle();
  return go.run.id;
}

const runOf = async (id: string) =>
  (await server.deps.db.select().from(processRuns).where(eq(processRuns.id, id)))[0];
const stepOf = async (id: string, stepId: string) =>
  (
    await server.deps.db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, id), eq(processRunSteps.stepId, stepId)))
  ).at(-1);
async function settled(id: string, status: string) {
  for (let i = 0; i < 1_000 && (await runOf(id))?.status !== status; i++) await Bun.sleep(10);
  return runOf(id);
}
const itemsOf = (id: string) =>
  server.deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, id));

const ci = (checks: Record<string, unknown>[]) => ({
  id: "ci",
  title: "Tests pass",
  kind: "business_ci",
  config: { action: "Ship the change", policyPageIds: [policyId], checks },
});
const check = (argv0: string, over: Record<string, unknown> = {}) => ({
  name: "unit",
  runnerId,
  folder,
  argv: [argv0],
  ...over,
});
const after = { id: "done", title: "Done", kind: "deterministic_code", config: { source: '{"done":true}' } };

describe("business_ci checks on the sector's runner", () => {
  test(
    "a passing check lets the run go on; a failing one blocks it with what the check said",
    async () => {
      const s = await grantedSector();
      const before = validations.length;
      const ok = await launch(s.id, [ci([check("pass")]), after]);
      expect(await settled(ok, "succeeded")).toMatchObject({ status: "succeeded" });
      expect(validations.length).toBe(before + 1);
      // The check ran on the granted folder itself, from the sector's own partition of the runner.
      expect(validations.at(-1)?.root).toBe(realpathSync(folder));
      expect(validations.at(-1)?.workDir).toContain(
        join("validate", ".sectors", workspaceId, s.id, "sector"),
      );
      expect((await stepOf(ok, "ci"))?.output).toMatchObject({
        outcome: "approved",
        checks: [{ name: "unit", outcome: "passed", exitCode: 0 }],
      });

      const blocked = await launch(s.id, [ci([check("fail")]), after]);
      const run = await settled(blocked, "failed");
      expect(run?.errorCode).toBe("business_ci.blocked");
      expect(run?.error).toContain('Check "unit" failed: exit code 1');
      expect(run?.error).toContain("3 tests failed");
      // No person releases a block: nothing is queued, and the next step never ran.
      expect(await itemsOf(blocked)).toEqual([]);
      expect(await stepOf(blocked, "done")).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "a check that can't run is a gap for a person: not started, past its time, offline, or no grant",
    async () => {
      const s = await grantedSector();
      await server.deps.db.insert(runners).values({
        id: "rnr_never_online",
        workspaceId,
        name: "Off",
        tokenHash: newId("hash"),
        storeKey: "k",
        pairedByUserId: ana.user.id,
      });
      await server.deps.db.insert(sectorGrants).values([
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: s.id,
          resourceKind: "runner",
          resourceId: "rnr_never_online",
          mode: "use",
          createdBy: ana.user.id,
        },
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: s.id,
          resourceKind: "runner_folder",
          resourceId: runnerFolderResource("rnr_never_online", "/srv/app"),
          mode: "use",
          createdBy: ana.user.id,
        },
      ]);
      const other = await grantedSector({ runner: true, folder: null });
      const cases: [string, Record<string, unknown>, string, boolean][] = [
        [s.id, check("nostart"), "the check did not start", true],
        [s.id, check("slow"), "the check timed out", true],
        [s.id, check("pass", { runnerId: "rnr_never_online", folder: "/srv/app" }), "offline", false],
        [s.id, check("pass", { folder: join(home, "elsewhere") }), "no live grant of this folder", false],
        [other.id, check("pass"), "no live grant of this folder", false],
      ];
      for (const [sectorId, c, why, reachesSandbox] of cases) {
        const before = validations.length;
        const id = await launch(sectorId, [ci([c]), after]);
        expect(await settled(id, "waiting")).toMatchObject({ status: "waiting" });
        expect(validations.length).toBe(before + (reachesSandbox ? 1 : 0));
        const step = await stepOf(id, "ci");
        expect(step?.output).toMatchObject({
          outcome: "gap_evidence",
          checks: [{ name: "unit", outcome: "unavailable" }],
        });
        const [item] = await itemsOf(id);
        expect(item).toMatchObject({ kind: "knowledge_gap", status: "pending" });
        expect(JSON.stringify(item)).toContain(why);
        expect(await stepOf(id, "done")).toBeUndefined();
        await motor.cancel({ id, workspaceId }, by());
      }
    },
    SERVER_TEST_MS,
  );
});

const stagingRoot = (sectorId: string) => join(home, "staging", ".sectors", workspaceId, sectorId, "sector");
const write = (file: string, content: string | null = "new\n") => ({
  id: "edit",
  title: "Edit the project",
  kind: "connector_action",
  config: {
    service: `runner:${runnerId}`,
    action: "write_files",
    effect: "K2",
    input: { folder, files: [{ path: file, content }] },
  },
});

/** Runs a staged write up to the person's card: the run waits, the staging is on the runner, the folder untouched. */
async function staged(sectorId: string, file: string) {
  writeFileSync(join(folder, file), "old\n");
  const id = await launch(sectorId, [write(file)]);
  expect(await settled(id, "waiting")).toMatchObject({ status: "waiting" });
  const step = await stepOf(id, "edit");
  const pin = (step?.output as { staging?: { stagingId: string; diffSha256: string } } | null)?.staging;
  if (!pin) throw new Error("no staging pinned on the waiting step");
  const [item] = await itemsOf(id);
  if (!item) throw new Error("no approval card");
  expect(existsSync(join(stagingRoot(sectorId), pin.stagingId))).toBe(true);
  expect(readFileSync(join(folder, file), "utf8")).toBe("old\n");
  return { id, pin, item };
}

const decide = async (itemId: string, runId: string, choice: "approve" | "reject") => {
  const noMemory = { writePrecedent: async (): Promise<never> => Promise.reject(new Error("no precedent")) };
  await resolveDecision(server.deps, { wiki: wikiTxWriter(server.deps), memory: noMemory }, me(), itemId, {
    outcome: "resolved",
    choice,
    note: null,
  });
  await motor.wake(runId, "decision");
};

async function gone(path: string) {
  for (let i = 0; i < 500 && existsSync(path); i++) await Bun.sleep(10);
  return !existsSync(path);
}

describe("staged writes on the sector's runner folder", () => {
  test(
    "the person's card shows the runner's diff and pins the staging; a no discards it and the folder stays",
    async () => {
      const s = await grantedSector();
      const { id, pin, item } = await staged(s.id, "rejected.txt");
      const payload = item.payload as Record<string, unknown>;
      expect(item).toMatchObject({ kind: "process_ask", status: "pending" });
      expect(payload.tool).toBe(`runner:${runnerId}.write_files`);
      expect(String((payload.preview as { diff?: string }).diff)).toContain("+new");
      expect(String((payload.preview as { body?: string }).body)).toContain(pin.stagingId);
      expect(payload.payloadHash).toMatch(/^[0-9a-f]{64}$/);
      // Another sector granted the same folder can't read, promote or discard this staging.
      const b = await grantedSector();
      const scope = await authorizeSectorPrincipal(server.deps.db, {
        workspaceId,
        sectorId: b.id,
        runnerId,
        folder,
      });
      if (!scope.ok) throw new Error(scope.reason);
      for (const op of ["staging.diff", "staging.promote", "staging.discard"] as const) {
        const out = await server.deps.runners
          .call(runnerId, op, { stagingId: pin.stagingId }, { sector: scope.scope })
          .then(
            () => "went",
            (e) => (e instanceof RunnerCallError ? e.code : String(e)),
          );
        expect(out).toBe("not_found");
      }
      expect(existsSync(join(stagingRoot(s.id), pin.stagingId))).toBe(true);

      await decide(item.id, id, "reject");
      expect((await settled(id, "failed"))?.errorCode).toBe("process.effect_rejected");
      expect(await gone(join(stagingRoot(s.id), pin.stagingId))).toBe(true);
      expect(readFileSync(join(folder, "rejected.txt"), "utf8")).toBe("old\n");
    },
    SERVER_TEST_MS,
  );

  test(
    "a canceled run discards its staging and the folder stays",
    async () => {
      const s = await grantedSector();
      const { id, pin } = await staged(s.id, "canceled.txt");
      await motor.cancel({ id, workspaceId }, by());
      expect(await settled(id, "canceled")).toMatchObject({ status: "canceled" });
      expect(await gone(join(stagingRoot(s.id), pin.stagingId))).toBe(true);
      expect(readFileSync(join(folder, "canceled.txt"), "utf8")).toBe("old\n");
    },
    SERVER_TEST_MS,
  );

  test(
    "a yes promotes the exact staged diff once under process:<run>:<step>; a replay gives the first answer back",
    async () => {
      const s = await grantedSector();
      const { id, pin, item } = await staged(s.id, "approved.txt");
      const promotes = sent.filter((op) => op === "staging.promote").length;
      await decide(item.id, id, "approve");
      expect(await settled(id, "succeeded")).toMatchObject({ status: "succeeded" });
      expect(readFileSync(join(folder, "approved.txt"), "utf8")).toBe("new\n");
      expect(sent.filter((op) => op === "staging.promote").length).toBe(promotes + 1);
      const key = `process:${id}:edit`;
      const [effect] = await server.deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
      expect(effect?.status).toBe("done");
      expect((await stepOf(id, "edit"))?.output).toMatchObject({
        promoted: ["approved.txt"],
        staging: { stagingId: pin.stagingId },
      });
      expect(await gone(join(stagingRoot(s.id), pin.stagingId))).toBe(true);

      // A retry under the same key (a crash after the promote, before its answer was kept) gets the first answer
      // from the runner's ledger and writes nothing again, even after the person edited the file.
      writeFileSync(join(folder, "approved.txt"), "edited by a person\n");
      const scope = await authorizeSectorPrincipal(server.deps.db, {
        workspaceId,
        sectorId: s.id,
        runnerId,
        folder,
      });
      if (!scope.ok) throw new Error(scope.reason);
      const replay = await server.deps.runners.call(
        runnerId,
        "staging.promote",
        { stagingId: pin.stagingId },
        { sector: scope.scope, idempotencyKey: key },
      );
      expect(replay).toMatchObject({ status: "promoted", promoted: ["approved.txt"] });
      expect(readFileSync(join(folder, "approved.txt"), "utf8")).toBe("edited by a person\n");
      // The key for another staging is refused.
      const reused = await server.deps.runners
        .call(
          runnerId,
          "staging.promote",
          { stagingId: "staging-zzzzzz" },
          { sector: scope.scope, idempotencyKey: key },
        )
        .then(
          () => "went",
          (e) => (e instanceof RunnerCallError ? e.code : String(e)),
        );
      expect(reused).toBe("bad_request");
    },
    SERVER_TEST_MS,
  );

  test(
    "a folder grant revoked between the staging and the yes refuses the promote and discards the staging",
    async () => {
      const s = await grantedSector();
      const { id, pin, item } = await staged(s.id, "revoked.txt");
      const promotes = sent.filter((op) => op === "staging.promote").length;
      await server.deps.db
        .update(sectorGrants)
        .set({ revokedAt: new Date() })
        .where(eq(sectorGrants.id, s.folderGrant as string));
      await decide(item.id, id, "approve");
      const run = await settled(id, "failed");
      expect(run?.errorCode).toBe("runner.no_folder_grant");
      expect(sent.filter((op) => op === "staging.promote").length).toBe(promotes);
      expect(await gone(join(stagingRoot(s.id), pin.stagingId))).toBe(true);
      expect(readFileSync(join(folder, "revoked.txt"), "utf8")).toBe("old\n");
      const [effect] = await server.deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, `process:${id}:edit`));
      expect(effect).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector paused before the yes holds the promote; its cancel then discards the staging",
    async () => {
      const s = await grantedSector();
      const { id, pin, item } = await staged(s.id, "paused.txt");
      const promotes = sent.filter((op) => op === "staging.promote").length;
      await server.deps.db.update(sectors).set({ status: "paused" }).where(eq(sectors.id, s.id));
      await decide(item.id, id, "approve");
      expect(await settled(id, "paused")).toMatchObject({ status: "paused" });
      expect(sent.filter((op) => op === "staging.promote").length).toBe(promotes);
      expect(readFileSync(join(folder, "paused.txt"), "utf8")).toBe("old\n");
      await motor.cancel({ id, workspaceId }, by());
      expect(await settled(id, "canceled")).toMatchObject({ status: "canceled" });
      expect(await gone(join(stagingRoot(s.id), pin.stagingId))).toBe(true);
      expect(readFileSync(join(folder, "paused.txt"), "utf8")).toBe("old\n");
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector without the folder grant never reaches the runner: the step fails before any staging",
    async () => {
      const bare = await grantedSector({ folder: null });
      const before = sent.length;
      writeFileSync(join(folder, "never.txt"), "old\n");
      const id = await launch(bare.id, [write("never.txt")]);
      expect((await settled(id, "failed"))?.errorCode).toBe("runner.no_folder_grant");
      expect(sent.slice(before).filter((op) => op.startsWith("staging."))).toEqual([]);
      expect(readFileSync(join(folder, "never.txt"), "utf8")).toBe("old\n");
      expect(existsSync(stagingRoot(bare.id))).toBe(false);
    },
    SERVER_TEST_MS,
  );
});
