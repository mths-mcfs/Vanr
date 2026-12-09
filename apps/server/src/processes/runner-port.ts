// The process motor's runner: a sector's `business_ci` checks (`validate.run`) and its reversible file edits
// (`staging.*`) on a runner folder granted to it, run by the sector itself with no agent and no bot account (G11).
//
// - Every call reads the sector's live grants first (`authorizeSectorPrincipal`): an active sector, a live `runner`
//   grant on a runner still in the workspace, and the folder among its live `runner_folder` grants. A revoked grant,
//   or a paused or archived sector, refuses the next call, a promote after a person's approval included.
// - A discard is the one call that skips those checks: it only drops what the sector staged, in the runner's own
//   home (`removalSectorScope`), so a revoked grant never leaves a staging behind.
// - A staged write is a `connector_action` on the service `runner:<runnerId>` with the action `write_files` and the
//   input `{ folder, files: [{ path, content }] }` (`content: null` deletes the file). The motor stages it before
//   the effect gate, shows the person the runner's real diff, and pins the staging id, each file's staged hash and
//   the diff's hash in the approval's payload hash: what the person approves is exactly what gets promoted.

import { sha256Hex } from "@vanr/engine/ids";
import {
  type BusinessCiCheck,
  MAX_RUNNER_WRITE_FILES,
  type ProcessStep,
  RUNNER_WRITE_ACTION,
  type RunnerWriteInput,
  runnerOfService,
  runnerWriteInputSchema,
} from "@vanr/engine/process-spec";
import type {
  StagingManifestEntry,
  StagingPromoteResult,
  ValidateRunResult,
} from "@vanr/engine/runner-protocol";
import { z } from "zod";
import type { AppDeps } from "../context";
import { RunnerCallError } from "../runners/hub";
import { authorizeSectorPrincipal, removalSectorScope } from "../runners/sector-scope";

/** A step's reversible write: the runner, one of the sector's granted folders on it, and each file's new text. */
export interface StagedWrite extends RunnerWriteInput {
  runnerId: string;
}

/**
 * The staged write a `connector_action` step asks for, or null when its service is no runner. A runner step with
 * another action, or an input of another shape, is an error: nothing about it is guessed (the spec refuses both).
 */
export function stagedWriteOf(
  step: Extract<ProcessStep, { kind: "connector_action" }>,
): { ok: true; write: StagedWrite } | { ok: false; error: string } | null {
  const runnerId = runnerOfService(step.config.service);
  if (!runnerId) return null;
  if (step.config.action !== RUNNER_WRITE_ACTION)
    return { ok: false, error: `A runner step only takes the action "${RUNNER_WRITE_ACTION}"` };
  const input = runnerWriteInputSchema.safeParse(step.config.input ?? {});
  if (!input.success) return { ok: false, error: z.prettifyError(input.error) };
  return { ok: true, write: { runnerId, ...input.data } };
}

const manifestEntry = z.strictObject({
  path: z.string(),
  change: z.enum(["added", "modified", "deleted"]),
  baseSha256: z.string().nullable(),
  stagedSha256: z.string().nullable(),
  size: z.number(),
});

/**
 * What a person approves about a staging: where it is, each file's change with the hash of the content it stages,
 * and the hash of the diff they read. It goes into the gated call's input, so the approval's payload hash pins it.
 */
export const stagingPinSchema = z.strictObject({
  runnerId: z.string().min(1).max(64),
  folder: z.string().min(1).max(1024),
  stagingId: z.string().regex(/^staging-[A-Za-z0-9]{6}$/),
  diffSha256: z.string().regex(/^[0-9a-f]{64}$/),
  manifest: z.array(manifestEntry).max(MAX_RUNNER_WRITE_FILES),
});
export type StagingPin = z.infer<typeof stagingPinSchema>;

/** The pin a step row or an effect key keeps under `staging`; null when there is none or it is not one. */
export function pinOf(value: unknown): StagingPin | null {
  const staging =
    typeof value === "object" && value !== null ? (value as { staging?: unknown }).staging : null;
  const parsed = stagingPinSchema.safeParse(staging);
  return parsed.success ? parsed.data : null;
}

/**
 * The same staged changes: same staging, same files with the same content, same diff. Field by field: a pin read
 * back from jsonb has its keys in another order.
 */
export const samePin = (a: StagingPin, b: StagingPin) =>
  a.runnerId === b.runnerId &&
  a.folder === b.folder &&
  a.stagingId === b.stagingId &&
  a.diffSha256 === b.diffSha256 &&
  a.manifest.length === b.manifest.length &&
  a.manifest.every((x, i) => {
    const y = b.manifest[i];
    return (
      !!y &&
      x.path === y.path &&
      x.change === y.change &&
      x.baseSha256 === y.baseSha256 &&
      x.stagedSha256 === y.stagedSha256 &&
      x.size === y.size
    );
  });

export interface StagedChange {
  pin: StagingPin;
  /** The runner's diff (secrets masked), cut at its own limit. */
  diff: string;
  truncated: boolean;
}

/** What a check came to: `failed` ran and said no; `unavailable` never gave an answer about the work. */
export type CheckRun =
  | { name: string; outcome: "passed"; exitCode: number | null; durationMs: number }
  | {
      name: string;
      outcome: "failed";
      exitCode: number | null;
      failedAssertions: string[];
      output: string;
      durationMs: number;
    }
  | { name: string; outcome: "unavailable"; reason: string };

/** A refusal or a failure of a runner call; `reached: false` proves nothing of it happened on the runner. */
export class RunnerPortError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reached: boolean,
  ) {
    super(message);
  }
}

interface Where {
  workspaceId: string;
  sectorId: string;
  signal?: AbortSignal;
}

/** The sector's runner, for the motor. Each call rereads the sector's grants; none takes an agent. */
export interface RunnerPort {
  /** One `business_ci` check. Never throws: anything that stops it from answering is `unavailable`. */
  check(where: Where, check: BusinessCiCheck): Promise<CheckRun>;
  /** A new staging with the write's files (one per `key`: a retry under it gets the same staging), and its diff. */
  stage(where: Where, write: StagedWrite, key: string): Promise<StagedChange>;
  /** The staging's changes as they are now. */
  diff(where: Where, pin: StagingPin): Promise<StagedChange>;
  /** Promotes the staging once under `key`: a retry with it gets the first answer back. */
  promote(where: Where, pin: StagingPin, key: string): Promise<StagingPromoteResult>;
  /** Drops the staging, even after the sector lost its grants; one already gone is fine. */
  discard(where: Where, pin: Pick<StagingPin, "runnerId" | "stagingId">): Promise<void>;
}

/** The tail of a check's output a person reads in a finding: the runner already masked secrets in it. */
const tail = (text: string, n = 400) => (text.length > n ? `…${text.slice(-n)}` : text);

/** A validation's answer as a check's outcome: only a check that started and finished can pass or fail. */
export function checkRunOf(name: string, r: ValidateRunResult): CheckRun {
  if (!r.started || r.outcome === "timed_out" || r.outcome === "canceled")
    return {
      name,
      outcome: "unavailable",
      reason: !r.started ? "the check did not start" : `the check ${r.outcome.replace("_", " ")}`,
    };
  if (r.outcome === "passed")
    return { name, outcome: "passed", exitCode: r.exitCode, durationMs: r.durationMs };
  return {
    name,
    outcome: "failed",
    exitCode: r.exitCode,
    failedAssertions: r.assertions.filter((a) => !a.passed).map((a) => a.kind),
    output: tail(r.stderr.trim() || r.stdout.trim()),
    durationMs: r.durationMs,
  };
}

/** A Business CI finding about a check, shaped like a policy's finding (no policy, no rule) plus the check's name. */
export interface CheckFinding {
  outcome: "blocked" | "gap_evidence";
  message: string;
  policyId: null;
  ruleId: null;
  check: string;
}

/** A Business CI finding for each check that did not pass: a failure blocks, a check that can't run is a gap. */
export function checkFindings(runs: readonly CheckRun[]): CheckFinding[] {
  return runs.flatMap((r): CheckFinding[] => {
    if (r.outcome === "passed") return [];
    if (r.outcome === "unavailable")
      return [
        {
          outcome: "gap_evidence",
          message: `Check "${r.name}" could not run: ${r.reason}`.slice(0, 1_000),
          policyId: null,
          ruleId: null,
          check: r.name,
        },
      ];
    const why = [
      `exit code ${r.exitCode ?? "none"}`,
      ...r.failedAssertions.map((a) => `assertion ${a} failed`),
      ...(r.output ? [`output: ${r.output}`] : []),
    ].join("; ");
    return [
      {
        outcome: "blocked",
        message: `Check "${r.name}" failed: ${why}`.slice(0, 1_000),
        policyId: null,
        ruleId: null,
        check: r.name,
      },
    ];
  });
}

const REFUSED: Record<string, string> = {
  not_found: "the sector is gone",
  archived: "the sector is archived",
  paused: "the sector is paused",
  no_runner_grant: "the sector holds no live grant of this runner",
  runner_gone: "the runner was revoked or removed",
  no_folder_grant: "the sector holds no live grant of this folder on the runner",
  too_many_grants: "the sector has more grants than a runner request carries",
};

const callError = (err: unknown): RunnerPortError =>
  err instanceof RunnerCallError
    ? new RunnerPortError(`runner.${err.code}`, err.message, err.reached)
    : new RunnerPortError("runner.error", err instanceof Error ? err.message : String(err), true);

/** The hub-backed port: the sector's principal on each call, from its live grants. */
export function runnerPort(getDeps: () => AppDeps): RunnerPort {
  const scopeFor = async (where: Where, runnerId: string, folder: string) => {
    const res = await authorizeSectorPrincipal(getDeps().db, {
      workspaceId: where.workspaceId,
      sectorId: where.sectorId,
      runnerId,
      folder,
    });
    if (!res.ok)
      throw new RunnerPortError(`runner.${res.reason}`, `The runner refuses: ${REFUSED[res.reason]}`, false);
    return res.scope;
  };
  const call = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      throw callError(err);
    }
  };
  const diffOf = async (
    where: Where,
    runnerId: string,
    folder: string,
    stagingId: string,
  ): Promise<StagedChange> => {
    const sector = await scopeFor(where, runnerId, folder);
    const res = await call(() =>
      getDeps().runners.call<
        "staging.diff",
        { manifest: StagingManifestEntry[]; diff: string; truncated: boolean }
      >(
        runnerId,
        "staging.diff",
        { stagingId },
        { sector, ...(where.signal ? { signal: where.signal } : {}) },
      ),
    );
    return {
      pin: { runnerId, folder, stagingId, diffSha256: sha256Hex(res.diff), manifest: res.manifest },
      diff: res.diff,
      truncated: res.truncated,
    };
  };
  const port: RunnerPort = {
    async check(where, check) {
      try {
        const sector = await scopeFor(where, check.runnerId, check.folder);
        const r = await getDeps().runners.call<"validate.run", ValidateRunResult>(
          check.runnerId,
          "validate.run",
          {
            argv: check.argv,
            path: check.folder,
            ...(check.env ? { env: check.env } : {}),
            ...(check.assertions ? { assertions: check.assertions } : {}),
            ...(check.timeoutSeconds ? { timeoutSeconds: check.timeoutSeconds } : {}),
          },
          { sector, ...(where.signal ? { signal: where.signal } : {}) },
        );
        return checkRunOf(check.name, r);
      } catch (err) {
        const e = err instanceof RunnerPortError ? err : callError(err);
        return { name: check.name, outcome: "unavailable", reason: e.message.slice(0, 300) };
      }
    },
    async stage(where, write, key) {
      const sector = await scopeFor(where, write.runnerId, write.folder);
      const hub = getDeps().runners;
      const signal = where.signal ? { signal: where.signal } : {};
      const create = (idempotencyKey?: string) =>
        call(() =>
          hub.call<"staging.create", { stagingId: string }>(
            write.runnerId,
            "staging.create",
            { path: write.folder },
            { sector, ...(idempotencyKey ? { idempotencyKey } : {}), ...signal },
          ),
        );
      const put = (stagingId: string, f: StagedWrite["files"][number]) =>
        call(() =>
          hub.call(
            write.runnerId,
            "staging.write",
            { stagingId, path: f.path, content: f.content, encoding: "utf8" },
            { sector, ...signal },
          ),
        );
      let { stagingId } = await create(key);
      try {
        const [first, ...rest] = write.files;
        if (first)
          try {
            await put(stagingId, first);
          } catch (err) {
            if (!(err instanceof RunnerPortError && err.code === "runner.not_found")) throw err;
            // The key's staging is gone: an earlier run of this attempt discarded it and stopped before the step
            // could record failing, and the runner's ledger still answers the key with it. A fresh one, unkeyed.
            ({ stagingId } = await create());
            await put(stagingId, first);
          }
        for (const f of rest) await put(stagingId, f);
        const change = await diffOf(where, write.runnerId, write.folder, stagingId);
        const mismatch = stagedMismatch(write, change.pin.manifest);
        if (mismatch) throw new RunnerPortError("runner.staging_mismatch", mismatch, false);
        return change;
      } catch (err) {
        await port.discard(where, { runnerId: write.runnerId, stagingId }).catch(() => {});
        throw err;
      }
    },
    diff: (where, pin) => diffOf(where, pin.runnerId, pin.folder, pin.stagingId),
    async promote(where, pin, key) {
      const sector = await scopeFor(where, pin.runnerId, pin.folder);
      return call(() =>
        getDeps().runners.call<"staging.promote", StagingPromoteResult>(
          pin.runnerId,
          "staging.promote",
          { stagingId: pin.stagingId },
          { sector, idempotencyKey: key, ...(where.signal ? { signal: where.signal } : {}) },
        ),
      );
    },
    async discard(where, pin) {
      const sector = await removalSectorScope(getDeps().db, {
        workspaceId: where.workspaceId,
        sectorId: where.sectorId,
        agentId: null,
        runnerId: pin.runnerId,
      });
      if (!sector) throw new RunnerPortError("runner.not_found", "The sector is gone", false);
      try {
        await getDeps().runners.call(
          pin.runnerId,
          "staging.discard",
          { stagingId: pin.stagingId },
          { sector },
        );
      } catch (err) {
        if (err instanceof RunnerCallError && err.code === "not_found") return;
        throw callError(err);
      }
    },
  };
  return port;
}

/**
 * Why the runner's manifest is not exactly the write asked for, or null when it is: every staged path is one of the
 * write's files, with the hash of that file's text (or deleted where the text is null).
 */
export function stagedMismatch(write: StagedWrite, manifest: readonly StagingManifestEntry[]): string | null {
  // The spec takes only plain paths (no `.`, `..` or empty parts), which the runner keeps as they are.
  const asked = new Map(write.files.map((f) => [f.path, f.content]));
  for (const entry of manifest) {
    if (!asked.has(entry.path)) return `The runner staged ${entry.path}, which the step does not write`;
    const content = asked.get(entry.path);
    const expected = content === null || content === undefined ? null : sha256Hex(content);
    if (entry.stagedSha256 !== expected) return `The runner staged other content for ${entry.path}`;
  }
  return null;
}
