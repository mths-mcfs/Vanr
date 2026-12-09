// Service ports between server modules built in parallel: each module codes against these interfaces with a
// test double, and the server binds the real implementations at startup. In-process only: nothing here goes
// over the wire, so the client generates no validators for this file.

import type { ActorRef } from "./common.ts";
import type { CoverageWindow, KnowledgeCoverage } from "./decisions.ts";
import type { MemoryKind } from "./memory.ts";
import type { ProcessRunMode, ProcessRunStatus, ProcessRunTrigger } from "./processes.ts";
import type { SectorGrantMode } from "./sectors.ts";
import type { WikiDocKind, WikiDocStatus, WikiPolicySpec } from "./wiki.ts";

// ---- Sector budget ----

export interface SectorBudgetStatus {
  /** Null when the sector has no monthly cap. */
  limitUsd: number | null;
  paused: boolean;
  /** `2026-12`. */
  period: string;
  /** Null when the sector has no monthly cap. */
  remainingUsd: number | null;
  reservedUsd: number;
  sectorId: string;
  spentUsd: number;
}

export type SectorBudgetCheck =
  | { ok: true; status: SectorBudgetStatus }
  | { ok: false; reason: "budget" | "paused"; status: SectorBudgetStatus };

export interface SectorBudgetPort {
  status(input: { workspaceId: string; sectorId: string; at: Date }): Promise<SectorBudgetStatus>;
  /** Whether a call estimated at `estimateUsd` fits the sector now. It reserves nothing. */
  check(input: {
    workspaceId: string;
    sectorId: string;
    estimateUsd: number;
    at: Date;
  }): Promise<SectorBudgetCheck>;
}

// ---- Sector credentials ----

/** Who owns a credential an action may use. */
export type CredentialOwner = "agent" | "sector" | "workspace";

export interface CredentialCandidate {
  /** Id of the connection, mailbox, database or credential. */
  id: string;
  kind: "connection" | "credential" | "database" | "mailbox";
  label: string;
  /** The sector grant's mode when `owner === "sector"` (`read` limits connector access to read tools). */
  mode?: SectorGrantMode;
  owner: CredentialOwner;
  /** The service it reaches (`github`, `gmail`, a database id). */
  service: string;
}

export interface SectorCredentialPort {
  /**
   * The credentials for `service`, most specific first. With a sector: the sector's, then the agent's own, then
   * the workspace's. Without one: the agent's own, then the workspace's.
   */
  candidates(input: {
    workspaceId: string;
    sectorId: string | null;
    agentId: string | null;
    service: string;
  }): Promise<CredentialCandidate[]>;
  /** Whether the credential is still granted when a queued action continues. */
  revalidate(input: {
    workspaceId: string;
    sectorId: string | null;
    agentId: string | null;
    credential: CredentialCandidate;
  }): Promise<boolean>;
}

// ---- Process launch ----

export interface ProcessLaunchInput {
  /** One run per key and process: a retried launch returns the first run. */
  dedupeKey?: string | null;
  input: Record<string, unknown>;
  mode?: ProcessRunMode;
  processId: string;
  routineExecutionId?: string | null;
  routineId?: string | null;
  sourceEventId?: string | null;
  startedBy: ActorRef | null;
  trigger: ProcessRunTrigger;
  /**
   * Outside content started it (flag A: a webhook, an email, an untrusted event). The run reads it back from what
   * the launch points at (`sourceEventId`, `routineExecutionId` or a desk trigger), so an untrusted launch without
   * any of them is refused.
   */
  untrusted?: boolean;
  workspaceId: string;
}

export interface ProcessRunRef {
  id: string;
  processId: string;
  sectorId: string;
  status: ProcessRunStatus;
  version: number;
}

export type ProcessLaunchResult =
  | { ok: true; duplicate: boolean; run: ProcessRunRef }
  | { ok: false; reason: "budget" | "not_found" | "not_published" | "process_paused" | "sector_paused" };

export interface ProcessLaunchPort {
  launch(input: ProcessLaunchInput): Promise<ProcessLaunchResult>;
}

// ---- External FAQ ----

/** The `faq_external` pages of a sector compiled into one block a customer channel can cache. */
export interface CompiledFaqPackage {
  compiledAt: Date;
  /** SHA-256 of `text`: the cache key. */
  hash: string;
  pageIds: string[];
  sectorId: string | null;
  text: string;
  workspaceId: string;
}

export interface FaqCompilerPort {
  compileExternalFaqPackage(input: {
    workspaceId: string;
    sectorId: string | null;
  }): Promise<CompiledFaqPackage>;
}

// ---- Precedents ----

/** A past decision kept in a sector's or a process's memory. */
export interface Precedent {
  id: string;
  confidence: number;
  kind: MemoryKind;
  path: string | null;
  processId: string | null;
  sectorId: string;
  text: string;
  validFrom: Date | null;
  validUntil: Date | null;
}

export interface PrecedentPort {
  /** Precedents valid at `at`: the process's first, then the sector's. */
  find(input: {
    workspaceId: string;
    sectorId: string;
    processId: string | null;
    query: string;
    at: Date;
    limit?: number;
  }): Promise<Precedent[]>;
}

// ---- Coverage ----

export interface CoveragePort {
  coverage(input: {
    workspaceId: string;
    sectorId: string | null;
    window: CoverageWindow;
    at: Date;
  }): Promise<KnowledgeCoverage>;
}

// ---- Writers inside a caller's transaction ----

/**
 * A write done inside the caller's transaction. `afterCommit` runs what must wait for the commit (search
 * index, live updates): the caller runs it once the transaction committed, and never after a rollback.
 */
export interface TxWrite<T> {
  afterCommit: () => Promise<void>;
  value: T;
}

export interface WikiTxPageWrite {
  actor: ActorRef;
  /**
   * The person an agent `actor` writes for: a change of kind, sector or status takes that person's authority (in
   * the sector, or its governor). An agent with none changes none of them.
   */
  requesterUserId?: string | null;
  body: string;
  docKind?: WikiDocKind;
  docStatus?: WikiDocStatus;
  /** Null creates a page. */
  pageId: string | null;
  policySpec?: WikiPolicySpec | null;
  sectorId?: string | null;
  title: string;
  /** The version the edit was made over: another edit first fails the write. */
  version?: number;
  workspaceId: string;
}

/** Writes wiki pages with the same access checks as the wiki, in the transaction it is given. */
export interface WikiTxWriterPort<Tx> {
  writePage(tx: Tx, input: WikiTxPageWrite): Promise<TxWrite<{ pageId: string; version: number }>>;
}

export interface PrecedentWrite {
  actor: ActorRef;
  /**
   * The person an agent `actor` writes for: the precedent takes that person's authority (the sector's lead or an
   * admin). An agent with none writes nothing.
   */
  requesterUserId?: string | null;
  kind: MemoryKind;
  path: string | null;
  /** Null keeps the precedent at the sector. */
  processId: string | null;
  sectorId: string;
  text: string;
  /** Item the new precedent supersedes. */
  supersedes?: string | null;
  validFrom?: Date | null;
  workspaceId: string;
}

/** Writes sector and process precedents with their versions, in the transaction it is given. */
export interface MemoryTxWriterPort<Tx> {
  writePrecedent(tx: Tx, input: PrecedentWrite): Promise<TxWrite<{ memoryId: string }>>;
}
