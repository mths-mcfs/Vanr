// Sector runner calls recheck live grants; discard skips them only to drop staged files.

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

export interface StagedWrite extends RunnerWriteInput {
  runnerId: string;
}

/** Returns null for non-runner services; rejects unknown actions or malformed inputs. */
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

/** Pinned into gated call input so approval's payload hash binds staging, hashes, and diff. */
export const stagingPinSchema = z.strictObject({
  runnerId: z.string().min(1).max(64),
  folder: z.string().min(1).max(1024),
  stagingId: z.string().regex(/^staging-[A-Za-z0-9]{6}$/),
  diffSha256: z.string().regex(/^[0-9a-f]{64}$/),
  manifest: z.array(manifestEntry).max(MAX_RUNNER_WRITE_FILES),
});
export type StagingPin = z.infer<typeof stagingPinSchema>;

export function pinOf(value: unknown): StagingPin | null {
  const staging =
    typeof value === "object" && value !== null ? (value as { staging?: unknown }).staging : null;
  const parsed = stagingPinSchema.safeParse(staging);
  return parsed.success ? parsed.data : null;
}

/** Field-by-field comparison because jsonb may reorder object keys. */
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
  diff: string;
  truncated: boolean;
}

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

export interface RunnerPort {
  check(where: Where, check: BusinessCiCheck): Promise<CheckRun>;
  stage(where: Where, write: StagedWrite, key: string): Promise<StagedChange>;
  diff(where: Where, pin: StagingPin): Promise<StagedChange>;
  promote(where: Where, pin: StagingPin, key: string): Promise<StagingPromoteResult>;
  discard(where: Where, pin: Pick<StagingPin, "runnerId" | "stagingId">): Promise<void>;
}

const tail = (text: string, n = 400) => (text.length > n ? `…${text.slice(-n)}` : text);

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

export interface CheckFinding {
  outcome: "blocked" | "gap_evidence";
  message: string;
  policyId: null;
  ruleId: null;
  check: string;
}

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
            // Keyed staging was discarded before failure saved; runner ledger returns gone id, so create unkeyed.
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

/** Verifies runner manifest matches requested file paths and hashes exactly (null = delete). */
export function stagedMismatch(write: StagedWrite, manifest: readonly StagingManifestEntry[]): string | null {
  const asked = new Map(write.files.map((f) => [f.path, f.content]));
  for (const entry of manifest) {
    if (!asked.has(entry.path)) return `The runner staged ${entry.path}, which the step does not write`;
    const content = asked.get(entry.path);
    const expected = content === null || content === undefined ? null : sha256Hex(content);
    if (entry.stagedSha256 !== expected) return `The runner staged other content for ${entry.path}`;
  }
  return null;
}
