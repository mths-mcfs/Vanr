// The dry run of a process as one person asks for it, shared by the HTTP route and the Principal Agent's
// `simulate_process`: the draft (only for whoever may change the process) or a published version, walked against the
// policies the person can read. Nothing is written, called or sent.
import type { Db } from "@vanr/engine/db";
import { validateProcessSpec } from "@vanr/engine/process-spec";
import type { WorkspaceMember } from "../context";
import { conflict, forbidden, HttpError } from "../http";
import { allowedServicesFor, effectTools, policiesFor, toolPoliciesFor } from "./motor";
import { getVersion, type ProcessAccess } from "./service";
import { MAX_INPUT_BYTES, type Simulation, simulateProcess } from "./simulate";

export interface SimulateRequest {
  input: Record<string, unknown>;
  /** A published version; without it (and without `draft`), the current one. */
  version?: number;
  draft?: boolean;
  /** The answer each `wait_decision` step gets, by step id; otherwise `approve`. */
  answers?: Record<string, string>;
}

/** A launch's or a simulation's input past `MAX_INPUT_BYTES` answers 413 before anything runs. */
export function boundedInput(value: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_INPUT_BYTES)
    throw new HttpError(413, "process.input_too_large", `The input passes ${MAX_INPUT_BYTES} bytes`, {
      field: "input",
    });
  return value;
}

export async function simulateFor(
  db: Db,
  access: ProcessAccess,
  me: WorkspaceMember,
  req: SimulateRequest,
): Promise<Simulation> {
  boundedInput(req.input);
  if (req.draft && !access.manage) throw forbidden("Only those who may change the process see its draft");
  const raw = req.draft
    ? access.process.draftSpec
    : (await getVersion(db, access, req.version ?? access.process.version ?? 0).catch(() => null))?.spec;
  if (!raw)
    throw conflict("process.not_published", req.draft ? "There is no draft" : "Publish the process first");
  const checked = validateProcessSpec(raw);
  if (!checked.ok)
    throw new HttpError(400, "process.invalid_spec", "The process can't run yet", { issues: checked.issues });
  // The caller's own reading of the policies: a page they can't read is checked only in a live run.
  const scope = { workspaceId: access.workspaceId, sectorId: access.sectorId };
  const viewer = { workspaceId: me.workspaceId, userId: me.userId };
  return simulateProcess({
    spec: checked.spec,
    input: req.input,
    policies: await policiesFor(db, scope, checked.spec, viewer),
    toolPolicies: await toolPoliciesFor(db, scope, effectTools(checked.spec), viewer),
    allowedServices: await allowedServicesFor(db, scope),
    trigger: "manual",
    ...(req.answers ? { answers: req.answers } : {}),
  });
}
