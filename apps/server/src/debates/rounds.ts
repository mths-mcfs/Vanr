import type { DebateEndReason } from "@vanr/contract";
import { afterRound } from "@vanr/core/debate-protocol";
import { schema } from "@vanr/engine/db";
import { and, eq, isNotNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { checkRound } from "./checker";
import { afterSave, dropOutside, lockDebate, publishRevealed, revealHidden, saveDebate } from "./crud";
import { drainConcludedOutbox } from "./outbox";
import { synthesize } from "./synthesis";
import { agentTurn, sectorTurn } from "./turns";
import { checkerSpeakers, type DebateRow, type DebateSet, modelSeat, postRole, roundSpeakers } from "./types";
import { callPeople, postsOf, votesOf } from "./visibility";

const { debates } = schema;

export async function step(
  deps: AppDeps,
  debateId: string,
  opts?: { deferRoutineStart?: boolean; clearStartIntent?: boolean },
): Promise<{ more: boolean; triggeredRoutineExecutions: string[] }> {
  const { db } = deps;
  const [row] = await db.select().from(debates).where(eq(debates.id, debateId));
  if (!row) return { more: false, triggeredRoutineExecutions: [] };
  if (opts?.clearStartIntent && row.durableStartIntentAt !== null) {
    await db
      .update(debates)
      .set({ durableStartIntentAt: null })
      .where(and(eq(debates.id, debateId), isNotNull(debates.durableStartIntentAt)));
  }
  if (row.status === "done") {
    const triggeredRoutineExecutions = await drainConcludedOutbox(deps, row, opts);
    return { more: false, triggeredRoutineExecutions };
  }
  if (row.status !== "open") return { more: false, triggeredRoutineExecutions: [] };
  if (row.phase !== "concluding" && (await dropOutside(deps, row))) {
    return { more: true, triggeredRoutineExecutions: [] };
  }
  const expect = { pendingSpeakers: row.pendingSpeakers, round: row.round };

  if (row.phase === "concluding") {
    const triggeredRoutineExecutions = await synthesize(deps, row, opts);
    return { more: false, triggeredRoutineExecutions };
  }
  if (row.pendingSpeakers.length === 0) {
    const more =
      checkerSpeakers(row).length && row.checkedRound !== row.round
        ? await checkRound(deps, row)
        : await closeRound(deps, row);
    return { more, triggeredRoutineExecutions: [] };
  }

  const modelTurns = row.pendingSpeakers.filter(modelSeat);
  if (modelTurns.length) {
    if (row.phase !== "debating" && !(await saveDebate(deps, row, { phase: "debating" }, expect)))
      return { more: true, triggeredRoutineExecutions: [] };
    const moved = await Promise.allSettled(
      modelTurns.map((seat) =>
        seat.type === "sector" ? sectorTurn(deps, row, seat.id) : agentTurn(deps, row, seat.id),
      ),
    );
    const failed = moved.find((m) => m.status === "rejected");
    if (failed) throw failed.reason;
    return {
      more: moved.every((m) => m.status === "fulfilled" && m.value),
      triggeredRoutineExecutions: [],
    };
  }
  if (row.phase === "human_turn") return { more: false, triggeredRoutineExecutions: [] };
  return {
    more: !(await saveDebate(deps, row, { phase: "human_turn" }, expect)),
    triggeredRoutineExecutions: [],
  };
}

async function closeRound(deps: AppDeps, seen: DebateRow): Promise<boolean> {
  const done = await deps.db.transaction(async (tx) => {
    const row = await lockDebate(tx, seen.id);
    if (
      row?.status !== "open" ||
      row.phase === "concluding" ||
      row.round !== seen.round ||
      row.pendingSpeakers.length
    )
      return null;
    const opened = await revealHidden(tx, deps, row.id);
    const posts = await postsOf(tx, row.id);
    const keysOf = (round: number) =>
      new Map(votesOf(posts, row, round).map((v) => [v.voter, v.key] as const));
    const ofRound = posts.filter((p) => p.round === row.round);
    const skipped = ofRound.filter((p) => p.kind === "out_of_budget");
    const current = keysOf(row.round);
    const decision =
      current.size === 0
        ? { next: false as const, reason: (skipped.length ? "budget" : "max_rounds") as DebateEndReason }
        : afterRound({
            round: row.round,
            roundLimit: row.roundLimit,
            current,
            previous: row.round > 0 ? keysOf(row.round - 1) : null,
            budgetHit: skipped.some((p) => p.meta.scope === "debate"),
            dissent: ofRound.flatMap((p) =>
              p.kind !== "check" && postRole(p, row) === "devil" && p.claimData?.key ? [p.claimData.key] : [],
            ),
          });
    const asked = ofRound.some((p) => p.wantsExtraRound) && row.round < row.roundLimit;
    const next = decision.next || (asked && decision.reason !== "budget");
    const set: DebateSet = next
      ? { round: row.round + 1, pendingSpeakers: roundSpeakers(row), phase: "debating" }
      : { phase: "concluding", endReason: decision.reason };
    const [updated] = await tx
      .update(debates)
      .set({ ...set, updatedAt: deps.now() })
      .where(eq(debates.id, row.id))
      .returning();
    if (!updated) throw new Error("debate update failed");
    return { updated, opened, next, set };
  });
  if (!done) return true;
  await publishRevealed(deps, done.updated, done.opened);
  await afterSave(deps, done.updated, done.set);
  if (done.next) await callPeople(deps, done.updated);
  return true;
}
