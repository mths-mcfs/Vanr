// Processes: a sector's reusable multi-step method, versioned on every publish, and its durable runs.

import type { ActorRef } from "./common.ts";

export type ProcessStatus = "active" | "archived" | "draft" | "paused";

/** A process spec as stored: the engine's `ProcessSpec` validates it. */
export type ProcessSpecDocument = Record<string, unknown>;

export interface Process {
  id: string;
  createdAt: string;
  createdBy: string | null;
  description: string;
  /** The unpublished edit, only for whoever may change the process. */
  draftSpec: ProcessSpecDocument | null;
  name: string;
  pausedReason: string | null;
  sectorId: string;
  status: ProcessStatus;
  updatedAt: string;
  /** The published version new runs start with; null before the first publish. */
  version: number | null;
}

export interface ProcessVersion {
  author: ActorRef;
  createdAt: string;
  n: number;
  note: string | null;
  processId: string;
  restoredFrom: number | null;
  spec: ProcessSpecDocument;
  specHash: string;
}

export type ProcessRunStatus =
  | "canceled"
  | "failed"
  | "paused"
  | "queued"
  | "running"
  | "succeeded"
  | "waiting";

export type ProcessRunMode = "dry_run" | "live";

export type ProcessRunTrigger = "coordinator" | "decision" | "desk" | "event" | "manual" | "routine";

/** What a waiting run waits for. */
export type ProcessWait =
  | { kind: "duration"; stepId: string; until: string }
  | { eventType: string; kind: "event"; stepId: string; until: string | null }
  | { decisionItemId: string; kind: "decision"; stepId: string; until: string | null };

export interface ProcessRun {
  id: string;
  costUsd: number;
  createdAt: string;
  error: string | null;
  errorCode: string | null;
  finishedAt: string | null;
  input: Record<string, unknown>;
  mode: ProcessRunMode;
  output: Record<string, unknown> | null;
  processId: string;
  routineId: string | null;
  sectorId: string;
  startedAt: string | null;
  startedBy: ActorRef | null;
  status: ProcessRunStatus;
  trigger: ProcessRunTrigger;
  /** The version the run started with. */
  version: number;
  wait: ProcessWait | null;
  /** Dry run: the writes the run would do, each with the gate's decision. */
  wouldDo: { decision: string; effect: string; title: string; tool: string }[] | null;
}

export type ProcessRunStepStatus =
  | "canceled"
  | "failed"
  | "pending"
  | "running"
  | "skipped"
  | "succeeded"
  | "waiting";

export interface ProcessRunStep {
  id: string;
  agentRunId: string | null;
  attempt: number;
  costUsd: number;
  decisionItemId: string | null;
  error: string | null;
  finishedAt: string | null;
  input: Record<string, unknown> | null;
  kind: string;
  output: Record<string, unknown> | null;
  runId: string;
  startedAt: string | null;
  status: ProcessRunStepStatus;
  stepId: string;
}

export type ValueBinding =
  | { default?: unknown; fromInput: string; fromStep?: never; path?: never }
  | { default?: unknown; fromInput?: never; fromStep: string; path: string };

export type ProcessCustomerReturnKind = "handoff" | "none" | "reply";

export const PROCESS_CUSTOMER_RETURN_KINDS = [
  "none",
  "reply",
  "handoff",
] as const satisfies readonly ProcessCustomerReturnKind[];

export type ProcessCustomerReturn =
  | { kind: "none"; reason?: string }
  | { kind: "reply"; text: string | ValueBinding }
  | { kind: "handoff"; reason: string | ValueBinding; summary?: string | ValueBinding };

export type ProcessArtifactKind = "base_row" | "decision" | "external" | "file" | "issue" | "wiki_page";

export const PROCESS_ARTIFACT_KINDS = [
  "wiki_page",
  "base_row",
  "file",
  "issue",
  "decision",
  "external",
] as const satisfies readonly ProcessArtifactKind[];

export interface ProcessArtifactRef {
  id: string;
  artifactId: string;
  artifactKind: ProcessArtifactKind;
  createdAt: string;
  processRunId: string;
  sectorId: string;
  stepId: string;
  untrusted: boolean;
}

export interface ProcessDeliverableDecl {
  description?: string;
  destinationId?: string | null;
  key: string;
  kind: ProcessArtifactKind;
  required?: boolean;
  title: string;
}
