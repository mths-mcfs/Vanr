import type { ActorRef, DebateSpeaker } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AgentRow } from "../agents";
import type { AppDeps } from "../context";
import { reindex } from "../search-index";
import { type DebatePostRow, type DebateRow, type DebateSet, roleOf, same, type Tx } from "./types";
import { pendingOutside, publishDebate, publishPost } from "./visibility";

const { debates, debatePosts, agents, sectors } = schema;

export async function insertPost(
  deps: AppDeps,
  debate: DebateRow,
  input: Omit<typeof debatePosts.$inferInsert, "id" | "debateId" | "createdAt">,
): Promise<DebatePostRow> {
  const [post] = await deps.db
    .insert(debatePosts)
    .values({ id: newId("dpost"), debateId: debate.id, createdAt: deps.now(), ...input })
    .returning();
  if (!post) throw new Error("debate post insert failed");
  if (!post.hiddenUntilRoundEnd) {
    await publishPost(deps, debate, post);
    await reindex(deps, { kind: "debate", id: debate.id });
  }
  return post;
}

const SEARCHED_DEBATE_FIELDS = [
  "title",
  "goal",
  "synthesis",
  "channelId",
  "userIds",
  "agentIds",
  "requesterUserId",
  "leadUserId",
] as const;

export async function afterSave(deps: AppDeps, updated: DebateRow, set: DebateSet) {
  if (SEARCHED_DEBATE_FIELDS.some((k) => k in set)) await reindex(deps, { kind: "debate", id: updated.id });
  await publishDebate(deps, updated);
}

export async function saveDebate(
  deps: AppDeps,
  row: DebateRow,
  set: DebateSet,
  expect?: { pendingSpeakers: DebateSpeaker[]; round: number },
): Promise<DebateRow | null> {
  const [updated] = await deps.db
    .update(debates)
    .set({ ...set, updatedAt: deps.now() })
    .where(
      and(
        eq(debates.id, row.id),
        expect
          ? and(
              eq(debates.status, "open"),
              eq(debates.round, expect.round),
              sql`${debates.pendingSpeakers} = ${JSON.stringify(expect.pendingSpeakers)}::jsonb`,
            )
          : undefined,
      ),
    )
    .returning();
  if (updated) await afterSave(deps, updated, set);
  return updated ?? null;
}

export async function lockDebate(tx: Tx, id: string): Promise<DebateRow | null> {
  const [row] = await tx.select().from(debates).where(eq(debates.id, id)).for("no key update");
  return row ?? null;
}

export async function changeDebate(
  deps: AppDeps,
  id: string,
  decide: (row: DebateRow, tx: Tx) => DebateSet | null | Promise<DebateSet | null>,
): Promise<DebateRow | null> {
  const done = await deps.db.transaction(async (tx) => {
    const row = await lockDebate(tx, id);
    const set = row ? await decide(row, tx) : null;
    if (!set) return null;
    const [updated] = await tx
      .update(debates)
      .set({ ...set, updatedAt: deps.now() })
      .where(eq(debates.id, id))
      .returning();
    return updated ? { updated, set } : null;
  });
  if (!done) return null;
  await afterSave(deps, done.updated, done.set);
  return done.updated;
}

export const inQueue = (row: DebateRow, round: number, who: DebateSpeaker) =>
  (row.status === "open" || row.status === "stalled") &&
  row.round === round &&
  row.pendingSpeakers.some((s) => same(s, who));

export async function leaveRound(
  deps: AppDeps,
  row: DebateRow,
  who: DebateSpeaker,
  set: DebateSet = {},
): Promise<DebateRow | null> {
  return changeDebate(deps, row.id, (locked) =>
    inQueue(locked, row.round, who)
      ? { ...set, pendingSpeakers: locked.pendingSpeakers.filter((s) => !same(s, who)) }
      : null,
  );
}

async function seatLive(tx: Tx, type: "agent" | "sector", id: string): Promise<boolean> {
  const [row] =
    type === "agent"
      ? await tx.select({ archivedAt: agents.archivedAt }).from(agents).where(eq(agents.id, id)).for("share")
      : await tx
          .select({ archivedAt: sectors.archivedAt })
          .from(sectors)
          .where(eq(sectors.id, id))
          .for("share");
  return !!row && !row.archivedAt;
}

export async function answerRound(
  deps: AppDeps,
  row: DebateRow,
  who: DebateSpeaker,
  input: Omit<
    typeof debatePosts.$inferInsert,
    "id" | "debateId" | "createdAt" | "author" | "round" | "hiddenUntilRoundEnd"
  >,
  set: DebateSet = {},
): Promise<{ debate: DebateRow; post: DebatePostRow } | null> {
  const done = await deps.db.transaction(async (tx) => {
    const locked = await lockDebate(tx, row.id);
    if (!locked || !inQueue(locked, row.round, who)) return null;
    if (who.type !== "person" && !(await seatLive(tx, who.type, who.id))) return "archived" as const;
    const change = { ...set, pendingSpeakers: locked.pendingSpeakers.filter((s) => !same(s, who)) };
    const [debate] = await tx
      .update(debates)
      .set({ ...change, updatedAt: deps.now() })
      .where(eq(debates.id, row.id))
      .returning();
    if (!debate) throw new Error("debate update failed");
    const [post] = await tx
      .insert(debatePosts)
      .values({
        id: newId("dpost"),
        debateId: row.id,
        createdAt: deps.now(),
        ...input,
        meta: { ...input.meta, role: roleOf(locked, who) },
        author: who,
        round: locked.round,
        hiddenUntilRoundEnd: true,
      })
      .returning();
    if (!post) throw new Error("debate post insert failed");
    return { debate, post, change };
  });
  if (done === "archived") {
    await leaveRound(deps, row, who);
    return null;
  }
  if (!done) return null;
  await afterSave(deps, done.debate, done.change);
  return { debate: done.debate, post: done.post };
}

export async function commentOn(
  deps: AppDeps,
  debateId: string,
  who: ActorRef,
  input: { body: string; replyTo: string | null },
): Promise<{ debate: DebateRow; post: DebatePostRow } | null> {
  const done = await deps.db.transaction(async (tx) => {
    const locked = await lockDebate(tx, debateId);
    if (!locked || locked.status === "done" || locked.status === "canceled") return null;
    const change: DebateSet | null =
      who.type === "person" && !locked.userIds.includes(who.id)
        ? { userIds: [...locked.userIds, who.id] }
        : null;
    const [debate] = change
      ? await tx
          .update(debates)
          .set({ ...change, updatedAt: deps.now() })
          .where(eq(debates.id, debateId))
          .returning()
      : [locked];
    if (!debate) throw new Error("debate update failed");
    const [post] = await tx
      .insert(debatePosts)
      .values({
        id: newId("dpost"),
        debateId,
        createdAt: deps.now(),
        author: who,
        kind: "comment",
        round: debate.round,
        body: input.body,
        replyTo: input.replyTo,
      })
      .returning();
    if (!post) throw new Error("debate post insert failed");
    return { debate, post, change };
  });
  if (!done) return null;
  if (done.change) await afterSave(deps, done.debate, done.change);
  else await reindex(deps, { kind: "debate", id: debateId });
  await publishPost(deps, done.debate, done.post);
  return { debate: done.debate, post: done.post };
}

export async function revealHidden(db: Db | Tx, deps: AppDeps, debateId: string): Promise<DebatePostRow[]> {
  const opened = await db
    .update(debatePosts)
    .set({ hiddenUntilRoundEnd: false, createdAt: deps.now() })
    .where(and(eq(debatePosts.debateId, debateId), eq(debatePosts.hiddenUntilRoundEnd, true)))
    .returning();
  return opened.sort((a, b) => a.id.localeCompare(b.id));
}

export async function publishRevealed(deps: AppDeps, row: DebateRow, opened: readonly DebatePostRow[]) {
  if (!opened.length) return;
  for (const post of opened) await publishPost(deps, row, post);
  await reindex(deps, { kind: "debate", id: row.id });
}

export async function liveAgents(db: Db, ids: readonly string[]): Promise<AgentRow[]> {
  if (!ids.length) return [];
  return db
    .select()
    .from(agents)
    .where(and(inArray(agents.id, [...ids]), isNull(agents.archivedAt)));
}

export async function dropOutside(deps: AppDeps, row: DebateRow): Promise<boolean> {
  const gone = new Set(await pendingOutside(deps.db, row));
  if (!gone.size) return false;
  const changed = await changeDebate(deps, row.id, (locked) =>
    locked.status === "open" && locked.round === row.round
      ? { pendingSpeakers: locked.pendingSpeakers.filter((s) => !(s.type === "person" && gone.has(s.id))) }
      : null,
  );
  return changed !== null;
}
