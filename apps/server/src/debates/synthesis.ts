import type { DebateDestinationDraft, DebateSynthesis } from "@vanr/contract";
import {
  type DivergenceSynthesis,
  parseDivergenceSynthesis,
  voteSynthesis,
} from "@vanr/core/debate-protocol";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { claim, forget } from "../claims";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { closeNotifications, notify } from "../notify/notifications";
import { decisionChanged } from "../realtime/signals";
import { reindex } from "../search-index";
import { callClaimed, recordedTurn, TURN_LEASE_MS } from "./claimed";
import { changeDebate, liveAgents, publishRevealed, revealHidden } from "./crud";
import { concludedEvent, concludedOutboxKey, drainConcludedOutbox } from "./outbox";
import { promptNames, synthesisPrompt, transcript } from "./prompts";
import { enqueueDebateRatification } from "./ratify";
import {
  type DebatePostRow,
  type DebateRow,
  endReasonOf,
  leadOf,
  newDestination,
  originOf,
  stakeholders,
  synthesisOf,
  turnKey,
} from "./types";
import { isPrivateDebate, postsOf, publishPost, readers, roundMajority, votesOf } from "./visibility";

const { agents, debatePosts } = schema;

function buildSynthesis(
  row: DebateRow,
  posts: readonly DebatePostRow[],
  structured: DivergenceSynthesis,
  fallback: "budget" | null,
): DebateSynthesis {
  const rounds = [...new Set(posts.map((p) => p.round))];
  const voted = rounds.filter((r) => votesOf(posts, row, r).length).sort((a, b) => a - b);
  const first = voted[0];
  const last = voted[voted.length - 1];
  return {
    revision: (synthesisOf(row)?.revision ?? 0) + 1,
    format: row.format,
    structured,
    baseline: first !== undefined ? roundMajority(posts, row, first) : null,
    final: last !== undefined ? roundMajority(posts, row, last) : null,
    endReason: endReasonOf(row),
    fallback,
  };
}

const NO_LEAD = "No active lead agent to write the synthesis";

class NotSigner extends Error {}

export async function synthesize(
  deps: AppDeps,
  row: DebateRow,
  opts?: { deferRoutineStart?: boolean },
): Promise<string[]> {
  const { db } = deps;
  const leadId = leadOf(row);
  const [lead] = leadId ? await liveAgents(db, [leadId]) : [];
  await publishRevealed(deps, row, await revealHidden(db, deps, row.id));
  const posts = await postsOf(db, row.id);
  const voted = (on: DebateRow): DivergenceSynthesis | null => {
    const final = buildSynthesis(on, posts, { summary: "" }, null).final;
    return final ? voteSynthesis(final) : null;
  };
  const onVotes = (on: DebateRow): DivergenceSynthesis => voted(on) ?? { summary: "" };
  const isSector = row.sectorIds.length > 0;
  const stall = async (reason: string): Promise<string[]> => {
    await changeDebate(deps, row.id, (fresh) =>
      fresh.status === "open" && fresh.phase === "concluding" && fresh.round === row.round
        ? {
            status: "stalled",
            phase: null,
            stallInfo: { agentId: leadId ?? "", round: row.round, reason, synthesis: true },
          }
        : null,
    );
    return [];
  };
  let structured: DivergenceSynthesis;
  let fallback: "budget" | null = null;
  let runId: string | null = null;
  let leadWrote = false;
  let drafts: DebateDestinationDraft[] = [];
  const synthKey = `debate-synth:${row.id}:${row.round}`;
  let claimedSynth = false;
  if (lead) {
    const got = await claim(db, {
      key: synthKey,
      workspaceId: row.workspaceId,
      tool: "debate.synthesis",
      leaseMs: TURN_LEASE_MS,
      now: deps.now(),
    });
    if (got === "held") return [];
    claimedSynth = true;
    const result =
      "done" in got
        ? recordedTurn(got.done)
        : await callClaimed(deps, row, synthKey, got.token, async () => {
            const names = await promptNames(deps, row, posts);
            return {
              seatId: lead.id,
              complete: (scopes) =>
                deps.runtime.complete({
                  agent: lead,
                  what: "Debate synthesis",
                  ...synthesisPrompt(lead, row, transcript(posts, names)),
                  initiatedBy: row.requesterUserId,
                  source: "debate",
                  debateId: row.id,
                  sourceChannelId: row.channelId,
                  scopes,
                }),
            };
          });
    if (result.ok) {
      const { destinations, ...said } = parseDivergenceSynthesis(result.text);
      structured = said;
      drafts = destinations ?? [];
      runId = result.runId;
      leadWrote = true;
    } else if (!(await liveAgents(db, [lead.id])).length) {
      if (!voted(row) && isSector) return stall(NO_LEAD);
      structured = onVotes(row);
    } else if (result.code === "budget") {
      structured = onVotes(row);
      fallback = "budget";
    } else {
      return stall(result.error.slice(0, 300));
    }
  } else {
    const fromVotes = voted(row);
    if (!fromVotes && isSector) return stall(NO_LEAD);
    structured = fromVotes ?? { summary: "" };
  }
  let signer: string | null = null;
  let post: DebatePostRow | null = null;
  let stalled = false;
  const queuedDecision: { value: { decisionId: string; sectorId: string | null } | null } = { value: null };
  const privateDebate = await isPrivateDebate(db, row);
  const done = await changeDebate(deps, row.id, async (fresh, tx) => {
    if (!(fresh.status === "open" && fresh.phase === "concluding" && fresh.round === row.round)) return null;
    const holds = async (id: string) => {
      try {
        await tx.transaction(async (sp) => {
          const [a] = await sp
            .select({ archivedAt: agents.archivedAt })
            .from(agents)
            .where(eq(agents.id, id))
            .for("share");
          if (!a || a.archivedAt) throw new NotSigner();
        });
        return true;
      } catch (err) {
        if (err instanceof NotSigner) return false;
        throw err;
      }
    };
    const freshPeopleOnly = fresh.agentIds.length === 0 && fresh.sectorIds.length === 0;
    const freshSector = fresh.sectorIds.length > 0;
    let leadLive = false;
    if (lead) {
      leadLive = await holds(lead.id);
      if (leadLive) {
        if (leadWrote) signer = lead.id;
      } else {
        const fromVotes = voted(fresh);
        if (!fromVotes && freshSector) {
          stalled = true;
          return {
            status: "stalled" as const,
            phase: null,
            stallInfo: { agentId: lead.id, round: row.round, reason: NO_LEAD, synthesis: true as const },
          };
        }
        if (leadWrote) {
          structured = fromVotes ?? { summary: "" };
          fallback = null;
          runId = null;
        }
      }
    }
    const candidates = fresh.agentIds.length ? fresh.agentIds : leadId ? [leadId] : [];
    if (!signer)
      for (const id of candidates)
        if (id !== lead?.id || leadLive)
          if (await holds(id)) {
            signer = id;
            break;
          }
    const synthesis = { ...buildSynthesis(fresh, posts, structured, fallback) };
    const proposals =
      lead && signer === lead.id && drafts.length && !privateDebate
        ? drafts.map((d) => newDestination(d, { type: "agent", id: lead.id }))
        : [];
    if (signer || freshPeopleOnly) {
      const [inserted] = await tx
        .insert(debatePosts)
        .values({
          id: newId("dpost"),
          debateId: row.id,
          createdAt: deps.now(),
          author: { type: "agent", id: signer ?? "" },
          kind: "synthesis",
          round: row.round,
          body: structured.summary,
          runId,
          meta: { synthesis },
        })
        .returning();
      post = inserted ?? null;
    }
    const heard = originOf(fresh)?.kind !== "routine" && !privateDebate;
    if (heard) {
      await tx
        .insert(schema.effectKeys)
        .values({
          key: concludedOutboxKey(row.id),
          workspaceId: row.workspaceId,
          tool: "debate.concluded",
          runId: null,
          status: "pending",
          output: {
            content: JSON.stringify({
              decision: structured.decision ?? null,
              summary: structured.summary,
            }),
            isError: false,
          },
          createdAt: deps.now(),
        })
        .onConflictDoNothing();
    }
    if (heard) {
      await insertDomainEvent(tx, concludedEvent(fresh, structured));
      if (fresh.sectorIds.length > 0)
        queuedDecision.value = await enqueueDebateRatification(tx, fresh, structured);
    }
    return {
      status: "done",
      phase: null,
      pendingSpeakers: [],
      synthesis,
      ...(proposals.length ? { destinations: [...fresh.destinations, ...proposals] } : {}),
    };
  });
  if (claimedSynth) await forget(db, synthKey);
  if (!done || stalled) return [];
  if (queuedDecision.value) {
    const queued = queuedDecision.value;
    await decisionChanged(deps, row.workspaceId, queued).catch((err) =>
      log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: queued.decisionId, err }),
    );
  }
  if (post) {
    await publishPost(deps, done, post);
    await reindex(deps, { kind: "debate", id: done.id });
  }
  await closeNotifications(deps, row.workspaceId, turnKey(row.id));
  for (const userId of stakeholders(row)) {
    if (!(await readers(db, done, [userId])).has(userId)) continue;
    await notify(deps, {
      workspaceId: row.workspaceId,
      userId,
      kind: "debate_synthesis",
      groupKey: `debate_synthesis:${row.id}`,
      ...(signer ? { actor: { type: "agent" as const, id: signer } } : {}),
      source: { debateId: row.id, label: row.title },
      latest: { title: row.title, text: (structured.decision ?? structured.summary).slice(0, 160) },
    });
    deps.hub.toUser(row.workspaceId, userId, {
      type: "debate.concluded",
      debateId: row.id,
      title: row.title,
    });
  }
  return drainConcludedOutbox(deps, done, opts);
}
