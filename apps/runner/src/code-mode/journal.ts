// Copyright 2026 The agent-code-mode authors
// Copyright 2026 OnlyTerp (https://github.com/OnlyTerp)
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Runner Local Code Mode:
// - Added bounded per-execution workspace file journal with reverse-order `undo()` and created-dir cleanup.
// - Added explicit rollback-boundary tracking for non-journaled side effects (`bash` commands).

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { CodeModeMutationSummary, CodeModeUndoBoundary } from "@vanr/engine/runner-protocol";
import { inside } from "../access";

export const JOURNAL_MAX_ENTRIES = 200;
export const JOURNAL_MAX_BYTES = 16 * 1024 * 1024;

interface ExistingSnapshot {
  readonly kind: "existing";
  readonly realPath: string;
  readonly displayPath: string;
  readonly bytes: Buffer;
  readonly mode: number;
}

interface CreatedSnapshot {
  readonly kind: "created";
  readonly realPath: string;
  readonly displayPath: string;
  /** Ancestor directories created for this file, shallowest-first (reverted deepest-first). */
  readonly createdDirs: string[];
}

type JournalEntry = ExistingSnapshot | CreatedSnapshot;

export interface UndoStep {
  readonly path: string;
  readonly action: "restored" | "removed";
}

export interface UndoResult {
  readonly reverted: UndoStep[];
  readonly revertedCount: number;
  readonly bashRan: boolean;
  readonly bashCalls: number;
  readonly rollbackBoundary: {
    readonly journaledFileOpsReverted: boolean;
    readonly bashEffectsReverted: false;
    readonly scratchFilesExcluded: true;
    readonly note: string;
  };
}

/** Collects missing ancestor directories between `stopRoot` and `dirname(realPath)`, shallowest-first. */
function missingDirs(realPath: string, stopRoot: string): string[] {
  const missing: string[] = [];
  let cur = dirname(resolve(realPath));
  const root = resolve(stopRoot);
  while (cur !== root && inside(cur, root) && !existsSync(cur)) {
    missing.unshift(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return missing;
}

/**
 * Per-execution mutation journal for workspace `write` and `edit` calls.
 * Reverts journaled file mutations deterministically in reverse chronological order and
 * reports explicit rollback boundaries whenever non-journaled side effects (`bash`) ran.
 */
export class FileJournal {
  readonly #entries: JournalEntry[] = [];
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

  recordBash(): void {
    this.#bashCalls++;
  }

  /**
   * Snapshots a workspace file BEFORE mutating it. Returns a commit callback to push the snapshot
   * once the mutation succeeds, or throws if journal caps would be exceeded.
   */
  prepare(realPath: string, displayPath: string, stopRoot: string): () => void {
    if (this.#entries.length >= JOURNAL_MAX_ENTRIES) {
      throw new Error(`File mutation journal limit reached (${JOURNAL_MAX_ENTRIES} writes/edits per run)`);
    }
    const st = lstatSync(realPath, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Cannot journal non-regular file: ${displayPath}`);
      }
      if (this.#storedBytes + st.size > JOURNAL_MAX_BYTES) {
        throw new Error(
          `File mutation journal size limit reached (${JOURNAL_MAX_BYTES} bytes); call undo() or split the task`,
        );
      }
      const bytes = readFileSync(realPath);
      const entry: ExistingSnapshot = {
        kind: "existing",
        realPath,
        displayPath,
        bytes,
        mode: st.mode & 0o777,
      };
      return () => {
        this.#entries.push(entry);
        this.#storedBytes += bytes.byteLength;
      };
    }
    const createdDirs = missingDirs(realPath, stopRoot);
    const entry: CreatedSnapshot = {
      kind: "created",
      realPath,
      displayPath,
      createdDirs,
    };
    return () => {
      this.#entries.push(entry);
    };
  }

  /** Reverts all active journaled `write`/`edit` mutations in reverse order. */
  undo(): UndoResult {
    this.#undoCalls++;
    const reverted: UndoStep[] = [];
    while (this.#entries.length > 0) {
      const entry = this.#entries.pop();
      if (!entry) break;
      if (entry.kind === "existing") {
        this.#storedBytes = Math.max(0, this.#storedBytes - entry.bytes.byteLength);
        const fd = openSync(
          entry.realPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
          entry.mode || 0o600,
        );
        try {
          writeFileSync(fd, entry.bytes);
        } finally {
          closeSync(fd);
        }
        try {
          chmodSync(entry.realPath, entry.mode);
        } catch {
          // best effort on platforms/filesystems where chmod is restricted
        }
        reverted.push({ path: entry.displayPath, action: "restored" });
      } else {
        const cur = lstatSync(entry.realPath, { throwIfNoEntry: false });
        if (cur?.isFile() && !cur.isSymbolicLink()) {
          unlinkSync(entry.realPath);
        }
        // Remove empty ancestor dirs created for this write, deepest-first.
        for (let i = entry.createdDirs.length - 1; i >= 0; i--) {
          const dir = entry.createdDirs[i];
          if (!dir) continue;
          try {
            rmdirSync(dir);
          } catch {
            // Directory may still hold other files or already be gone.
          }
        }
        reverted.push({ path: entry.displayPath, action: "removed" });
      }
    }
    this.#revertedTotal += reverted.length;
    const note = this.boundaryNote(reverted.length);
    return {
      reverted,
      revertedCount: reverted.length,
      bashRan: this.bashRan,
      bashCalls: this.#bashCalls,
      rollbackBoundary: {
        journaledFileOpsReverted: true,
        bashEffectsReverted: false,
        scratchFilesExcluded: true,
        note,
      },
    };
  }

  boundaryNote(revertedNow?: number): string {
    const revertedLabel =
      revertedNow !== undefined
        ? `Reverted ${revertedNow} journaled write/edit operation(s) in reverse order.`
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
