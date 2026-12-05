// Copyright 2026 The agent-code-mode authors
// Copyright 2026 OnlyTerp (https://github.com/OnlyTerp)
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Runner Local Code Mode:
// - Added bounded per-execution workspace file journal with post-mutation revision verification
//   (dev/ino/size/SHA-256), atomic restore (temp file + rename), and retained conflict reporting.
// - Added explicit rollback-boundary tracking for non-journaled side effects (`bash` commands).

import { closeSync, lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { CodeModeMutationSummary, CodeModeUndoBoundary } from "@vanr/engine/runner-protocol";
import { inside, RunnerError } from "../access";
import {
  atomicWriteFileSafe,
  ConcurrentFileConflictError,
  type FileRevision,
  openRegularFileSafe,
  readBoundedFromFd,
  revisionsEqual,
  sha256Hex,
  verifyDirectorySafe,
} from "./fs-safe";

export const JOURNAL_MAX_ENTRIES = 200;
export const JOURNAL_MAX_BYTES = 16 * 1024 * 1024;

interface ExistingSnapshot {
  readonly kind: "existing";
  readonly realPath: string;
  readonly displayPath: string;
  readonly stopRoot: string;
  readonly bytes: Buffer;
  readonly mode: number;
  readonly preIdentity: FileRevision;
  post: FileRevision;
}

interface CreatedSnapshot {
  readonly kind: "created";
  readonly realPath: string;
  readonly displayPath: string;
  readonly stopRoot: string;
  /** Ancestor directories created for this file, shallowest-first (reverted deepest-first). */
  readonly createdDirs: string[];
  post: FileRevision;
}

type JournalEntry = ExistingSnapshot | CreatedSnapshot;

export interface UndoStep {
  readonly path: string;
  readonly action: "restored" | "removed";
}

export interface UndoConflict {
  readonly path: string;
  readonly reason: "modified_externally" | "missing" | "invalid_file" | "io_error" | "cancelled";
  readonly message: string;
}

export interface UndoResult {
  readonly reverted: UndoStep[];
  readonly revertedCount: number;
  readonly skipped: UndoConflict[];
  readonly skippedCount: number;
  readonly remainingCount: number;
  readonly bashRan: boolean;
  readonly bashCalls: number;
  readonly rollbackBoundary: {
    readonly journaledFileOpsReverted: boolean;
    readonly bashEffectsReverted: false;
    readonly scratchFilesExcluded: true;
    readonly note: string;
  };
}

/**
 * Verifies the live file on disk STILL matches Code Mode's recorded post-mutation revision
 * (canonical non-symlink path, regular single-link file, matching dev/ino/size/SHA-256).
 */
function verifyMatchesRevision(
  stopRoot: string,
  realPath: string,
  displayPath: string,
  expected: FileRevision,
): { ok: true } | { ok: false; reason: UndoConflict["reason"]; message: string } {
  let opened: ReturnType<typeof openRegularFileSafe>;
  try {
    opened = openRegularFileSafe(stopRoot, realPath, displayPath);
  } catch (err) {
    if (err instanceof RunnerError) {
      if (err.code === "not_found") {
        return {
          ok: false,
          reason: "missing",
          message: `${displayPath} no longer exists; snapshot retained`,
        };
      }
      return { ok: false, reason: "invalid_file", message: err.message };
    }
    return {
      ok: false,
      reason: "io_error",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const { stat } = opened;
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size !== expected.size) {
      return {
        ok: false,
        reason: "modified_externally",
        message: `${displayPath} was modified after Code Mode wrote it; external edits preserved`,
      };
    }
    const maxLen = Number(expected.size);
    const { bytes, truncated } = readBoundedFromFd(opened.fd, maxLen);
    if (truncated || BigInt(bytes.byteLength) !== expected.size || sha256Hex(bytes) !== expected.sha256) {
      return {
        ok: false,
        reason: "modified_externally",
        message: `${displayPath} content diverged from Code Mode's last revision; external edits preserved`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: "io_error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Per-execution mutation journal for workspace `write` and `edit` calls.
 * Records exact post-mutation file identities (`dev`, `ino`, `size`, SHA-256), verifies before
 * restoring atomically in reverse chronological order, and retains/reports conflicted or failed
 * entries rather than clobbering intervening edits or discarding snapshots.
 */
export class FileJournal {
  #entries: JournalEntry[] = [];
  #storedBytes = 0;
  #revertedTotal = 0;
  #undoCalls = 0;
  #bashCalls = 0;

  get bashCalls(): number {
    return this.#bashCalls;
  }

  get bashRan(): boolean {
    return this.#bashCalls > 0;
  }

  get remainingCount(): number {
    return this.#entries.length;
  }

  recordBash(): void {
    this.#bashCalls++;
  }

  /**
   * Reserves space for an existing-file mutation using bytes and revision ALREADY read from the
   * single opened file descriptor. Returns a commit callback accepting the post-mutation revision.
   */
  prepareExisting(input: {
    readonly realPath: string;
    readonly displayPath: string;
    readonly stopRoot: string;
    readonly bytes: Buffer;
    readonly preIdentity: FileRevision;
  }): (post: FileRevision) => void {
    if (this.#entries.length >= JOURNAL_MAX_ENTRIES) {
      throw new Error(`File mutation journal limit reached (${JOURNAL_MAX_ENTRIES} writes/edits per run)`);
    }
    if (this.#storedBytes + input.bytes.byteLength > JOURNAL_MAX_BYTES) {
      throw new Error(
        `File mutation journal size limit reached (${JOURNAL_MAX_BYTES} bytes); call undo() or split the task`,
      );
    }
    return (post: FileRevision) => {
      this.#entries.push({
        kind: "existing",
        realPath: input.realPath,
        displayPath: input.displayPath,
        stopRoot: input.stopRoot,
        bytes: input.bytes,
        mode: input.preIdentity.mode,
        preIdentity: input.preIdentity,
        post,
      });
      this.#storedBytes += input.bytes.byteLength;
    };
  }

  /**
   * Reserves space for a newly-created file mutation. Returns a commit callback accepting the
   * post-mutation revision and newly created ancestor directories.
   */
  prepareCreated(input: {
    readonly realPath: string;
    readonly displayPath: string;
    readonly stopRoot: string;
  }): (post: FileRevision, createdDirs: string[]) => void {
    if (this.#entries.length >= JOURNAL_MAX_ENTRIES) {
      throw new Error(`File mutation journal limit reached (${JOURNAL_MAX_ENTRIES} writes/edits per run)`);
    }
    return (post: FileRevision, createdDirs: string[]) => {
      this.#entries.push({
        kind: "created",
        realPath: input.realPath,
        displayPath: input.displayPath,
        stopRoot: input.stopRoot,
        createdDirs,
        post,
      });
    };
  }

  /**
   * Reverts active journaled `write`/`edit` mutations in reverse order without popping entries
   * prior to successful restoration. Entries whose current on-disk revision diverged or fail I/O
   * are retained intact and reported in `skipped`.
   */
  undo(shouldStop?: () => boolean): UndoResult {
    this.#undoCalls++;
    const reverted: UndoStep[] = [];
    const skipped: UndoConflict[] = [];
    const retainedReversed: JournalEntry[] = [];
    const blockedPaths = new Set<string>();

    const checkLive = () => {
      if (shouldStop?.()) throw new RunnerError("canceled", "the run was stopped");
    };

    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const entry = this.#entries[i] as JournalEntry;
      if (shouldStop?.()) {
        retainedReversed.push(entry);
        skipped.push({
          path: entry.displayPath,
          reason: "cancelled",
          message: "Undo stopped due to cancellation or deadline; snapshot retained",
        });
        continue;
      }

      if (blockedPaths.has(entry.realPath)) {
        retainedReversed.push(entry);
        skipped.push({
          path: entry.displayPath,
          reason: "modified_externally",
          message: `Skipped older snapshot for ${entry.displayPath} because a newer mutation could not be reverted`,
        });
        continue;
      }

      const check = verifyMatchesRevision(entry.stopRoot, entry.realPath, entry.displayPath, entry.post);
      if (!check.ok) {
        blockedPaths.add(entry.realPath);
        retainedReversed.push(entry);
        skipped.push({ path: entry.displayPath, reason: check.reason, message: check.message });
        continue;
      }

      if (entry.kind === "existing") {
        try {
          const restoredRev = atomicWriteFileSafe({
            root: entry.stopRoot,
            targetPath: entry.realPath,
            displayPath: entry.displayPath,
            bytes: entry.bytes,
            mode: entry.mode,
            expectedExisting: { dev: entry.post.dev, ino: entry.post.ino },
            checkLive,
          });
          this.#storedBytes = Math.max(0, this.#storedBytes - entry.bytes.byteLength);
          reverted.push({ path: entry.displayPath, action: "restored" });

          // Chain the newly atomically-renamed inode to the immediately preceding journal entry for
          // the same path ONLY when this entry's pre-mutation identity matched that prior post-image.
          for (let j = i - 1; j >= 0; j--) {
            const prior = this.#entries[j] as JournalEntry;
            if (prior.realPath !== entry.realPath) continue;
            if (revisionsEqual(prior.post, entry.preIdentity)) {
              prior.post = restoredRev;
            }
            break;
          }
        } catch (err) {
          blockedPaths.add(entry.realPath);
          retainedReversed.push(entry);
          const reason: UndoConflict["reason"] =
            err instanceof ConcurrentFileConflictError
              ? "modified_externally"
              : err instanceof RunnerError && err.code === "canceled"
                ? "cancelled"
                : "io_error";
          skipped.push({
            path: entry.displayPath,
            reason,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        try {
          checkLive();
          verifyDirectorySafe(entry.stopRoot, dirname(entry.realPath), entry.displayPath);
          const cur = lstatSync(entry.realPath, { throwIfNoEntry: false, bigint: true });
          if (
            !cur ||
            cur.isSymbolicLink() ||
            !cur.isFile() ||
            cur.nlink > 1n ||
            cur.dev !== entry.post.dev ||
            cur.ino !== entry.post.ino
          ) {
            throw new ConcurrentFileConflictError(
              `${entry.displayPath} changed before removal; external edits preserved`,
            );
          }
          unlinkSync(entry.realPath);
          // Remove empty ancestor dirs created for this write, deepest-first.
          for (let d = entry.createdDirs.length - 1; d >= 0; d--) {
            const dir = entry.createdDirs[d];
            if (!dir || !inside(dir, entry.stopRoot) || dir === entry.stopRoot) continue;
            try {
              const dirStat = lstatSync(dir, { throwIfNoEntry: false });
              if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
                rmdirSync(dir);
              }
            } catch {
              // Directory may still hold other files or already be gone.
            }
          }
          reverted.push({ path: entry.displayPath, action: "removed" });
        } catch (err) {
          blockedPaths.add(entry.realPath);
          retainedReversed.push(entry);
          const reason: UndoConflict["reason"] =
            err instanceof ConcurrentFileConflictError
              ? "modified_externally"
              : err instanceof RunnerError && err.code === "canceled"
                ? "cancelled"
                : "io_error";
          skipped.push({
            path: entry.displayPath,
            reason,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    retainedReversed.reverse();
    this.#entries = retainedReversed;
    this.#revertedTotal += reverted.length;

    const allReverted = skipped.length === 0 && this.#entries.length === 0;
    const note = this.boundaryNote(reverted.length, skipped.length);
    return {
      reverted,
      revertedCount: reverted.length,
      skipped,
      skippedCount: skipped.length,
      remainingCount: this.#entries.length,
      bashRan: this.bashRan,
      bashCalls: this.#bashCalls,
      rollbackBoundary: {
        journaledFileOpsReverted: allReverted,
        bashEffectsReverted: false,
        scratchFilesExcluded: true,
        note,
      },
    };
  }

  boundaryNote(revertedNow?: number, skippedNow?: number): string {
    const revertedLabel =
      revertedNow !== undefined
        ? skippedNow
          ? `Reverted ${revertedNow} journaled write/edit operation(s) in reverse order; skipped and retained ${skippedNow} conflicted/failed entry(ies) (${this.#entries.length} still active).`
          : `Reverted ${revertedNow} journaled write/edit operation(s) in reverse order.`
        : `Journal tracks write/edit file mutations (${this.#entries.length} active, ${this.#revertedTotal} reverted).`;
    if (this.bashRan) {
      return `${revertedLabel} ${this.#bashCalls} bash command(s) ran during this execution; shell side effects outside write/edit journaling (files changed by bash, git commits, external processes) are NOT reverted by undo().`;
    }
    return `${revertedLabel} No bash commands ran; all workspace mutations from write/edit are covered by file journaling.`;
  }

  summary(maskPath: (p: string) => string): CodeModeMutationSummary {
    const seen = new Set<string>();
    const filesChanged: string[] = [];
    for (const entry of this.#entries) {
      const masked = maskPath(entry.displayPath);
      if (seen.has(masked)) continue;
      seen.add(masked);
      filesChanged.push(masked);
    }
    const rollbackBoundary: CodeModeUndoBoundary = {
      bashRan: this.bashRan,
      bashCalls: this.#bashCalls,
      note: this.bashRan || this.#undoCalls > 0 ? this.boundaryNote() : null,
    };
    return {
      filesChanged,
      revertedCount: this.#revertedTotal,
      undoCalls: this.#undoCalls,
      rollbackBoundary,
    };
  }
}
