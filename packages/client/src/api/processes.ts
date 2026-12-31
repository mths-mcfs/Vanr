import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import type { Infer } from "../schema.ts";
import * as s from "../schema.ts";
import { ProcessDraft, ProcessPublished, ProcessRunPage, ProcessSaved, ProcessSimulation } from "./shapes.ts";

const W = "/api/v1/workspaces/:workspaceId/processes" as const;
const P = `${W}/:processId` as const;
const R = `${P}/runs/:runId` as const;
const One = s.field("process", C.Process);
const Run = s.field("run", C.ProcessRun);

export const ProcessLastRunSummary = s.object({
  lastRun: s.nullable(
    s.object({
      id: s.string,
      status: C.ProcessRunStatus,
      createdAt: s.string,
      finishedAt: s.nullable(s.string),
    }),
  ),
  failedCount7d: s.number,
  waitingCount: s.number,
  waitingDecisionCount: s.number,
});
export type ProcessLastRunSummary = Infer<typeof ProcessLastRunSummary>;

export const ProcessListItem = s.merge(
  C.Process,
  s.object({
    lastRunSummary: s.optional(ProcessLastRunSummary),
    publishedTriggers: s.optional(s.nullable(s.array(s.unknown))),
  }),
);
export type ProcessListItem = Infer<typeof ProcessListItem>;

export interface CreateProcessBody {
  sectorId: string;
  name: string;
  description?: string;
  spec?: unknown;
}

export interface DraftProcessBody {
  sectorId: string;
  description: string;
  name?: string;
  language?: "en" | "pt";
}

export interface SimulateProcessBody {
  input?: Record<string, unknown>;
  version?: number;
  draft?: boolean;
  answers?: Record<string, string>;
}

export interface StartProcessRunBody {
  input?: Record<string, unknown>;
  mode?: T.ProcessRunMode;
  dedupeKey?: string;
}

export const processes = {
  listProcesses: e("GET", W, s.field("processes", s.array(ProcessListItem))).query<{
    sectorId?: string;
    archived?: "0" | "1";
  }>(),
  createProcess: e("POST", W, ProcessSaved).body<CreateProcessBody>(),
  createProcessDraft: e("POST", `${W}/draft`, ProcessDraft).body<DraftProcessBody>(),
  getProcess: e("GET", P, One),
  updateProcess: e("PATCH", P, ProcessSaved).body<{
    name?: string;
    description?: string;
    draftSpec?: unknown;
  }>(),
  deleteProcess: e("DELETE", P, NOTHING),
  publishProcess: e("POST", `${P}/publish`, ProcessPublished).body<{ note?: string | null }>(),
  listProcessVersions: e("GET", `${P}/versions`, s.field("versions", s.array(C.ProcessVersion))),
  getProcessVersion: e("GET", `${P}/versions/:n`, s.field("version", C.ProcessVersion)),
  restoreProcessVersion: e("POST", `${P}/versions/:n/restore`, ProcessPublished).body<{
    note?: string | null;
  }>(),
  pauseProcess: e("POST", `${P}/pause`, One).body<{ reason?: string | null }>(),
  resumeProcess: e("POST", `${P}/resume`, One),
  archiveProcess: e("POST", `${P}/archive`, One),
  simulateProcess: e(
    "POST",
    `${P}/simulate`,
    s.field("simulation", ProcessSimulation),
  ).body<SimulateProcessBody>(),
  startProcessRun: e(
    "POST",
    `${P}/runs`,
    s.object({ run: C.ProcessRun, duplicate: s.boolean }),
  ).body<StartProcessRunBody>(),
  listProcessRuns: e("GET", `${P}/runs`, ProcessRunPage).query<{
    status?: T.ProcessRunStatus;
    cursor?: string;
    limit?: number;
  }>(),
  getProcessRun: e("GET", R, Run),
  listProcessRunSteps: e("GET", `${R}/steps`, s.field("steps", s.array(C.ProcessRunStep))),
  cancelProcessRun: e("POST", `${R}/cancel`, Run),
  resumeProcessRun: e("POST", `${R}/resume`, Run),
};
